/**
 * Protects: saving a chat again as it was given changes nothing on a page that hides values. Whatever mix of hidden and
 * plain messages the page holds (equal messages, several in one minute, messages split over pages, speakers, private keys),
 * each message takes its own stored text again, secret-store markers included, and messages added since are saved as they are. And whatever is
 * edited at its source, no other character of it is lost. Generated chats with a fixed seed. Every credential is made up.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadImportRedactionPatterns, redactSession, renderSessionParts, speakerLabel, type RedactedSession } from '../src/core/transcripts/render.ts';
import { keepHidden, keepHiddenRaw, readSavedText } from '../src/core/transcripts/saved-redaction.ts';
import { neutralizeOutsideText } from '../src/core/outside-content.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const ID = 'ss_0123456789ab';
const MARKER = `<REDACTED:aws_access_key:${ID}>`;
const PASSWORD = ['tangerine', 'orchard'].join('');
const PEM = [`${'-----BEGIN'} RSA PRIVATE KEY-----`, ...Array.from({ length: 12 }, () => 'MIIEabcd0123456789EFGH'), `${'-----END'} RSA PRIVATE KEY-----`].join('\n');
const TEXTS = [`deploy ${KEY}`, `password: ${PASSWORD}`, `saved ${PASSWORD} ok`, 'plain words here', 'mail alice@example.com now', PEM, '**X** (2026-01-01 1:00 PM): quoted',
  '', '  indented', `${KEY}${KEY}`, 'trailing  ', '# head', 'x'.repeat(700), `Authorization: Bearer ${'aB3xY9'.repeat(6)}`];

test('a page that hides values reads the same when its chat is saved again, and what was added is saved as given', async () => {
  let seed = 7;
  const below = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 12) % n;
  const patterns = loadImportRedactionPatterns('/nonexistent');
  let hidden = 0;
  for (let run = 0; run < 600; run++) {
    let at = Date.UTC(2026, 9, 1, 10);
    const startedAt = new Date(at).toISOString();
    const message = (step: number, dated = true): ParsedSession['messages'][number] => ({
      role: below(2) ? 'user' : 'assistant', timestamp: new Date(at += step).toISOString(), ...(dated ? {} : { timestamp: '' }),
      ...(below(4) ? {} : { speaker: below(2) ? 'alice-example' : `bob ${KEY}` }),
      text: Array.from({ length: 1 + below(4) }, () => TEXTS[below(TEXTS.length)]!).join(below(2) ? '\n' : ' '),
    });
    const messages = Array.from({ length: 1 + below(12) }, () => message(below(3) * 20_000, below(8) > 0));
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: `chat-${run}`, startedAt, title: [`about ${KEY}`, 'about work', `${'long '.repeat(below(60))}${KEY} ${'title '.repeat(below(60))}`][below(3)]! }, messages };
    const earlier = redactSession(session, { patterns, labeledEcho: true });
    const plain = redactSession(session, { patterns: [], credentials: false });
    const redacted = below(2) ? earlier : redactSession(session, { patterns });
    const known = below(2) === 0;
    const held = messages.length;
    const upTo = below(3) ? messages.length : 1 + below(messages.length);
    const some: RedactedSession = { ...redacted, session: { meta: redacted.session.meta, messages: redacted.session.messages.map((m, i) => (i < upTo ? m : plain.session.messages[i]!)) } };
    // `gbrain repair secret-spans`: every key that is still in the clear gets a marker with a store id.
    const repaired = below(2) === 0;
    const repair = <T extends string | undefined>(text: T) => text?.replaceAll(KEY, MARKER) as T;
    const saved = repaired ? { ...some, session: { meta: { ...some.session.meta, title: repair(some.session.meta.title) }, messages: some.session.messages.map(m => ({ ...m, text: repair(m.text), ...(m.speaker ? { speaker: repair(m.speaker) } : {}) })) } } : some;
    const size = [600, 900, 100_000][below(3)]!;
    const pages = (s: RedactedSession) => renderSessionParts(s, { sourcePath: '', layout: size === 100_000 ? 'single' : 'split', partTargetBytes: size }).parts.map(p => ({ title: p.frontmatter.title as string, body: p.body }));
    const stored = pages(saved);
    const engine = { executeRaw: async (sql: string) => sql.includes('secret_store') ? [] : stored.map((p, id) => ({ id, ...p, body: `${p.body.trimEnd()}\n`, segmented: false, cron_job: null, hides: `${p.title}${p.body}`.includes('<REDACTED:') })) } as unknown as BrainEngine;
    const more = Array.from({ length: below(4) }, (_, i) => message(known || i ? below(3) * 20_000 : 60_000));
    const grown = { ...session, messages: [...messages, ...more] };
    const found = await readSavedText(engine, 'default', 'chat');
    if (!found) continue;
    const read = { ...found, original: () => KEY };
    hidden++;
    const now = redactSession(grown, { patterns: [], credentials: false });
    const copy = structuredClone({ ...read, original: undefined });
    const kept = keepHidden(grown, now, () => redactSession(grown, { patterns, labeledEcho: true }), read, undefined, known ? i => i >= held : undefined);
    expect(pages(kept), `chat ${run}`).toEqual(pages({ ...saved, session: { ...saved.session, messages: [...saved.session.messages, ...now.session.messages.slice(held)] } }));
    const on = keepHidden(grown, redactSession(grown, { patterns }), () => redactSession(grown, { patterns, labeledEcho: true }), { ...copy, original: () => KEY }, undefined, known ? i => i >= held : undefined);
    const ids = (s: RedactedSession) => s.session.messages.slice(0, held).map(m => [m.text.split(ID).length, m.speaker?.split(ID).length]);
    expect(ids(on), `chat ${run} with the setting on`).toEqual(ids(saved));
    expect(on.session.meta.title!.includes(ID), `title of chat ${run}`).toBe(saved.session.meta.title!.includes(ID));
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
  const saved = (original: () => string | null) => ({ titles: [`about ${marker}`], markers: marker, minutes: new Map(), original, cronJob: null });
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const both = (key: string, original: () => string | null) => {
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title: `about ${key}`, raw: { cwd: `/srv/${key}` } }, messages: [] };
    const plain = redactSession(session, { patterns: [], credentials: false });
    const earlier = () => redactSession(session, { patterns, labeledEcho: true });
    return [keepHidden(session, plain, earlier, saved(original)).session.meta.title, keepHiddenRaw(session, plain.session.meta.raw!, earlier, { cwd: `/srv/${marker}` }, original).cwd];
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

test('turning the setting on keeps the store id in a title, a speaker and metadata', () => {
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title: `about ${KEY}`, raw: { cwd: `/srv/${KEY} alice@example.com` } }, messages: [{ role: 'user', speaker: `bob ${KEY}`, timestamp: '2026-10-01T10:00:00.000Z', text: 'hello' }] };
  const on = redactSession(session, { patterns });
  const at = Date.UTC(2026, 9, 1, 10);
  const earlier = () => redactSession(session, { patterns, labeledEcho: true });
  const kept = keepHidden(session, on, earlier, { titles: [`about ${MARKER}`], markers: MARKER, minutes: new Map([[at, [{ at, speaker: `bob ${MARKER}`, text: 'hello' }]]]), original: () => KEY, cronJob: null });
  expect(kept.session.meta.title).toBe(`about ${MARKER}`);
  expect(kept.session.messages[0]!.speaker).toBe(`bob ${MARKER}`);
  expect(keepHiddenRaw(session, on.session.meta.raw!, earlier, { cwd: `/srv/${MARKER} alice@example.com` }, () => KEY).cwd).toBe(`/srv/${MARKER} <REDACTED:user-pattern>`);
});

test('a title or metadata value that ends in an ellipsis keeps every word added to it, and a cut title stays as it was', () => {
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const again = (title: string, stored: string) => {
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title, raw: { title } }, messages: [{ role: 'user', timestamp: '2026-10-01T10:00:00.000Z', text: 'hello' }] };
    const plain = redactSession(session, { patterns: [], credentials: false });
    const earlier = () => redactSession(session, { patterns, labeledEcho: true });
    const kept = keepHidden(session, plain, earlier, { titles: [stored], markers: '', minutes: new Map(), original: () => null, cronJob: null });
    return [renderSessionParts(kept, { sourcePath: '', layout: 'single' }).parts[0]!.frontmatter.title, keepHiddenRaw(session, plain.session.meta.raw!, earlier, { title: stored }, () => null).title];
  };
  const grown = 'about <REDACTED:aws_access_key>… and the rest, mail bob@example.com';
  expect(again(`about ${KEY}… and the rest, mail bob@example.com`, 'about <REDACTED:aws_access_key>…')).toEqual([grown, grown]);
  for (let before = 90; before < 220; before++) {
    const title = `${'x'.repeat(before)} ${KEY} ${'y'.repeat(200)}`;
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title }, messages: [{ role: 'user', timestamp: '2026-10-01T10:00:00.000Z', text: 'hello' }] };
    const stored = renderSessionParts(redactSession(session, { patterns }), { sourcePath: '', layout: 'single' }).parts[0]!.frontmatter.title as string;
    if (stored.includes('<REDACTED:')) expect(again(title, stored)[0], `${before}`).toBe(stored);
  }
});

test('an undated opening message of an archived day keeps its store id, and so does a moved one while the setting is on', () => {
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const session: ParsedSession = { meta: { harness: 'codex', sessionId: 'chat', startedAt: '2026-10-01T09:00:00.000Z' }, messages: [{ role: 'user', timestamp: '', text: `deploy ${KEY}` }, { role: 'assistant', timestamp: '2026-10-01T10:00:00.000Z', text: 'done' }] };
  const at = Date.UTC(2026, 9, 1, 10);
  const again = (minute: number, on: boolean) => keepHidden(session, redactSession(session, on ? { patterns } : { patterns: [], credentials: false }), () => redactSession(session, { patterns, labeledEcho: true }),
    { titles: [], markers: MARKER, minutes: new Map([[minute, [{ at: minute, speaker: 'User', text: `deploy ${MARKER}` }]]]), original: () => KEY, cronJob: null }, [0, 1]).session.messages[0]!.text;
  expect([again(at, false), again(at, true), again(at - 60_000, true)]).toEqual([`deploy ${MARKER}`, `deploy ${MARKER}`, `deploy ${MARKER}`]);
  expect(again(at - 60_000, false)).toBe(`deploy ${KEY}`);
});

test('a stored value beside one without an id keeps every character that was added to it', () => {
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const value = 'alice@example.com';
  const marker = '<REDACTED:user-pattern:ss_0123456789ab>';
  const at = Date.UTC(2026, 9, 1, 10);
  const again = (text: string, on = false) => {
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z', title: text, raw: { cwd: text } }, messages: [{ role: 'user', timestamp: '2026-10-01T10:00:00.000Z', text }] };
    const saves = redactSession(session, on ? { patterns } : { patterns: [], credentials: false });
    const earlier = () => redactSession(session, { patterns, labeledEcho: true });
    const stored = `mail <REDACTED:aws_access_key>${marker}`;
    const kept = keepHidden(session, saves, earlier, { titles: [stored], markers: marker, minutes: new Map([[at, [{ at, speaker: 'User', text: stored }]]]), original: () => value, cronJob: null });
    return [kept.session.messages[0]!.text, kept.session.meta.title, keepHiddenRaw(session, saves.session.meta.raw!, earlier, { cwd: stored }, () => value).cwd];
  };
  const all = (text: string) => [text, text, text];
  expect(again(`mail ${KEY}${value}`)).toEqual(all(`mail ${KEY}${marker}`));
  expect(again(`mail ${KEY}${value}munity`)).toEqual(all(`mail ${KEY}${marker}munity`));
  expect(again(`mail ${KEY}${value}munity and more`)).toEqual(all(`mail ${KEY}${marker}munity and more`));
  expect(again(`mail ${KEY}bob@example.com`)).toEqual(all(`mail ${KEY}bob@example.com`));
  expect(again(`mail ${KEY}${value}`, true)).toEqual(all(`mail <REDACTED:user-pattern>${marker}`));
});

test('a message split over pages keeps the store id of every piece when it grows or changes at its source', async () => {
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const other = ['AKIA', 'QRSTUVWXYZABCDEF'].join('');
  const filler = 'the staging host takes this one '.repeat(17);
  const again = async (edit: (text: string) => string, on = false) => {
    const chat = (text: string): ParsedSession => ({ meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z' }, messages: [{ role: 'user', timestamp: '2026-10-01T10:00:00.000Z', text }] });
    const text = `deploy ${other} ${filler}\n${filler}then ${KEY} ok`;
    const stored = renderSessionParts({ session: chat(text.replace(other, '<REDACTED:aws_access_key>').replace(KEY, MARKER)), redactionCount: 2, imperativesFlagged: 0 }, { sourcePath: '', layout: 'split', partTargetBytes: 650 }).parts.map(p => p.body);
    expect(stored.map(body => [body.includes('<REDACTED:aws_access_key>'), body.includes(MARKER)])).toEqual([[true, false], [false, true]]);
    const read = await readSavedText({ executeRaw: async (sql: string) => sql.includes('secret_store') ? [] : stored.map((body, id) => ({ id, title: 'about work', body, segmented: false, cron_job: null, hides: true })) } as unknown as BrainEngine, 'default', 'chat');
    const session = chat(edit(text));
    return keepHidden(session, redactSession(session, on ? { patterns } : { patterns: [], credentials: false }), () => redactSession(session, { patterns, labeledEcho: true }), { ...read!, original: () => KEY }).session.messages[0]!.text;
  };
  const kept = `deploy <REDACTED:aws_access_key> ${filler}\n${filler}then ${MARKER} ok`;
  for (const on of [false, true]) {
    expect(await again(text => `${text} and more`, on)).toBe(`${kept} and more`);
    expect(await again(text => text.replace('then', 'but then'), on)).toBe(kept.replace('then', 'but then'));
  }
});

test('with the setting on, a hidden value that holds two stored ones, one inside the other, stays hidden to its end', () => {
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const inner = 'cD4wZ8eF5vQ7';
  const outer = `aB3xY9${inner}gH6uR2iJ7tS1kL8p`;
  const ids = new Map([['ss_00000000000a', outer], ['ss_00000000000b', inner]]);
  const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z' }, messages: [{ role: 'user', timestamp: '2026-10-01T10:00:00.000Z', text: `Authorization: Bearer ${outer}ZZZZZZ999999` }] };
  const at = Date.UTC(2026, 9, 1, 10);
  const saved = { titles: [], markers: '', minutes: new Map([[at, [{ at, speaker: 'User', text: 'one <REDACTED:bearer:ss_00000000000a> two <REDACTED:bearer:ss_00000000000b>' }]]]), original: (id: string) => ids.get(id)!, cronJob: null };
  expect(keepHidden(session, redactSession(session, { patterns }), () => redactSession(session, { patterns, labeledEcho: true }), saved).session.messages[0]!.text).toBe('Authorization: Bearer <REDACTED:bearer:ss_00000000000a><REDACTED:bearer>');
});

test('whatever is edited at its source, putting the stored originals back gives the text as it is there now, and every stored value still in it keeps its id', async () => {
  let seed = 3;
  const below = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 12) % n;
  const pick = <T,>(of: readonly T[]) => of[below(of.length)]!;
  const patterns = loadImportRedactionPatterns('/nonexistent');
  const originals = new Map([[KEY, 'ss_00000000000a'], [PASSWORD, 'ss_00000000000b'], ['alice@example.com', 'ss_00000000000c'], [PEM, 'ss_00000000000d']]);
  const values = new Map([...originals].map(([value, id]) => [id, value]));
  const words = ['deploy', 'now', 'password:', ' ', '\n', '', 'x', 'munity', '1', '…', '**bold**', 'bob@example.com', ['AKIA', 'QRSTUVWXYZABCDEF'].join(''), 'z'.repeat(300), 'long text '.repeat(40), 'long text '.repeat(40), ...originals.keys(), ...originals.keys()];
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lost: string[] = [], unmarked: string[] = [];
  let changed = 0;
  for (let run = 0; run < 1200; run++) {
    let at = Date.UTC(2026, 9, 1, 10);
    const text = (n: number) => Array.from({ length: 1 + below(n) }, () => pick(words)).join(pick([' ', '', '\n']));
    const message = (): ParsedSession['messages'][number] => ({ role: pick(['user', 'assistant'] as const), timestamp: new Date(at += below(3) * 20_000).toISOString(), ...(below(4) ? {} : { speaker: pick(['alice-example', `bob ${KEY}`]) }), text: text(7) });
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: `chat-${run}`, startedAt: new Date(at).toISOString(), title: text(4) || 'x', raw: { cwd: text(3) } }, messages: Array.from({ length: 1 + below(8) }, message) };
    const redacted = below(3) ? redactSession(session, { patterns, labeledEcho: true }) : redactSession(session, { patterns: [], credentials: false });
    const repaired = [...originals].filter(() => below(3));
    const repair = <T extends string | undefined>(given: T) => repaired.reduce((t, [value, id]) => t?.replaceAll(value, `<REDACTED:kind:${id}>`), given as string | undefined) as T;
    const saved: RedactedSession = { ...redacted, session: { meta: { ...redacted.session.meta, title: repair(redacted.session.meta.title), raw: { cwd: repair(redacted.session.meta.raw!.cwd as string) } }, messages: redacted.session.messages.map(m => ({ ...m, text: repair(m.text), ...(m.speaker ? { speaker: repair(m.speaker) } : {}) })) } };
    const size = pick([700, 1200, 100_000]);
    const stored = renderSessionParts(saved, { sourcePath: '', layout: size === 100_000 ? 'single' : 'split', partTargetBytes: size }).parts;
    const engine = { executeRaw: async (sql: string) => sql.includes('secret_store') ? [] : stored.map((p, id) => ({ id, title: p.frontmatter.title, body: `${p.body.trimEnd()}\n`, segmented: false, cron_job: null, hides: true })) } as unknown as BrainEngine;
    const found = await readSavedText(engine, 'default', 'chat');
    if (!found) continue;
    const edit = (given: string) => {
      const from = below(given.length + 1);
      return pick([given, given, `${given}${pick(words)}`, `${pick(words)}${given}`, `${given.slice(0, from)}${pick(words)}${given.slice(from)}`, given.slice(0, from) + given.slice(from + 1 + below(20)), given.replaceAll(pick([...originals.keys()]), pick(words))]);
    };
    const was = new Map<ParsedSession['messages'][number], string>();
    const messages: ParsedSession['messages'] = session.messages.map(m => ({ ...m, text: edit(m.text), ...(m.speaker ? { speaker: edit(m.speaker) || 'x' } : {}) }));
    messages.forEach((m, i) => was.set(m, saved.session.messages[i]!.text));
    if (!below(4)) messages.splice(below(messages.length), 1);
    if (!below(3) || !messages.length) messages.splice(below(messages.length + 1), 0, { ...message(), timestamp: (messages[0] ?? session.messages[0]!).timestamp });
    const edited: ParsedSession = { meta: { ...session.meta, title: edit(session.meta.title!) || 'x', raw: { cwd: edit(session.meta.raw!.cwd as string) } }, messages };
    changed++;
    const original = (id: string) => values.get(id) ?? null;
    const plain = redactSession(edited, { patterns: [], credentials: false });
    const now = run % 2 ? redactSession(edited, { patterns }) : plain;
    const earlier = () => redactSession(edited, { patterns, labeledEcho: true });
    const kept = keepHidden(edited, now, earlier, { ...found, original });
    const raw = keepHiddenRaw(edited, now.session.meta.raw!, earlier, saved.session.meta.raw!, original).cwd as string;
    const check = (what: string, given: string, shown: string) => {
      const [a, b] = [neutralizeOutsideText(given).trim(), neutralizeOutsideText(shown).trim().replace(/<REDACTED [^<>]+>/g, m => m.replaceAll(' ', ':'))];
      const parts = b.split(/(<REDACTED:[^<>\s]+>)/).map((part, i) => i % 2 === 0 ? literal(part) : (original(/ss_[0-9a-f]{12}/.exec(part)?.[0] ?? '') ?? '') ? literal(neutralizeOutsideText(original(/ss_[0-9a-f]{12}/.exec(part)![0])!)) : '[^]+?');
      if (!new RegExp(`^${parts.join('')}$`).test(a)) lost.push(`chat ${run} ${what}: ${JSON.stringify(a)} is now ${JSON.stringify(b)}`);
    };
    check('title', plain.session.meta.title!, kept.session.meta.title!);
    check('cwd', edited.meta.raw!.cwd as string, raw);
    for (const [i, m] of edited.messages.entries()) {
      check(`message ${i}`, m.text, kept.session.messages[i]!.text);
      const count = (messages: ParsedSession['messages'], id: string) => messages.map(message => message.text).join('').split(id).length;
      // Another message of the minute may have taken the marker, when it now reads like the value.
      for (const [value, id] of originals) if (was.get(m)?.includes(id) && m.text.includes(value) && !kept.session.messages[i]!.text.includes(id) && count(kept.session.messages, id) < count(saved.session.messages, id)) unmarked.push(`chat ${run} message ${i} lost ${id}`);
      if (m.speaker) check(`speaker ${i}`, speakerLabel(plain.session.messages[i]!), speakerLabel(kept.session.messages[i]!));
    }
  }
  expect(changed).toBeGreaterThan(1000);
  expect(lost).toEqual([]);
  expect(unmarked).toEqual([]);
});

test('a day that stands on two pages counts each message once, and one only an unfinished write had takes no block of another', async () => {
  const say = (second: number, text: string) => ({ role: 'user' as const, timestamp: new Date(Date.UTC(2026, 9, 1, 10, 0, second)).toISOString(), text });
  const other = ['AKIA', 'QRSTUVWXYZABCDEF'].join('');
  const session: ParsedSession = { meta: { harness: 'codex', sessionId: 'chat', startedAt: '2026-10-01T10:00:00.000Z' }, messages: [say(1, `use ${other}`), say(2, `use ${KEY}`), say(3, 'fine')] };
  const line = (text: string) => `**User** (2026-10-01 10:00 AM): ${text}`;
  const hidden = 'use <REDACTED:aws_access_key>';
  const body = [line(hidden), line('fine')].join('\n');
  const stored = [{ place: 1, body }, { place: 2, body }, { place: 2, body: line('only here') }];
  const read = await readSavedText({ executeRaw: async () => stored.map((page, id) => ({ id, title: 'chat', ...page, segmented: false, cron_job: null, hides: true })) } as unknown as BrainEngine, 'default', 'new', 'old');
  expect([...read!.minutes.values()].flat().map(block => block.text)).toEqual([hidden, 'fine', 'only here']);
  const kept = keepHidden(session, redactSession(session, { patterns: [], credentials: false }), () => redactSession(session, { patterns: loadImportRedactionPatterns('/nonexistent'), labeledEcho: true }), read!, [0, 1, 2], i => i === 0 && 'maybe');
  expect(kept.session.messages.map(m => m.text)).toEqual([`use ${other}`, hidden, 'fine']);
});
