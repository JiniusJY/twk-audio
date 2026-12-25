#!/usr/bin/env node
/**
 * Generates multi-speaker Who Knows (the TechWhoKnows podcast) episodes with exact millisecond
 * transcript timestamps, chapter markers, and a Podcast RSS 2.0 feed.
 *
 * Supports two TTS providers:
 *   - fish     : Fish Audio API (default: s3-pro-free; paid s3-pro needs FISH_ALLOW_PAID=1 and FISH_AUDIO_MODEL=s3-pro),
 *                with automatic Deepgram Aura-2 backup if Fish is unavailable or unconfigured
 *   - deepgram : Deepgram Aura-2 API directly (requires DEEPGRAM_API_KEY or TWK relay)
 *
 * Usage:
 *   node podcast/generate-podcast.mjs --episode ep-01-asean-compute-race
 *   node podcast/generate-podcast.mjs --episode ep-01-asean-compute-race --provider deepgram
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cacheKey, readCache, writeCache, pruneCache } from "./cache.mjs";
import { cachedSpeech, speechIdentity } from "./speech-cache.mjs";
import { modelConfig } from "./direct-model.mjs";
import { directPlan, directChapter, directReview, directRepairTurns, extractIssueTurnTargets, trimExcessVerbalTics } from "./direct-editor.mjs";
import { FREE_FISH_MODEL, isFreeFishModel, assertFishModelAllowed, freeFishFallbackAvailable, paidFishAllowed } from "./fish-cost-guard.mjs";
import { publishPodcastFiles } from "./publish.mjs";
import { EDITORIAL_VERSION, assertScriptQuality, continuityContext, scriptIdentity } from "./editorial.mjs";
import { groupDialogueBatches, buildMultiSpeakerPayload, parseTimestampedSseStream, alignBatchTurns } from "./fish-dialogue.mjs";
import { normalizeForSpeech } from "../pronunciation.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const CACHE_DIR = process.env.TWK_PODCAST_CACHE_DIR || path.join(repoRoot, ".cache", "podcast");

const { values: args } = parseArgs({
  allowNegative: true,
  options: {
    episode: { type: "string" },
    auto: { type: "boolean", default: false },
    story: { type: "string" },
    writer: { type: "string" },
    source: { type: "string", multiple: true },
    minutes: { type: "string", default: "30" },
    "draft-only": { type: "boolean", default: false },
    provider: { type: "string", default: process.env.TTS_PROVIDER || "fish" },
    "fish-model": { type: "string", default: process.env.FISH_AUDIO_MODEL || FREE_FISH_MODEL },
    publish: { type: "boolean", default: Boolean(process.env.TWK_AUTOMATION_URL && process.env.AUTOMATION_INGEST_SECRET) },
    out: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    fresh: { type: "boolean", default: false },
  },
});


const SAMPLE_RATE = 44100;
const PLAN_SCHEMA = 2;
const TURN_GAP_S = 0.14;
const CHAPTER_GAP_S = 0.55;
// Subtle studio-desk stereo placement: Host A slightly left (-10%), Host B slightly right (+10%).
const HOST_PAN = { A: -0.10, B: 0.10 };
const VOCAL_MASTER_CHAIN = [
  "highpass=f=75",
  "equalizer=f=175:t=q:w=1.2:g=1.8",
  "equalizer=f=3200:t=q:w=1.5:g=-1.4",
  "equalizer=f=7500:t=q:w=1.0:g=0.8",
  "aecho=0.8:0.88:18|31:0.05|0.025",
  "acompressor=threshold=-18dB:ratio=1.9:attack=15:release=160:makeup=1.0",
].join(",");
// Synthesis requests run this many at a time. Fish pay-as-you-go / free accounts allow
// 5 concurrent requests, so overlapping 5 turns maximizes throughput without 429 churn
// while assembly stays in script order.
const SYNTH_CONCURRENCY = Math.max(1, Math.min(10, Number(process.env.TWK_SYNTH_CONCURRENCY || 5)));
// The active Fish model can drop to the free tier mid-run if the plan rejects a paid one.
let activeFishModel = args["fish-model"];
let fishFallbackLogged = false;

const SUPPORTED_PROVIDERS = new Set(["fish", "deepgram"]);

function resolveProviderPlan(requestedProvider, env = process.env) {
  const provider = String(requestedProvider || "fish").trim().toLowerCase();
  if (!SUPPORTED_PROVIDERS.has(provider)) {
    throw new Error(`Unsupported podcast TTS provider "${requestedProvider}". Use "fish" (default, with Deepgram backup) or "deepgram".`);
  }
  const direct = env.PODCAST_EXECUTION === "github";
  const hasFishKey = Boolean(env.FISH_AUDIO_API_KEY?.trim());
  const hasDeepgramKey = Boolean(env.DEEPGRAM_API_KEY?.trim());
  const hasRelay = Boolean(env.TWK_AUTOMATION_URL?.trim() && env.AUTOMATION_INGEST_SECRET?.trim());

  if (direct) {
    if (provider === "deepgram") {
      if (!hasDeepgramKey) {
        throw new Error("GitHub-first mode requires direct DEEPGRAM_API_KEY; Vercel relay disabled");
      }
      return { primary: "deepgram", deepgramBackup: false, reason: null };
    }
    if (!hasFishKey && !hasDeepgramKey) {
      throw new Error("GitHub-first mode requires direct FISH_AUDIO_API_KEY or DEEPGRAM_API_KEY; Vercel relay disabled");
    }
    if (!hasFishKey && hasDeepgramKey) {
      return {
        primary: "deepgram",
        deepgramBackup: false,
        reason: "FISH_AUDIO_API_KEY not set; using Deepgram Aura-2 backup.",
      };
    }
    return { primary: "fish", deepgramBackup: hasDeepgramKey, reason: null };
  }

  if (provider === "deepgram") {
    return { primary: "deepgram", deepgramBackup: false, reason: null };
  }
  return {
    primary: "fish",
    deepgramBackup: hasDeepgramKey || hasRelay,
    reason: null,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryAfterMs(header) {
  if (!header) return null;
  const trimmed = String(header).trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

/** Retries transient failures (network errors, timeouts, 429 and 5xx) with backoff. 4xx fails fast. */
async function withRetry(fn, { attempts = 3, baseMs = 2000, label = "request", retryIf = null, shouldRetry = null, sleepFn = sleep } = {}) {
  const checkRetry = retryIf || shouldRetry;
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      const retryable = !error.auditFailure && !error.guard && !error.sourceBlocked && ((!error.status || error.status === 429 || error.status >= 500) || (checkRetry && checkRetry(error)));
      if (!retryable || attempt === attempts) throw error;
      let wait = baseMs * 2 ** (attempt - 1);
      if (typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
        wait = Math.min(120_000, error.retryAfterMs + 2_000);
      } else if (error.status === 429 || /rate limit|cooling down/i.test(String(error.message))) {
        wait = Math.min(95_000, Math.max(wait, 35_000 * attempt));
      }
      log(`${label} failed (${String(error.message).slice(0, 200)}); retrying in ${(wait / 1000).toFixed(0)}s (${attempt}/${attempts - 1})`);
      await sleepFn(wait);
    }
  }
  throw last;
}

/** Maps items through worker with at most `limit` in flight, preserving input order in the results. */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  let stopped = false;
  async function run() {
    while (!stopped && next < items.length) {
      const index = next++;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }
  const lanes = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) lanes.push(run());
  // Let in-flight work finish before callers clean up scratch files or save a
  // checkpoint. Otherwise one rejected lane races still-running decoders.
  const settled = await Promise.allSettled(lanes);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return results;
}

// Who Knows audio kit (owner rule, 19 November 2026): every episode opens on the show's tune, plays a
// short sting before the mid-roll subscribe ask, and closes on the outro. The clips are the instrumental
// opening of the "How did they get away with this" series song, cut by Reel Studio
// projects/podcast/who-knows/kit/make-kit.sh. The first host line comes in at INTRO_LEAD_S, over the
// intro as it ducks and fades. The subscribe turns (segment: "subscribe") are written by the site
// (lib/podcast-writing.ts subscribeBreakTurns), so a script without them is refused.
const SHOW_NAME = "Who Knows";
const KIT_DIR = path.join(here, "kit");
const INTRO_LEAD_S = 6;
const MIDROLL_BEFORE_S = 0.35;
const MIDROLL_AFTER_S = 0.25;
const OUTRO_GAP_S = 0.5;

const PINNED_FISH_VOICES = Object.freeze({
  A: "b545c585f631496c914815291da4e893",
  B: "b9566ee13b074cc9afe09caf9fd47ec7",
});

function resolvePinnedFishVoice(speakerKey, envOverride) {
  const pinned = PINNED_FISH_VOICES[speakerKey];
  if (process.env.FISH_ALLOW_VOICE_OVERRIDE === "1" && envOverride?.trim()) {
    return envOverride.trim();
  }
  return pinned;
}

const DEFAULT_VOICES = {
  A: {
    name: "Jade Chen",
    role: "Lead Tech Editor",
    deepgramVoice: process.env.DEEPGRAM_VOICE_A || "aura-2-thalia-en",
    deepgramSpeed: Number(process.env.DEEPGRAM_SPEED_A || 1.03),
    fishId: resolvePinnedFishVoice("A", process.env.FISH_VOICE_A),
    fishSpeed: Number(process.env.FISH_SPEED_A || 1.02),
  },
  B: {
    name: "Alok Nair",
    role: "Systems & Infrastructure Analyst",
    deepgramVoice: process.env.DEEPGRAM_VOICE_B || "aura-2-hermes-en",
    deepgramSpeed: Number(process.env.DEEPGRAM_SPEED_B || 1.06),
    fishId: resolvePinnedFishVoice("B", process.env.FISH_VOICE_B),
    fishSpeed: Number(process.env.FISH_SPEED_B || 1.01),
  },
};

