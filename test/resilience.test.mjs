import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decodeHtmlEntities, extractReadableText, collectEvidence } from '../podcast/source-evidence.mjs';
import { parseModelJson, directJson } from '../podcast/direct-model.mjs';
import { directReview, directPlan, directChapter, directRepairTurns, validateAudit, normQuote, quoteMatchesText } from '../podcast/direct-editor.mjs';
import { withRetry, decodeAudioToFloat32, resolveFfmpeg, runFfmpeg, resolveEpisodePlan } from '../podcast/generate-podcast.mjs';
import { cacheKey, readCache, writeCache } from '../podcast/cache.mjs';

test('source-evidence decodes HTML entities and strips nav/footer boilerplate', async () => {
  const decoded = decodeHtmlEntities('Apple&#8217;s &ldquo;M5&rdquo; &mdash; 20% faster &amp; &#x27;cooler&#x27;.');
  assert.equal(decoded, `Apple’s "M5" - 20% faster & 'cooler'.`);

  const articleBody = 'Nvidia confirmed the Blackwell Ultra rack ships in Q3 with 288GB HBM3e memory per GPU. '.repeat(8);
  const html = `<nav>Menu Sign In Subscribe</nav><article><p>${articleBody.replace('confirmed', '&#99;onfirmed')}&#8217;s spec</p></article><footer>Copyright 2026</footer>`;
  const extracted = extractReadableText(html);
  assert.match(extracted, /confirmed/);
  assert.doesNotMatch(extracted, /Menu Sign In/);
  assert.doesNotMatch(extracted, /Copyright 2026/);

  const sources = [{ id: 'src-1', title: 'S1', url: 'https://site/s1', originalUrls: ['https://vendor.test/post'] }];
  const collected = await collectEvidence(sources, async () => html);
  assert.equal(collected[0].upstream.length, 1);
  assert.match(collected[0].upstream[0].text, /’s spec$/);
});

test('parseModelJson and directJson handle unclosed think tags, trailing commas, and 400 jsonMode fallback', async () => {
  assert.deepEqual(parseModelJson('<think>still thinking\n{"ok":true,"items":[1,2,],}'), { ok: true, items: [1, 2] });
  assert.deepEqual(parseModelJson('Here is the JSON:\n```json\n{"a":1,}\n```'), { a: 1 });
  assert.equal(parseModelJson('no json here'), null);

  const config = { base: 'https://integrate.api.nvidia.com/v1', models: ['m1', 'm2'], key: 'k' };
  const bodies = [];
  const res = await directJson(config, [{ role: 'user', content: 'hi' }], {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.model === 'm1' && body.response_format) return new Response('', { status: 400 });
      if (body.model === 'm1') return Response.json({ choices: [{ message: { content: 'not json at all' } }] });
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
    },
  });
  assert.equal(res.model, 'm2');
  assert.equal(res.data.ok, true);
  assert.equal(bodies[0].model, 'm1');
  assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
  assert.equal(bodies[1].model, 'm1');
  assert.equal(bodies[1].response_format, undefined);
});

