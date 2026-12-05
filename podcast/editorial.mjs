import { createHash } from 'node:crypto';

export const EDITORIAL_VERSION = 'podcast-editorial-v5';
// The show discloses its hosts are AI, so they cannot claim private lives.
const INVENTED_LIFE_RE = /\b(?:my|our)\s+(?:wife|husband|partner|girlfriend|boyfriend|kids?|children|son|daughter|mum|mom|dad|parents|family|flat|apartment|house|home\s+(?:router|network|lab|server|setup)|college|university|uni|school|old\s+(?:job|boss|team|blog|company))\b|\bwhen I (?:was|worked|lived|studied)\b|\bback when I\b/i;
const OPENER_RE = /^\s*(?:\[[^\]]{1,32}\]\s*)*(wait|hold on|right|exactly|precisely|agreed|absolutely)\b/i;
const MAX_SAME_OPENER = 3;
const MAX_TAG_RATIO = 0.2;
export function scriptIdentity(script) {
  return createHash('sha256').update(JSON.stringify({ hosts: script.hosts, turns: script.turns, version: EDITORIAL_VERSION })).digest('hex');
}
export function scriptProblems(script) {
  const problems = [];
  if (!script?.hosts?.A?.name || !script?.hosts?.B?.name || script.hosts.A.name === script.hosts.B.name) problems.push('Two distinct named hosts are required');
  const seen = new Map();
  for (const [i, turn] of (script.turns || []).entries()) {
    if (!['A', 'B'].includes(turn.speaker)) problems.push(`Turn ${i + 1}: invalid speaker`);
    const own = script.hosts?.[turn.speaker]?.name?.split(' ')[0];
    if (own && new RegExp(`(?:^|[.!?]\\s+|,\\s*)${own}[,!?]`, 'i').test(turn.text || '')) problems.push(`Turn ${i + 1}: host addresses their own name`);
    if (/\b(?:let's dive in|the evidence frames|the evidence says|the real question is|at its core|(?:that|the) distinction matters|in today's rapidly evolving|a paradigm shift)\b/i.test(turn.text || '')) problems.push(`Turn ${i + 1}: stock presentation language`);
    if (turn.segment === 'subscribe') continue;
    if (INVENTED_LIFE_RE.test(turn.text || '')) problems.push(`Turn ${i + 1}: host claims a private life or personal history`);
    for (const sentence of (turn.text || '').split(/[.!?]+/)) {
      const key = sentence.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
      if (key.split(' ').length < 12 || new Set(key.split(' ')).size < 6) continue;
      if (seen.has(key)) problems.push(`Turn ${i + 1}: repeats sentence from turn ${seen.get(key) + 1}`);
      else seen.set(key, i);
    }
  }
  const spoken = (script.turns || []).filter((t) => t.segment !== 'subscribe');
  const openers = new Map();
  for (const t of spoken) {
    const m = OPENER_RE.exec(t.text || '');
    if (m) openers.set(m[1].toLowerCase(), (openers.get(m[1].toLowerCase()) || 0) + 1);
  }
  for (const [word, n] of openers) if (n > MAX_SAME_OPENER) problems.push(`Verbal tic: ${n} turns open with "${word}"`);
  const tagged = spoken.filter((t) => /\[(?!sfx:)[^\]]{1,32}\]/i.test(t.ttsText || t.text || '')).length;
  if (spoken.length >= 10 && tagged / spoken.length > MAX_TAG_RATIO) problems.push(`Too many delivery tags: ${tagged} of ${spoken.length} turns`);
  return problems;
}
export function assertScriptQuality(script) {
  const problems = scriptProblems(script);
  if (problems.length) throw new Error(`Podcast editorial review required: ${problems.join('; ')}`);
}
export function continuityContext(turns) {
  // Whole dialogue, not the last three lines. The server rejects oversized context rather than silently losing it.
  return turns.filter(t => t.segment !== 'subscribe').map(t => `${t.speaker}: ${t.text}`).join('\n');
}
