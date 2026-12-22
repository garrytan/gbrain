/**
 * #12640: Gemini CLI resumes a session saved as `<name>.json` in `<name>.jsonl` beside it: it copies every message
 * there, then appends, and leaves the `.json` as it was. `transcripts ingest` read both, and the one read last won.
 * Either file now yields the whole session, the `.json` with the `.jsonl` applied on top, so neither a copy cut short
 * nor the order the files are read in loses a turn. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { geminiCliAdapter } from '../src/core/transcripts/gemini-cli.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders, loadSession } from '../src/core/transcripts/archive-readers.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, openTranscriptEngine } from './helpers/transcript-archive.ts';

const SID = 'ef123456-1111-4222-8333-444455556666';
const line = (o: unknown) => JSON.stringify(o) + '\n';
const header = { sessionId: SID, projectHash: 'proj-widget', startTime: '2026-12-08T11:00:00.000Z', lastUpdated: '2026-12-08T11:05:00.000Z' };
const message = (n: number, type: 'user' | 'gemini', text: string) => ({ id: 'm' + n, timestamp: `2026-12-08T11:0${n}:00.000Z`, type, content: [{ text }] });
const before = [message(1, 'user', 'Summarize the roadmap.'), message(2, 'gemini', 'Milestone 1 ships next week.')];
const after = [message(3, 'user', 'Move milestone 1 to the week after.'), message(4, 'gemini', 'Moved.')];

for (const backend of testBackends()) describe(`[${backend}] a Gemini CLI session resumed from a legacy .json`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let base: string;
  let json: string;
  let jsonl: string;

  beforeAll(async () => { ({ engine, close, reset } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close?.(); }, 120_000);
  beforeEach(async () => {
    await reset();
    base = mkdtempSync(join(tmpdir(), 'gbrain-gemini-resume-'));
    const chats = join(base, '.gemini', 'tmp', 'proj-widget', 'chats');
    mkdirSync(chats, { recursive: true });
    json = join(chats, 'session-2026-12-08T11-00-ef123456.json');
    jsonl = json + 'l';
    writeFileSync(json, JSON.stringify({ ...header, messages: before }));
    return () => rmSync(base, { recursive: true, force: true });
  });

  const ingest = (paths: string[], maxBytes?: number) => runTranscriptsIngest(engine, { paths, sourceId: 'default', ...(maxBytes ? { maxBytes } : {}) });
  const bodies = async () => (await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL")).map(r => r.body);
  const orders = () => [[json, jsonl], [jsonl, json]];

  for (const i of [0, 1]) test(`the page holds the whole session and a re-run leaves it unchanged (${i ? '.jsonl' : '.json'} read first)`, async () => {
    writeFileSync(jsonl, line(header) + before.map(line).join('') + line({ $set: { sessionId: SID } }) + after.map(line).join(''));
    const first = await ingest(orders()[i]!);
    expect(first).toMatchObject({ pages: { imported: 1, skipped: 1 }, cleanScan: true, driftFiles: 0 });
    const stored = await bodies();
    expect(stored).toHaveLength(1);
    for (const m of [...before, ...after]) expect(stored[0]).toContain(m.content[0]!.text);
    expect((await ingest(orders()[i]!)).pages).toMatchObject({ imported: 0, skipped: 2 });
  }, 120_000);

  test('selecting only the .json imports the whole session from the .jsonl beside it', async () => {
    writeFileSync(jsonl, line(header) + before.map(line).join('') + after.map(line).join(''));
    const result = await ingest([json]);
    expect(result).toMatchObject({ sessionsSeen: 1, sessionsImported: 1, cleanScan: true });
    expect((await bodies()).join('\n')).toContain('Moved.');
  }, 120_000);

  test('selecting only a .jsonl cut short imports the session from the .json beside it', async () => {
    writeFileSync(jsonl, line(header) + line(before[0]));
    expect(await ingest([jsonl])).toMatchObject({ sessionsSeen: 1, sessionsImported: 1, cleanScan: true });
    expect((await bodies()).join('\n')).toContain('Milestone 1 ships next week.');
  }, 120_000);

  const cut = line(header) + line(before[0]);
  const copied = line(header) + before.map(line).join('');

  for (const only of [false, true]) test(`a copy that finishes between the two reads imports the session${only ? ' when only the .jsonl was named' : ''}`, async () => {
    writeFileSync(jsonl, cut);
    const result = await runTranscriptsIngest(engine, { paths: only ? [jsonl] : [jsonl, json], sourceId: 'default', onFileDone: n => { if (n === 1) writeFileSync(jsonl, copied); } });
    expect(result).toMatchObject({ cleanScan: true });
    expect((await bodies()).join('\n')).toContain('Milestone 1 ships next week.');
  }, 120_000);

  test('a list that completes a message recorded empty before gives its text', async () => {
    rmSync(json);
    writeFileSync(jsonl, line(header) + line(before[0]) + line({ ...before[1], content: [] }) + line({ $set: { messages: before } }));
    await ingest([jsonl]);
    expect((await bodies()).join('\n')).toContain('Milestone 1 ships next week.');
  }, 120_000);

  test('a .jsonl cut back to its header after the import keeps every saved turn', async () => {
    writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join(''));
    await ingest([jsonl, json]);
    writeFileSync(jsonl, line(header));
    await ingest([jsonl, json]);
    for (const m of [...before, ...after]) expect((await bodies())[0]!.split(m.content[0]!.text)).toHaveLength(2);
  }, 120_000);

  test('messages without an id are kept each, and copied once', async () => {
    const bare = [...before, ...after, { ...before[0], content: [{ text: 'yes' }] }, { ...before[0], content: [{ text: 'yes' }] }].map(({ type, content }) => ({ type, content }));
    writeFileSync(json, JSON.stringify({ ...header, messages: bare }));
    for (const [copied, extra] of [[2, []], [bare.length, [{ type: 'user', content: [{ text: 'yes' }] }]]] as const) {
      writeFileSync(jsonl, line(header) + bare.slice(0, copied).map(line).join('') + extra.map(line).join(''));
      await ingest([json, jsonl]);
      const body = (await bodies()).join('\n');
      for (const m of [...before, ...after]) expect(body.split(m.content[0]!.text)).toHaveLength(2);
      expect(body.match(/: yes$/gm)).toHaveLength(2 + extra.length);
    }
  }, 120_000);

  test('a copy cut short and then written to never shortens the page, whichever file is named', async () => {
    await ingest([json]);
    writeFileSync(jsonl, line(header) + line(before[0]) + line(after[0]));
    for (const paths of [[json], [jsonl], [json, jsonl], [jsonl, json]]) {
      expect((await ingest(paths)).cleanScan).toBe(true);
      const body = (await bodies()).join('\n');
      for (const m of [...before, after[0]!]) expect(body).toContain(m.content[0]!.text);
    }
  }, 120_000);

  test('the archive catches up a pair whose copy finishes while it reads', async () => {
    await setArchiveEnabled(engine, true);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-12-08T09:00:00.000Z', through: '2026-12-08' }));
    writeFileSync(jsonl, cut);
    const parse = geminiCliAdapter.parse.bind(geminiCliAdapter);
    const settling = spyOn(geminiCliAdapter, 'parse').mockImplementation((path, opts) => {
      writeFileSync(jsonl, path === json ? copied : cut); // the two reads see a different state of the copy, in either order
      return parse(path, opts);
    });
    const readers = fileArchiveReaders([{ format: 'gemini-cli', root: join(base, '.gemini', 'tmp'), extension: '.jsonl', extensions: ['.jsonl', '.json'] }]).filter(r => r.harness === 'gemini-cli');
    try { await runArchiveMaintenance(engine, { runner: 'test', now: new Date('2026-12-16T09:00:00Z'), readers }); } finally { settling.mockRestore(); }
    const body = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/gemini-cli/')).map(p => p.body).join('\n');
    for (const m of before) expect(body.split(m.content[0]!.text)).toHaveLength(2);
  }, 120_000);

  /** The pair at every stage of a resume, with a torn line where the harness was still writing. */
  const full = JSON.stringify({ ...header, messages: before });
  const torn = (m: object) => line(m).slice(0, 40);
  const stages: Array<[string, string | null, string | null, number]> = [
    ['before the resume', full, null, 2],
    ['a .jsonl just created', full, '', 2],
    ['a torn header', full, line(header).slice(0, 30), 2],
    ['a torn copy', full, line(header) + line(before[0]) + torn(before[1]!), 2],
    ['a copy cut short that then grew', full, line(header) + line(before[0]) + line(after[0]), 3],
    ['the .json gone', null, line(header) + line(before[0]) + line(after[0]), 3],
    ['the whole session', full, line(header) + [...before, ...after].map(line).join(''), 4],
    ['the .jsonl gone', full, null, 4],
    ['only the whole .jsonl', null, line(header) + [...before, ...after].map(line).join(''), 4],
  ];
  const put = (path: string, text: string | null) => text === null ? rmSync(path, { force: true }) : writeFileSync(path, text);
  const reader = () => fileArchiveReaders([{ format: 'gemini-cli', root: join(base, '.gemini', 'tmp'), extension: '.jsonl', extensions: ['.jsonl', '.json'] }]).filter(r => r.harness === 'gemini-cli');

  test('the archive keeps every turn it has through each stage of a resume, and adds the rest once', async () => {
    await setArchiveEnabled(engine, true);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    for (const [stage, legacy, resumed, turns] of stages) {
      put(json, legacy);
      put(jsonl, resumed);
      const result = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', now: new Date('2026-12-10T00:00:00Z'), readers: reader() });
      expect([stage, result.errors]).toEqual([stage, []]);
      const body = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/gemini-cli/')).map(p => p.body).join('\n');
      expect([stage, [...before, ...after].map(m => body.split(m.content[0]!.text).length - 1)]).toEqual([stage, [1, 1, 1, 1].fill(0, turns)]);
    }
  }, 120_000);

  test('either order gives the same page, and the same archived session, at each stage with both files', async () => {
    for (const [stage, legacy, resumed] of stages.filter(([, a, b]) => a !== null && b !== null)) {
      const pages: string[] = [];
      const sessions: string[] = [];
      for (const paths of orders()) {
        await reset();
        put(json, legacy);
        put(jsonl, resumed);
        await ingest(paths);
        pages.push(JSON.stringify(await engine.executeRaw("SELECT slug, title, compiled_truth, frontmatter FROM pages WHERE type = 'conversation' ORDER BY slug")));
        sessions.push(JSON.stringify((await loadSession('gemini-cli', SID, paths))!.session.messages));
      }
      expect([stage, pages[0]]).toEqual([stage, pages[1]!]);
      expect([stage, sessions[0]]).toEqual([stage, sessions[1]!]);
    }
  }, 120_000);

  test('a rewound turn stays out in either order, copied whole or cut short', async () => {
    for (const copy of [before, before.slice(0, 1)]) for (const paths of [...orders(), [json], [jsonl]]) {
      await reset();
      writeFileSync(jsonl, line(header) + copy.map(line).join('') + line({ $rewindTo: 'm2' }) + line(after[0]));
      await ingest(paths);
      const body = (await bodies()).join('\n');
      expect(body).not.toContain('Milestone 1 ships next week.');
      expect(body).toContain('Summarize the roadmap.');
      expect(body).toContain('Move milestone 1');
    }
  }, 120_000);

  const archiveRun = async () => {
    await setArchiveEnabled(engine, true);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    const result = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-01', now: new Date('2026-12-15T00:00:00Z'), readers: reader() });
    expect(result.errors).toEqual([]);
    return (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/gemini-cli/')).map(p => p.body).join('\n');
  };
  const timesHeld = (body: string, texts: string[]) => texts.map(text => body.split(text).length - 1);

  test('a log that lost its end keeps the archived turns, though it holds a patch of another turn', async () => {
    const start = line(header) + before.map(line).join('') + line({ $patch: { id: 'm2', content: [{ text: 'Milestone 1 ships in two weeks.' }] } });
    for (const legacy of [true, false]) {
      await reset();
      if (!legacy) rmSync(json);
      writeFileSync(jsonl, start + after.map(line).join(''));
      await archiveRun();
      writeFileSync(jsonl, start);
      expect(timesHeld(await archiveRun(), ['Summarize the roadmap.', 'Milestone 1 ships in two weeks.', 'Move milestone 1', 'Moved.'])).toEqual([1, 1, 1, 1]);
    }
  }, 120_000);

  test('a turn the log patched or took out after it was archived is replaced in the archive', async () => {
    writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join(''));
    await archiveRun();
    writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join('') + line({ $patch: { id: 'm2', content: [{ text: 'Milestone 1 ships in the week after next.' }] } }) + line({ $rewindTo: 'm4' }));
    expect(timesHeld(await archiveRun(), ['Milestone 1 ships next week.', 'Milestone 1 ships in the week after next.', 'Move milestone 1', 'Moved.'])).toEqual([0, 1, 1, 0]);
  }, 120_000);

  test('a list the session sets later, or a message written again without its text, leaves the archived turns', async () => {
    for (const later of [{ $set: { messages: after.slice(1) } }, { $set: { messages: [before[0], null] } }, { ...before[1]!, content: [], toolCalls: [] }]) {
      await reset();
      writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join(''));
      await archiveRun();
      writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join('') + line(later));
      expect(timesHeld(await archiveRun(), ['Summarize the roadmap.', 'Milestone 1 ships next week.', 'Move milestone 1', 'Moved.'])).toEqual([1, 1, 1, 1]);
    }
  }, 120_000);

  test('a prompt taken back by a list before or after a rewind does not stop the day from growing', async () => {
    rmSync(json);
    const taken = message(5, 'user', 'A prompt whose request failed.');
    const start = line(header) + [...before, ...after, taken].map(line).join('');
    const next = message(6, 'user', 'What about milestone 2?');
    for (const back of [{ $set: { messages: [...before, ...after] } }, { ...taken, content: [] }]) {
      await reset();
      writeFileSync(jsonl, start);
      await archiveRun();
      writeFileSync(jsonl, start + line(back) + line({ $rewindTo: 'm3' }) + line(next));
      expect(timesHeld(await archiveRun(), ['Summarize the roadmap.', 'Milestone 1 ships next week.', 'Move milestone 1', 'Moved.', 'A prompt whose', 'What about milestone 2?'])).toEqual([1, 1, 0, 0, 0, 1]);
    }
    await reset();
    const rewound = line(header) + [...before, ...after].map(line).join('') + line({ $rewindTo: 'm3' }) + line(taken);
    writeFileSync(jsonl, rewound);
    await archiveRun();
    writeFileSync(jsonl, rewound + line({ $set: { messages: before } }) + line(next));
    expect(timesHeld(await archiveRun(), ['Summarize the roadmap.', 'Milestone 1 ships next week.', 'A prompt whose', 'What about milestone 2?'])).toEqual([1, 1, 1, 1]);
  }, 120_000);

  const starts: Array<[string, string, string[]]> = [
    ['an empty list set before the copy', line({ $set: { ...header, messages: [] } }), []],
    ['a list set before the copy that holds only the first message', line({ $set: { ...header, messages: before.slice(0, 1) } }), []],
    ['a header whose list holds only the first message, then a new turn', line({ ...header, messages: before.slice(0, 1) }) + line(after[0]), ['Move milestone 1']],
  ];
  for (const [what, start, added] of starts) test(`${what} hides no turn of the .json`, async () => {
    writeFileSync(jsonl, start);
    const texts = ['Summarize the roadmap.', 'Milestone 1 ships next week.', ...added];
    for (const paths of [...orders(), [json]]) {
      await reset();
      await ingest(paths);
      expect(timesHeld((await bodies()).join('\n'), texts)).toEqual(texts.map(() => 1));
    }
    expect(timesHeld(await archiveRun(), texts)).toEqual(texts.map(() => 1));
  }, 120_000);

  test('a list the session sets after the copy adds its new messages and takes none away', async () => {
    writeFileSync(jsonl, line(header) + before.map(line).join('') + line({ $set: { messages: after } }));
    await ingest([json]);
    expect(timesHeld((await bodies()).join('\n'), ['Milestone 1 ships next week.', 'Move milestone 1', 'Moved.'])).toEqual([1, 1, 1]);
  }, 120_000);

  test('a compressed history keeps the turns before it and does not stop the day from growing', async () => {
    const summary = message(5, 'user', 'Snapshot of the talk so far.');
    const next = message(6, 'gemini', 'Milestone 2 is next.');
    const compressed = [...before, ...after].map(line).join('') + line({ $set: { messages: [summary] } }) + line(next);
    const texts = ['Summarize the roadmap.', 'Milestone 1 ships next week.', 'Move milestone 1', 'Moved.', 'Snapshot of the talk', 'Milestone 2 is next.'];
    for (const [legacy, archivedBefore, rewind] of [[true, true, false], [true, false, false], [true, true, true], [false, true, false], [false, true, true]]) {
      await reset();
      put(json, legacy ? full : null);
      const extra = rewind ? line(message(7, 'user', 'other')) + line({ $rewindTo: 'm7' }) : '';
      writeFileSync(jsonl, line(header) + extra + [...before, ...after].map(line).join(''));
      if (archivedBefore) await archiveRun();
      writeFileSync(jsonl, line(header) + extra + compressed);
      expect(timesHeld(await archiveRun(), texts)).toEqual(texts.map(() => 1));
    }
  }, 120_000);

  test('messages without an id that differ only in their display text are both kept', async () => {
    const shown = (text: string) => ({ type: 'user', timestamp: header.startTime, content: [], displayContent: text });
    writeFileSync(json, JSON.stringify({ ...header, messages: [before[0], shown('First command.')] }));
    writeFileSync(jsonl, line(header) + line(before[0]) + line(after[0]) + line(shown('Second command.')));
    expect(timesHeld(await archiveRun(), ['Summarize the roadmap.', 'First command.', 'Move milestone 1', 'Second command.'])).toEqual([1, 1, 1, 1]);
    writeFileSync(jsonl, line(header) + line(before[0]) + line({ ...shown('First command.'), timestamp: '2026-12-08T11:00:00Z' }) + line(after[0]));
    expect((await loadSession('gemini-cli', SID, [json]))!.session.messages.map(m => m.text)).toEqual(['First command.', 'Summarize the roadmap.', 'Move milestone 1 to the week after.']);
  }, 120_000);

  test('a damaged .json does not hide a .jsonl that can be read', async () => {
    writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join(''));
    for (const damaged of [line({ ...header, messages: before }) + '{', line({ $set: header })]) {
      await reset();
      writeFileSync(json, damaged);
      await ingest([json, jsonl]);
      for (const body of [(await bodies()).join('\n'), await archiveRun()]) expect(timesHeld(body, ['Summarize the roadmap.', 'Moved.'])).toEqual([1, 1]);
    }
  }, 120_000);

  test('a message without a time keeps the day the .json gives it', async () => {
    const untimed = { id: 'm1', type: 'user', content: [{ text: 'Summarize the roadmap.' }] };
    const head = { sessionId: SID, projectHash: 'proj-widget' };
    writeFileSync(json, JSON.stringify({ ...head, lastUpdated: '2026-12-08T11:05:00.000Z', messages: [untimed] }));
    await archiveRun();
    writeFileSync(jsonl, line({ ...head, lastUpdated: '2026-12-09T11:05:00.000Z' }) + line(untimed) + line({ ...after[1]!, timestamp: '2026-12-09T11:04:00.000Z' }));
    expect(timesHeld(await archiveRun(), ['Summarize the roadmap.', 'Moved.'])).toEqual([1, 1]);
    await reset();
    await archiveRun();
    expect((await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/gemini-cli/')).map(p => p.slug.split('/')[2]).sort()).toEqual(['2026-12-08', '2026-12-09']);
  }, 120_000);

  test('messages rewound after the resume stay out of the page', async () => {
    writeFileSync(jsonl, line(header) + before.map(line).join('') + line({ $rewindTo: 'm2' }) + line(after[0]));
    await ingest([jsonl, json]);
    expect((await bodies())[0]).not.toContain('Milestone 1 ships next week.');
  }, 120_000);

  test('a .json with no .jsonl beside it imports as before', async () => {
    expect((await ingest([json])).sessionsImported).toBe(1);
  }, 120_000);

  const cutShort: Array<[string, () => void]> = [
    ['cut short, then written to', () => writeFileSync(jsonl, line(header) + line(before[0]) + line(after[0]))],
    ['empty', () => writeFileSync(jsonl, '')],
    ['a header only', () => writeFileSync(jsonl, line(header))],
    ['a header and the first message', () => writeFileSync(jsonl, line(header) + line(before[0]))],
    ['another session', () => writeFileSync(jsonl, line({ ...header, sessionId: 'ab123456-1111-4222-8333-444455556666' }) + line(message(5, 'user', 'an unrelated session')))],
    ['a symlink', () => { const target = join(base, 'elsewhere.jsonl'); writeFileSync(target, line(header) + before.map(line).join('')); symlinkSync(target, jsonl); }],
  ];
  for (const [what, write] of cutShort) for (const i of [0, 1]) test(`a .jsonl that is ${what} does not hide the .json (order ${i})`, async () => {
    write();
    await ingest(orders()[i]!);
    expect((await bodies()).join('\n')).toContain('Milestone 1 ships next week.');
  }, 120_000);

  test('a .jsonl over the byte cap is refused by name, and the older .json does not replace its page', async () => {
    writeFileSync(jsonl, line(header) + before.map(line).join('') + after.map(line).join(''));
    await ingest([jsonl]);
    const result = await ingest([jsonl, json], JSON.stringify({ ...header, messages: before }).length + 1);
    expect(result).toMatchObject({ erroredFiles: 2, cleanScan: false });
    expect((await bodies())[0]).toContain('Moved.');
  }, 120_000);

  test('the archive reads the .json of a pair whose .jsonl is over the cap, and never shrinks a fuller page with it', async () => {
    await setArchiveEnabled(engine, true);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    writeFileSync(jsonl, line(header) + before.map(line).join('') + line({ $set: { sessionId: SID } }) + after.map(line).join(''));
    const cap = JSON.stringify({ ...header, messages: before }).length + 1;
    const archive = async (maxBytes?: number) => {
      const result = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', now: new Date('2026-12-10T00:00:00Z'), ...(maxBytes ? { maxBytes } : {}),
        readers: fileArchiveReaders([{ format: 'gemini-cli', root: join(base, '.gemini', 'tmp'), extension: '.jsonl', extensions: ['.jsonl', '.json'] }]).filter(r => r.harness === 'gemini-cli') });
      return result.days.map(d => [d.day, d.status, d.messages]);
    };
    expect(await archive(cap)).toEqual([['2026-12-08', 'written', 2]]);
    expect(await archive()).toEqual([['2026-12-08', 'written', 4]]);
    expect(await archive(cap)).toEqual([['2026-12-08', 'kept', 2]]);
    expect((await archivedPages(engine)).map(p => p.body).join('\n')).toContain('Moved.');

    writeFileSync(jsonl, line(header) + [...before, ...after].map(line).join('') + line({ $rewindTo: 'm2' }));
    expect(await archive()).toEqual([['2026-12-08', 'written', 1]]);
    expect(await archive(cap)).toEqual([['2026-12-08', 'kept', 2]]);
    expect((await archivedPages(engine)).map(p => p.body).join('\n')).not.toContain('Milestone 1 ships next week.');
  }, 120_000);
});