test('directReview chunks >24 turns in parallel, retries failed slices with feedback, and normalises quotes', async () => {
  const upstreamText = 'Primary engineering report confirms 40% lower latency on ARM64 inference nodes across Singapore clusters. '.repeat(6);
  const sources = [{
    id: 'src-1',
    title: 'Primary',
    url: 'https://site/story',
    evidence: 'Summary',
    originalUrls: ['https://vendor.test/arm64'],
    upstream: [{ url: 'https://vendor.test/arm64/', text: upstreamText }],
  }];
  const turns = Array.from({ length: 30 }, (_, i) => ({
    speaker: i % 2 ? 'B' : 'A',
    text: `Point ${i}: ARM64 nodes cut latency by 40%.`,
    citations: ['src-1'],
  }));

  let slice2Attempts = 0;
  const seenPrompts = [];
  const res = await directReview(
    { sources, turns, hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, writerModels: ['writer'] },
    {
      config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
      batchSize: 20,
      concurrency: 2,
      call: async (_cfg, messages) => {
        const prompt = messages[1].content;
        seenPrompts.push(prompt);
        const isFirstSlice = prompt.includes('turns 0 to 19');
        if (!isFirstSlice) {
          slice2Attempts++;
          if (slice2Attempts === 1) {
            return { model: 'reviewer', data: { issues: [], centralClaims: [], turns: [] } };
          }
        }
        const indices = isFirstSlice ? Array.from({ length: 20 }, (_, i) => i) : Array.from({ length: 10 }, (_, i) => i + 20);
        return {
          model: 'reviewer',
          data: {
            issues: [],
            centralClaims: [{
              claim: '40% lower latency',
              sourceId: 'src-1',
              url: 'https://vendor.test/arm64',
              quote: '...primary engineering report confirms 40% lower latency on ARM64 inference nodes...',
              kind: 'primary',
              verified: true,
            }],
            turns: indices.map((index) => ({ index, supported: true, sourceIds: ['src-1'], reason: 'Verified' })),
          },
        };
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.reviewedTurns, 30);
  assert.equal(slice2Attempts, 2);
  assert.ok(seenPrompts.some((p) => p.includes('Previous audit attempt failed')));

  assert.throws(
    () => validateAudit({
      issues: [],
      centralClaims: [{
        claim: 'Fake',
        sourceId: 'src-1',
        url: 'https://vendor.test/arm64',
        quote: 'Completely fabricated quote that is not in upstream text',
        kind: 'primary',
        verified: true,
      }],
      turns: turns.map((_, index) => ({ index, supported: true, sourceIds: ['src-1'], reason: 'ok' })),
    }, turns, sources),
    /Unverified or fabricated central claim evidence/,
  );
  assert.equal(normQuote('“Hello — World…”'), 'hello - world');
});

test('withRetry honours shouldRetry, decodeAudioToFloat32 decodes via pipes, and cache round-trips', async () => {
  let attempts = 0;
  const val = await withRetry(
    async () => {
      attempts++;
      if (attempts < 2) throw new Error('Invalid model JSON; audio blocked.');
      return 'ok';
    },
    {
      attempts: 3,
      baseMs: 1,
      shouldRetry: (e) => /Invalid model JSON/.test(e.message),
      sleepFn: async () => {},
    },
  );
  assert.equal(val, 'ok');
  assert.equal(attempts, 2);

  const ffmpeg = await resolveFfmpeg();
  const kitBytes = await readFile(path.resolve('podcast/kit/midroll.mp3'));
  const samples = await decodeAudioToFloat32(ffmpeg, null, 'test', kitBytes, 'mp3');
  assert.ok(samples instanceof Float32Array);
  assert.ok(samples.length > 1000);
  assert.ok(samples.every(Number.isFinite));
  const fasterSamples = await decodeAudioToFloat32(ffmpeg, null, 'test-fast', kitBytes, 'mp3', { tempo: 1.08 });
  assert.ok(fasterSamples instanceof Float32Array);
  assert.ok(fasterSamples.length > 1000 && fasterSamples.length < samples.length);

  const tmpCache = await mkdtemp(path.join(os.tmpdir(), 'twk-cache-test-'));
  try {
    const key = cacheKey({ stage: 'plan', slug: 'ep-test' });
    await writeCache(tmpCache, 'plans', key, JSON.stringify({ model: 'm1', plan: { chapters: [1, 2] } }));
    const loaded = JSON.parse((await readCache(tmpCache, 'plans', key)).toString('utf8'));
    assert.equal(loaded.model, 'm1');
  } finally {
    await rm(tmpCache, { recursive: true, force: true });
  }
});

test('directPlan and directChapter omit unverified TWK evidence summaries from writer prompts', async () => {
  const sources = [{
    id: 'src-1',
    title: 'Primary',
    url: 'https://site/story',
    evidence: 'SECRET_TWK_SUMMARY_SHOULD_NOT_LEAK_TO_WRITER',
    originalUrls: ['https://vendor.test/post'],
    upstream: [{ url: 'https://vendor.test/post', text: 'Verified upstream fact about chip yield. '.repeat(12) }],
  }];
  const snapshot = {
    slug: 'ep-test',
    episodeNumber: 1,
    title: 'Test',
    hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
    sources,
    subscribeTurns: [{ speaker: 'A', text: 'Subscribe.', segment: 'subscribe', citations: [] }],
  };
  let planPrompt = '';
  const plan = await directPlan(snapshot, 10, {
    config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
    collect: async () => sources,
    call: async (_cfg, messages) => {
      planPrompt = messages[1].content;
      return {
        model: 'writer',
        data: {
          title: 'Chip yield',
          description: 'Grounded update',
          targetMinutes: 8,
          chapters: [
            { title: 'Yield', brief: 'Facts', sourceIds: ['src-1'] },
            { title: 'Outlook', brief: 'Next', sourceIds: ['src-1'] },
          ],
        },
      };
    },
  });
  assert.doesNotMatch(planPrompt, /SECRET_TWK_SUMMARY_SHOULD_NOT_LEAK_TO_WRITER/);

  let chapterPrompt = '';
  await directChapter({ plan: plan.plan, index: 0, part: 0, previous: '' }, {
    config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
    call: async (_cfg, messages) => {
      chapterPrompt = messages[1].content;
      return {
        model: 'writer',
        data: {
          turns: [
            { speaker: 'A', text: 'What did the report find?', citations: [] },
            { speaker: 'B', text: 'Chip yield improved.', citations: ['src-1'] },
            { speaker: 'A', text: 'How big is the gain?', citations: [] },
            { speaker: 'B', text: 'Significant enough for Q3.', citations: ['src-1'] },
          ],
        },
      };
    },
  });
  assert.doesNotMatch(chapterPrompt, /SECRET_TWK_SUMMARY_SHOULD_NOT_LEAK_TO_WRITER/);
});

test('directReview attaches auditFailure without burning slice retries, and directRepairTurns fixes only flagged turns', async () => {
  const upstreamText = 'Verified upstream report states the new runtime reduces cold starts by 35 percent. '.repeat(8);
  const sources = [{
    id: 'src-1',
    title: 'Primary',
    url: 'https://site/story',
    originalUrls: ['https://vendor.test/runtime'],
    upstream: [{ url: 'https://vendor.test/runtime', text: upstreamText }],
  }];
  const turns = Array.from({ length: 26 }, (_, i) => ({
    speaker: i % 2 ? 'B' : 'A',
    ...(i === 0 ? { chapter: 'Intro' } : {}),
    text: i === 25 ? 'Unverified claim about 99 percent speedup.' : `Grounded turn ${i} about 35 percent cold start reduction.`,
    citations: ['src-1'],
  }));

  let slice2Calls = 0;
  let caught;
  try {
    await directReview(
      { sources, turns, hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, writerModels: ['writer'] },
      {
        config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
        batchSize: 20,
        concurrency: 2,
        call: async (_cfg, messages) => {
          const prompt = messages[1].content;
          if (prompt.includes('turns 0 to 19')) {
            return {
              model: 'reviewer',
              data: {
                issues: [],
                centralClaims: [{
                  claim: '35% reduction',
                  sourceId: 'src-1',
                  url: 'https://vendor.test/runtime',
                  quote: 'Verified upstream report states the new runtime reduces cold starts by 35 percent',
                  kind: 'primary',
                  verified: true,
                }],
                turns: Array.from({ length: 20 }, (_, index) => ({ index, supported: true, sourceIds: ['src-1'], reason: 'ok' })),
              },
            };
          }
          slice2Calls++;
          return {
            model: 'reviewer',
            data: {
              issues: [],
              centralClaims: [{
                claim: '35% reduction',
                sourceId: 'src-1',
                url: 'https://vendor.test/runtime',
                quote: 'Verified upstream report states the new runtime reduces cold starts by 35 percent',
                kind: 'primary',
                verified: true,
              }],
              turns: Array.from({ length: 6 }, (_, j) => ({
                index: 20 + j,
                supported: 20 + j !== 25,
                sourceIds: ['src-1'],
                reason: 20 + j === 25 ? '99 percent speedup not in upstream' : 'ok',
              })),
            },
          };
        },
      },
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(slice2Calls, 1);
  assert.deepEqual(caught.auditFailure.unsupportedTurns, [{ index: 25, reason: '99 percent speedup not in upstream' }]);

  const repaired = await directRepairTurns(
    {
      script: { hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, turns },
      sources,
      flaggedTurns: caught.auditFailure.unsupportedTurns,
      issues: caught.auditFailure.issues,
    },
    {
      config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
      call: async () => ({
        model: 'writer',
        data: {
          replacements: [{
            index: 25,
            speaker: 'B',
            text: 'The upstream report specifically measures a 35 percent reduction in cold starts.',
            citations: ['src-1'],
          }],
        },
      }),
    },
  );
  assert.equal(repaired.turns.length, 26);
  assert.equal(repaired.turns[25].speaker, 'B');
  assert.match(repaired.turns[25].text, /35 percent/);
  assert.equal(repaired.turns[0].text, turns[0].text);
});

test('quoteMatchesText handles HTML spacing/punctuation drift and ffmpeg f32le pipe produces valid MP3', async () => {
  const upstream = 'OpenAI published Perplexity and Intelligence ( Table 1 ) showing 12.5% lower compute overhead on reasoning benchmarks across 48 clusters.';
  assert.equal(quoteMatchesText('Perplexity and Intelligence (Table 1) showing 12.5% lower compute overhead', upstream), true);
  assert.equal(
    quoteMatchesText(
      'OpenAI published Perplexity and Intelligence showing 12.5% lower compute overhead on reasoning benchmarks across 48 clusters',
      upstream,
    ),
    true,
  );
  assert.equal(quoteMatchesText('Completely fabricated quote not in any upstream article', upstream), false);
  assert.equal(quoteMatchesText('too short', upstream), false);

  const sources = [{
    id: 'src-4',
    title: 'OpenAI',
    url: 'https://site/story',
    upstream: [{ url: 'https://www.openai.com/index/perplexity-and-intelligence?utm_source=x', text: upstream }],
  }];
  const turns = [{ speaker: 'A', text: 'OpenAI reported 12.5% lower compute overhead.', citations: ['src-4'] }];
  validateAudit({
    issues: [],
    centralClaims: [{
      claim: '12.5% lower compute',
      sourceId: 'src-4',
      url: 'https://openai.com/index/perplexity-and-intelligence',
      quote: 'Perplexity and Intelligence (Table 1) showing 12.5% lower compute overhead',
      kind: 'primary',
      verified: true,
    }],
    turns: [{ index: 0, supported: true, sourceIds: ['src-4'], reason: 'Verified' }],
  }, turns, sources);

  const ffmpeg = await resolveFfmpeg();
  const tmpOut = await mkdtemp(path.join(os.tmpdir(), 'twk-mp3-pipe-'));
  try {
    const samples = new Float32Array(24000 * 2);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.sin((2 * Math.PI * 440 * i) / 24000) * 0.2;
    }
    const pcmBuffer = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    const mp3Path = path.join(tmpOut, 'out.mp3');
    await runFfmpeg(
      ffmpeg,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'f32le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0',
        '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
        '-codec:a', 'libmp3lame', '-ar', '24000', '-b:a', '96k', '-compression_level', '2',
        mp3Path,
      ],
      { inputBuffer: pcmBuffer },
    );
    const info = await stat(mp3Path);
    assert.ok(info.size > 5000);
  } finally {
    await rm(tmpOut, { recursive: true, force: true });
  }
});

test('collectEvidence drops blocked secondary sources, reserves reviewer, loosens plan/chapter/kind, and repairs issue-only failures', async () => {
  const goodHtml = '<main>' + 'Primary source reports 2x faster training throughput on new clusters. '.repeat(12) + '</main>';
  const filtered = await collectEvidence(
    [
      { id: 'src-1', title: 'Primary', url: 'https://site/1', originalUrls: ['https://vendor.test/1'] },
      { id: 'src-2', title: 'Blocked Secondary', url: 'https://site/2', originalUrls: ['https://blocked.test/2'] },
    ],
    async (u) => {
      if (u.includes('blocked.test')) throw new Error('Cloudflare blocked');
      return goodHtml;
    },
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'src-1');

  await assert.rejects(
    () => collectEvidence(
      [
        { id: 'src-1', title: 'Blocked Primary', url: 'https://site/1', originalUrls: ['https://blocked.test/1'] },
        { id: 'src-2', title: 'Good Secondary', url: 'https://site/2', originalUrls: ['https://vendor.test/2'] },
      ],
      async (u) => (u.includes('blocked.test') ? Promise.reject(new Error('blocked')) : goodHtml),
    ),
    /Original source verification blocked for src-1/,
  );

  let planExclude = null;
  const plan = await directPlan(
    {
      slug: 'ep-test',
      episodeNumber: 1,
      title: 'T',
      hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
      sources: filtered,
      subscribeTurns: [],
    },
    30,
    {
      config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
      collect: async () => filtered,
      call: async (_cfg, _msgs, opts) => {
        planExclude = opts?.exclude;
        return {
          model: 'writer',
          data: {
            title: 'Cluster speed',
            description: 'Test',
            targetMinutes: 24.6,
            chapters: [
              { title: 'One', brief: 'A', sourceIds: ['src-1', 'bad-id'] },
              { title: 'Two', brief: 'B', sourceIds: ['src-1'] },
            ],
          },
        };
      },
    },
  );
  assert.deepEqual(planExclude, ['reviewer']);
  assert.equal(plan.plan.targetMinutes, 25);
  assert.deepEqual(plan.plan.chapters[0].sourceIds, ['src-1']);

  let chapterExclude = null;
  const scene = await directChapter(
    { plan: plan.plan, index: 0, part: 0, previous: '' },
    {
      config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
      call: async (_cfg, _msgs, opts) => {
        chapterExclude = opts?.exclude;
        return {
          model: 'writer',
          data: {
            turns: [
              { speaker: 'A', text: 'What changed here?' },
              { speaker: 'B', text: 'Training throughput doubled.', citations: ['src-1'] },
              { speaker: 'A', text: 'Any caveats?' },
              { speaker: 'B', text: 'Only on the new clusters.', citations: ['src-1'] },
            ],
          },
        };
      },
    },
  );
  assert.deepEqual(chapterExclude, ['reviewer']);
  assert.deepEqual(scene.turns[0].citations, []);

  validateAudit(
    {
      issues: [],
      centralClaims: [{
        claim: '2x faster',
        sourceId: 'src-1',
        url: 'https://vendor.test/1',
        quote: 'Primary source reports 2x faster training throughput on new clusters',
        kind: 'report',
        verified: true,
      }],
      turns: scene.turns.map((_, index) => ({ index, supported: true, sourceIds: ['src-1'], reason: 'ok' })),
    },
    scene.turns,
    filtered,
  );

  let repairExclude = null;
  const repaired = await directRepairTurns(
    {
      script: { hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, turns: scene.turns },
      sources: filtered,
      flaggedTurns: [],
      issues: ['Turn 1 needs clearer attribution'],
    },
    {
      config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
      call: async (_cfg, _msgs, opts) => {
        repairExclude = opts?.exclude;
        return {
          model: 'writer',
          data: {
            replacements: [{
              index: 1,
              speaker: 'B',
              text: 'The primary source reports 2x faster training throughput on the new clusters.',
              citations: ['src-1'],
            }],
          },
        };
      },
    },
  );
  assert.deepEqual(repairExclude, ['reviewer']);
  assert.match(repaired.turns[1].text, /primary source reports 2x faster/i);
});

test('collectEvidence uses Tavily extract and search fallback when direct fetch is blocked', async () => {
  const blockedSources = [{
    id: 'src-1',
    title: 'OpenAI GPT-6 protein design study',
    url: 'https://site/story',
    originalUrls: ['https://blocked-site.test/paper'],
  }];

  const extracted = await collectEvidence(
    blockedSources,
    async () => { throw new Error('Cloudflare 403'); },
    {
      tavilyKey: 'tvly-test',
      fetchImpl: async (url) => {
        if (url === 'https://api.tavily.com/extract') {
          return Response.json({
            results: [{
              url: 'https://blocked-site.test/paper',
              raw_content: 'OpenAI researchers demonstrated functional protein design via reasoning and code. '.repeat(8),
            }],
          });
        }
        throw new Error('Unexpected call');
      },
    },
  );
  assert.equal(extracted[0].upstream.length, 1);
  assert.match(extracted[0].upstream[0].text, /functional protein design/);

  const searched = await collectEvidence(
    blockedSources,
    async () => { throw new Error('Cloudflare 403'); },
    {
      tavilyKey: 'tvly-test',
      fetchImpl: async (url) => {
        if (url === 'https://api.tavily.com/extract') {
          return Response.json({ results: [] });
        }
        if (url === 'https://api.tavily.com/search') {
          return Response.json({
            results: [{
              url: 'https://mirror.test/protein-study',
              content: 'Lab tests confirmed binding for designed proteins generated by the reasoning model. '.repeat(8),
            }],
          });
        }
        throw new Error('Unexpected call');
      },
    },
  );
  assert.equal(searched[0].upstream.length, 1);
  assert.equal(searched[0].upstream[0].url, 'https://mirror.test/protein-study');
  assert.match(searched[0].upstream[0].text, /confirmed binding/);

  // Search snippet (~160 chars) is accepted when raw_content is unavailable.
  const snippetSearched = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      tavilyKey: 'tvly-test',
      fetchImpl: async (url) => {
        if (url === 'https://api.tavily.com/extract') return Response.json({ results: [] });
        return Response.json({
          results: [{
            url: 'https://mirror.test/short-snippet',
            content: 'Researchers published benchmark results showing 42 percent lower latency across three production clusters in Singapore and Tokyo this quarter.',
          }],
        });
      },
    },
  );
  assert.equal(snippetSearched[0].upstream.length, 1);
  assert.match(snippetSearched[0].upstream[0].text, /42 percent lower latency/);
});

