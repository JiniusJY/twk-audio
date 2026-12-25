import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeForSpeech,
  stripDeliveryTags,
  stripRedundantResumePrefix,
  splitDeepgramChunks,
  resolveProviderPlan,
  synthesizeWithBackup,
  trimSilence,
  panGains,
  generateRoomTone,
  computeTurnGapMs,
  decodeStereoToFloat32,
  masterDialogueStereo,
  resolveFfmpeg,
  encodeWav,
  makeNoteFlipSfx,
  parseRetryAfterMs,
  withRetry,
  mapWithConcurrency,
  draftSceneWithRetry,
  stripEchoedPrefixTurns,
  PINNED_FISH_VOICES,
  DEFAULT_VOICES,
  resolvePinnedFishVoice,
} from "../podcast/generate-podcast.mjs";
import {
  groupDialogueBatches,
  buildMultiSpeakerPayload,
  parseTimestampedSseStream,
  alignBatchTurns,
} from "../podcast/fish-dialogue.mjs";

test("normalizeForSpeech splits fused ALLCAPS compounds", () => {
  assert.equal(normalizeForSpeech("NSANet is down"), "N S A Net is down");
  assert.equal(normalizeForSpeech("FastAPI ships fast"), "Fast A P I ships fast");
});

test("normalizeForSpeech expands CVEs and versions", () => {
  assert.equal(normalizeForSpeech("CVE-2026-1234 dropped"), "C V E 2026, 1234 dropped");
  assert.equal(normalizeForSpeech("running v2.1.3 now"), "running version 2 point 1 point 3 now");
});

test("normalizeForSpeech spells known acronyms and maps tricky words", () => {
  assert.equal(normalizeForSpeech("The NSA uses SQL"), "The N S A uses sequel");
  assert.equal(normalizeForSpeech("push to GitHub"), "push to Git Hub");
});

test("normalizeForSpeech keeps Fish delivery tags and drops sfx markers", () => {
  assert.equal(normalizeForSpeech("[chuckles] well then"), "[chuckles] well then");
  assert.equal(normalizeForSpeech("look [sfx:notes] here"), "look here");
});

test("normalizeForSpeech expands currencies, units, and percentages", () => {
  assert.equal(normalizeForSpeech("raised $4.5M and S$12M"), "raised 4.5 million dollars and 12 million Singapore dollars");
  assert.equal(normalizeForSpeech("US$2.4B at 130kW and 200ms"), "2.4 billion U S dollars at 130 kilowatts and 200 milliseconds");
  assert.equal(normalizeForSpeech("128GB on 3nm at 70%"), "128 gigabytes on 3 nanometre at 70 percent");
});

test("normalizeForSpeech handles plural/possessive acronyms, hyphenated compounds, and URLs", () => {
  assert.equal(normalizeForSpeech("APIs and GPUs on GitHub's cloud"), "A P I's and G P U's on Git Hub's cloud");
  assert.equal(normalizeForSpeech("AI-powered USB-C over IPv6"), "A I-powered U S B-C over I P v 6");
  assert.equal(normalizeForSpeech("visit techwhoknows.com/podcasts"), "visit Tech Who Knows dot com slash podcasts");
  assert.equal(normalizeForSpeech("Kubernetes FP8 INT4 in ASEAN"), "Koo-ber-net-eez F P 8 int 4 in ah-see-an");
  assert.equal(normalizeForSpeech("24/7 R&D — e.g. CI/CD"), "twenty-four seven R and D, for example, C I C D");
});

test("stripRedundantResumePrefix removes repeated back-to-it after subscribe break", () => {
  const turns = [
    { speaker: "A", text: "Right. Back to it.", segment: "subscribe" },
    { speaker: "B", chapter: "03. Next", text: "Right, back to it. So why did the grid stall?", ttsText: "Right, back to it. So why did the grid stall?" },
  ];
  const cleaned = stripRedundantResumePrefix(turns);
  assert.equal(cleaned[1].text, "So why did the grid stall?");
  assert.equal(cleaned[1].ttsText, "So why did the grid stall?");
  assert.equal(cleaned[1].chapter, "03. Next");
});

test("stripRedundantResumePrefix drops empty resume turn and preserves chapter on next turn", () => {
  const turns = [
    { speaker: "A", text: "Right. Back to it.", segment: "subscribe" },
    { speaker: "B", chapter: "03. Next", text: "Right. Back to it." },
    { speaker: "A", text: "Back to Fort Meade, the patch failed." },
  ];
  const cleaned = stripRedundantResumePrefix(turns);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[1].chapter, "03. Next");
  assert.equal(cleaned[1].text, "Back to Fort Meade, the patch failed.");
});

