/**
 * #13401: a folder named in `dream.synthesize.session_corpus_dir` holds the user's own files. Ending a session deletes
 * only what the capture wrote there, never a file by its age and extension.
 *
 * SERIAL: mutates GBRAIN_HOME.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHook } from '../src/commands/hook.ts';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const DAY = 24 * 60 * 60 * 1000;
const HASH = 'ab'.repeat(12);
let tmp: string;
let chosen: string;
let savedHome: string | undefined;

const writeConfig = (dir: string | null) => writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({
  engine: 'pglite', database_path: join(tmp, '.gbrain', 'brain.pglite'), memory: { auto_writeback: 'salient' },
  ...(dir ? { dream: { synthesize: { session_corpus_dir: dir } } } : {}),
}) + '\n');

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gb-chosen-corpus-')));
  savedHome = process.env.GBRAIN_HOME;
  process.env.GBRAIN_HOME = tmp;
  chosen = join(tmp, 'documents', 'transcripts');
  for (const dir of [join(tmp, 'ws'), join(tmp, '.gbrain'), chosen]) mkdirSync(dir, { recursive: true });
  writeConfig(chosen);
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.GBRAIN_HOME;
  else process.env.GBRAIN_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

function aged(path: string, ageDays: number, content = '[user]\nwe agreed on the second venue\n'): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  const at = new Date(Date.now() - ageDays * DAY);
  utimesSync(path, at, at);
  return path;
}
/** The mark a sweep leaves on a file it has read. */
function read(path: string): string {
  writeFileSync(`${path}.ingested`, '{}\n');
  return path;
}

async function endSession(sessionId = 'sess-new'): Promise<void> {
  const projects = join(tmp, 'claude', 'projects', 'p1');
  mkdirSync(projects, { recursive: true });
  const transcript = join(projects, 's.jsonl');
  writeFileSync(transcript, [
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'a new question' } }),
    JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] } }),
  ].join('\n') + '\n');
  expect(await runHook(['session-end'], {
    stdin: JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: join(tmp, 'ws') }),
    transcriptRoot: join(tmp, 'claude', 'projects'), spawnBackupCheck: () => {},
  })).toBe(0);
}

/** A session the hook itself captured into `corpus`, made old. */
async function capturedSession(corpus: string, sessionId: string, ageDays: number): Promise<string> {
  await endSession(sessionId);
  const path = join(corpus, 'sourced', `${sessionId}.src-_unresolved.txt`);
  return read(aged(path, ageDays, readFileSync(path, 'utf8')));
}
const missing = (paths: string[]) => paths.filter(path => !existsSync(path));

describe('ending a session in a folder the user chose', () => {
  test('keeps every file of theirs, whatever its age, name or ending', async () => {
    const mine = [
      aged(join(chosen, '2024-03-11 planning call.txt'), 400),
      read(aged(join(chosen, 'kickoff.txt'), 40)),
      read(aged(join(chosen, '0f1e2d3c-4b5a-4c6d-8e7f-112233445566.txt'), 400)),
      read(aged(join(chosen, 'interview.src-default.txt'), 400)),
      aged(join(chosen, 'expenses.ledger.json'), 400),
      aged(join(chosen, 'march.receipt.json'), 400),
      aged(join(chosen, 'dataset.source.json'), 400),
      aged(join(chosen, 'keynote.speaker.json'), 400),
      aged(join(chosen, 'theatre.seat.json'), 400),
      aged(join(chosen, 'course.progress'), 400),
      aged(join(chosen, 'draft.tmp-2024'), 400),
      aged(join(chosen, 'yearly', 'old notes.txt'), 400),
      read(aged(join(chosen, 'sourced', 'quotes.txt'), 400)),
      read(aged(join(chosen, 'sourced', 'interview.src-nyc.txt'), 400)),
      aged(join(chosen, 'sourced', 'expenses.ledger.json'), 400),
    ];
    await endSession();
    expect(existsSync(join(chosen, 'sourced', 'sess-new.src-_unresolved.txt'))).toBe(true); // the hook did use this folder
    expect(missing(mine)).toEqual([]);
  });

  test('keeps links and what they point to', async () => {
    const elsewhere = aged(join(tmp, 'documents', 'elsewhere.txt'), 400);
    const links = [join(chosen, 'linked.txt'), join(chosen, `old.wb-${HASH}.txt`)];
    for (const link of links) symlinkSync(elsewhere, link);
    await endSession();
    expect(links.map(link => lstatSync(link).isSymbolicLink())).toEqual([true, true]);
    expect(existsSync(elsewhere)).toBe(true);
  });

  test('keeps a file of theirs that a sweep was told the source of', async () => {
    const { assignCorpusSessions } = await import('../src/core/context/corpus-source.ts');
    const mine = read(aged(join(chosen, 'sourced', 'kickoff.src-default.txt'), 400));
    expect(assignCorpusSessions(chosen, ['kickoff'], 'default')).toEqual(['kickoff']);
    await endSession();
    expect(missing([mine])).toEqual([]);
  });

  test('control: still deletes old captures, their marks and records, and keeps recent ones', async () => {
    const old = await capturedSession(chosen, 'sess-old', 40);
    const recent = await capturedSession(chosen, 'sess-recent', 2);
    const turns = [
      read(aged(join(chosen, `sess-a.wb-${HASH}.txt`), 40)),
      read(aged(join(chosen, 'sourced', `sess-a.seg-${HASH}.src-default.txt`), 40)),
    ];
    const record = aged(join(chosen, 'sourced', 'sess-old.source.json'), 1, readFileSync(join(chosen, 'sourced', 'sess-old.source.json'), 'utf8'));
    await endSession();
    expect([old, `${old}.ingested`, record, ...turns, ...turns.map(path => `${path}.ingested`)].filter(existsSync)).toEqual([]);
    expect(existsSync(recent)).toBe(true);
  });
});