function log(...parts) {
  console.log(`[twk-podcast]`, ...parts);
}

async function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH?.trim()) {
    return process.env.FFMPEG_PATH.trim();
  }
  try {
    const mod = await import("ffmpeg-static");
    if (mod?.default && existsSync(mod.default)) return mod.default;
  } catch {
    // On GitHub Actions ubuntu-latest, podcast.yml skips npm ci (no node_modules) and uses system ffmpeg.
  }
  const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (probe.status === 0) return "ffmpeg";
  throw new Error("ffmpeg binary not found (install ffmpeg-static or system ffmpeg)");
}

function runFfmpeg(ffmpegPath, ffmpegArgs, { inputBuffer = null, captureStdout = false, timeoutMs = 300_000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ffmpegArgs, {
      stdio: [inputBuffer ? "pipe" : "ignore", captureStdout ? "pipe" : "ignore", "pipe"],
    });
    const stdoutChunks = [];
    let stderr = "";
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { proc.kill("SIGKILL"); } catch {}
          reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : null;
    if (captureStdout) {
      proc.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    }
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
    proc.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) resolve(captureStdout ? Buffer.concat(stdoutChunks) : undefined);
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });
    if (inputBuffer) {
      proc.stdin.on("error", () => {});
      proc.stdin.end(inputBuffer);
    }
  });
}

/** Decode any audio buffer (e.g., Deepgram/Fish MP3) to mono 44.1kHz Float32Array via ffmpeg pipes (zero temp files). */
async function decodeAudioToFloat32(ffmpegPath, _tmpDir, _index, audioBuffer, ext = "mp3", { tempo = 1 } = {}) {
  const clampedTempo = Number.isFinite(tempo) ? Math.max(0.9, Math.min(1.15, tempo)) : 1;
  const filterArgs = Math.abs(clampedTempo - 1) > 0.005 ? ["-af", `atempo=${clampedTempo.toFixed(3)}`] : [];
  const raw = await runFfmpeg(
    ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      ext,
      "-i",
      "pipe:0",
      ...filterArgs,
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE),
      "-f",
      "f32le",
      "pipe:1",
    ],
    { inputBuffer: audioBuffer, captureStdout: true, timeoutMs: 60_000 },
  );
  const aligned = raw.byteOffset % 4 === 0 ? raw : Buffer.from(raw);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

/** Decode a stereo kit clip (intro/midroll/outro) to 44.1kHz stereo Float32Arrays without collapsing its stereo image. */
async function decodeStereoToFloat32(ffmpegPath, audioBuffer, ext = "mp3") {
  const raw = await runFfmpeg(
    ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      ext,
      "-i",
      "pipe:0",
      "-ac",
      "2",
      "-ar",
      String(SAMPLE_RATE),
      "-f",
      "f32le",
      "pipe:1",
    ],
    { inputBuffer: audioBuffer, captureStdout: true, timeoutMs: 60_000 },
  );
  const aligned = raw.byteOffset % 4 === 0 ? raw : Buffer.from(raw);
  const interleaved = new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
  const frames = Math.floor(interleaved.length / 2);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = interleaved[i * 2];
    right[i] = interleaved[i * 2 + 1];
  }
  return { left, right, length: frames };
}

function interleaveStereo(left, right) {
  const frames = Math.min(left.length, right.length);
  const interleaved = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    interleaved[i * 2] = left[i];
    interleaved[i * 2 + 1] = right[i];
  }
  return Buffer.from(interleaved.buffer, interleaved.byteOffset, interleaved.byteLength);
}

/** Apply studio broadcast vocal mastering (HPF, warmth EQ, de-harsh dip, air shelf, gentle glue compression) to dialogue stems only. */
async function masterDialogueStereo(ffmpegPath, left, right) {
  const input = interleaveStereo(left, right);
  const raw = await runFfmpeg(
    ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "f32le",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      "2",
      "-i",
      "pipe:0",
      "-af",
      VOCAL_MASTER_CHAIN,
      "-ac",
      "2",
      "-ar",
      String(SAMPLE_RATE),
      "-f",
      "f32le",
      "pipe:1",
    ],
    { inputBuffer: input, captureStdout: true },
  );
  const aligned = raw.byteOffset % 4 === 0 ? raw : Buffer.from(raw);
  const interleaved = new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
  const frames = Math.min(left.length, Math.floor(interleaved.length / 2));
  const outL = new Float32Array(left.length);
  const outR = new Float32Array(right.length);
  for (let i = 0; i < frames; i++) {
    outL[i] = interleaved[i * 2];
    outR[i] = interleaved[i * 2 + 1];
  }
  return { left: outL, right: outR };
}

/** Equal-power stereo pan law normalised so pan=0 gives (1, 1). pan in [-1, 1]. */
function panGains(pan = 0) {
  const clamped = Math.max(-1, Math.min(1, Number(pan) || 0));
  const angle = ((clamped + 1) * Math.PI) / 4;
  return {
    left: Math.cos(angle) * Math.SQRT2,
    right: Math.sin(angle) * Math.SQRT2,
  };
}

function applyEdgeFades(samples, fadeMs = 14) {
  const out = new Float32Array(samples);
  const fadeSamples = Math.min(Math.floor(out.length / 2), Math.round((fadeMs / 1000) * SAMPLE_RATE));
  for (let i = 0; i < fadeSamples; i++) {
    const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeSamples);
    out[i] *= g;
    out[out.length - 1 - i] *= g;
  }
  return out;
}

function trimSilence(samples, threshold = 0.0025) {
  if (!samples.length) return samples;
  let start = 0;
  let end = samples.length - 1;
  while (start < end && Math.abs(samples[start]) < threshold) start++;
  while (end > start && Math.abs(samples[end]) < threshold) end--;
  // Keep 70ms of natural breath tail and apply smooth 14ms cosine fades so quiet consonants never clip.
  const pad = Math.round(SAMPLE_RATE * 0.070);
  const sliced = samples.subarray(Math.max(0, start - pad), Math.min(samples.length, end + pad + 1));
  return applyEdgeFades(sliced, 14);
}

/**
 * Generates an ultra-subtle warm pink-filtered studio room tone (~ -60 dBFS) so gaps
 * between hosts never drop to dead digital silence. Deterministic for cache/replay parity.
 */
function generateRoomTone(numSamples, { seed = 4201, level = 0.00085 } = {}) {
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 0xffffffff) * 2 - 1;
  };
  let lpL = 0;
  let lpR = 0;
  let lp2L = 0;
  let lp2R = 0;
  const fade = Math.min(Math.floor(numSamples / 4), Math.round(0.35 * SAMPLE_RATE));
  for (let i = 0; i < numSamples; i++) {
    // Shared room body + tiny stereo decorrelation, double low-passed to warm studio air (<1.2kHz).
    const common = rand();
    lpL = lpL * 0.90 + (common * 0.8 + rand() * 0.2) * 0.10;
    lpR = lpR * 0.90 + (common * 0.8 + rand() * 0.2) * 0.10;
    lp2L = lp2L * 0.82 + lpL * 0.18;
    lp2R = lp2R * 0.82 + lpR * 0.18;
    let env = 1;
    if (fade > 0 && i < fade) env = i / fade;
    else if (fade > 0 && i > numSamples - fade) env = (numSamples - i) / fade;
    left[i] = lp2L * level * env;
    right[i] = lp2R * level * env;
  }
  return { left, right };
}

const QUICK_REACTION_RE = /^(?:(?:\[(?:chuckles|laughs|laughing|sighs|amused|surprised)\]\s*)+|(?:wait|hold on|hang on|right|oh|ha|haha|exactly|no way|seriously|really|yeah|true|fair|ouch|wow)\b)/i;

/**
 * Computes natural conversational turn spacing in milliseconds.
 * Supports negative values (-180..0 ms) for subtle studio-style overlaps on quick reactions.
 */
function computeTurnGapMs(prevTurn, turn, turnIndex) {
  if (Number.isFinite(turn?.pauseBeforeMs)) {
    return Math.max(-180, Math.min(1500, Math.round(turn.pauseBeforeMs)));
  }
  const cleanText = stripDeliveryTags(turn?.text || "");
  const wordCount = cleanText ? cleanText.split(/\s+/).length : 0;
  const isDifferentSpeaker = prevTurn && prevTurn.speaker !== turn?.speaker;
  if (
    isDifferentSpeaker
    && prevTurn.segment !== "subscribe"
    && turn?.segment !== "subscribe"
    && wordCount > 0
    && wordCount <= 6
    && QUICK_REACTION_RE.test(String(turn?.text || "").trim())
  ) {
    return -85;
  }
  const prevClean = stripDeliveryTags(prevTurn?.text || "");
  if (prevClean.endsWith("?")) {
    return 100 + ((turnIndex * 17) % 25);
  }
  if (prevClean.length > 220) {
    return 175 + ((turnIndex * 23) % 35);
  }
  return 125 + ((turnIndex * 29) % 45);
}

/** Synthesises a subtle, realistic two-flick paper/note-flip sound effect. */
function makeNoteFlipSfx() {
  const durationS = 0.34;
  const len = Math.round(SAMPLE_RATE * durationS);
  const out = new Float32Array(len);
  let hpPrev = 0;
  let lpPrev = 0;
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < len; i++) {
    const t = i / SAMPLE_RATE;
    // Two soft paper-rustle envelopes: initial lift (~0.02-0.12s) and page settle (~0.17-0.30s)
    const env1 = t >= 0.01 && t <= 0.13 ? Math.sin(((t - 0.01) / 0.12) * Math.PI) * 0.7 : 0;
    const env2 = t >= 0.16 && t <= 0.32 ? Math.sin(((t - 0.16) / 0.16) * Math.PI) : 0;
    const white = rand();
    // Band-pass shape (~1.2kHz-4.5kHz) for crisp paper texture without harsh hiss
    lpPrev = lpPrev * 0.78 + white * 0.22;
    const hp = lpPrev - hpPrev * 0.88;
    hpPrev = lpPrev;
    out[i] = hp * (env1 + env2) * 0.09;
  }
  return out;
}