test("stripRedundantResumePrefix strips standalone Back./We're back./Welcome back. after subscribe break", () => {
  const cases = [
    ["Back. OpenAI blinked.", "OpenAI blinked."],
    ["And we're back. OpenAI blinked.", "OpenAI blinked."],
    ["Welcome back — OpenAI blinked.", "OpenAI blinked."],
    ["Back to Fort Meade, the patch failed.", "Back to Fort Meade, the patch failed."],
  ];
  for (const [input, expected] of cases) {
    const cleaned = stripRedundantResumePrefix([
      { speaker: "A", text: "Right. Back to it.", segment: "subscribe" },
      { speaker: "A", text: input },
    ]);
    assert.equal(cleaned[1].text, expected);
  }
});

test("stripDeliveryTags removes bracketed tags", () => {
  assert.equal(stripDeliveryTags("Hello [sighs] there [pauses] friend"), "Hello there friend");
});

test("trimSilence handles an all-silence clip without breaking", () => {
  const quiet = new Float32Array(4800);
  const trimmed = trimSilence(quiet);
  assert.ok(trimmed.length >= 0);
  assert.ok(trimmed.length <= quiet.length);
});

test("encodeWav produces a playable header", () => {
  const wav = encodeWav([new Float32Array(24000)]);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(40), 48000);
});

test("makeNoteFlipSfx is a finite, quiet, sub-second stereo-mono clip", () => {
  const sfx = makeNoteFlipSfx();
  assert.ok(sfx.length > 0 && sfx.length < 24000);
  for (const s of sfx) {
    assert.ok(Number.isFinite(s));
    assert.ok(Math.abs(s) < 0.2);
  }
});

test("mapWithConcurrency preserves order under varied latency", async () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  const results = await mapWithConcurrency(items, 4, async (n) => {
    await new Promise((resolve) => setTimeout(resolve, (n * 7) % 5));
    return n * 2;
  });
  assert.deepEqual(results, items.map((n) => n * 2));
});

test("mapWithConcurrency never exceeds the in-flight limit", async () => {
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 15 }, (_, i) => i);
  await mapWithConcurrency(items, 3, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
  });
  assert.ok(peak <= 3, `peak concurrency ${peak}`);
  assert.ok(peak >= 2, `expected actual parallelism, got peak ${peak}`);
});

test("mapWithConcurrency drains active workers and stops new work after failure", async () => {
  let finished = false;
  const started = [];
  await assert.rejects(() => mapWithConcurrency([0, 1, 2, 3], 2, async (n) => {
    started.push(n);
    if (n === 0) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      throw new Error("test failure");
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    finished = true;
  }), /test failure/);
  assert.equal(finished, true);
  assert.deepEqual(started, [0, 1]);
});

test("parseRetryAfterMs parses numeric seconds and ignores empty values", () => {
  assert.equal(parseRetryAfterMs("90"), 90_000);
  assert.equal(parseRetryAfterMs("1.5"), 1_500);
  assert.equal(parseRetryAfterMs(""), null);
  assert.equal(parseRetryAfterMs(null), null);
});

test("withRetry honours Retry-After header with a 2s buffer and caps at 120s", async () => {
  const waits = [];
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls++;
      if (calls < 3) {
        const err = new Error("Rate limited");
        err.status = 429;
        err.retryAfterMs = calls === 1 ? 45_000 : 150_000;
        throw err;
      }
      return "ok";
    },
    { attempts: 4, baseMs: 2000, sleepFn: async (ms) => { waits.push(ms); } },
  );
  assert.equal(result, "ok");
  assert.deepEqual(waits, [47_000, 120_000]);
});

test("withRetry uses cooldown-aware backoff on 429 or cooling-down messages without Retry-After", async () => {
  const waits = [];
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls++;
      if (calls <= 3) {
        const err = new Error("No model answered: nim cooling down after rate limiting");
        err.status = 502;
        throw err;
      }
      return "recovered";
    },
    { attempts: 4, baseMs: 4000, sleepFn: async (ms) => { waits.push(ms); } },
  );
  assert.equal(result, "recovered");
  assert.deepEqual(waits, [35_000, 70_000, 95_000]);
});