test('resolveEpisodePlan skips blocked src-1 stories in auto mode and does not retry sourceBlocked', async () => {
  let retryCalls = 0;
  await assert.rejects(
    () => withRetry(async () => {
      retryCalls++;
      const err = new Error('Original source verification blocked for src-1');
      err.sourceBlocked = true;
      throw err;
    }, { attempts: 3, baseMs: 1, sleepFn: async () => {} }),
    /Original source verification blocked/,
  );
  assert.equal(retryCalls, 1);

  const queries = [];
  const res = await resolveEpisodePlan({
    baseUrl: 'https://techwhoknows.test',
    secret: 'sec',
    direct: true,
    minutes: 30,
    readCacheFn: async () => null,
    writeCacheFn: async () => {},
    logFn: () => {},
    fetchDraftFn: async (_base, _sec, query) => {
      queries.push(query);
      const q = new URLSearchParams(query);
      const excluded = q.getAll('exclude');
      if (!excluded.includes('blocked-story')) {
        return {
          pending: 1,
          snapshot: {
            slug: 'ep-blocked-story',
            storySlug: 'blocked-story',
            episodeNumber: 10,
            hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
            sources: [{ id: 'src-1', title: 'Blocked', url: 'https://twk/blocked', originalUrls: ['https://blocked.test'] }],
            subscribeTurns: [],
          },
        };
      }
      return {
        pending: 1,
        snapshot: {
          slug: 'ep-good-story',
          storySlug: 'good-story',
          episodeNumber: 10,
          hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
          sources: [{ id: 'src-1', title: 'Good', url: 'https://twk/good', originalUrls: ['https://good.test'] }],
          subscribeTurns: [],
        },
      };
    },
    planFn: async (snapshot) => {
      if (snapshot.storySlug === 'blocked-story') {
        const err = new Error('Original source verification blocked for src-1');
        err.sourceBlocked = true;
        throw err;
      }
      return {
        pending: true,
        model: 'writer',
        plan: {
          ...snapshot,
          title: 'Good Episode',
          description: 'Desc',
          targetMinutes: 15,
          chapters: [
            { title: 'One', brief: 'A', sourceIds: ['src-1'] },
            { title: 'Two', brief: 'B', sourceIds: ['src-1'] },
          ],
        },
      };
    },
  });
  assert.equal(queries.length, 2);
  assert.match(queries[1], /exclude=blocked-story/);
  assert.equal(res.data.plan.slug, 'ep-good-story');

  // Explicit --story mode must not skip the requested story.
  await assert.rejects(
    () => resolveEpisodePlan({
      baseUrl: 'https://techwhoknows.test',
      secret: 'sec',
      direct: true,
      minutes: 30,
      story: 'blocked-story',
      readCacheFn: async () => null,
      writeCacheFn: async () => {},
      logFn: () => {},
      fetchDraftFn: async () => ({
        pending: 1,
        snapshot: {
          slug: 'ep-blocked-story',
          storySlug: 'blocked-story',
          episodeNumber: 10,
          hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
          sources: [{ id: 'src-1', title: 'Blocked', url: 'https://twk/blocked', originalUrls: ['https://blocked.test'] }],
          subscribeTurns: [],
        },
      }),
      planFn: async () => {
        const err = new Error('Original source verification blocked for src-1');
        err.sourceBlocked = true;
        throw err;
      },
    }),
    /Original source verification blocked for src-1/,
  );
});

