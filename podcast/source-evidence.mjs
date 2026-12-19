import https from 'node:https';
import dns from 'node:dns';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';

export function publicIPv4(ip) {
  if (isIP(ip) !== 4) return false;
  const [a, b, c] = ip.split('.').map(Number);
  return !([0, 10, 127].includes(a) || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && [18, 19].includes(b)) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
}

const NAMED_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  ndash: '-',
  mdash: '-',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  hellip: '...',
};

export function decodeHtmlEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

export function extractReadableText(html) {
  const stripBoilerplate = (raw) =>
    decodeHtmlEntities(
      String(raw || '')
        .replace(/<(script|style|noscript|svg|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' '),
    )
      .replace(/\s+/g, ' ')
      .trim();

  const articleMatches = [...String(html || '').matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  if (articleMatches.length) {
    const focused = stripBoilerplate(articleMatches.map((m) => m[2]).join(' '));
    if (focused.length >= 500) return focused.slice(0, 16000);
  }
  return stripBoilerplate(html).slice(0, 16000);
}

/** Resolve and pin a public address on each hop; no cookies or credentials. */
export function readPublicPage(raw, hops = 0) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || hops > 3) {
    return Promise.reject(new Error('Unsafe source URL'));
  }
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        timeout: 10000,
        autoSelectFamily: false,
        lookup: (host, options, done) =>
          dns.lookup(host, { family: 4 }, (err, address, family) => {
            if (err) return done(err);
            if (!publicIPv4(address)) return done(new Error('Private source address blocked'));
            done(null, address, family);
          }),
        headers: {
          'user-agent': 'TechWhoKnows-Podcast/1.0 (+https://techwhoknows.com)',
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
          'accept-language': 'en-US,en;q=0.9',
        },
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
          res.resume();
          if (!res.headers.location) return reject(new Error('Redirect missing'));
          return resolve(readPublicPage(new URL(res.headers.location, url).href, hops + 1));
        }
        const contentType = res.headers['content-type'] || '';
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Source unavailable (HTTP ${res.statusCode})`));
        }
        if (!/(?:text\/(?:html|plain)|application\/xhtml\+xml)/i.test(contentType)) {
          res.resume();
          return reject(new Error(`Unsupported content-type (${contentType.split(';')[0].trim() || 'unknown'})`));
        }
        let bytes = 0;
        let settled = false;
        const chunks = [];
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          fn(val);
        };
        res.on('data', (c) => {
          if (settled) return;
          bytes += c.length;
          if (bytes > 1500000) {
            finish(resolve, Buffer.concat(chunks).toString('utf8'));
            request.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('error', (err) => finish(reject, err));
        res.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
      },
    );
    request.setTimeout(15000, () => request.destroy(new Error('Source timeout')));
    request.on('error', reject);
  });
}

const BOT_BLOCK_RE = /just a moment|verify you are human|access denied|enable javascript|attention required! \| cloudflare/i;
const BRIGHTDATA_MCP_ENDPOINT = 'https://mcp.brightdata.com/mcp';

/** Strips invisible zero-width/bidi characters and control chars from untrusted external text. */
export function sanitiseExternalText(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .trim();
}

/** Strips Bright Data's untrusted-content wrapper markers and sanitises the inner payload. */
export function unwrapBrightDataText(raw) {
  const s = String(raw || '');
  const begin = s.match(/=====UNTRUSTED_[a-f0-9]+_BEGIN=====\r?\n/i);
  const end = s.match(/\r?\n=====UNTRUSTED_[a-f0-9]+_END=====/i);
  if (begin?.index !== undefined && end?.index !== undefined && end.index > begin.index) {
    return sanitiseExternalText(s.slice(begin.index + begin[0].length, end.index));
  }
  return sanitiseExternalText(s);
}

/** Parses either a plain JSON MCP response body or an SSE `data:` event stream. */
export function parseBrightDataMcpBody(body) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  for (let i = dataLines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(dataLines[i]);
    } catch {
      // Keep scanning backwards for a valid JSON event payload.
    }
  }
  return null;
}

function redactToken(msg) {
  return String(msg || 'error').replace(/token=[^&\s"']+/gi, 'token=***');
}

function extractExternalUrls(source, max = 5) {
  return [...new Set(source.originalUrls || [])]
    .filter((raw) => {
      try {
        const u = new URL(raw);
        return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname !== 'techwhoknows.com' && !u.hostname.endsWith('.techwhoknows.com');
      } catch {
        return false;
      }
    })
    .slice(0, max);
}

function isUsableBrightDataSearchUrl(rawUrl) {
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'techwhoknows.com' || host.endsWith('.techwhoknows.com')) return false;
    if (host === 'accounts.google.com' || host === 'support.google.com' || host === 'policies.google.com') return false;
    if ((host === 'google.com' || host === 'www.google.com') && u.pathname.startsWith('/search')) return false;
    return true;
  } catch {
    return false;
  }
}

function parseBrightDataSearchResults(inner) {
  const seen = new Set();
  const out = [];
  try {
    const obj = JSON.parse(inner);
    const items = [...(obj?.organic ?? []), ...(obj?.news ?? []), ...(obj?.results ?? [])];
    for (const item of items) {
      const candidateUrl = typeof item?.link === 'string' ? item.link : typeof item?.url === 'string' ? item.url : '';
      if (!candidateUrl || !isUsableBrightDataSearchUrl(candidateUrl) || seen.has(candidateUrl)) continue;
      seen.add(candidateUrl);
      const snippet = item?.snippet ?? item?.description;
      out.push({
        url: candidateUrl,
        snippet: typeof snippet === 'string' && snippet.trim() ? snippet.trim() : '',
      });
      if (out.length >= 6) break;
    }
    return out;
  } catch {
    const linkRe = /\[([^\]\n]{3,200})\]\((https?:\/\/[^\s)]+)\)/g;
    let match;
    while ((match = linkRe.exec(inner)) !== null) {
      const candidateUrl = match[2].trim();
      if (!isUsableBrightDataSearchUrl(candidateUrl) || seen.has(candidateUrl)) continue;
      seen.add(candidateUrl);
      out.push({ url: candidateUrl, snippet: '' });
      if (out.length >= 6) break;
    }
    return out;
  }
}

export async function fetchBrightDataFallback(source, { apiKey = process.env.BRIGHTDATA_API_KEY, fetchImpl = fetch, diagnostics = [] } = {}) {
  const token = String(apiKey || '').trim();
  if (!token) {
    diagnostics.push('brightdata: BRIGHTDATA_API_KEY unset');
    return [];
  }

  const endpoint = `${BRIGHTDATA_MCP_ENDPOINT}?token=${encodeURIComponent(token)}`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };

  let sessionId = null;
  try {
    const initRes = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'twk-podcast', version: '1.0' },
        },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!initRes.ok) {
      diagnostics.push(`brightdata-init: HTTP ${initRes.status}`);
      await initRes.body?.cancel().catch(() => {});
      return [];
    }
    sessionId = initRes.headers?.get?.('mcp-session-id') || null;
    await initRes.text().catch(() => {});
  } catch (err) {
    diagnostics.push(`brightdata-init: ${redactToken(err?.message)}`);
    return [];
  }

  const callTool = async (toolName, args) => {
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          ...headers,
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) {
        diagnostics.push(`brightdata-${toolName}: HTTP ${res.status}`);
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const parsed = parseBrightDataMcpBody(await res.text());
      if (parsed?.error) {
        diagnostics.push(`brightdata-${toolName}: ${redactToken(parsed.error.message || `error ${parsed.error.code || ''}`)}`);
        return null;
      }
      if (parsed?.result?.isError) {
        diagnostics.push(`brightdata-${toolName}: ${redactToken(parsed.result?.content?.[0]?.text || 'tool error').slice(0, 120)}`);
        return null;
      }
      const text = parsed?.result?.content?.[0]?.text;
      if (typeof text !== 'string' || !text.trim()) return null;
      return unwrapBrightDataText(text);
    } catch (err) {
      diagnostics.push(`brightdata-${toolName}: ${redactToken(err?.message)}`);
      return null;
    }
  };

  const upstream = [];
  const pushEntry = (url, rawText, minLength = 300) => {
    const text = decodeHtmlEntities(sanitiseExternalText(rawText))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16000);
    if (text.length < minLength) {
      diagnostics.push(`brightdata(${url}): text too short (${text.length} < ${minLength})`);
      return false;
    }
    if (BOT_BLOCK_RE.test(text.slice(0, 600))) {
      diagnostics.push(`brightdata(${url}): bot-check page`);
      return false;
    }
    upstream.push({
      url,
      text,
      sha256: createHash('sha256').update(text).digest('hex'),
      retrievedAt: new Date().toISOString(),
    });
    return true;
  };

  const extractScrapedContent = (inner) => {
    if (!inner) return null;
    try {
      const obj = JSON.parse(inner);
      if (typeof obj?.content === 'string' && obj.content.trim()) return obj.content;
    } catch {
      // Plain markdown response fallback.
    }
    return inner;
  };

  const externalUrls = extractExternalUrls(source, 3);
  for (const url of externalUrls) {
    if (upstream.length >= 2) break;
    const inner = await callTool('web_fetch', { url });
    const content = extractScrapedContent(inner);
    if (content) pushEntry(url, content, 300);
  }

  if (!upstream.length && source.title) {
    const searchInner = await callTool('search_engine', { query: source.title, engine: 'google' });
    const items = searchInner ? parseBrightDataSearchResults(searchInner) : [];
    if (!items.length) {
      diagnostics.push('brightdata-search: 0 results');
    } else {
      for (const item of items.slice(0, 2)) {
        if (upstream.length >= 2) break;
        const inner = await callTool('web_fetch', { url: item.url });
        const content = extractScrapedContent(inner);
        const added = content ? pushEntry(item.url, content, 300) : false;
        if (!added && item.snippet) {
          pushEntry(item.url, item.snippet, 120);
        }
      }
    }
  }

  return upstream;
}

export async function fetchTavilyFallback(source, { apiKey = process.env.TAVILY_API_KEY, fetchImpl = fetch, diagnostics = [] } = {}) {
  if (!apiKey) {
    diagnostics.push('tavily: TAVILY_API_KEY unset');
    return [];
  }
  const upstream = [];
  const externalUrls = extractExternalUrls(source, 5);

  const pushEntry = (url, rawText, minLength = 300) => {
    const text = decodeHtmlEntities(String(rawText || ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16000);
    if (text.length < minLength) {
      diagnostics.push(`tavily(${url}): text too short (${text.length} < ${minLength})`);
      return;
    }
    if (BOT_BLOCK_RE.test(text.slice(0, 600))) {
      diagnostics.push(`tavily(${url}): bot-check page`);
      return;
    }
    upstream.push({
      url,
      text,
      sha256: createHash('sha256').update(text).digest('hex'),
      retrievedAt: new Date().toISOString(),
    });
  };

  if (externalUrls.length) {
    try {
      const res = await fetchImpl('https://api.tavily.com/extract', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: externalUrls }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const items = data?.results || [];
        if (!items.length) diagnostics.push('tavily-extract: 0 results');
        for (const item of items) {
          if (item?.url && item?.raw_content) pushEntry(item.url, item.raw_content, 300);
        }
      } else {
        diagnostics.push(`tavily-extract: HTTP ${res.status}`);
        await res.body?.cancel().catch(() => {});
      }
    } catch (err) {
      diagnostics.push(`tavily-extract: ${err?.message || 'error'}`);
    }
  }

  if (!upstream.length && source.title) {
    try {
      const res = await fetchImpl('https://api.tavily.com/search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: source.title,
          max_results: 3,
          include_raw_content: true,
          exclude_domains: ['techwhoknows.com'],
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const items = data?.results || [];
        if (!items.length) diagnostics.push('tavily-search: 0 results');
        for (const item of items) {
          if (item?.url && item?.raw_content) {
            pushEntry(item.url, item.raw_content, 300);
          } else if (item?.url && item?.content) {
            // Tavily search snippets are typically 150-400 chars when raw_content is unavailable.
            pushEntry(item.url, item.content, 120);
          }
        }
      } else {
        diagnostics.push(`tavily-search: HTTP ${res.status}`);
        await res.body?.cancel().catch(() => {});
      }
    } catch (err) {
      diagnostics.push(`tavily-search: ${err?.message || 'error'}`);
    }
  }

  return upstream;
}

export async function collectEvidence(sources, read = readPublicPage, { brightDataKey = process.env.BRIGHTDATA_API_KEY, tavilyKey = process.env.TAVILY_API_KEY, fetchImpl = fetch, log = console.error } = {}) {
  const results = await Promise.all(
    sources.map(async (source, idx) => {
      let upstream = [];
      const diagnostics = [];
      const candidateUrls = [...new Set(source.originalUrls || [])].slice(0, 5);
      if (!candidateUrls.length) diagnostics.push('no originalUrls');
      for (const url of candidateUrls) {
        try {
          const host = new URL(url).hostname;
          if (host === 'techwhoknows.com' || host.endsWith('.techwhoknows.com')) {
            diagnostics.push(`skip internal (${host})`);
            continue;
          }
          const html = await read(url);
          const text = extractReadableText(html);
          if (text.length < 300) {
            diagnostics.push(`direct(${url}): text too short (${text.length})`);
            continue;
          }
          if (BOT_BLOCK_RE.test(text.slice(0, 600))) {
            diagnostics.push(`direct(${url}): bot-check page`);
            continue;
          }
          upstream.push({
            url,
            text,
            sha256: createHash('sha256').update(text).digest('hex'),
            retrievedAt: new Date().toISOString(),
          });
        } catch (err) {
          diagnostics.push(`direct(${url}): ${err?.message || 'error'}`);
        }
      }
      if (!upstream.length && brightDataKey) {
        upstream = await fetchBrightDataFallback(source, { apiKey: brightDataKey, fetchImpl, diagnostics });
      } else if (!upstream.length && !brightDataKey) {
        diagnostics.push('brightdata: BRIGHTDATA_API_KEY unset');
      }
      if (!upstream.length && tavilyKey) {
        upstream = await fetchTavilyFallback(source, { apiKey: tavilyKey, fetchImpl, diagnostics });
      } else if (!upstream.length && !tavilyKey) {
        diagnostics.push('tavily: TAVILY_API_KEY unset');
      }
      if (!upstream.length) {
        if (idx === 0) {
          const detail = diagnostics.slice(0, 10).join('; ');
          if (detail) log(`[twk-podcast] Source evidence diagnostics for ${source.id}: ${detail}`);
          const err = new Error(`Original source verification blocked for ${source.id}`);
          err.sourceBlocked = true;
          err.diagnostics = diagnostics;
          throw err;
        }
        return null;
      }
      return { ...source, upstream };
    }),
  );
  const valid = results.filter(Boolean);
  if (!valid.length) {
    const err = new Error(`Original source verification blocked for ${sources[0]?.id || 'src-1'}`);
    err.sourceBlocked = true;
    throw err;
  }
  return valid;
}