test("draftSceneWithRetry retries cross-scene repetition and forwards feedback", async () => {
  const repeated = "This specific benchmark claim is confirmed by two separate engineering reports from the vendor.";
  const episode = { hosts: { A: { name: "Jade Chen" }, B: { name: "Alok Nair" } } };
  const completedTurns = [{ speaker: "A", text: repeated }];
  const seenFeedback = [];
  let calls = 0;
  const result = await draftSceneWithRetry({
    episode,
    completedTurns,
    chapterRequest: { index: 1, part: 0 },
    label: "Chapter 2 scene 1",
    attempts: 3,
    draftFn: async (req) => {
      calls++;
      seenFeedback.push(req.retryFeedback || null);
      if (calls === 1) {
        return { model: "writer", words: 15, turns: [{ speaker: "B", text: repeated }] };
      }
      return { model: "writer", words: 12, turns: [{ speaker: "B", text: "Fresh follow-up point with completely new wording and details." }] };
    },
  });
  assert.equal(calls, 2);
  assert.equal(seenFeedback[0], null);
  assert.match(seenFeedback[1], /repeats sentence from turn 1/);
  assert.equal(result.turns[0].text, "Fresh follow-up point with completely new wording and details.");
});

test("stripEchoedPrefixTurns drops verbatim echoed leading turns when 4+ fresh turns remain", () => {
  const repeatedA = "This specific benchmark claim is confirmed by two separate engineering reports from the vendor.";
  const repeatedB = "The updated cluster firmware reduces tail latency during peak regional failover testing windows.";
  const fresh = Array.from({ length: 4 }, (_, i) => ({
    speaker: i % 2 ? "B" : "A",
    text: `Brand new point ${i + 1} covering fresh operational impacts and verified telemetry results.`,
  }));
  const stripped = stripEchoedPrefixTurns(
    [{ speaker: "A", text: repeatedA }, { speaker: "B", text: repeatedB }],
    [{ speaker: "A", text: repeatedA }, { speaker: "B", text: repeatedB }, ...fresh],
  );
  assert.equal(stripped.length, 4);
  assert.deepEqual(stripped, fresh);
  const kept = stripEchoedPrefixTurns(
    [{ speaker: "A", text: repeatedA }],
    [{ speaker: "A", text: repeatedA }, ...fresh.slice(0, 3)],
  );
  assert.equal(kept.length, 4);
});