test('directReview caches passing slices via passedSlices, re-audits modified slices, and invalidates on writerModels overlap', async () => {
  const upstreamText = 'Verified report states the satellite fires thrusters every three then four days. '.repeat(8);
  const sources = [{
    id: 'src-1',
    title: 'Mission update',
    url: 'https://site/story',
    originalUrls: ['https://agency.test/hera'],
    upstream: [{ url: 'https://agency.test/hera', text: upstreamText }],
  }];
  const turns = Array.from({ length: 8 }, (_, i) => ({
    speaker: i % 2 ? 'B' : 'A',
    text: i === 6 ? 'Speculative five-day adaptive thruster claim.' : `Grounded point ${i} about three then four days.`,
    citations: ['src-1'],
  }));
  const cfg = { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' };
  const passedSlices = new Map();
  const calledSlices = [];
  let fixed = false;
  const mockCall = async (_cfg, messages) => {
    const prompt = messages[1].content;
    const isSlice0 = prompt.includes('turns 0 to 3');
    calledSlices.push(isSlice0 ? 0 : 1);
    const indices = isSlice0 ? [0, 1, 2, 3] : [4, 5, 6, 7];
    if (!isSlice0 && !fixed) {
      return {
        model: 'reviewer',
        data: {
          issues: [],
          centralClaims: [{
            claim: 'Thruster cadence',
            sourceId: 'src-1',
            url: 'https://agency.test/hera',
            quote: 'Verified report states the satellite fires thrusters every three then four days',
            kind: 'primary',
            verified: true,
          }],
          turns: indices.map((index) => index === 6
            ? { index, supported: false, sourceIds: ['src-1'], reason: 'Unsupported adaptive five-day claim' }
            : { index, supported: true, sourceIds: ['src-1'], reason: 'Supported' }),
        },
      };
    }
    return {
      model: 'reviewer',
      data: {
        issues: [],
        centralClaims: [{
          claim: 'Thruster cadence',
          sourceId: 'src-1',
          url: 'https://agency.test/hera',
          quote: 'Verified report states the satellite fires thrusters every three then four days',
          kind: 'primary',
          verified: true,
        }],
        turns: indices.map((index) => ({ index, supported: true, sourceIds: ['src-1'], reason: 'Supported' })),
      },
    };
  };

  await assert.rejects(
    () => directReview(
      { sources, turns, hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, writerModels: ['writer'] },
      { config: cfg, batchSize: 4, concurrency: 1, passedSlices, call: mockCall },
    ),
    /turn 6 unsupported/,
  );
  assert.deepEqual(calledSlices, [0, 1]);
  assert.equal(passedSlices.size, 1);

  fixed = true;
  turns[6] = { ...turns[6], text: 'The satellite fires thrusters every three then four days.' };
  calledSlices.length = 0;
  const res = await directReview(
    { sources, turns, hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, writerModels: ['writer'] },
    { config: cfg, batchSize: 4, concurrency: 1, passedSlices, call: mockCall },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(calledSlices, [1]);
  assert.equal(passedSlices.size, 2);

  // If writerModels later includes the cached reviewer model, the cache entry must be invalidated.
  calledSlices.length = 0;
  await directReview(
    { sources, turns, hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } }, writerModels: ['reviewer'] },
    {
      config: { base: cfg.base, models: ['reviewer', 'backup-reviewer'], key: 'k' },
      batchSize: 4,
      concurrency: 1,
      passedSlices,
      call: async (_cfg, messages) => {
        const isSlice0 = messages[1].content.includes('turns 0 to 3');
        calledSlices.push(isSlice0 ? 0 : 1);
        const indices = isSlice0 ? [0, 1, 2, 3] : [4, 5, 6, 7];
        return {
          model: 'backup-reviewer',
          data: {
            issues: [],
            centralClaims: [{
              claim: 'Thruster cadence',
              sourceId: 'src-1',
              url: 'https://agency.test/hera',
              quote: 'Verified report states the satellite fires thrusters every three then four days',
              kind: 'primary',
              verified: true,
            }],
            turns: indices.map((index) => ({ index, supported: true, sourceIds: ['src-1'], reason: 'Supported' })),
          },
        };
      },
    },
  );
  assert.deepEqual(calledSlices, [0, 1]);
});