function encodeWav(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const buffer = Buffer.alloc(44 + total * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + total * 2, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(total * 2, 40);
  let offset = 44;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      const s = Math.max(-1, Math.min(1, part[i]));
      buffer.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), offset);
      offset += 2;
    }
  }
  return buffer;
}

/** Strip Fish Audio [bracket] delivery tags and S3 Pro paired scoped tags (<emphasis>, <soft>, etc.) for Deepgram TTS and written transcripts. */
function stripDeliveryTags(text) {
  return String(text || "")
    .replace(/\[[^\]]{1,48}\]\s*/g, "")
    .replace(/<\/?(?:emphasis|soft|slow|fast|whisper|forceful|stress)>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

const REDUNDANT_RESUME_RE = /^(?:(?:\[[^\]]{1,32}\]\s*)*)(?:(?:and|right|alright|all right|okay|ok|so|now|anyway)[.,!?\s]+)*(?:(?:let['’]?s\s+get\s+)?(?:right\s+)?back\s+to\s+it[.!?,:\s—-]*|(?:welcome\s+back|we['’]?re\s+back)[.!?,:\s—-]*|back[.!?—-]+\s*)/i;

/**
 * Removes a duplicated "Right. Back to it." / "Back." / "We're back." opening on the turn
 * immediately following the mid-roll subscribe break.
 */
function stripRedundantResumePrefix(turns) {
  if (!Array.isArray(turns)) return turns;
  const cleaned = [];
  let pendingChapter = null;

  for (let i = 0; i < turns.length; i++) {
    const turn = { ...turns[i] };
    const afterSubscribe = i > 0 && turns[i - 1]?.segment === "subscribe" && turn.segment !== "subscribe";

    if (pendingChapter && !turn.chapter) {
      turn.chapter = pendingChapter;
      pendingChapter = null;
    }

    if (afterSubscribe && typeof turn.text === "string" && REDUNDANT_RESUME_RE.test(turn.text)) {
      const nextText = turn.text.replace(REDUNDANT_RESUME_RE, "").trim();
      const nextTts = typeof turn.ttsText === "string"
        ? turn.ttsText.replace(REDUNDANT_RESUME_RE, "").trim()
        : undefined;

      if (!nextText) {
        if (turn.chapter) pendingChapter = turn.chapter;
        continue;
      }
      turn.text = nextText.charAt(0).toUpperCase() + nextText.slice(1);
      if (nextTts) {
        turn.ttsText = nextTts.charAt(0).toUpperCase() + nextTts.slice(1);
      } else {
        delete turn.ttsText;
      }
    }

    cleaned.push(turn);
  }
  return cleaned;
}

function splitDeepgramChunks(text, maxChars = 1800) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks = [];
  let current = "";
  const pushCurrent = () => {
    if (current) {
      chunks.push(current);
      current = "";
    }
  };
  const appendPart = (part) => {
    if (!part) return;
    if (part.length > maxChars) {
      pushCurrent();
      for (let i = 0; i < part.length; i += maxChars) {
        chunks.push(part.slice(i, i + maxChars));
      }
      return;
    }
    const candidate = current ? `${current} ${part}` : part;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      pushCurrent();
      current = part;
    }
  };

  for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
    if (sentence.length <= maxChars) {
      appendPart(sentence);
    } else {
      for (const word of sentence.split(/\s+/)) {
        appendPart(word);
      }
    }
  }
  pushCurrent();
  return chunks;
}

async function synthDeepgram(text, voiceModel = "aura-2-thalia-en") {
  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (apiKey) {
    const url = `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(voiceModel)}&encoding=mp3`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Deepgram TTS ${res.status}: ${body.slice(0, 200)}`);
      err.status = res.status;
      err.retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      throw err;
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length < 256) throw new Error(`Deepgram TTS returned empty or truncated audio (${audio.length} bytes)`);
    return { audio, model: voiceModel };
  }

  // Relay through Vercel (TWK) where DEEPGRAM_API_KEY is stored.
  const baseUrl = (process.env.TWK_AUTOMATION_URL || "").replace(/\/$/, "");
  const secret = process.env.AUTOMATION_INGEST_SECRET || "";
  if (!baseUrl || !secret) {
    throw new Error("Neither DEEPGRAM_API_KEY nor TWK_AUTOMATION_URL/AUTOMATION_INGEST_SECRET is set");
  }
  const res = await fetch(`${baseUrl}/api/automation/podcast`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "tts",
      provider: "deepgram",
      text,
      model: voiceModel,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`TWK TTS proxy ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    throw err;
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length < 256) throw new Error(`TWK Deepgram TTS proxy returned empty or truncated audio (${audio.length} bytes)`);
  return { audio, model: voiceModel };
}

function synthDeepgramWithRetry(text, voiceModel) {
  return withRetry(() => synthDeepgram(text, voiceModel), { attempts: 4, baseMs: 2000, label: "Deepgram TTS" });
}

async function synthFish(text, referenceId, speed = 1.02) {
  const requestedModel = activeFishModel;
  assertFishModelAllowed(requestedModel, { allowPaid: paidFishAllowed() });
  if (typeof referenceId !== "string" || !/^[a-f0-9]{16,64}$/i.test(referenceId.trim())) {
    throw new Error(`Invalid pinned Fish reference_id "${String(referenceId)}" — refusing to fall back to default voice.`);
  }
  const pinnedRefId = referenceId.trim();
  const apiKey = process.env.FISH_AUDIO_API_KEY?.trim();
  if (apiKey) {
    const res = await fetch("https://api.fish.audio/v1/tts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        model: requestedModel,
      },
      body: JSON.stringify({
        text,
        reference_id: pinnedRefId,
        format: "mp3",
        sample_rate: SAMPLE_RATE,
        mp3_bitrate: 128,
        normalize: true,
        language: "en",
        prosody: {
          speed,
          volume: 0,
          normalize_loudness: true,
        },
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Fish Audio ${res.status}: ${body.slice(0, 200)}`);
      err.status = res.status;
      err.retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      err.fallbackable = res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429;
      throw err;
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length < 256) throw new Error(`Fish Audio returned empty or truncated audio (${audio.length} bytes)`);
    return { audio, model: requestedModel };
  }

  // Relay through Vercel (TWK) where FISH_AUDIO_API_KEY is stored.
  const baseUrl = (process.env.TWK_AUTOMATION_URL || "").replace(/\/$/, "");
  const secret = process.env.AUTOMATION_INGEST_SECRET || "";
  if (!baseUrl || !secret) {
    const err = new Error("Neither FISH_AUDIO_API_KEY nor TWK_AUTOMATION_URL/AUTOMATION_INGEST_SECRET is set");
    err.fallbackable = true;
    throw err;
  }
  const res = await fetch(`${baseUrl}/api/automation/podcast`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "tts",
      provider: "fish",
      text,
      referenceId,
      model: requestedModel,
      temperature: 0.68,
      topP: 0.78,
      speed,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`TWK TTS proxy ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    err.fallbackable = [401, 402, 403, 429, 503].includes(res.status);
    throw err;
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length < 256) throw new Error(`TWK Fish TTS proxy returned empty or truncated audio (${audio.length} bytes)`);
  return { audio, model: requestedModel };
}

/**
 * Calls Fish Audio S3 Pro multi-speaker dialogue synthesis with word-level timestamps.
 * Returns { audio, segments, audioDuration, model } or throws an error with `unsupportedDialogue: true`
 * if the endpoint rejects multi-speaker arrays so the caller cleanly falls back to per-turn TTS.
 */
async function synthFishDialogueStream(payload) {
  const requestedModel = activeFishModel;
  assertFishModelAllowed(requestedModel, { allowPaid: paidFishAllowed() });
  const apiKey = process.env.FISH_AUDIO_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error("Direct FISH_AUDIO_API_KEY required for multi-speaker dialogue stream");
    err.unsupportedDialogue = true;
    throw err;
  }
  const res = await fetch("https://api.fish.audio/v1/tts/stream/with-timestamp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      model: requestedModel,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(150_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`Fish Audio dialogue ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    if (res.status === 400 || res.status === 404 || res.status === 422) {
      err.unsupportedDialogue = true;
    }
    throw err;
  }
  const sseText = await res.text();
  const parsed = parseTimestampedSseStream(sseText);
  if (!parsed.audio.length || !parsed.segments.length) {
    const err = new Error("Fish Audio dialogue stream returned empty audio or alignment");
    err.alignmentMiss = true;
    throw err;
  }
  return { ...parsed, model: requestedModel };
}

async function synthFishWithRetry(...input) {
  const initiallyRequestedModel = activeFishModel;
  try {
    return await withRetry(() => synthFish(...input), { attempts: 4, baseMs: 2000, label: "Fish TTS" });
  } catch (error) {
    // The plan can't use a paid model (402/401/403): drop to the free tier for the rest of the run.
    const authFailure = error.status === 401 || error.status === 402 || error.status === 403;
    if (authFailure && !isFreeFishModel(initiallyRequestedModel) && freeFishFallbackAvailable()) {
      if (!fishFallbackLogged) {
        log(`Fish model ${activeFishModel} unavailable (${error.status}); falling back to ${FREE_FISH_MODEL} for this run.`);
        fishFallbackLogged = true;
      }
      activeFishModel = FREE_FISH_MODEL;
      return withRetry(() => synthFish(...input), { attempts: 4, baseMs: 2000, label: "Fish TTS (free)" });
    }
    throw error;
  }
}

