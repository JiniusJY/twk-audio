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
import { directPlan, directChapter, directReview, directRepairTurns, extractIssueTurnTargets } from "./direct-editor.mjs";
import { FREE_FISH_MODEL, isFreeFishModel, assertFishModelAllowed, freeFishFallbackAvailable, paidFishAllowed } from "./fish-cost-guard.mjs";
import { publishPodcastFiles } from "./publish.mjs";
import { EDITORIAL_VERSION, assertScriptQuality, continuityContext, scriptIdentity } from "./editorial.mjs";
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


const SAMPLE_RATE = 24000;
const PLAN_SCHEMA = 2;
const TURN_GAP_S = 0.18;
const CHAPTER_GAP_S = 0.55;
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
      const retryable = !error.auditFailure && !error.guard && ((!error.status || error.status === 429 || error.status >= 500) || (checkRetry && checkRetry(error)));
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

const DEFAULT_VOICES = {
  A: {
    name: "Jade Chen",
    role: "Lead Tech Editor",
    deepgramVoice: process.env.DEEPGRAM_VOICE_A || "aura-2-thalia-en",
    deepgramSpeed: Number(process.env.DEEPGRAM_SPEED_A || 1.03),
    fishId: process.env.FISH_VOICE_A || "b545c585f631496c914815291da4e893",
    fishSpeed: Number(process.env.FISH_SPEED_A || 1.06),
  },
  B: {
    name: "Alok Nair",
    role: "Systems & Infrastructure Analyst",
    deepgramVoice: process.env.DEEPGRAM_VOICE_B || "aura-2-hermes-en",
    deepgramSpeed: Number(process.env.DEEPGRAM_SPEED_B || 1.06),
    fishId: process.env.FISH_VOICE_B || "b9566ee13b074cc9afe09caf9fd47ec7",
    fishSpeed: Number(process.env.FISH_SPEED_B || 1.04),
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

function runFfmpeg(ffmpegPath, ffmpegArgs, { inputBuffer = null, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ffmpegArgs, {
      stdio: [inputBuffer ? "pipe" : "ignore", captureStdout ? "pipe" : "ignore", "pipe"],
    });
    const stdoutChunks = [];
    let stderr = "";
    if (captureStdout) {
      proc.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    }
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve(captureStdout ? Buffer.concat(stdoutChunks) : undefined);
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });
    if (inputBuffer) {
      proc.stdin.on("error", () => {});
      proc.stdin.end(inputBuffer);
    }
  });
}

/** Decode any audio buffer (e.g., Deepgram/Fish MP3) to mono 24kHz Float32Array via ffmpeg pipes (zero temp files). */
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
    { inputBuffer: audioBuffer, captureStdout: true },
  );
  const aligned = raw.byteOffset % 4 === 0 ? raw : Buffer.from(raw);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

function trimSilence(samples, threshold = 0.008) {
  let start = 0;
  let end = samples.length - 1;
  while (start < end && Math.abs(samples[start]) < threshold) start++;
  while (end > start && Math.abs(samples[end]) < threshold) end--;
  const pad = Math.round(SAMPLE_RATE * 0.025);
  return samples.subarray(Math.max(0, start - pad), Math.min(samples.length, end + pad + 1));
}

function silence(seconds) {
  return new Float32Array(Math.round(SAMPLE_RATE * seconds));
}

/** Synthesises a subtle, realistic two-flick paper/note-flip sound effect at 24kHz. */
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
    lpPrev = lpPrev * 0.68 + white * 0.32;
    const hp = lpPrev - hpPrev * 0.85;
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

/** Strip Fish Audio delivery tags like [chuckles], [sighs], [pauses] for Deepgram TTS and written transcripts. */
function stripDeliveryTags(text) {
  return text.replace(/\[[^\]]{1,32}\]\s*/g, "").replace(/\s+/g, " ").trim();
}