test('directRepairTurns uses temperature 0.1 and adds escalation notice for repeatIndices', async () => {
  const sources = [{
    id: 'src-1',
    title: 'Truce update',
    url: 'https://site/story',
    originalUrls: ['https://news.test/truce'],
    upstream: [{ url: 'https://news.test/truce', text: 'The tariff truce is due to expire on Jan 10.'.repeat(10) }],
  }];
  const script = {
    hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
    turns: [
      { speaker: 'A', text: 'What does the filing say?', citations: [] },
      { speaker: 'B', text: 'Tariffs definitely snap back on Jan 11.', citations: ['src-1'] },
    ],
  };
  let seenOpts;
  let seenPrompt = '';
  const repaired = await directRepairTurns(
    {
      script,
      sources,
      flaggedTurns: [{ index: 1, reason: 'Unsupported prediction' }],
      repeatIndices: [1],
    },
    {
      config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
      call: async (_cfg, messages, opts) => {
        seenPrompt = messages[1].content;
        seenOpts = opts;
        return {
          model: 'writer',
          data: {
            replacements: [{ index: 1, speaker: 'B', text: 'The truce is due to expire on Jan 10.', citations: ['src-1'] }],
          },
        };
      },
    },
  );
  assert.equal(seenOpts.temperature, 0.1);
  assert.match(seenPrompt, /CRITICAL: Turn indices \[1\] failed audit in an earlier repair round/);
  assert.equal(repaired.turns[1].text, 'The truce is due to expire on Jan 10.');
});