/**
 * Runs primary Fish synthesis and transparently switches a run to Deepgram backup
 * if Fish fails after retries (e.g. outage, quota/auth error, or fair-use throttle).
 */
async function synthesizeWithBackup({ state, renderFish, renderDeepgram, warn = log }) {
  if (state.primary === "deepgram" || state.switchedToDeepgram) {
    state.usedProviders.add("deepgram");
    return renderDeepgram();
  }
  try {
    const result = await renderFish();
    state.usedProviders.add("fish");
    return result;
  } catch (error) {
    if (!state.deepgramBackup) throw error;
    if (!state.switchedToDeepgram) {
      state.switchedToDeepgram = true;
      warn(`Fish TTS failed (${String(error?.message || error).slice(0, 200)}); switching to Deepgram Aura-2 backup for remaining turns.`);
    }
    state.usedProviders.add("deepgram");
    return renderDeepgram();
  }
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function rebuildRssFeed(episodesRoot) {
  const entries = await readdir(episodesRoot, { withFileTypes: true });
  const manifests = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(episodesRoot, entry.name, "manifest.json");
    try {
      const raw = await readFile(manifestPath, "utf8");
      manifests.push(JSON.parse(raw));
    } catch {
      // Skip episodes without a built manifest yet.
    }
  }
  manifests.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

  const itemsXml = manifests
    .map((m) => {
      const link = m.webUrl || `https://techwhoknows.com/podcasts/${m.slug}`;
      const audioUrl = m.audioUrl || `https://techwhoknows.com/podcasts/${m.slug}/episode.mp3`;
      return `    <item>
      <title>${escapeXml(m.title)}</title>
      <description>${escapeXml(m.description)}</description>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="false">twk-podcast-${escapeXml(m.slug)}</guid>
      <pubDate>${new Date(m.publishedAt).toUTCString()}</pubDate>
      <enclosure url="${escapeXml(audioUrl)}" length="${m.bytes || 0}" type="audio/mpeg" />
      <itunes:duration>${Math.round(m.durationSeconds || 0)}</itunes:duration>
      <itunes:episode>${m.episodeNumber || 1}</itunes:episode>
      <itunes:explicit>false</itunes:explicit>
    </item>`;
    })
    .join("\n");

  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${SHOW_NAME}</title>
    <link>https://techwhoknows.com/podcasts</link>
    <description>Get the latest tech news, understand why it matters, and learn how to apply it in your work. Who Knows? is the podcast from TechWhoKnows (techwhoknows.com), hosted by Jade Chen and Alok Nair, covering AI infrastructure, cybersecurity, startups, hardware and Asia-Pacific technology. Join 50,000+ readers at techwhoknows.com/weekly-brief. Disclosure: Who Knows? is AI-hosted and produced by TechWhoKnows.</description>
    <language>en-sg</language>
    <itunes:author>TechWhoKnows (TWK)</itunes:author>
    <itunes:owner>
      <itunes:name>TechWhoKnows</itunes:name>
      <itunes:email>jin@techwhoknows.com</itunes:email>
    </itunes:owner>
    <itunes:category text="Technology" />
    <itunes:explicit>false</itunes:explicit>
    <itunes:image href="https://techwhoknows.com/images/podcast-cover.png" />
    <atom:link href="https://techwhoknows.com/podcasts/feed.xml" rel="self" type="application/rss+xml" />
${itemsXml}
  </channel>
</rss>
`;
  await writeFile(path.join(episodesRoot, "feed.xml"), rss, "utf8");
  log(`Updated RSS feed (${manifests.length} episode(s)) -> ${path.relative(repoRoot, path.join(episodesRoot, "feed.xml"))}`);
}

async function fetchDraftOnce(baseUrl, secret, slugPath, body) {
  const headers = { Authorization: `Bearer ${secret}` };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}/api/automation/podcast${slugPath}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(310_000),
  });
  const result = await res.json().catch(() => null);
  if (!res.ok || !result) {
    const err = new Error(result?.error || `Podcast writer returned ${res.status}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    throw err;
  }
  return result;
}

function fetchDraft(baseUrl, secret, slugPath, body, { attempts = 3, retryWriterErrors = false } = {}) {
  return withRetry(() => fetchDraftOnce(baseUrl, secret, slugPath, body), {
    attempts,
    baseMs: 4000,
    label: body?.action === "write-chapter" ? "write-chapter" : "podcast writer",
    // A chapter that fails the word-count/JSON validation is a transient model miss, not a dead run:
    // the next drafting attempt usually lands inside the range.
    retryIf: retryWriterErrors
      ? (error) => /did not return a valid|invalid or incomplete/i.test(String(error.message))
      : null,
  });
}

