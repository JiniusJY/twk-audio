/**
 * Native Fish Audio S3 Pro multi-speaker dialogue synthesis helpers.
 *
 * Groups consecutive alternating dialogue turns into natural mini-scenes (2-4 turns),
 * calls Fish Audio's POST /v1/tts/stream/with-timestamp with reference_id: [voiceA, voiceB]
 * and <|speaker:0|>/<|speaker:1|> markers, and aligns the returned word timestamps back to
 * exact per-turn slices so cross-turn conversational prosody AND exact transcript timing
 * + stereo host panning work together.
 *
 * Any batch that fails alignment or API validation cleanly returns null so the caller
 * falls back to per-turn synthesis without ever breaking an episode.
 */

const SFX_RE = /\[sfx:(?:notes|paper)\]/i;
const STRIP_TAGS_RE = /\[[^\]]{1,48}\]\s*|<\/?(?:emphasis|soft|slow|fast|whisper|forceful|stress)>/gi;

function cleanWords(text) {
  return String(text || "")
    .replace(STRIP_TAGS_RE, " ")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Partition episode turns into synthesis units:
 * - Multi-speaker scene batches (2..maxTurns consecutive alternating non-subscribe, non-SFX turns
 *   within the same chapter and character budget)
 * - Single turns for subscribe breaks, chapter openers that don't pair, SFX turns, or oversized turns.
 */
export function groupDialogueBatches(turns, { maxTurns = 6, maxChars = 1500 } = {}) {
  const units = [];
  let i = 0;

  const isBatchable = (turn) => {
    if (!turn) return false;
    if (turn.segment === "subscribe") return false;
    if (turn.speaker !== "A" && turn.speaker !== "B") return false;
    if (Number.isFinite(turn.speed)) return false;
    const raw = String(turn.ttsText || turn.text || "");
    if (!raw.trim() || SFX_RE.test(raw)) return false;
    return raw.length <= maxChars;
  };

  while (i < turns.length) {
    if (!isBatchable(turns[i])) {
      units.push({ kind: "single", indices: [i] });
      i++;
      continue;
    }

    const batch = [i];
    let chars = String(turns[i].ttsText || turns[i].text || "").length;
    let j = i + 1;

    while (j < turns.length && batch.length < maxTurns) {
      const next = turns[j];
      if (!isBatchable(next)) break;
      // Keep chapter starts and explicit long pauses (> 450ms) as clean boundaries.
      if (next.chapter) break;
      if (Number.isFinite(next.pauseBeforeMs) && next.pauseBeforeMs > 450) break;
      const nextLen = String(next.ttsText || next.text || "").length;
      if (chars + nextLen > maxChars) break;
      batch.push(j);
      chars += nextLen;
      j++;
    }

    const speakers = new Set(batch.map((idx) => turns[idx].speaker));
    if (batch.length >= 2 && speakers.size === 2) {
      units.push({ kind: "dialogue", indices: batch });
    } else {
      for (const idx of batch) units.push({ kind: "single", indices: [idx] });
    }
    i = j;
  }

  return units;
}

/**
 * Build the Fish Audio S3 Pro multi-speaker payload for a scene batch.
 */
export function buildMultiSpeakerPayload(batchTurns, voices, { normalizeText = (t) => t, speed = 1.01 } = {}) {
  const textParts = [];
  for (const turn of batchTurns) {
    const tag = turn.speaker === "B" ? "<|speaker:1|>" : "<|speaker:0|>";
    const spoken = normalizeText(turn.ttsText || turn.text || "").trim();
    if (!spoken) continue;
    textParts.push(`${tag}${spoken}`);
  }
  return {
    text: textParts.join("\n"),
    reference_id: [voices.A.fishId, voices.B.fishId],
    format: "mp3",
    sample_rate: 44100,
    mp3_bitrate: 128,
    normalize: true,
    language: "en",
    prosody: {
      speed,
      volume: 0,
      normalize_loudness: true,
    },
  };
}

/**
 * Parse Fish Audio's POST /v1/tts/stream/with-timestamp Server-Sent Events body.
 * Reconstructs the audio buffer and collects the final cumulative alignment per chunk_seq,
 * offset by chunk_audio_offset_sec to produce global timestamps in seconds.
 */
export function parseTimestampedSseStream(sseText) {
  const audioChunks = [];
  const chunkAlignments = new Map();
  let audioDuration = 0;

  const lines = String(sseText || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const jsonStr = line.slice(5).trim();
    if (!jsonStr || jsonStr === "[DONE]") continue;
    let evt;
    try {
      evt = JSON.parse(jsonStr);
    } catch {
      continue;
    }
    if (typeof evt.audio_base64 === "string" && evt.audio_base64.length > 0) {
      audioChunks.push(Buffer.from(evt.audio_base64, "base64"));
    }
    if (evt.alignment && Array.isArray(evt.alignment.segments)) {
      const seq = Number.isInteger(evt.chunk_seq) ? evt.chunk_seq : 0;
      const offset = Number.isFinite(evt.chunk_audio_offset_sec) ? evt.chunk_audio_offset_sec : 0;
      const dur = Number.isFinite(evt.alignment.audio_duration) ? evt.alignment.audio_duration : 0;
      chunkAlignments.set(seq, {
        offset,
        duration: dur,
        segments: evt.alignment.segments,
      });
    }
  }

  const segments = [];
  const orderedSeqs = [...chunkAlignments.keys()].sort((a, b) => a - b);
  for (const seq of orderedSeqs) {
    const entry = chunkAlignments.get(seq);
    for (const seg of entry.segments) {
      const start = Number(seg.start);
      const end = Number(seg.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const globalStart = Math.max(0, start + entry.offset);
      const globalEnd = Math.max(globalStart, end + entry.offset);
      segments.push({
        text: String(seg.text || ""),
        start: globalStart,
        end: globalEnd,
      });
      if (globalEnd > audioDuration) audioDuration = globalEnd;
    }
    if (entry.offset + entry.duration > audioDuration) {
      audioDuration = entry.offset + entry.duration;
    }
  }

  return {
    audio: audioChunks.length ? Buffer.concat(audioChunks) : Buffer.alloc(0),
    segments,
    audioDuration,
  };
}

/**
 * Align Fish word-level timestamp segments back onto each turn in a multi-speaker batch.
 * Returns an array of { startSec, endSec } (same length as turns), or null if confidence is low.
 */
export function alignBatchTurns(turns, rawSegments, totalDurationSec) {
  if (!Array.isArray(turns) || turns.length < 2) return null;
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) return null;

  // Flatten segments into word tokens with timestamps, ignoring speaker/direction tokens.
  const words = [];
  for (const seg of rawSegments) {
    const tokens = cleanWords(seg.text);
    if (!tokens.length) continue;
    const span = Math.max(0, seg.end - seg.start);
    const step = span / tokens.length;
    for (let k = 0; k < tokens.length; k++) {
      words.push({
        word: tokens[k],
        start: seg.start + k * step,
        end: seg.start + (k + 1) * step,
      });
    }
  }
  if (words.length < turns.length) return null;

  const turnWordLists = turns.map((t) => cleanWords(t.ttsText || t.text || ""));
  if (turnWordLists.some((list) => list.length === 0)) return null;

  // Greedy lookahead word alignment per turn.
  const spans = [];
  let cursor = 0;
  let totalExpected = 0;
  let totalMatched = 0;

  for (let tIdx = 0; tIdx < turnWordLists.length; tIdx++) {
    const target = turnWordLists[tIdx];
    totalExpected += target.length;
    let firstMatch = -1;
    let lastMatch = -1;
    let matched = 0;

    for (let wIdx = 0; wIdx < target.length; wIdx++) {
      const needle = target[wIdx];
      const searchEnd = Math.min(words.length, cursor + 8);
      for (let probe = cursor; probe < searchEnd; probe++) {
        if (words[probe].word === needle) {
          if (firstMatch === -1) firstMatch = probe;
          lastMatch = probe;
          cursor = probe + 1;
          matched++;
          break;
        }
      }
    }

    totalMatched += matched;
    if (firstMatch === -1 || lastMatch === -1) return null;
    spans.push({
      startSec: words[firstMatch].start,
      endSec: words[lastMatch].end,
      matched,
      expected: target.length,
    });
  }

  if (totalExpected === 0 || totalMatched / totalExpected < 0.65) return null;

  // Ensure monotonic, non-overlapping slices covering the entire rendered audio cleanly.
  const duration = Number.isFinite(totalDurationSec) && totalDurationSec > 0
    ? totalDurationSec
    : words[words.length - 1].end;

  const slices = [];
  for (let i = 0; i < spans.length; i++) {
    const prevEnd = i > 0 ? spans[i - 1].endSec : 0;
    const nextStart = i + 1 < spans.length ? spans[i + 1].startSec : duration;
    const startSec = i === 0 ? 0 : Math.max(0, (prevEnd + spans[i].startSec) / 2);
    const endSec = i === spans.length - 1 ? duration : Math.min(duration, (spans[i].endSec + nextStart) / 2);
    if (!(endSec > startSec + 0.08)) return null;
    slices.push({ startSec, endSec });
  }

  return slices;
}