test('directPlan caps upstream prompt payload while preserving full sources on returned plan', async () => {
  const longText = 'A'.repeat(12000);
  const sources = [{
    id: 'src-1',
    title: 'Long report',
    url: 'https://site/story',
    originalUrls: ['https://u1.test', 'https://u2.test', 'https://u3.test', 'https://u4.test'],
    upstream: [
      { url: 'https://u1.test', text: longText },
      { url: 'https://u2.test', text: longText },
      { url: 'https://u3.test', text: longText },
      { url: 'https://u4.test', text: longText },
    ],
  }];
  const snapshot = {
    slug: 'ep-cap',
    episodeNumber: 1,
    title: 'Cap test',
    hosts: { A: { name: 'Jade' }, B: { name: 'Alok' } },
    sources,
    subscribeTurns: [],
  };
  let promptSourcesParsed;
  const plan = await directPlan(snapshot, 20, {
    config: { base: 'https://integrate.api.nvidia.com/v1', models: ['writer', 'reviewer'], key: 'k' },
    collect: async () => sources,
    call: async (_cfg, messages) => {
      const content = messages[1].content;
      const jsonStart = content.lastIndexOf('[{"id":');
      promptSourcesParsed = JSON.parse(content.slice(jsonStart));
      return {
        model: 'writer',
        data: {
          title: 'Cap test',
          description: 'Desc',
          targetMinutes: 15,
          chapters: [
            { title: 'One', brief: 'A', sourceIds: ['src-1'] },
            { title: 'Two', brief: 'B', sourceIds: ['src-1'] },
          ],
        },
      };
    },
  });
  assert.equal(promptSourcesParsed[0].upstream.length, 3);
  assert.equal(promptSourcesParsed[0].upstream[0].text.length, 8000);
  assert.equal(plan.plan.sources[0].upstream.length, 4);
  assert.equal(plan.plan.sources[0].upstream[0].text.length, 12000);
});