test('a folder set only in the database is never cleaned by a session', async () => {
  writeConfig(null);
  const mine = [aged(join(chosen, 'planning.txt'), 400), read(aged(join(chosen, 'kickoff.txt'), 40))];
  const engine = new PGLiteEngine();
  await engine.connect({ database_path: join(tmp, '.gbrain', 'brain.pglite') });
  await engine.initSchema();
  await engine.setConfig('dream.synthesize.session_corpus_dir', chosen);
  await engine.disconnect();
  await endSession();
  expect(missing(mine)).toEqual([]);
  expect(existsSync(join(tmp, '.gbrain', 'transcripts', 'corpus', 'sourced', 'sess-new.src-_unresolved.txt'))).toBe(true);
}, 120_000);

test("control: gbrain's own folder keeps its rule, also when the setting names it", async () => {
  const own = join(tmp, '.gbrain', 'transcripts', 'corpus');
  for (const setting of [null, own]) {
    writeConfig(setting);
    const old = read(aged(join(own, 'session-before-the-spool.txt'), 40));
    await endSession();
    expect(existsSync(old)).toBe(false);
  }
});

test('a default folder that is a link to the user\'s folder counts as theirs', async () => {
  writeConfig(null);
  mkdirSync(join(tmp, '.gbrain', 'transcripts'), { recursive: true });
  symlinkSync(chosen, join(tmp, '.gbrain', 'transcripts', 'corpus'));
  const mine = read(aged(join(chosen, 'kickoff.txt'), 400));
  await endSession();
  expect(missing([mine])).toEqual([]);
});

test("doctor doesn't say that the user's own unread files will be deleted", async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  try {
    await engine.setConfig('memory.auto_writeback', 'salient');
    await engine.setConfig('dream.synthesize.session_corpus_dir', chosen);
    aged(join(chosen, 'planning.txt'), 40);
    const own = await buildMemoryWritebackCheck(engine);
    expect(own.message).toContain('1 of 1 session file(s) are older than the 30-day corpus retention');
    expect(own.message).toContain('gbrain did not capture them, so it never deletes them');
    expect(own.message).not.toContain('deleted at 90d');
    mkdirSync(join(chosen, 'sourced'), { recursive: true });
    const retired = aged(join(chosen, 'sourced', 'interview.src-retired.txt'), 40);
    const gone = await buildMemoryWritebackCheck(engine);
    expect(gone.message).toContain('2 of 2 session file(s)');
    expect(gone.message).not.toContain('deleted at 90d');
    rmSync(retired);
    aged(join(chosen, `sess-a.wb-${HASH}.txt`), 40);
    const both = await buildMemoryWritebackCheck(engine);
    expect(both.message).toContain('1 of them gbrain did not capture and never deletes; the others are deleted at 90d');
    expect(both.details?.corpus_backlog).toMatchObject({ pending: 2, past_retention: 2, own_files_past_retention: 1 });
  } finally { await engine.disconnect(); }
}, 120_000);
