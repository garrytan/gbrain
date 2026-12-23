/**
 * Protects: saving a chat again as it was given changes nothing on a page that hides values. Whatever mix of hidden and
 * plain messages the page holds (equal messages, several in one minute, messages split over pages, speakers, private keys),
 * each message takes its own stored text again, and messages added since are saved as they are. 400 generated chats with a fixed seed. Every credential is made up.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadImportRedactionPatterns, redactSession, renderSessionParts, type RedactedSession } from '../src/core/transcripts/render.ts';
import { keepHidden, keepHiddenRaw, readSavedText } from '../src/core/transcripts/saved-redaction.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const PASSWORD = ['tangerine', 'orchard'].join('');
const PEM = [`${'-----BEGIN'} RSA PRIVATE KEY-----`, ...Array.from({ length: 12 }, () => 'MIIEabcd0123456789EFGH'), `${'-----END'} RSA PRIVATE KEY-----`].join('\n');
const TEXTS = [`deploy ${KEY}`, `password: ${PASSWORD}`, `saved ${PASSWORD} ok`, 'plain words here', 'mail alice@example.com now', PEM, '**X** (2026-01-01 1:00 PM): quoted',
  '', '  indented', `${KEY}${KEY}`, 'trailing  ', '# head', 'x'.repeat(700), `Authorization: Bearer ${'aB3xY9'.repeat(6)}`];

test('a page that hides values reads the same when its chat is saved again, and what was added is saved as given', async () => {
  let seed = 7;
  const below = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const patterns = loadImportRedactionPatterns('/nonexistent');
  let hidden = 0;
  for (let run = 0; run < 400; run++) {
    let at = Date.UTC(2026, 9, 1, 10);
    const message = (step: number): ParsedSession['messages'][number] => ({
      role: below(2) ? 'user' : 'assistant', timestamp: new Date(at += step).toISOString(),
      ...(below(4) ? {} : { speaker: below(2) ? 'alice-example' : `bob ${KEY}` }),
      text: Array.from({ length: 1 + below(4) }, () => TEXTS[below(TEXTS.length)]!).join(below(2) ? '\n' : ' '),
    });
    const messages = Array.from({ length: 1 + below(12) }, () => message(below(3) * 20_000));
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: `chat-${run}`, startedAt: messages[0]!.timestamp!, title: below(2) ? `about ${KEY}` : 'about work' }, messages };
    const earlier = redactSession(session, { patterns, labeledEcho: true });
    const plain = redactSession(session, { patterns: [], credentials: false });
    const redacted = below(2) ? earlier : redactSession(session, { patterns });
    const known = below(2) === 0;
    const held = messages.length;
    const upTo = below(3) ? messages.length : 1 + below(messages.length);
    const saved: RedactedSession = { ...redacted, session: { meta: redacted.session.meta, messages: redacted.session.messages.map((m, i) => (i < upTo ? m : plain.session.messages[i]!)) } };
    const size = [600, 900, 100_000][below(3)]!;
    const pages = (s: RedactedSession) => renderSessionParts(s, { sourcePath: '', layout: size === 100_000 ? 'single' : 'split', partTargetBytes: size }).parts.map(p => ({ title: p.frontmatter.title as string, body: p.body }));
    const stored = pages(saved);
    const engine = { executeRaw: async () => stored.map((p, id) => ({ id, ...p, body: `${p.body.trimEnd()}\n`, segmented: false, cron_job: null, hides: `${p.title}${p.body}`.includes('<REDACTED:') })) } as unknown as BrainEngine;
    const more = Array.from({ length: below(4) }, (_, i) => message(known || i ? below(3) * 20_000 : 60_000));
    const grown = { ...session, messages: [...messages, ...more] };
    const read = await readSavedText(engine, 'default', 'chat');
    if (!read) continue;
    hidden++;
    const now = redactSession(grown, { patterns: [], credentials: false });
    const kept = keepHidden(grown, now, () => redactSession(grown, { patterns, labeledEcho: true }), read, undefined, known ? i => i >= held : undefined);
    expect(pages(kept), `chat ${run}`).toEqual(pages({ ...saved, session: { ...saved.session, messages: [...saved.session.messages, ...now.session.messages.slice(held)] } }));
  }
  expect(hidden).toBeGreaterThan(200);
});

test('a message added in the same minute as one that two pages hold is saved as given, also when it reads like it', async () => {
  const say = (second: number, text: string) => ({ role: 'user' as const, timestamp: new Date(Date.UTC(2026, 9, 1, 10, 0, second)).toISOString(), text });
  const long = 'the staging host takes this one '.repeat(14);
  const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title: 'about work' }, messages: [say(0, 'filler '.repeat(33)), say(1, `${long}${KEY}`), say(2, 'fine')] };
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const pages = (s: RedactedSession) => renderSessionParts(s, { sourcePath: '', layout: 'split', partTargetBytes: 800 }).parts.map(p => p.body);
  const stored = pages(redactSession(session, { patterns, labeledEcho: true }));
  expect(stored.map(body => body.split('<REDACTED:').length - 1)).toEqual([1, 1]);
  const read = await readSavedText({ executeRaw: async () => stored.map((body, id) => ({ id, title: 'about work', body, segmented: false, cron_job: null, hides: true })) } as unknown as BrainEngine, 'default', 'chat');
  const added = `${long}${['AKIA', 'QRSTUVWXYZABCDEF'].join('')}`;
  const grown = { ...session, messages: [...session.messages, say(3, added)] };
  const kept = keepHidden(grown, redactSession(grown, { patterns: [], credentials: false }), () => redactSession(grown, { patterns, labeledEcho: true }), read!);
  expect(kept.session.messages[1]!.text).toBe(`${long}<REDACTED:aws_access_key>`);
  expect(kept.session.messages[3]!.text).toBe(added);
});

test('messages added in the same minute as two that a page repeats from the page before it are saved as given', async () => {
  const say = (second: number, text: string) => ({ role: 'user' as const, timestamp: new Date(Date.UTC(2026, 9, 1, 10, 0, second)).toISOString(), text });
  const long = 'the staging host takes this one '.repeat(10);
  const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title: 'about work' }, messages: [say(0, 'filler '.repeat(33)), say(1, 'and now'), say(2, `${long}${KEY}`), say(3, 'fine '.repeat(20))] };
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const stored = renderSessionParts(redactSession(session, { patterns, labeledEcho: true }), { sourcePath: '', layout: 'split', partTargetBytes: 800 }).parts.map(p => p.body);
  expect(stored.map(body => body.split('and now').length - 1)).toEqual([1, 1]);
  const read = await readSavedText({ executeRaw: async () => stored.map((body, id) => ({ id, title: 'about work', body, segmented: false, cron_job: null, hides: true })) } as unknown as BrainEngine, 'default', 'chat');
  const added = `${long}${['AKIA', 'QRSTUVWXYZABCDEF'].join('')}`;
  const grown = { ...session, messages: [...session.messages, say(4, added)] };
  const kept = keepHidden(grown, redactSession(grown, { patterns: [], credentials: false }), () => redactSession(grown, { patterns, labeledEcho: true }), read!);
  expect(kept.session.messages[2]!.text).toBe(`${long}<REDACTED:aws_access_key>`);
  expect(kept.session.messages[4]!.text).toBe(added);
  const between = { ...session, messages: [...session.messages.slice(0, 3), say(2, added), session.messages[3]!] };
  const inside = keepHidden(between, redactSession(between, { patterns: [], credentials: false }), () => redactSession(between, { patterns, labeledEcho: true }), read!);
  expect(inside.session.messages[3]!.text).toBe(added);
});

test('a title or metadata value keeps its secret-store marker only while it is the value the marker stands for', () => {
  const id = 'ss_0123456789ab';
  const marker = `<REDACTED:aws_access_key:${id}>`;
  const other = ['AKIA', 'QRSTUVWXYZABCDEF'].join('');
  const saved = (original: () => string | null) => ({ titles: [`about ${marker}`], minutes: new Map(), repeats: [], original, newest: 0, cronJob: null });
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const both = (key: string, original: () => string | null) => {
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title: `about ${key}`, raw: { cwd: `/srv/${key}` } }, messages: [] };
    const plain = redactSession(session, { patterns: [], credentials: false });
    const earlier = () => redactSession(session, { patterns, labeledEcho: true });
    return [keepHidden(session, plain, earlier, saved(original)).session.meta.title, keepHiddenRaw({ cwd: `/srv/${key}` }, () => earlier().session.meta.raw, { cwd: `/srv/${marker}` }, original).cwd];
  };
  expect(both(KEY, () => KEY)).toEqual([`about ${marker}`, `/srv/${marker}`]);
  expect(both(other, () => KEY)).toEqual([`about ${other}`, `/srv/${other}`]);
  expect(() => both(KEY, () => { throw new Error('no key'); })).toThrow('no key');
});

test('a message too long for a page is never cut inside a secret-store marker', () => {
  const marker = '<REDACTED:aws_access_key:ss_0123456789ab>';
  for (let before = 480; before < 600; before++) {
    const text = `${'x'.repeat(before)}${marker}${marker}${'y'.repeat(700)}`;
    const session = { meta: { harness: 'openclaw' as const, sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z' }, messages: [{ role: 'user' as const, timestamp: '2026-10-01T10:00:00.000Z', text }] };
    const { parts } = renderSessionParts(redactSession(session, { patterns: [], credentials: false }), { sourcePath: '', layout: 'split', partTargetBytes: 600 });
    expect(parts.map(p => p.body.split(marker).length - 1).reduce((a, b) => a + b, 0), `${before}`).toBe(2);
    expect(parts.map(p => p.body.replace(/^\*\*[^*]*\*\* \([^)]*\): /, '').trimEnd()).join('')).toBe(text);
  }
});

test('a speaker name keeps its whole secret-store marker, and only while it is the name the marker stands for', async () => {
  const marker = '<REDACTED:aws_access_key:ss_0123456789ab>';
  const other = ['AKIA', 'QRSTUVWXYZABCDEF'].join('');
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const chat = (key: string, text: string): ParsedSession => ({ meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z' }, messages: [{ role: 'user', timestamp: '2026-10-01T10:00:00.000Z', speaker: `bob ${key}`, text }] });
  const read = await readSavedText({ executeRaw: async () => [{ id: 1, title: 'about work', body: `**bob ${marker}** (2026-10-01 10:00 AM): hello there`, segmented: false, cron_job: null, hides: true }] } as unknown as BrainEngine, 'default', 'chat');
  const saveAgain = (session: ParsedSession) => {
    const kept = keepHidden(session, redactSession(session, { patterns: [], credentials: false }), () => redactSession(session, { patterns, labeledEcho: true }), { ...structuredClone({ ...read!, original: undefined }), original: () => KEY });
    return renderSessionParts(kept, { sourcePath: '', layout: 'single' }).parts[0]!.body.trimEnd();
  };
  expect(saveAgain(chat(KEY, 'hello there'))).toBe(`**bob ${marker}** (2026-10-01 10:00 AM): hello there`);
  expect(saveAgain(chat(KEY, 'hello again, all of you'))).toBe(`**bob ${marker}** (2026-10-01 10:00 AM): hello again, all of you`);
  expect(saveAgain(chat(other, 'hello there'))).toBe(renderSessionParts(redactSession(chat(other, 'hello there'), { patterns: [], credentials: false }), { sourcePath: '', layout: 'single' }).parts[0]!.body.trimEnd());
});