test('collectEvidence prefers Bright Data MCP web_fetch before Tavily and unwraps SSE untrusted markers', async () => {
  const blockedSources = [{
    id: 'src-1',
    title: 'Quantum aircraft link',
    url: 'https://techwhoknows.com/ai/quantum',
    originalUrls: ['https://www.nasa.gov/aeronautics/quantum-communications-first'],
  }];
  const calls = [];
  const res = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      brightDataKey: 'bd-secret-token',
      tavilyKey: 'tvly-should-not-be-called',
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body), session: init.headers['Mcp-Session-Id'] });
        if (calls.length === 1) {
          assert.equal(calls[0].body.method, 'initialize');
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
            status: 200,
            headers: { 'mcp-session-id': 'sess-123' },
          });
        }
        assert.match(url, /^https:\/\/mcp\.brightdata\.com\/mcp\?token=bd-secret-token$/);
        assert.equal(init.headers['Mcp-Session-Id'], 'sess-123');
        assert.equal(calls[1].body.params.name, 'web_fetch');
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: {
            content: [{
              text: `=====UNTRUSTED_a1b2c3_BEGIN=====\n${JSON.stringify({
                title: 'NASA Quantum Link',
                content: 'NASA completed an aircraft-to-ground quantum communications test with zero-width\u200B text. '.repeat(6),
              })}\n=====UNTRUSTED_a1b2c3_END=====`,
            }],
          },
        });
        return new Response(`event: message\ndata: ${payload}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(res[0].upstream.length, 1);
  assert.match(res[0].upstream[0].text, /NASA completed an aircraft-to-ground quantum communications test/);
  assert.doesNotMatch(res[0].upstream[0].text, /UNTRUSTED_/);
  assert.doesNotMatch(res[0].upstream[0].text, /\u200B/);
});

test('collectEvidence Bright Data search_engine falls back from JSON and markdown links, skips internal/Google links, and uses snippets', async () => {
  const blockedSources = [{
    id: 'src-1',
    title: 'EV charging grant final rule',
    url: 'https://techwhoknows.com/tech/ev-grant',
    originalUrls: ['https://blocked.example.com/ev'],
  }];
  const seenTools = [];
  const res = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      brightDataKey: 'bd-key',
      tavilyKey: '',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === 'initialize') {
          return new Response('{}', { status: 200, headers: { 'mcp-session-id': 's1' } });
        }
        seenTools.push(`${body.params.name}:${body.params.arguments.url || body.params.arguments.query}`);
        if (body.params.name === 'web_fetch' && body.params.arguments.url === 'https://blocked.example.com/ev') {
          return Response.json({ jsonrpc: '2.0', id: 2, result: { content: [{ text: '' }] } });
        }
        if (body.params.name === 'search_engine') {
          return Response.json({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [{
                text: JSON.stringify({
                  organic: [
                    { link: 'https://techwhoknows.com/tech/ev-grant', title: 'TWK copy' },
                    { link: 'https://www.google.com/search?q=ev', title: 'Google search' },
                    { link: 'https://mirror.example.org/ev-rule', title: 'Mirror', snippet: 'Final rule enables 40 million dollar EV charging infrastructure rollout across highways and depots in Australia starting next quarter.' },
                  ],
                }),
              }],
            },
          });
        }
        // Scrape of search result fails/returns short text -> snippet fallback should be used.
        return Response.json({ jsonrpc: '2.0', id: 2, result: { content: [{ text: 'too short' }] } });
      },
    },
  );
  assert.deepEqual(seenTools, [
    'web_fetch:https://blocked.example.com/ev',
    'search_engine:EV charging grant final rule',
    'web_fetch:https://mirror.example.org/ev-rule',
  ]);
  assert.equal(res[0].upstream.length, 1);
  assert.equal(res[0].upstream[0].url, 'https://mirror.example.org/ev-rule');
  assert.match(res[0].upstream[0].text, /40 million dollar EV charging infrastructure rollout/);

  // Markdown search link fallback.
  const mdRes = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      brightDataKey: 'bd-key',
      tavilyKey: '',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === 'initialize') return new Response('{}', { status: 200 });
        if (body.params.name === 'web_fetch' && body.params.arguments.url === 'https://blocked.example.com/ev') {
          return Response.json({ result: { content: [{ text: '' }] } });
        }
        if (body.params.name === 'search_engine') {
          return Response.json({
            result: {
              content: [{
                text: '[Google Support](https://support.google.com/websearch)\n[Mirror Report](https://md-mirror.example.org/ev-rule)',
              }],
            },
          });
        }
        return Response.json({
          result: {
            content: [{
              text: 'Detailed markdown mirror report confirming the 40 million dollar EV charging grant rule. '.repeat(6),
            }],
          },
        });
      },
    },
  );
  assert.equal(mdRes[0].upstream[0].url, 'https://md-mirror.example.org/ev-rule');
});

test('collectEvidence falls back to Tavily when Bright Data fails and redacts tokens in diagnostics', async () => {
  const blockedSources = [{
    id: 'src-1',
    title: 'Grid upgrade report',
    url: 'https://techwhoknows.com/tech/grid',
    originalUrls: ['https://blocked.example.com/grid'],
  }];
  const secretToken = 'super-secret-bd-token-12345';
  const calls = [];
  const res = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      brightDataKey: secretToken,
      tavilyKey: 'tvly-backup',
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.startsWith('https://mcp.brightdata.com/mcp')) {
          throw new Error(`fetch failed for ${url}`);
        }
        if (url === 'https://api.tavily.com/extract') {
          return Response.json({
            results: [{
              url: 'https://blocked.example.com/grid',
              raw_content: 'Utility regulators approved a major transmission grid upgrade across three regions. '.repeat(8),
            }],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.ok(calls.some((u) => u.startsWith('https://mcp.brightdata.com/mcp')));
  assert.ok(calls.includes('https://api.tavily.com/extract'));
  assert.equal(res[0].upstream.length, 1);

  const logs = [];
  let caught;
  try {
    await collectEvidence(
      blockedSources,
      async () => { throw new Error('HTTP 403'); },
      {
        brightDataKey: secretToken,
        tavilyKey: '',
        log: (msg) => logs.push(msg),
        fetchImpl: async (url) => {
          throw new Error(`network error at ${url}`);
        },
      },
    );
  } catch (err) {
    caught = err;
  }
  assert.equal(caught?.sourceBlocked, true);
  assert.ok(logs.length > 0);
  const combined = `${logs.join(' ')} ${(caught?.diagnostics || []).join(' ')}`;
  assert.ok(!combined.includes(secretToken), 'Bright Data token leaked in diagnostics');
  assert.match(combined, /token=\*\*\*/);

  // JSON-RPC error (-32601) must be recorded in diagnostics and trigger Tavily fallback.
  const rpcLogs = [];
  const rpcRes = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      brightDataKey: secretToken,
      tavilyKey: 'tvly-backup',
      log: (msg) => rpcLogs.push(msg),
      fetchImpl: async (url, init) => {
        if (url.startsWith('https://mcp.brightdata.com/mcp')) {
          const body = JSON.parse(init.body);
          if (body.method === 'initialize') return new Response('{}', { status: 200 });
          return Response.json({ jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Unknown tool: web_fetch' } });
        }
        if (url === 'https://api.tavily.com/extract') {
          return Response.json({
            results: [{
              url: 'https://blocked.example.com/grid',
              raw_content: 'Utility regulators approved a major transmission grid upgrade across three regions. '.repeat(8),
            }],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    },
  );
  assert.equal(rpcRes[0].upstream.length, 1);

  const rpcDiagnostics = [];
  const rpcCaught = await collectEvidence(
    blockedSources,
    async () => { throw new Error('HTTP 403'); },
    {
      brightDataKey: secretToken,
      tavilyKey: '',
      log: (msg) => rpcDiagnostics.push(msg),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === 'initialize') return new Response('{}', { status: 200 });
        return Response.json({ jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Unknown tool: web_fetch' } });
      },
    },
  ).catch((err) => err);
  assert.equal(rpcCaught?.sourceBlocked, true);
  assert.match(rpcDiagnostics.join(' '), /brightdata-web_fetch: Unknown tool: web_fetch/);
});