const REDUNDANT_RESUME_RE = /^(?:(?:\[[^\]]{1,32}\]\s*)*)(?:(?:right|alright|all right|okay|ok|so|now|anyway)[.,!?\s]+)*(?:let['’]?s\s+get\s+)?(?:right\s+)?back\s+to\s+it[.!?,:\s—-]*/i;

/**
 * Removes a duplicated "Right. Back to it." / "Back to it." opening on the turn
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
    return { audio: Buffer.from(await res.arrayBuffer()), model: voiceModel };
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
  return { audio: Buffer.from(await res.arrayBuffer()), model: voiceModel };
}

function synthDeepgramWithRetry(text, voiceModel) {
  return withRetry(() => synthDeepgram(text, voiceModel), { attempts: 4, baseMs: 2000, label: "Deepgram TTS" });
}

async function synthFish(text, referenceId, speed = 1.05) {
  const requestedModel = activeFishModel;
  assertFishModelAllowed(requestedModel, { allowPaid: paidFishAllowed() });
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
        reference_id: referenceId,
        format: "mp3",
        mp3_bitrate: 128,
        temperature: 0.84,
        top_p: 0.86,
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
    return { audio: Buffer.from(await res.arrayBuffer()), model: requestedModel };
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
      temperature: 0.84,
      topP: 0.86,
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
  return { audio: Buffer.from(await res.arrayBuffer()), model: requestedModel };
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

export async function draftSceneWithRetry({
  episode,
  completedTurns,
  chapterRequest,
  label,
  draftFn,
  attempts = 6,
}) {
  const failures = [];
  return withRetry(
    async () => {
      const request = failures.length ? { ...chapterRequest, retryFeedback: failures.join("; ") } : chapterRequest;
      try {
        const candidate = await draftFn(request);
        assertScriptQuality({ ...episode, turns: [...completedTurns, ...candidate.turns] });
        return candidate;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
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
  const params = new URLSearchParams({ format: direct ? "source-export" : "plan", minutes: args.minutes });
  if (args.story) params.set("story", args.story);
  if (args.writer) params.set("writer", args.writer);
  for (const source of args.source ?? []) params.append("source", source);
  const exported = await fetchDraft(baseUrl, secret, `?${params}`, undefined, { attempts: 4 });
  let data = exported;
  if (direct && exported.pending) {
    const planKey = cacheKey({
      schema: EDITORIAL_VERSION,
      planSchema: PLAN_SCHEMA,
      minutes: Number(args.minutes),
      writer: args.writer || null,
      slug: exported.snapshot.slug,
      episodeNumber: exported.snapshot.episodeNumber,
      hosts: exported.snapshot.hosts,
      sources: exported.snapshot.sources,
      subscribeTurns: exported.snapshot.subscribeTurns,
    });
    const cachedPlan = args.fresh
      ? null
      : await readCache(CACHE_DIR, "plans", planKey)
          .then((raw) => (raw ? JSON.parse(raw.toString("utf8")) : null))
          .catch(() => null);
    if (cachedPlan?.plan?.chapters?.length >= 2 && cachedPlan?.plan?.sources?.length) {
      data = cachedPlan;
      log(`Reused cached outline (${cachedPlan.model}).`);
    } else {
      data = await withRetry(() => directPlan(exported.snapshot, Number(args.minutes)), {
        label: "Episode outline",
        attempts: 3,
        baseMs: 2000,
        shouldRetry: (err) => /Invalid evidence outline|Invalid model JSON|TimeoutError|aborted due to timeout/i.test(String(err?.message || err)),
      });
      await writeCache(CACHE_DIR, "plans", planKey, JSON.stringify(data)).catch((error) => {
        log(`Plan cache write skipped: ${error.code || error.message}`);
      });
    }
  }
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
  if (cachedRepaired?.turns?.length === script.turns.length) {
    script.turns = cachedRepaired.turns;
    if (Array.isArray(cachedRepaired.writerModels)) {
      script.writerModels = [...new Set([...script.writerModels, ...cachedRepaired.writerModels])];
    }
    log("Reused cached repaired turns.");
  }

  let audit;
  for (let repairRound = 0; repairRound <= 2; repairRound++) {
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
        ? await withRetry(() => directReview(reviewRequest), {
            label: "Evidence review",
            attempts: 3,
            shouldRetry: (err) => !err?.auditFailure && /TimeoutError|aborted due to timeout|Invalid model JSON|expected \d+ audited turns|missing or duplicate turn indices/i.test(String(err?.message || err)),
          })
        : await fetchDraft(baseUrl, secret, "", reviewRequest, { attempts: 1 });
      if (direct && audit?.ok === true) {
        await writeCache(CACHE_DIR, "reviews", reviewKey, JSON.stringify(audit)).catch((error) => {
          log(`Review cache write skipped: ${error.code || error.message}`);
        });
      }
      break;
    } catch (err) {
      const rawFlagged = err?.auditFailure?.unsupportedTurns || [];
      const issues = err?.auditFailure?.issues || [];
      const flagged = rawFlagged.length ? rawFlagged : extractIssueTurnTargets(issues, script.turns);
      if (!direct || repairRound === 2 || (!flagged.length && !issues.length)) {
        throw err;
      }
      if (!flagged.length) {
        log(`Evidence review reported general issue(s) without turn indices; retrying review (${repairRound + 1}/2)...`);
        continue;
      }
      log(`Repairing ${flagged.length} flagged turn(s) before re-review (round ${repairRound + 1}/2)...`);
      const repaired = await withRetry(
        () => directRepairTurns({
          script,
          sources: episode.sources,
          flaggedTurns: flagged,
          issues,
        }),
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
      await writeCache(CACHE_DIR, "repaired", draftKey, JSON.stringify({ turns: script.turns, writerModels: script.writerModels })).catch((error) => {
        log(`Repaired script cache write skipped: ${error.code || error.message}`);
      });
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
  const pcmParts = [];
  const transcriptTurns = [];
  const chapters = [];
  let cursorSamples = 0;
  let lastChapter = null;

  const kitEntries = await Promise.all(
    ["intro", "midroll", "outro"].map(async (name) => [
      name,
      await decodeAudioToFloat32(ffmpegPath, null, `kit-${name}`, await readFile(path.join(KIT_DIR, `${name}.mp3`)), "mp3"),
    ]),
  );
  const kit = Object.fromEntries(kitEntries);
  // The intro's first INTRO_LEAD_S play alone; the rest is mixed under the opening lines below.
  const introLead = Math.min(kit.intro.length, Math.round(INTRO_LEAD_S * SAMPLE_RATE));
  pcmParts.push(kit.intro.slice(0, introLead));
  cursorSamples += introLead;

  // Synthesis dominates render time, so all turns are voiced first with a few requests in
  // flight, then assembled in script order. Assembly (gaps, kit, timestamps) is unchanged.
  const synthStarted = Date.now();
  let speechHits = 0;
  let speechMisses = 0;
  const synthState = {
    primary: providerPlan.primary,
    deepgramBackup: providerPlan.deepgramBackup,
    switchedToDeepgram: false,
    usedProviders: new Set(),
  };

  async function renderSegmentDeepgram(speechText, voice, turn, i, sIdx) {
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

  async function renderSegmentFish(speechText, voice, turn, i, sIdx) {
    const speed = Number.isFinite(turn.speed) ? Math.max(0.9, Math.min(1.12, turn.speed)) : voice.fishSpeed;
    const { samples, hit } = await cachedSpeech({
      root: CACHE_DIR,
      identity: speechIdentity({ text: speechText, voice: voice.fishId, speed, model: activeFishModel, route: process.env.FISH_AUDIO_API_KEY?.trim() ? "direct" : "proxy" }),
      synthesize: () => synthFishWithRetry(speechText, voice.fishId, speed),
      decode: (audio) => decodeAudioToFloat32(ffmpegPath, null, `${i}-${sIdx}`, audio, "mp3"),
      warn: log,
    });
    if (hit) speechHits++; else speechMisses++;
    return samples;
  }

  const renderedTurns = await mapWithConcurrency(script.turns, SYNTH_CONCURRENCY, async (turn, i) => {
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
      const speechText = normalizeForSpeech(seg);
      if (!speechText) continue;
      const segSamples = await synthesizeWithBackup({
        state: synthState,
        renderFish: () => renderSegmentFish(speechText, voice, turn, i, sIdx),
        renderDeepgram: () => renderSegmentDeepgram(speechText, voice, turn, i, sIdx),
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
  log(`Voiced ${script.turns.length} turns in ${((Date.now() - synthStarted) / 1000).toFixed(0)}s (${manifestProvider}, ${SYNTH_CONCURRENCY} in flight; speech cache ${speechHits} hits, ${speechMisses} misses)`);

  for (let i = 0; i < script.turns.length; i++) {
    const turn = script.turns[i];
    const speakerKey = turn.speaker;
    const voice = DEFAULT_VOICES[speakerKey];
    const trimmed = renderedTurns[i];

    if (turn.segment === "subscribe" && script.turns[i - 1]?.segment !== "subscribe") {
      for (const part of [silence(MIDROLL_BEFORE_S), kit.midroll, silence(MIDROLL_AFTER_S)]) {
        pcmParts.push(part);
        cursorSamples += part.length;
      }
    } else if (turn.chapter && turn.chapter !== lastChapter) {
      if (i > 0) {
        const gap = silence(CHAPTER_GAP_S);
        pcmParts.push(gap);
        cursorSamples += gap.length;
      }
      chapters.push({
        title: turn.chapter,
        startMs: Math.round((cursorSamples / SAMPLE_RATE) * 1000),
      });
      lastChapter = turn.chapter;
    } else if (i > 0) {
      const gap = silence(Number.isFinite(turn.pauseBeforeMs)
        ? Math.max(0, Math.min(1500, turn.pauseBeforeMs)) / 1000
        : TURN_GAP_S);
      pcmParts.push(gap);
      cursorSamples += gap.length;
    }

    const startMs = Math.round((cursorSamples / SAMPLE_RATE) * 1000);
    cursorSamples += trimmed.length;
    const endMs = Math.round((cursorSamples / SAMPLE_RATE) * 1000);
    pcmParts.push(trimmed);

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

  for (const part of [silence(OUTRO_GAP_S), kit.outro]) {
    pcmParts.push(part);
    cursorSamples += part.length;
  }
  const mixed = new Float32Array(cursorSamples);
  let at = 0;
  for (const part of pcmParts) {
    mixed.set(part, at);
    at += part.length;
  }
  // The rest of the intro continues under the opening lines: ducked so the speech stays in
  // front, ramped down over the duck-in, and faded out over its last seconds.
  const introTail = kit.intro.subarray(introLead);
  const duckGain = 0.45;
  const duckRamp = Math.min(Math.round(0.25 * SAMPLE_RATE), introTail.length);
  const fadeLen = Math.min(Math.round(2.5 * SAMPLE_RATE), introTail.length);
  for (let j = 0; j < introTail.length && introLead + j < mixed.length; j++) {
    const ramp = duckRamp > 0 ? Math.min(1, j / duckRamp) : 1;
    const gain = 1 - (1 - duckGain) * ramp;
    const fade = fadeLen > 0 ? Math.min(1, (introTail.length - j) / fadeLen) : 1;
    mixed[introLead + j] += introTail[j] * gain * fade;
  }
  pcmParts.length = 0;

  await mkdir(outDir, { recursive: true });
  const mp3Path = path.join(outDir, "episode.mp3");
  const seconds = cursorSamples / SAMPLE_RATE;
  const bitrate = [128, 112, 96, 80, 64, 56, 48].find((rate) => (rate * 1000 * seconds) / 8 < 46_000_000) ?? 48;
  const pcmBuffer = Buffer.from(mixed.buffer, mixed.byteOffset, mixed.byteLength);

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
      "1",
      "-i",
      "pipe:0",
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-codec:a",
      "libmp3lame",
      "-ar",
      String(SAMPLE_RATE),
      "-b:a",
      `${bitrate}k`,
      "-compression_level",
      "2",
      mp3Path,
    ],
    { inputBuffer: pcmBuffer },
  );

  const mp3Stat = await stat(mp3Path);
  const durationSeconds = Number((cursorSamples / SAMPLE_RATE).toFixed(2));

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
    audioKit: "who-knows-v1",
  };

  await writeFile(path.join(outDir, "transcript.json"), JSON.stringify(transcriptDoc, null, 2), "utf8");
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifestDoc, null, 2), "utf8");
  await rebuildRssFeed(episodesRoot);

  log(`Done! ${mp3Path} (${(mp3Stat.size / 1024 / 1024).toFixed(2)} MB, ${durationSeconds}s)`);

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

export { rebuildRssFeed, normalizeForSpeech, stripDeliveryTags, stripRedundantResumePrefix, splitDeepgramChunks, synthDeepgram, resolveProviderPlan, synthesizeWithBackup, trimSilence, encodeWav, makeNoteFlipSfx, parseRetryAfterMs, withRetry, mapWithConcurrency, decodeAudioToFloat32, resolveFfmpeg, runFfmpeg };
