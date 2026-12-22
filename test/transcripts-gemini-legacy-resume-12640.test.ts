/**
 * #12640: Gemini CLI resumes a session saved as `<name>.json` in `<name>.jsonl` beside it: it copies every message
 * there, then appends, and leaves the `.json` as it was. `transcripts ingest` read both, and the one read last won.
 * One file of the pair is now read: the `.jsonl`, unless a resume cut short left it with fewer messages than the
 * `.json` and nothing of its own. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTranscripts } from '../src/commands/transcripts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { geminiCliAdapter } from '../src/core/transcripts/gemini-cli.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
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
    expect(first).toMatchObject({ sessionsSeen: 1, sessionsImported: 1, cleanScan: true, driftFiles: 0 });
    const stored = await bodies();
    expect(stored).toHaveLength(1);
    for (const m of [...before, ...after]) expect(stored[0]).toContain(m.content[0]!.text);
    expect((await ingest(orders()[i]!)).pages).toMatchObject({ imported: 0, skipped: 1 });
  }, 120_000);

  test('selecting only the .json imports the whole session from the .jsonl beside it', async () => {
    writeFileSync(jsonl, line(header) + before.map(line).join('') + after.map(line).join(''));
    const result = await ingest([json]);
    expect(result).toMatchObject({ sessionsSeen: 1, sessionsImported: 1, cleanScan: true });
    expect(result.files.map(f => f.path)).toEqual([json, jsonl]);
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
    expect(result).toMatchObject({ sessionsSeen: 1, sessionsImported: 1, cleanScan: true });
    expect((await bodies()).join('\n')).toContain('Milestone 1 ships next week.');
  }, 120_000);

  test('a pair that never settles during a run is read again by the next --since last run', async () => {
    writeFileSync(join(json, '..', 'session-2026-12-09T09-00-ab123456.jsonl'), line({ ...header, sessionId: 'ab123456-1111-4222-8333-444455556666' }) + line({ ...before[0], timestamp: '2026-12-09T09:00:00.000Z' }));
    const sinceLast = async () => {
      const log = spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runTranscripts(engine, ['ingest', join(base, '.gemini', 'tmp'), '--format', 'gemini-cli', '--source-id', 'default', '--since', 'last', '--json', '--quiet']);
        return JSON.parse(String(log.mock.calls.at(-1)![0])) as { sessionsImported: number; cleanScan: boolean };
      } finally { log.mockRestore(); }
    };
    writeFileSync(jsonl, cut);
    const parse = geminiCliAdapter.parse.bind(geminiCliAdapter);
    const unsettled = spyOn(geminiCliAdapter, 'parse').mockImplementation((path, opts) => {
      if (path === json || path === jsonl) writeFileSync(jsonl, path === json ? copied : cut);
      return parse(path, opts);
    });
    try { expect(await sinceLast()).toMatchObject({ sessionsImported: 1, cleanScan: false }); } finally { unsettled.mockRestore(); }
    expect((await bodies()).join('\n')).not.toContain('Milestone 1 ships next week.');
    writeFileSync(jsonl, copied);
    expect(await sinceLast()).toMatchObject({ cleanScan: true });
    expect((await bodies()).join('\n')).toContain('Milestone 1 ships next week.');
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
    expect(result).toMatchObject({ erroredFiles: 1, cleanScan: false });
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

    writeFileSync(jsonl, line(header) + before.map(line).join('') + line({ $rewindTo: 'm2' }));
    expect(await archive()).toEqual([['2026-12-08', 'written', 1]]);
    expect(await archive(cap)).toEqual([['2026-12-08', 'kept', 2]]);
    expect((await archivedPages(engine)).map(p => p.body).join('\n')).not.toContain('Milestone 1 ships next week.');
  }, 120_000);
});