test("draftSceneWithRetry excludes a model after 2 consecutive editorial failures", async () => {
  const episode = { hosts: { A: { name: "Jade Chen" }, B: { name: "Alok Nair" } } };
  const seenExcludes = [];
  let calls = 0;
  const result = await draftSceneWithRetry({
    episode,
    completedTurns: [],
    chapterRequest: { index: 0, part: 1 },
    label: "Chapter 1 scene 2",
    attempts: 4,
    draftFn: async (req) => {
      calls++;
      seenExcludes.push(req.excludeModels || []);
      if (calls <= 2) {
        return { model: "bad-model", words: 8, turns: [{ speaker: "A", text: "Let's dive in to the details now." }] };
      }
      return { model: "good-model", words: 12, turns: [{ speaker: "A", text: "Here is the verified figure straight from the filing." }] };
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(seenExcludes[0], []);
  assert.deepEqual(seenExcludes[1], []);
  assert.deepEqual(seenExcludes[2], ["bad-model"]);
  assert.equal(result.model, "good-model");
});


test("splitDeepgramChunks keeps short text intact and splits long multi-sentence text cleanly", () => {
  assert.deepEqual(splitDeepgramChunks("Short line."), ["Short line."]);
  assert.deepEqual(splitDeepgramChunks("   "), []);

  const sentences = Array.from({ length: 30 }, (_, i) => `Sentence number ${i + 1} explains the chip architecture clearly.`);
  const longText = sentences.join(" ");
  const chunks = splitDeepgramChunks(longText, 300);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 300, `chunk too long: ${chunk.length}`);
  }
  assert.equal(chunks.join(" "), longText);

  const unbroken = "a".repeat(250);
  const sliced = splitDeepgramChunks(unbroken, 100);
  assert.deepEqual(sliced.map((s) => s.length), [100, 100, 50]);
});

test("resolveProviderPlan rejects kokoro and configures Fish primary with Deepgram backup", () => {
  assert.throws(() => resolveProviderPlan("kokoro", {}), /Unsupported podcast TTS provider/);

  const bothKeys = resolveProviderPlan("fish", {
    PODCAST_EXECUTION: "github",
    FISH_AUDIO_API_KEY: "fish-key",
    DEEPGRAM_API_KEY: "dg-key",
  });
  assert.deepEqual(bothKeys, { primary: "fish", deepgramBackup: true, reason: null });

  const deepgramOnly = resolveProviderPlan("fish", {
    PODCAST_EXECUTION: "github",
    DEEPGRAM_API_KEY: "dg-key",
  });
  assert.equal(deepgramOnly.primary, "deepgram");
  assert.equal(deepgramOnly.deepgramBackup, false);
  assert.match(deepgramOnly.reason, /Deepgram Aura-2 backup/);

  assert.throws(
    () => resolveProviderPlan("fish", { PODCAST_EXECUTION: "github" }),
    /requires direct FISH_AUDIO_API_KEY or DEEPGRAM_API_KEY/,
  );
  assert.throws(
    () => resolveProviderPlan("deepgram", { PODCAST_EXECUTION: "github", FISH_AUDIO_API_KEY: "fish-key" }),
    /requires direct DEEPGRAM_API_KEY/,
  );
});

test("synthesizeWithBackup switches to Deepgram for the failing turn and all remaining turns", async () => {
  const state = {
    primary: "fish",
    deepgramBackup: true,
    switchedToDeepgram: false,
    usedProviders: new Set(),
  };
  const warnings = [];
  let fishCalls = 0;
  let deepgramCalls = 0;

  const first = await synthesizeWithBackup({
    state,
    renderFish: async () => { fishCalls++; return new Float32Array([0.1]); },
    renderDeepgram: async () => { deepgramCalls++; return new Float32Array([0.2]); },
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(Array.from(first), [new Float32Array([0.1])[0]]);

  const second = await synthesizeWithBackup({
    state,
    renderFish: async () => { fishCalls++; throw new Error("Fish Audio 503: overloaded"); },
    renderDeepgram: async () => { deepgramCalls++; return new Float32Array([0.2]); },
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(Array.from(second), [new Float32Array([0.2])[0]]);
  assert.equal(state.switchedToDeepgram, true);

  const third = await synthesizeWithBackup({
    state,
    renderFish: async () => { fishCalls++; return new Float32Array([0.1]); },
    renderDeepgram: async () => { deepgramCalls++; return new Float32Array([0.3]); },
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(Array.from(third), [new Float32Array([0.3])[0]]);
  assert.equal(fishCalls, 2);
  assert.equal(deepgramCalls, 2);
  assert.equal(warnings.length, 1);
  assert.deepEqual([...state.usedProviders].sort(), ["deepgram", "fish"]);
});

test("normalizeForSpeech s3 mode preserves scoped tags and avoids Kokoro hacks while fixing APAC/niche terms", () => {
  const input = "[dry] In ASEAN, Singtel raised S$12M for <emphasis>kubectl</emphasis> over Wi-Fi and JSON ($4.5M).";
  const s3 = normalizeForSpeech(input, { mode: "s3" });
  assert.equal(
    s3,
    "[dry] In ah-see-an, Sing-tel raised 12 million Singapore dollars for <emphasis>kube control</emphasis> over Wi-Fi and JSON ($4.5M).",
  );
  assert.equal(
    stripDeliveryTags("[chuckles] That <emphasis>really</emphasis> is <soft>wild</soft>."),
    "That really is wild.",
  );
});

test("studio DSP helpers produce balanced stereo panning, subtle room tone, natural overlaps, and valid mastered output", async () => {
  const leftPan = panGains(-0.10);
  const rightPan = panGains(0.10);
  const centerPan = panGains(0);
  assert.ok(leftPan.left > leftPan.right);
  assert.ok(rightPan.right > rightPan.left);
  assert.ok(Math.abs(centerPan.left - 1) < 1e-6 && Math.abs(centerPan.right - 1) < 1e-6);

  const room = generateRoomTone(4410);
  assert.equal(room.left.length, 4410);
  assert.equal(room.right.length, 4410);
  assert.ok(room.left.every((s) => Number.isFinite(s) && Math.abs(s) < 0.005));

  assert.equal(computeTurnGapMs({ speaker: "A", text: "It costs four billion." }, { speaker: "B", text: "Wait, really?" }, 2), -85);
  assert.equal(computeTurnGapMs({ speaker: "A", text: "Line one." }, { speaker: "B", text: "Line two.", pauseBeforeMs: -140 }, 2), -140);
  assert.ok(computeTurnGapMs({ speaker: "A", text: "Why did it fail?" }, { speaker: "B", text: "Because the cache expired under load." }, 3) < 130);

  const ffmpeg = await resolveFfmpeg();
  const { readFile } = await import("node:fs/promises");
  const kitBytes = await readFile("podcast/kit/midroll.mp3");
  const stereo = await decodeStereoToFloat32(ffmpeg, kitBytes, "mp3");
  assert.ok(stereo.length > 20_000);
  const mastered = await masterDialogueStereo(ffmpeg, stereo.left.subarray(0, 8820), stereo.right.subarray(0, 8820));
  assert.equal(mastered.left.length, 8820);
  assert.ok(mastered.left.every(Number.isFinite) && mastered.right.every(Number.isFinite));
});

test("fish-dialogue groups multi-speaker scenes, parses SSE timestamps, and aligns per-turn slices", () => {
  const turns = [
    { speaker: "A", chapter: "01. Intro", text: "First point about Singapore chips." },
    { speaker: "B", text: "Second point on GPU memory." },
    { speaker: "A", text: "Third quick reaction." },
    { speaker: "B", segment: "subscribe", text: "Subscribe to Who Knows." },
    { speaker: "A", text: "Check the notes [sfx:notes] here." },
  ];
  const units = groupDialogueBatches(turns);
  assert.deepEqual(units, [
    { kind: "dialogue", indices: [0, 1, 2] },
    { kind: "single", indices: [3] },
    { kind: "single", indices: [4] },
  ]);

  const payload = buildMultiSpeakerPayload(turns.slice(0, 2), { A: { fishId: "vA" }, B: { fishId: "vB" } });
  assert.deepEqual(payload.reference_id, ["vA", "vB"]);
  assert.match(payload.text, /^<\|speaker:0\|>First point[\s\S]*\n<\|speaker:1\|>Second point/);

  const sse = [
    `data: ${JSON.stringify({ audio_base64: Buffer.from("abc").toString("base64"), chunk_seq: 0, chunk_audio_offset_sec: 0, alignment: { audio_duration: 1.5, segments: [{ text: "First point about Singapore chips.", start: 0, end: 1.5 }] } })}`,
    `data: ${JSON.stringify({ audio_base64: Buffer.from("def").toString("base64"), chunk_seq: 1, chunk_audio_offset_sec: 1.6, alignment: { audio_duration: 1.4, segments: [{ text: "Second point on GPU memory.", start: 0, end: 1.4 }] } })}`,
    `data: [DONE]`,
  ].join("\n");
  const parsed = parseTimestampedSseStream(sse);
  assert.equal(parsed.audio.toString(), "abcdef");
  assert.equal(parsed.segments.length, 2);

  const slices = alignBatchTurns(turns.slice(0, 2), parsed.segments, 3.0);
  assert.ok(slices && slices.length === 2);
  assert.equal(slices[0].startSec, 0);
  assert.ok(slices[0].endSec > 1.4 && slices[0].endSec < 1.7);
  assert.equal(slices[1].endSec, 3.0);

  // Unmatched gibberish alignment must safely return null so caller falls back to per-turn TTS.
  assert.equal(alignBatchTurns(turns.slice(0, 2), [{ text: "completely unrelated words", start: 0, end: 2 }], 2), null);
});

test("Fish voice IDs are hard-pinned to Jade Chen and Alok Nair with zero deviation", () => {
  assert.equal(PINNED_FISH_VOICES.A, "b545c585f631496c914815291da4e893");
  assert.equal(PINNED_FISH_VOICES.B, "b9566ee13b074cc9afe09caf9fd47ec7");
  assert.equal(DEFAULT_VOICES.A.fishId, "b545c585f631496c914815291da4e893");
  assert.equal(DEFAULT_VOICES.B.fishId, "b9566ee13b074cc9afe09caf9fd47ec7");
  // Accidental env override without FISH_ALLOW_VOICE_OVERRIDE=1 must be ignored.
  assert.equal(resolvePinnedFishVoice("A", "933563129e564b19a115bedd57b7406a"), "b545c585f631496c914815291da4e893");
  assert.equal(resolvePinnedFishVoice("B", "536d3a5e000945adb7038665781a4aca"), "b9566ee13b074cc9afe09caf9fd47ec7");
});