function normalizeEditorialSentence(sentence) {
  return String(sentence || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripEchoedPrefixTurns(completedTurns, candidateTurns) {
  const seen = new Set();
  for (const turn of completedTurns || []) {
    if (!turn || turn.segment === "subscribe") continue;
    for (const sentence of String(turn.text || "").split(/[.!?]+/)) {
      const key = normalizeEditorialSentence(sentence);
      const words = key ? key.split(" ") : [];
      if (words.length >= 12 && new Set(words).size >= 6) seen.add(key);
    }
  }
  if (!seen.size || !Array.isArray(candidateTurns) || !candidateTurns.length) return candidateTurns;

  let dropCount = 0;
  for (const turn of candidateTurns) {
    if (!turn || turn.segment === "subscribe") break;
    const isEcho = String(turn.text || "")
      .split(/[.!?]+/)
      .some((sentence) => {
        const key = normalizeEditorialSentence(sentence);
        const words = key ? key.split(" ") : [];
        return words.length >= 12 && new Set(words).size >= 6 && seen.has(key);
      });
    if (!isEcho) break;
    dropCount++;
  }
  if (dropCount > 0 && candidateTurns.length - dropCount >= 4) {
    return candidateTurns.slice(dropCount);
  }
  return candidateTurns;
}

export async function draftSceneWithRetry({
  episode,
  completedTurns,
  chapterRequest,
  label,
  draftFn,
  attempts = 6,
}) {
  const failures = [];
  const modelFailures = new Map();
  const excludedModels = new Set(Array.isArray(chapterRequest?.excludeModels) ? chapterRequest.excludeModels : []);
  return withRetry(
    async () => {
      const request = {
        ...chapterRequest,
        ...(failures.length ? { retryFeedback: failures.join("; ") } : {}),
        ...(excludedModels.size ? { excludeModels: [...excludedModels] } : {}),
      };
      let lastModel = null;
      try {
        const candidate = await draftFn(request);
        lastModel = candidate?.model || null;
        const dedupedTurns = stripEchoedPrefixTurns(completedTurns, candidate.turns);
        const combined = trimExcessVerbalTics([...completedTurns, ...dedupedTurns], 3);
        const polishedCandidate = { ...candidate, turns: combined.slice(completedTurns.length) };
        assertScriptQuality({ ...episode, turns: combined });
        return polishedCandidate;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (lastModel && /Podcast editorial review required/i.test(msg)) {
          const count = (modelFailures.get(lastModel) || 0) + 1;
          modelFailures.set(lastModel, count);
          if (count >= 2) excludedModels.add(lastModel);
        }
        if (!failures.includes(msg)) {
          failures.push(msg);
          if (failures.length > 2) failures.shift();
        }
        throw error;
      }
    },
    {
      label,
      attempts,
      shouldRetry: (error) =>
        /Invalid dialogue scene|Podcast editorial review required|Invalid model JSON|TimeoutError|aborted due to timeout/i.test(
          String(error.message),
        ),
    },
  );
}

async function resolveEpisodePlan({
  baseUrl,
  secret,
  direct,
  minutes,
  story = "",
  writer = "",
  sources = [],
  fresh = false,
  maxCandidates = 5,
  fetchDraftFn = fetchDraft,
  planFn = directPlan,
  readCacheFn = (ns, key) => readCache(CACHE_DIR, ns, key),
  writeCacheFn = (ns, key, val) => writeCache(CACHE_DIR, ns, key, val),
  logFn = log,
}) {
  const excludedSlugs = [];
  const attempts = story ? 1 : maxCandidates;
  for (let i = 0; i < attempts; i++) {
    const params = new URLSearchParams({ format: direct ? "source-export" : "plan", minutes: String(minutes) });
    if (story) params.set("story", story);
    if (writer) params.set("writer", writer);
    for (const source of sources) params.append("source", source);
    for (const ex of excludedSlugs) params.append("exclude", ex);
    const exported = await fetchDraftFn(baseUrl, secret, `?${params}`, undefined, { attempts: 4 });
    if (!exported.pending || !direct) {
      return { data: exported, params };
    }
    const planKey = cacheKey({
      schema: EDITORIAL_VERSION,
      planSchema: PLAN_SCHEMA,
      minutes: Number(minutes),
      writer: writer || null,
      slug: exported.snapshot.slug,
      episodeNumber: exported.snapshot.episodeNumber,
      hosts: exported.snapshot.hosts,
      sources: exported.snapshot.sources,
      subscribeTurns: exported.snapshot.subscribeTurns,
    });
    const cachedPlan = fresh
      ? null
      : await readCacheFn("plans", planKey)
          .then((raw) => (raw ? JSON.parse(raw.toString("utf8")) : null))
          .catch(() => null);
    if (cachedPlan?.plan?.chapters?.length >= 2 && cachedPlan?.plan?.sources?.length) {
      logFn(`Reused cached outline (${cachedPlan.model}).`);
      return { data: cachedPlan, params };
    }
    try {
      const data = await withRetry(() => planFn(exported.snapshot, Number(minutes)), {
        label: "Episode outline",
        attempts: 3,
        baseMs: 2000,
        shouldRetry: (err) => /Invalid evidence outline|Invalid model JSON|TimeoutError|aborted due to timeout/i.test(String(err?.message || err)),
      });
      await writeCacheFn("plans", planKey, JSON.stringify(data)).catch((error) => {
        logFn(`Plan cache write skipped: ${error.code || error.message}`);
      });
      return { data, params };
    } catch (error) {
      const isSourceBlocked = Boolean(error?.sourceBlocked) || /Original source verification blocked/i.test(String(error?.message || ""));
      const candidateSlug = exported.snapshot?.storySlug || String(exported.snapshot?.slug || "").replace(/^ep-/, "");
      if (!story && isSourceBlocked && candidateSlug && !excludedSlugs.includes(candidateSlug) && i + 1 < attempts) {
        excludedSlugs.push(candidateSlug);
        logFn(`Skipping ${candidateSlug} (${error.message}); trying next eligible story (${i + 1}/${attempts - 1})...`);
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Original source verification blocked for all candidate stories (${excludedSlugs.join(", ")})`);
}

async function writeEpisode(episodesRoot) {
  const baseUrl = (process.env.TWK_AUTOMATION_URL || "").replace(/\/$/, "");
  const secret = process.env.AUTOMATION_INGEST_SECRET || "";
  if (!baseUrl || !secret) {
    throw new Error("--auto requires TWK_AUTOMATION_URL and AUTOMATION_INGEST_SECRET");
  }
  const direct = process.env.PODCAST_EXECUTION === "github";
  if (direct) {
    resolveProviderPlan(args.provider);
  }
  const { data, params } = await resolveEpisodePlan({
    baseUrl,
    secret,
    direct,
    minutes: args.minutes,
    story: args.story || "",
    writer: args.writer || "",
    sources: args.source ?? [],
    fresh: Boolean(args.fresh),
  });
  if (!data.pending) {
    log(`No episode queued (${data.reason || "none"}).`);
    return null;
  }
  if (!data.plan) throw new Error("The TWK deployment does not support chapter drafting yet.");

  const episode = data.plan;
  const outDir = args.out ? path.resolve(args.out) : path.join(episodesRoot, episode.slug);
  await mkdir(outDir, { recursive: true });
  const checkpoint = path.join(outDir, "draft-progress.json");
  // Always fetch the current plan first. A new source, outline, duration, writer,
  // or episode metadata invalidates reuse instead of resurrecting a stale draft.
  const requestKey = `scenes:${params}`;
  const draftKey = cacheKey({ schema: EDITORIAL_VERSION, planSchema: PLAN_SCHEMA, requestKey, plan: { ...episode, sources: episode.sources.map(s => ({ ...s, upstream: s.upstream?.map(({ retrievedAt, ...e }) => e) })) } });
  const localDraft = await readFile(checkpoint, "utf8").then(JSON.parse).catch(() => null);
  const previousDraft = await readCache(CACHE_DIR, "drafts", draftKey)
    .then((raw) => raw ? JSON.parse(raw.toString("utf8")) : null).catch(() => null);
  const reusableDraft = previousDraft || (localDraft?.draftKey === draftKey ? localDraft : null);
  const progress = reusableDraft?.requestKey === requestKey && Array.isArray(reusableDraft.completed)
    && reusableDraft.completed.length <= episode.chapters.length * 2
    && reusableDraft.completed.every((chapter) => Array.isArray(chapter.turns) && chapter.turns.length > 0)
    ? reusableDraft
    : { draftKey, requestKey, outlineModel: data.model, completed: [] };
  log(`Target: ${episode.targetMinutes} minutes across ${episode.chapters.length} chapters. Outline: ${progress.outlineModel}. Reused ${progress.completed.length} scenes.`);

  for (let scene = progress.completed.length; scene < episode.chapters.length * 2; scene++) {
    const index = Math.floor(scene / 2);
    const part = scene % 2;
    const previous = continuityContext(progress.completed.flatMap(chapter => chapter.turns ?? []));
    if (previous.length > 160000) throw new Error("Episode continuity context too large; shorten the outline, do not discard earlier dialogue");
    const chapterRequest = {
      action: "write-chapter",
      plan: episode,
      index,
      part,
      previous,
      writer: args.writer,
    };
    const chapter = await draftSceneWithRetry({
      episode,
      completedTurns: progress.completed.flatMap((c) => c.turns),
      chapterRequest,
      label: `Chapter ${index + 1} scene ${part + 1}`,
      draftFn: (req) =>
        direct
          ? directChapter(req)
          : fetchDraft(baseUrl, secret, "", req, { attempts: 2, retryWriterErrors: true }),
    });
    progress.completed.push(chapter);
    const pendingCheckpoint = `${checkpoint}.tmp`;
    await writeFile(pendingCheckpoint, JSON.stringify(progress, null, 2));
    await rename(pendingCheckpoint, checkpoint);
    await writeCache(CACHE_DIR, "drafts", draftKey, JSON.stringify(progress)).catch((error) => {
      log(`Draft cache write skipped: ${error.code || error.message}`);
    });
    log(`Chapter ${index + 1}/${episode.chapters.length}, scene ${part + 1}/2: ${chapter.words} words (${chapter.model})`);
  }

  const { chapters: _chapters, subscribeTurns: _subscribeTurns, sources: savedSources, ...metadata } = episode;
  const script = {
    ...metadata,
    title: `Episode ${metadata.episodeNumber}: ${metadata.title.replace(/^Episode \d+:\s*/i, "")}`,
    sources: savedSources.map(({ evidence, upstream, ...source }) => source),
    turns: stripRedundantResumePrefix(progress.completed.flatMap(({ turns }) => turns)),
    writerModels: [...new Set([progress.outlineModel, ...progress.completed.map(({ model }) => model)])],
  };
  const cachedRepaired = args.fresh
    ? null
    : await readCache(CACHE_DIR, "repaired", draftKey)
        .then((raw) => (raw ? JSON.parse(raw.toString("utf8")) : null))
        .catch(() => null);
  if (cachedRepaired?.verified === true && cachedRepaired?.turns?.length === script.turns.length) {
    script.turns = cachedRepaired.turns;
    if (Array.isArray(cachedRepaired.writerModels)) {
      script.writerModels = [...new Set([...script.writerModels, ...cachedRepaired.writerModels])];
    }
    log("Reused verified cached repaired turns.");
  }

  let audit;
  const passedSlices = new Map();
  const turnRepairCounts = new Map();
  const maxRepairRounds = 4;
  for (let repairRound = 0; repairRound <= maxRepairRounds; repairRound++) {
    const reviewRequest = {
      action: "review-script", sources: episode.sources, hosts: script.hosts,
      turns: script.turns, writerModels: script.writerModels,
    };
    const reviewKey = cacheKey({
      schema: EDITORIAL_VERSION,
      scriptHash: scriptIdentity(script),
      sourceHash: cacheKey(script.sources),
    });
    const cachedReview = !direct || args.fresh
      ? null
      : await readCache(CACHE_DIR, "reviews", reviewKey)
          .then((raw) => (raw ? JSON.parse(raw.toString("utf8")) : null))
          .catch(() => null);
    if (
      cachedReview?.ok === true
      && cachedReview.reviewedTurns === script.turns.length
      && cachedReview.reviewerModel
      && !script.writerModels.includes(cachedReview.reviewerModel)
    ) {
      audit = cachedReview;
      log(`Reused cached editorial review (${audit.reviewerModel}).`);
      break;
    }
    try {
      audit = direct
        ? await withRetry(() => directReview(reviewRequest, { passedSlices }), {
            label: "Evidence review",
            attempts: 3,
            shouldRetry: (err) => !err?.auditFailure && /TimeoutError|aborted due to timeout|Invalid model JSON|expected \d+ audited turns|missing or duplicate turn indices/i.test(String(err?.message || err)),
          })
        : await fetchDraft(baseUrl, secret, "", reviewRequest, { attempts: 1 });
      if (direct && audit?.ok === true) {
        await writeCache(CACHE_DIR, "reviews", reviewKey, JSON.stringify(audit)).catch((error) => {
          log(`Review cache write skipped: ${error.code || error.message}`);
        });
        await writeCache(CACHE_DIR, "repaired", draftKey, JSON.stringify({ verified: true, turns: script.turns, writerModels: script.writerModels })).catch((error) => {
          log(`Repaired script cache write skipped: ${error.code || error.message}`);
        });
      }
      break;
    } catch (err) {
      const rawFlagged = err?.auditFailure?.unsupportedTurns || [];
      const issues = err?.auditFailure?.issues || [];
      const flagged = rawFlagged.length ? rawFlagged : extractIssueTurnTargets(issues, script.turns);
      if (!direct || repairRound === maxRepairRounds || (!flagged.length && !issues.length)) {
        throw err;
      }
      if (!flagged.length) {
        log(`Evidence review reported general issue(s) without turn indices; retrying review (${repairRound + 1}/${maxRepairRounds})...`);
        continue;
      }
      const repeatIndices = flagged.filter((f) => (turnRepairCounts.get(f.index) || 0) >= 1).map((f) => f.index);
      for (const f of flagged) turnRepairCounts.set(f.index, (turnRepairCounts.get(f.index) || 0) + 1);
      log(`Repairing ${flagged.length} flagged turn(s) before re-review (round ${repairRound + 1}/${maxRepairRounds})...`);
      let repairFeedback = "";
      const repaired = await withRetry(
        async () => {
          try {
            return await directRepairTurns({
              script,
              sources: episode.sources,
              flaggedTurns: flagged,
              issues,
              repeatIndices,
              retryFeedback: repairFeedback,
            });
          } catch (repairErr) {
            repairFeedback = String(repairErr?.message || repairErr);
            throw repairErr;
          }
        },
        {
          label: "Turn repair",
          attempts: 3,
          baseMs: 2000,
          shouldRetry: (e) => /Invalid turn repair|Invalid model JSON|Podcast editorial review required|TimeoutError|aborted due to timeout/i.test(String(e?.message || e)),
        },
      );
      script.turns = stripRedundantResumePrefix(repaired.turns);
      if (repaired.model && !script.writerModels.includes(repaired.model)) {
        script.writerModels = [...script.writerModels, repaired.model];
      }
    }
  }
  if (audit.ok !== true || audit.reviewedTurns !== script.turns.length || !audit.reviewerModel || script.writerModels.includes(audit.reviewerModel)) throw new Error("Independent evidence review incomplete; no audio generated");
  await writeFile(path.join(outDir, "editorial-review.json"), JSON.stringify({
    schema: EDITORIAL_VERSION, scriptHash: scriptIdentity(script), sourceHash: cacheKey(script.sources),
    reviewerModel: audit.reviewerModel, reviewedAt: new Date().toISOString(), evidence: episode.sources, review: audit.review,
  }, null, 2));
  await writeFile(path.join(outDir, "script.json"), JSON.stringify(script, null, 2));
  await rm(checkpoint, { force: true });
  return script;
}

async function main() {
  const providerPlan = resolveProviderPlan(args.provider);
  if (process.env.PODCAST_EXECUTION === "github") {
    modelConfig();
  }
  if (providerPlan.reason) {
    log(providerPlan.reason);
  }
  if (!args.episode && !args.auto) {
    console.error("Provide --episode <slug> or --auto");
    process.exit(1);
  }
  const episodesRoot = path.join(repoRoot, "podcast", "episodes");
  let script;
  let episodeSlug = args.episode;

  if (args.auto || !episodeSlug) {
    script = await writeEpisode(episodesRoot);
    if (!script) return;
    episodeSlug = script.slug;
  } else {
    const scriptPath = path.join(episodesRoot, episodeSlug, "script.json");
    script = JSON.parse(await readFile(scriptPath, "utf8"));
  }

  const episodeDir = path.join(episodesRoot, episodeSlug);
  const outDir = args.out ? path.resolve(args.out) : episodeDir;
  const backupLabel = providerPlan.deepgramBackup ? " (backup: deepgram)" : "";
  log(`Episode: ${script.title} (${script.turns.length} turns) | Provider: ${providerPlan.primary}${backupLabel}`);

  script.turns = stripRedundantResumePrefix(script.turns);
  assertScriptQuality(script);

  if (args["dry-run"] || args["draft-only"]) {
    log("Draft complete.");
    return;
  }

  const review = await readFile(path.join(episodeDir, "editorial-review.json"), "utf8").then(JSON.parse).catch(() => null);
  if (review?.schema !== EDITORIAL_VERSION || review.scriptHash !== scriptIdentity(script) || review.sourceHash !== cacheKey(script.sources)) {
    throw new Error("Current script has no matching editorial evidence review; no TTS or publish allowed");
  }

  if (!script.turns.some((turn) => turn.segment === "subscribe")) {
    throw new Error("The script has no mid-roll subscribe ask (segment: \"subscribe\"). Draft it through the TWK site, which adds the ask, before rendering.");
  }

  const ffmpegPath = await resolveFfmpeg();
  const transcriptTurns = [];
  const chapters = [];
  let lastChapter = null;

  const kitEntries = await Promise.all(
    ["intro", "midroll", "outro"].map(async (name) => [
      name,
      await decodeStereoToFloat32(ffmpegPath, await readFile(path.join(KIT_DIR, `${name}.mp3`)), "mp3"),
    ]),
  );
  const kit = Object.fromEntries(kitEntries);
  // The intro's first INTRO_LEAD_S play alone; the rest is mixed under the opening lines below.
  const introLead = Math.min(kit.intro.length, Math.round(INTRO_LEAD_S * SAMPLE_RATE));

  // Synthesis dominates render time, so turns/scenes are voiced first with a few requests in
  // flight, then assembled in script order with exact millisecond timestamps.
  const synthStarted = Date.now();
  let speechHits = 0;
  let speechMisses = 0;
  let dialogueScenesUsed = 0;
  let dialogueScenesFallbacks = 0;
  const isDirectFish = Boolean(process.env.FISH_AUDIO_API_KEY?.trim());
  const isS3Model = /^s3-/i.test(activeFishModel);
  // Multi-speaker stream/with-timestamp on s3-pro-free can drift speaker 1 timbre away from
  // the pinned reference_id. Default to strict per-turn single-speaker POST /v1/tts with
  // pinned string reference_ids (zero voice deviation) and overlap timing in the stereo mix.
  const dialogueModeEnabled = (
    providerPlan.primary === "fish"
    && isDirectFish
    && String(process.env.FISH_DIALOGUE_MODE || "off").toLowerCase() === "on"
    && /^(?:s3-|s2|drama-)/i.test(activeFishModel)
  );
  log(`Pinned Fish voices: A=${DEFAULT_VOICES.A.fishId} (${DEFAULT_VOICES.A.name}), B=${DEFAULT_VOICES.B.fishId} (${DEFAULT_VOICES.B.name}) | mode=${dialogueModeEnabled ? "dialogue" : "per-turn-pinned"}`);
  const synthState = {
    primary: providerPlan.primary,
    deepgramBackup: providerPlan.deepgramBackup,
    switchedToDeepgram: false,
    dialogueDisabled: !dialogueModeEnabled,
    dialogueDisabledLogged: false,
    usedProviders: new Set(),
  };

  async function renderSegmentDeepgram(rawSeg, voice, turn, i, sIdx) {
    const speechText = normalizeForSpeech(rawSeg, { mode: "full" });
    const cleanText = stripDeliveryTags(speechText);
    if (!cleanText) return new Float32Array(0);
    const tempo = Number.isFinite(turn.speed) ? Math.max(0.9, Math.min(1.12, turn.speed)) : voice.deepgramSpeed;
    const chunks = splitDeepgramChunks(cleanText, 1800);
    const chunkSamples = [];
    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx];
      const { samples, hit } = await cachedSpeech({
        root: CACHE_DIR,
        identity: speechIdentity({ provider: "deepgram", text: chunk, voice: voice.deepgramVoice, model: voice.deepgramVoice, route: process.env.DEEPGRAM_API_KEY?.trim() ? "direct" : "proxy" }),
        synthesize: () => synthDeepgramWithRetry(chunk, voice.deepgramVoice),
        decode: (audio) => decodeAudioToFloat32(ffmpegPath, null, `${i}-${sIdx}-${cIdx}`, audio, "mp3", { tempo }),
        warn: log,
      });
      if (hit) speechHits++; else speechMisses++;
      chunkSamples.push(samples);
    }
    const totalChunkLen = chunkSamples.reduce((sum, c) => sum + c.length, 0);
    const merged = new Float32Array(totalChunkLen);
    let chunkOffset = 0;
    for (const chunk of chunkSamples) {
      merged.set(chunk, chunkOffset);
      chunkOffset += chunk.length;
    }
    return merged;
  }

  async function renderSegmentFish(rawSeg, voice, turn, i, sIdx) {
    const speechText = normalizeForSpeech(rawSeg, { mode: isDirectFish && isS3Model ? "s3" : "full" });
    if (!speechText) return new Float32Array(0);
    const speed = Number.isFinite(turn.speed) ? Math.max(0.9, Math.min(1.12, turn.speed)) : voice.fishSpeed;
    const { samples, hit } = await cachedSpeech({
      root: CACHE_DIR,
      identity: speechIdentity({ text: speechText, voice: voice.fishId, speed, model: activeFishModel, route: isDirectFish ? "direct" : "proxy" }),
      synthesize: () => synthFishWithRetry(speechText, voice.fishId, speed),
      decode: (audio) => decodeAudioToFloat32(ffmpegPath, null, `${i}-${sIdx}`, audio, "mp3"),
      warn: log,
    });
    if (hit) speechHits++; else speechMisses++;
    return samples;
  }

  async function renderSingleTurn(turn, i) {
    const speakerKey = turn.speaker;
    const voice = DEFAULT_VOICES[speakerKey];
    const rawSpeechSource = turn.ttsText || turn.text;
    const segments = rawSpeechSource
      .split(/(\[sfx:(?:notes|paper)\])/i)
      .filter((seg) => seg.trim().length > 0);
    const turnChunks = [];
    let noteFlip = false;

    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      const seg = segments[sIdx];
      if (/^\[sfx:(?:notes|paper)\]$/i.test(seg)) {
        noteFlip = true;
        continue;
      }
      if (!seg.trim()) continue;
      const segSamples = await synthesizeWithBackup({
        state: synthState,
        renderFish: () => renderSegmentFish(seg, voice, turn, i, sIdx),
        renderDeepgram: () => renderSegmentDeepgram(seg, voice, turn, i, sIdx),
        warn: log,
      });
      if (!segSamples.length) continue;
      const samples = trimSilence(segSamples);
      if (noteFlip) {
        const effect = makeNoteFlipSfx();
        for (let j = 0; j < Math.min(samples.length, effect.length); j++) samples[j] += effect[j] * 0.45;
        noteFlip = false;
      }
      turnChunks.push(samples);
    }

    const totalLen = turnChunks.reduce((sum, c) => sum + c.length, 0);
    const trimmed = new Float32Array(totalLen);
    let writeOffset = 0;
    for (const chunk of turnChunks) {
      trimmed.set(chunk, writeOffset);
      writeOffset += chunk.length;
    }
    return trimmed;
  }

  async function renderDialogueBatch(indices) {
    const batchTurns = indices.map((idx) => script.turns[idx]);
    const avgSpeed = Number(((DEFAULT_VOICES.A.fishSpeed + DEFAULT_VOICES.B.fishSpeed) / 2).toFixed(2));
    const payload = buildMultiSpeakerPayload(batchTurns, DEFAULT_VOICES, {
      normalizeText: (t) => normalizeForSpeech(t, { mode: isS3Model ? "s3" : "full" }),
      speed: avgSpeed,
    });
    const identity = speechIdentity({
      provider: "fish",
      mode: "dialogue",
      text: payload.text,
      voice: `${DEFAULT_VOICES.A.fishId}+${DEFAULT_VOICES.B.fishId}`,
      speed: avgSpeed,
      model: activeFishModel,
      route: "direct",
    });
    const metaKey = cacheKey({ ...identity, part: "meta" });
    const audioKey = cacheKey({ ...identity, part: "audio" });

    let audioBuf = null;
    let segments = null;
    let audioDuration = 0;
    let fromCache = false;

    const cachedMetaRaw = await readCache(CACHE_DIR, "speech", metaKey).catch(() => null);
    const cachedAudio = cachedMetaRaw ? await readCache(CACHE_DIR, "speech", audioKey).catch(() => null) : null;
    if (cachedMetaRaw && cachedAudio?.length) {
      try {
        const meta = JSON.parse(cachedMetaRaw.toString("utf8"));
        if (Array.isArray(meta?.segments) && meta.segments.length) {
          audioBuf = cachedAudio;
          segments = meta.segments;
          audioDuration = Number(meta.audioDuration) || 0;
          fromCache = true;
        }
      } catch {
        // Ignore corrupt cache metadata and re-synthesise.
      }
    }

    if (!fromCache) {
      const result = await withRetry(() => synthFishDialogueStream(payload), {
        attempts: 2,
        baseMs: 2000,
        label: "Fish Dialogue TTS",
      });
      audioBuf = result.audio;
      segments = result.segments;
      audioDuration = result.audioDuration;
    }

    const decoded = await decodeAudioToFloat32(ffmpegPath, null, `batch-${indices[0]}`, audioBuf, "mp3");
    const totalSec = decoded.length / SAMPLE_RATE;
    const slices = alignBatchTurns(batchTurns, segments, totalSec || audioDuration);
    if (!slices) {
      const err = new Error(`Alignment confidence too low on dialogue batch starting at turn ${indices[0] + 1}`);
      err.alignmentMiss = true;
      throw err;
    }

    if (!fromCache) {
      await writeCache(CACHE_DIR, "speech", audioKey, audioBuf).catch(() => {});
      await writeCache(CACHE_DIR, "speech", metaKey, JSON.stringify({ segments, audioDuration: totalSec })).catch(() => {});
    }
    if (fromCache) speechHits += indices.length;
    else speechMisses += indices.length;
    synthState.usedProviders.add("fish");
    dialogueScenesUsed++;

    const uncut = applyEdgeFades(decoded, 14);
    const spans = slices.map((slice, k) => {
      const startSample = Math.max(0, Math.min(uncut.length, Math.round(slice.startSec * SAMPLE_RATE)));
      const endSample = Math.max(startSample, Math.min(uncut.length, Math.round(slice.endSec * SAMPLE_RATE)));
      return {
        idx: indices[k],
        speakerKey: batchTurns[k].speaker,
        startSample,
        endSample,
      };
    });
    return { uncut, spans };
  }

  const synthUnits = dialogueModeEnabled
    ? groupDialogueBatches(script.turns)
    : script.turns.map((_, idx) => ({ kind: "single", indices: [idx] }));
  const renderedTurns = new Array(script.turns.length);
  const uncutScenesByFirstTurn = new Map();

  await mapWithConcurrency(synthUnits, SYNTH_CONCURRENCY, async (unit) => {
    if (unit.kind === "dialogue" && !synthState.dialogueDisabled && !synthState.switchedToDeepgram) {
      try {
        const scene = await renderDialogueBatch(unit.indices);
        uncutScenesByFirstTurn.set(unit.indices[0], scene);
        return;
      } catch (error) {
        dialogueScenesFallbacks++;
        if (error?.unsupportedDialogue) {
          synthState.dialogueDisabled = true;
          if (!synthState.dialogueDisabledLogged) {
            synthState.dialogueDisabledLogged = true;
            log(`Fish multi-speaker timestamp stream unavailable (${String(error.message).slice(0, 140)}); using per-turn S3 Pro synthesis.`);
          }
        } else {
          log(`Dialogue batch fallback at turn ${unit.indices[0] + 1} (${String(error?.message || error).slice(0, 140)}); rendering turns individually.`);
        }
      }
    }
    for (const idx of unit.indices) {
      renderedTurns[idx] = await renderSingleTurn(script.turns[idx], idx);
    }
  });

  const usedFish = synthState.usedProviders.has("fish");
  const usedDeepgram = synthState.usedProviders.has("deepgram");
  const manifestProvider = usedFish && usedDeepgram
    ? "fish+deepgram"
    : usedDeepgram
      ? "deepgram"
      : usedFish
        ? "fish"
        : providerPlan.primary;
  const deepgramModelLabel = `${DEFAULT_VOICES.A.deepgramVoice}+${DEFAULT_VOICES.B.deepgramVoice}`;
  const manifestModel = manifestProvider === "fish+deepgram"
    ? `${activeFishModel}+${deepgramModelLabel}`
    : manifestProvider === "deepgram"
      ? deepgramModelLabel
      : activeFishModel;
  const dialogueSummary = dialogueScenesUsed > 0 ? `, ${dialogueScenesUsed} uncut multi-speaker scenes` : "";
  log(`Voiced ${script.turns.length} turns in ${((Date.now() - synthStarted) / 1000).toFixed(0)}s (${manifestProvider}${dialogueSummary}, ${SYNTH_CONCURRENCY} in flight; speech cache ${speechHits} hits, ${speechMisses} misses)`);

  // Plan stereo timeline: uncut multi-speaker scenes preserve S3 Pro's native conversational timing
  // with smooth stereo pan sweeps; single turns use natural micro-pauses & reaction overlaps.
  let cursorSamples = introLead;
  let prevTurnStart = introLead;
  const dialoguePlacements = [];
  const kitPlacements = [];

  for (let i = 0; i < script.turns.length; i++) {
    const turn = script.turns[i];
    const speakerKey = turn.speaker;
    const voice = DEFAULT_VOICES[speakerKey];
    let turnStart = cursorSamples;

    if (turn.segment === "subscribe" && script.turns[i - 1]?.segment !== "subscribe") {
      const midrollStart = cursorSamples + Math.round(MIDROLL_BEFORE_S * SAMPLE_RATE);
      kitPlacements.push({ clip: kit.midroll, start: midrollStart });
      cursorSamples = midrollStart + kit.midroll.length + Math.round(MIDROLL_AFTER_S * SAMPLE_RATE);
      turnStart = cursorSamples;
    } else if (turn.chapter && turn.chapter !== lastChapter) {
      if (i > 0) {
        cursorSamples += Math.round(CHAPTER_GAP_S * SAMPLE_RATE);
      }
      turnStart = cursorSamples;
      chapters.push({
        title: turn.chapter,
        startMs: Math.round((turnStart / SAMPLE_RATE) * 1000),
      });
      lastChapter = turn.chapter;
    } else if (i > 0) {
      const gapMs = computeTurnGapMs(script.turns[i - 1], turn, i);
      const gapSamples = Math.round((gapMs / 1000) * SAMPLE_RATE);
      if (gapSamples < 0) {
        const minStart = prevTurnStart + Math.round(0.25 * SAMPLE_RATE);
        turnStart = Math.max(minStart, cursorSamples + gapSamples);
      } else {
        turnStart = cursorSamples + gapSamples;
      }
    }

    const uncutScene = uncutScenesByFirstTurn.get(i);
    if (uncutScene) {
      dialoguePlacements.push({ kind: "scene", samples: uncutScene.uncut, start: turnStart, spans: uncutScene.spans });
      for (const span of uncutScene.spans) {
        const t = script.turns[span.idx];
        const tVoice = DEFAULT_VOICES[span.speakerKey];
        const tStartMs = Math.round(((turnStart + span.startSample) / SAMPLE_RATE) * 1000);
        const tEndMs = Math.round(((turnStart + span.endSample) / SAMPLE_RATE) * 1000);
        transcriptTurns.push({
          id: span.idx + 1,
          speaker: tVoice.name,
          speakerRole: tVoice.role,
          speakerKey: span.speakerKey,
          chapter: t.chapter || lastChapter,
          startMs: tStartMs,
          endMs: tEndMs,
          text: stripDeliveryTags(t.text),
          citations: t.citations || [],
          ...(t.segment === "subscribe" ? { segment: "subscribe" } : {}),
        });
        log(`  Turn ${span.idx + 1}/${script.turns.length} (${tVoice.name}): ${((tEndMs - tStartMs) / 1000).toFixed(1)}s`);
      }
      const lastSpan = uncutScene.spans[uncutScene.spans.length - 1];
      prevTurnStart = turnStart + (lastSpan?.startSample ?? 0);
      cursorSamples = Math.max(cursorSamples, turnStart + uncutScene.uncut.length);
      i = uncutScene.spans[uncutScene.spans.length - 1].idx;
      continue;
    }

    const trimmed = renderedTurns[i];
    const startMs = Math.round((turnStart / SAMPLE_RATE) * 1000);
    const turnEnd = turnStart + trimmed.length;
    const endMs = Math.round((turnEnd / SAMPLE_RATE) * 1000);
    dialoguePlacements.push({ kind: "single", samples: trimmed, start: turnStart, speakerKey });
    prevTurnStart = turnStart;
    cursorSamples = Math.max(cursorSamples, turnEnd);

    transcriptTurns.push({
      id: i + 1,
      speaker: voice.name,
      speakerRole: voice.role,
      speakerKey,
      chapter: turn.chapter || lastChapter,
      startMs,
      endMs,
      text: stripDeliveryTags(turn.text),
      citations: turn.citations || [],
      ...(turn.segment === "subscribe" ? { segment: "subscribe" } : {}),
    });

    log(`  Turn ${i + 1}/${script.turns.length} (${voice.name}): ${((endMs - startMs) / 1000).toFixed(1)}s`);
  }

  const speechEndSample = cursorSamples;
  const outroStart = cursorSamples + Math.round(OUTRO_GAP_S * SAMPLE_RATE);
  kitPlacements.push({ clip: kit.outro, start: outroStart });
  const totalSamples = Math.max(outroStart + kit.outro.length, kit.intro.length);

  // Build stereo dialogue stem with subtle L/R desk panning (smooth 120ms cosine sweeps for uncut scenes),
  // then master vocals independently of the music kit.
  const rawDialL = new Float32Array(totalSamples);
  const rawDialR = new Float32Array(totalSamples);
  const panRampSamples = Math.round(0.12 * SAMPLE_RATE);
  for (const placement of dialoguePlacements) {
    const { samples, start } = placement;
    const limit = Math.min(samples.length, totalSamples - start);
    if (placement.kind === "scene" && placement.spans?.length) {
      let spanIdx = 0;
      for (let j = 0; j < limit; j++) {
        while (spanIdx + 1 < placement.spans.length && j >= placement.spans[spanIdx + 1].startSample) {
          spanIdx++;
        }
        const curSpan = placement.spans[spanIdx];
        let pan = HOST_PAN[curSpan.speakerKey] ?? 0;
        if (spanIdx > 0) {
          const prevSpan = placement.spans[spanIdx - 1];
          const dist = j - curSpan.startSample;
          if (dist < panRampSamples) {
            const t = 0.5 - 0.5 * Math.cos((Math.PI * dist) / panRampSamples);
            const prevPan = HOST_PAN[prevSpan.speakerKey] ?? 0;
            pan = prevPan + (pan - prevPan) * t;
          }
        }
        const { left: gL, right: gR } = panGains(pan);
        rawDialL[start + j] += samples[j] * gL;
        rawDialR[start + j] += samples[j] * gR;
      }
    } else {
      const { left: gL, right: gR } = panGains(HOST_PAN[placement.speakerKey] ?? 0);
      for (let j = 0; j < limit; j++) {
        rawDialL[start + j] += samples[j] * gL;
        rawDialR[start + j] += samples[j] * gR;
      }
    }
  }
  dialoguePlacements.length = 0;

  const { left: mixL, right: mixR } = await masterDialogueStereo(ffmpegPath, rawDialL, rawDialR);

  // Lay an ultra-subtle warm studio room tone under the spoken body so gaps never hit digital zero.
  const roomLen = Math.max(0, speechEndSample - introLead);
  if (roomLen > 0) {
    const room = generateRoomTone(roomLen);
    for (let j = 0; j < roomLen && introLead + j < totalSamples; j++) {
      mixL[introLead + j] += room.left[j];
      mixR[introLead + j] += room.right[j];
    }
  }

  // Mix untouched stereo Who Knows intro (full lead + ducked tail under opening lines), midroll sting, and outro.
  for (let j = 0; j < introLead && j < totalSamples; j++) {
    mixL[j] += kit.intro.left[j];
    mixR[j] += kit.intro.right[j];
  }
  const introTailLen = Math.max(0, kit.intro.length - introLead);
  const duckGain = 0.28;
  const duckRamp = Math.min(Math.round(0.35 * SAMPLE_RATE), introTailLen);
  const fadeLen = Math.min(Math.round(2.5 * SAMPLE_RATE), introTailLen);
  for (let j = 0; j < introTailLen && introLead + j < totalSamples; j++) {
    const ramp = duckRamp > 0 ? Math.min(1, j / duckRamp) : 1;
    const gain = 1 - (1 - duckGain) * ramp;
    const fade = fadeLen > 0 ? Math.min(1, (introTailLen - j) / fadeLen) : 1;
    mixL[introLead + j] += kit.intro.left[introLead + j] * gain * fade;
    mixR[introLead + j] += kit.intro.right[introLead + j] * gain * fade;
  }
  for (const { clip, start } of kitPlacements) {
    const limit = Math.min(clip.length, totalSamples - start);
    for (let j = 0; j < limit; j++) {
      mixL[start + j] += clip.left[j];
      mixR[start + j] += clip.right[j];
    }
  }

  await mkdir(outDir, { recursive: true });
  const mp3Path = path.join(outDir, "episode.mp3");
  const seconds = totalSamples / SAMPLE_RATE;
  const bitrate = [128, 112, 96, 80, 64, 56, 48].find((rate) => (rate * 1000 * seconds) / 8 < 46_000_000) ?? 48;
  const pcmBuffer = interleaveStereo(mixL, mixR);

  await runFfmpeg(
    ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "f32le",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      "2",
      "-i",
      "pipe:0",
      "-af",
      "loudnorm=I=-16:TP=-2.0:LRA=11",
      "-codec:a",
      "libmp3lame",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      "2",
      "-b:a",
      `${bitrate}k`,
      "-compression_level",
      "2",
      mp3Path,
    ],
    { inputBuffer: pcmBuffer },
  );

  const mp3Stat = await stat(mp3Path);
  const durationSeconds = Number((totalSamples / SAMPLE_RATE).toFixed(2));

  const transcriptDoc = {
    slug: script.slug,
    title: script.title,
    episodeNumber: script.episodeNumber,
    durationSeconds,
    chapters,
    sources: script.sources || [],
    turns: transcriptTurns,
  };

  const manifestDoc = {
    slug: script.slug,
    episodeNumber: script.episodeNumber,
    title: script.title,
    description: script.description,
    publishedAt: script.publishedAt || new Date().toISOString(),
    durationSeconds,
    bytes: mp3Stat.size,
    provider: manifestProvider,
    model: manifestModel,
    hosts: {
      A: { name: DEFAULT_VOICES.A.name, role: DEFAULT_VOICES.A.role },
      B: { name: DEFAULT_VOICES.B.name, role: DEFAULT_VOICES.B.role },
    },
    chapters,
    sources: script.sources || [],
    aiDisclosure: `${SHOW_NAME} is AI-hosted and produced by TechWhoKnows.`,
    audioKit: "who-knows-v2-stereo",
  };

  await writeFile(path.join(outDir, "transcript.json"), JSON.stringify(transcriptDoc, null, 2), "utf8");
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifestDoc, null, 2), "utf8");
  await rebuildRssFeed(episodesRoot);

  log(`Done! ${mp3Path} (${(mp3Stat.size / 1024 / 1024).toFixed(2)} MB, ${durationSeconds}s, stereo ${SAMPLE_RATE}Hz @ ${bitrate}k)`);

  if (args.publish) {
    if (mp3Stat.size > 50_000_000) throw new Error("The rendered MP3 exceeds the publisher's 50 MB safety limit. The local file is ready; review that limit before uploading larger files.");
    await publishToTwk(script.slug, outDir, episodesRoot);
  }
}

async function publishToTwk(slug, outDir, episodesRoot) {
  const baseUrl = (process.env.TWK_AUTOMATION_URL || "").replace(/\/$/, "");
  const secret = process.env.AUTOMATION_INGEST_SECRET || "";
  if (!baseUrl || !secret) {
    log("Skipping website publish (TWK_AUTOMATION_URL / AUTOMATION_INGEST_SECRET not set).");
    return;
  }

  log(`Publishing ${slug} to ${baseUrl}...`);
  const files = [
    ["mp3", path.join(outDir, "episode.mp3"), "audio/mpeg"],
    ["transcript", path.join(outDir, "transcript.json"), "application/json"],
    ["manifest", path.join(outDir, "manifest.json"), "application/json"],
    ["feed", path.join(episodesRoot, "feed.xml"), "application/xml"],
  ];
  const doneJson = await publishPodcastFiles({ baseUrl, secret, slug, files, log });
  log(`Published to ${doneJson.episodeUrl} | IndexNow: ${doneJson.indexing?.indexNow?.message || "ok"}`);
}

// realpath both sides: on macOS the temp dir is a symlink (/var -> /private/var).
const realOrSelf = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
const isDirectRun = Boolean(process.argv[1]) && realOrSelf(process.argv[1]) === realOrSelf(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error("[twk-podcast] FATAL:", err);
    process.exitCode = 1;
  }).finally(() => pruneCache(CACHE_DIR).catch((error) => {
    log(`Cache cleanup skipped: ${error.code || error.message}`);
  }));
}

export {
  rebuildRssFeed,
  normalizeForSpeech,
  stripDeliveryTags,
  stripRedundantResumePrefix,
  splitDeepgramChunks,
  synthDeepgram,
  resolveProviderPlan,
  synthesizeWithBackup,
  trimSilence,
  applyEdgeFades,
  panGains,
  generateRoomTone,
  computeTurnGapMs,
  interleaveStereo,
  decodeStereoToFloat32,
  masterDialogueStereo,
  encodeWav,
  makeNoteFlipSfx,
  parseRetryAfterMs,
  withRetry,
  mapWithConcurrency,
  decodeAudioToFloat32,
  PINNED_FISH_VOICES,
  DEFAULT_VOICES,
  resolvePinnedFishVoice,
  resolveFfmpeg,
  runFfmpeg,
  resolveEpisodePlan,
};
