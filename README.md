# twk-audio

Makes the "Listen" audio on [TechWhoKnows](https://techwhoknows.com) articles.

When the site publishes a story it sends a `repository_dispatch` (`article-audio`) to this repo. A GitHub Actions job then asks the site which published stories have no current audio. It reads each one with [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M), an open-weight speech model under the Apache 2.0 licence, using the British voice `bf_emma`. The audio is encoded as a mono 48 kbps MP3 and uploaded through a one-time signed URL.

The twice-daily `cron` is only a backstop: GitHub often delays scheduled runs by 5 to 10 hours, so don't rely on it.

Nothing here decides what gets read. The site builds the text, keeps the audio manifests and serves the player, so changes to the reading rules happen in the main site repo. This repo only runs the voice model, and it is public so the runners are free.

## Run it locally

```bash
npm ci
TWK_AUTOMATION_URL=https://techwhoknows.com AUTOMATION_INGEST_SECRET=... node generate.mjs --limit 20
```

Try a voice without touching the site:

```bash
node generate.mjs --sample "Nvidia reported revenue of 40 billion dollars." --voice bm_george --out ./out
```

Other options are `--shard 0/3` (split a backfill across parallel workers), `--max-minutes`, `--dtype` (default `fp32`, faster on CPU than `q8`) and `--dry-run`.

Transient errors (timeouts, 429, 5xx) retry with backoff: story fetches, uploads, Fish/Deepgram TTS calls and podcast chapter drafting all retry instead of killing the run, and an invalid writer chapter is retried too. Podcast speech defaults to Fish `s3-pro-free` ($0 under fair use), with automatic Deepgram Aura-2 backup (`DEEPGRAM_API_KEY`) if Fish is unavailable or unconfigured. To pay for `s3-pro`, set `FISH_ALLOW_PAID=1` and `FISH_AUDIO_MODEL=s3-pro`; if the plan rejects a paid model, the renderer drops to `s3-pro-free` for the rest of the run. Pass `--provider deepgram` to use Deepgram directly.

Podcast renders voice turns with a few requests in flight (assembly still follows script order). Tune with `TWK_SYNTH_CONCURRENCY` (default 5, max 10).

## Podcast publication requests

Final publication uses `podcast/publish.mjs`. API calls have a 30-second deadline;
each file PUT has a 180-second deadline and uploads in parallel. Signed-URL requests and identical-byte
PUTs retry transient failures at most three times, with fresh deadlines. All four
local files and distinct HTTPS upload targets are checked before the first PUT.
Bearer tokens, signed URLs and remote error bodies are not included in errors.

Website completion is one attempt, not an automatic retry. A timeout, lost response
or bad response can follow a committed index update. Check the website episode and
index before rerunning publication. Local rendered files remain available. The
existing 50 MB publisher safety limit remains; it is not a claim about R2's limit.

## Tests

```bash
npm test
```

Pure helpers (chunking, trimming, WAV encoding, speech normalization, retry and concurrency) are covered by node:test unit tests; they need no model download.

## Secrets

The workflow needs `TWK_AUTOMATION_URL`, `AUTOMATION_SECRET_PUBLISH` (or `AUTOMATION_INGEST_SECRET`), `NVIDIA_API_KEY`, `FISH_AUDIO_API_KEY` (primary podcast TTS), and `DEEPGRAM_API_KEY` (backup podcast TTS). GitHub masks them in logs, and workflows triggered by pull requests from forks don't receive them.

### Podcast workflow reuse

The podcast workflow uses Node built-ins plus system `ffmpeg` (skipping `npm ci` and the `kokoro-js` download completely) and restores `.cache/podcast` before generation. It saves a new snapshot only when cache entries change (including partial progress after failed runs), so retries reuse completed work while no-op cooldown runs finish in seconds:

- Draft scenes are keyed by the full current plan and request options. The site
  is still asked for the current plan first. Changed plans are drafted afresh;
  metadata and source evidence are not stored in the draft cache.
- Fish and Deepgram MP3 segments are keyed by normalized speech text, provider,
  voice, speed, model, and synthesis settings. Changed segments alone need new synthesis.
- Cached audio must decode to nonempty finite samples. Invalid entries are
  discarded and synthesized again. Voice settings, order, mix, and publishing
  checks are unchanged. Logs report hit/miss counts.
- The local work cache is capped at 512 MiB by pruning old entries. Cache misses,
  expiry, or eviction only cause recomputation. A completely new episode still
  needs drafting and speech, so this mostly speeds retries and revisions, not
  first-time generation of new material.

Set `TWK_PODCAST_CACHE_DIR` to change its local location. Delete `.cache/podcast`
to force fresh synthesis. Cache snapshots contain generated scripts/audio, not
credentials. As with other GitHub Actions caches in this public repository,
assume their contents can be read by repository users: never put secrets or
unpublished confidential material in this cache.

Article audio (`article-audio.yml`) skips ONNX's optional CUDA download on CPU-only GitHub runners and keeps Kokoro for article "Listen" narration; podcast episodes use Fish `s3-pro-free` with Deepgram Aura-2 backup.

`node scripts/benchmark-cache.mjs` runs a local mock writer/TTS service, renders
twice through real ffmpeg, and checks that the warm render makes no writer/TTS
calls and produces a byte-identical MP3. It does not call Fish or publish.
The Audio tests workflow runs this check and the unit tests on code changes.
