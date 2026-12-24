/**
 * #13401: a folder named in `dream.synthesize.session_corpus_dir` holds the user's own files, and neither a name nor a
 * session record proves that gbrain wrote one. Nothing there is deleted by age, and a sweep replaces no file of theirs.
 *
 * SERIAL: mutates GBRAIN_HOME and the database URLs.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHook } from '../src/commands/hook.ts';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const DAY = 24 * 60 * 60 * 1000;
const HASH = 'ab'.repeat(12);
let tmp: string;
let chosen: string;
const VARIABLES = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL'] as const;
let saved: Array<string | undefined>;

const writeConfig = (dir: string | null) => writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({
  engine: 'pglite', database_path: join(tmp, '.gbrain', 'brain.pglite'), memory: { auto_writeback: 'salient' },
  ...(dir ? { dream: { synthesize: { session_corpus_dir: dir } } } : {}),
}) + '\n');

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gb-chosen-corpus-')));
  saved = VARIABLES.map(name => process.env[name]);
  for (const name of VARIABLES) delete process.env[name];
  process.env.GBRAIN_HOME = tmp;
  chosen = join(tmp, 'documents', 'transcripts');
  for (const dir of [join(tmp, 'ws'), join(tmp, '.gbrain'), chosen]) mkdirSync(dir, { recursive: true });
  writeConfig(chosen);
});
afterEach(() => {
  VARIABLES.forEach((name, n) => { if (saved[n] === undefined) delete process.env[name]; else process.env[name] = saved[n]; });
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

async function endSession(sessionId = 'sess-new', question = 'a new question', env?: Record<string, string>): Promise<void> {
  const projects = join(tmp, 'claude', 'projects', 'p1');
  mkdirSync(projects, { recursive: true });
  const transcript = join(projects, 's.jsonl');
  writeFileSync(transcript, [
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: question } }),
    JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] } }),
  ].join('\n') + '\n');
  expect(await runHook(['session-end'], {
    stdin: JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: join(tmp, 'ws') }),
    transcriptRoot: join(tmp, 'claude', 'projects'), spawnBackupCheck: () => {}, ...(env ? { env } : {}),
  })).toBe(0);
}
async function compactSession(sessionId: string): Promise<void> {
  const transcript = join(tmp, 'claude', 'projects', 'p1', 's.jsonl');
  expect(await runHook(['compact'], {
    stdin: JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: join(tmp, 'ws') }), transcriptRoot: join(tmp, 'claude', 'projects'),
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

  test('keeps captures too, with every edit and copy of one', async () => {
    const old = await capturedSession(chosen, 'sess-old', 400);
    aged(old, 400, readFileSync(old, 'utf8') + 'my own note\n');
    const theirs = [
      old, join(chosen, 'sourced', 'sess-old.source.json'),
      aged(`${old}.backup.txt`, 400), aged(join(chosen, 'sourced', 'sess-old.src-other.txt'), 400), aged(join(chosen, 'sourced', 'sess-old.ledger.json'), 400),
      aged(join(chosen, `report.wb-${HASH}.txt`), 400), aged(join(chosen, 'sourced', `draft.seg-${HASH}.txt`), 400), aged(join(chosen, `draft.seg-${HASH}.txt.notes.receipt.json`), 1),
    ];
    await endSession();
    expect(missing(theirs)).toEqual([]);
    expect(readFileSync(old, 'utf8')).toContain('my own note');
  });

  test('a resumed session keeps the text it replaces, and files that only have the name of a mark', async () => {
    await endSession('sess-edited');
    const file = join(chosen, 'sourced', 'sess-edited.src-_unresolved.txt');
    writeFileSync(file, 'my edited copy\n');
    for (const mark of ['.ingested', '.in-progress']) writeFileSync(file + mark, 'my notes\n');
    await endSession('sess-edited');
    await endSession('sess-edited');
    expect(readFileSync(file, 'utf8')).toContain('a new question');
    const kept = readdirSync(dirname(file)).filter(name => name.includes('.replaced-'));
    expect(kept.map(name => readFileSync(join(dirname(file), name), 'utf8'))).toEqual(['my edited copy\n']);
    for (const mark of ['.ingested', '.in-progress']) expect(readFileSync(file + mark, 'utf8')).toBe('my notes\n');
  });

  test('a copy of replaced text that was edited is not taken for the text itself', async () => {
    await endSession('sess-twice');
    const file = join(chosen, 'sourced', 'sess-twice.src-_unresolved.txt');
    const copies = () => readdirSync(dirname(file)).filter(name => name.includes('.replaced-')).map(name => join(dirname(file), name));
    writeFileSync(file, 'first note\n');
    await endSession('sess-twice');
    writeFileSync(file, 'first note\n');
    writeFileSync(copies()[0]!, 'second note\n');
    await endSession('sess-twice');
    expect(copies().map(path => readFileSync(path, 'utf8')).sort()).toEqual(['first note\n', 'second note\n']);
  });

  test('an edit they save while the new version is being written is kept too', async () => {
    await endSession('sess-late');
    const file = join(chosen, 'sourced', 'sess-late.src-_unresolved.txt');
    const write = fs.writeFileSync;
    const staging = spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof write>) => {
      write(...args);
      if (String(args[0]).startsWith(`${file}.tmp-`)) write(file, 'saved at the last moment\n');
    });
    try { await endSession('sess-late', 'a second question'); } finally { staging.mockRestore(); }
    const kept = readdirSync(dirname(file)).filter(name => name.includes('.replaced-')).map(name => readFileSync(join(dirname(file), name), 'utf8'));
    expect(kept).toEqual(['saved at the last moment\n']);
    expect(readFileSync(file, 'utf8')).toContain('a second question');
  });

  test('a file of theirs with the name of a mark is kept, also when it holds JSON or only a number', async () => {
    const json = '{"chapter":"my unique notes"}\n';
    const names = ['other.source.json', 'other.src-_unresolved.txt.ingested', 'other.src-_unresolved.txt.in-progress'];
    const mine = names.map(name => aged(join(chosen, 'sourced', name), 1, json));
    aged(join(chosen, 'sourced', 'other.source.lock'), 1, '874255\n');
    await endSession('other');
    expect(mine.map(path => readFileSync(path, 'utf8'))).toEqual(mine.map(() => json));
    expect(readdirSync(join(chosen, 'sourced')).filter(name => name.startsWith('other.source.lock')).map(name => readFileSync(join(chosen, 'sourced', name), 'utf8'))).toEqual(['874255\n']);
  });

  test('a number, an empty record or the wrong record under the name of a mark is theirs too', async () => {
    const at = (name: string) => join(chosen, 'sourced', name);
    const now = new Date().toISOString();
    const mine: Array<[string, string]> = [
      ['page.source.json', '147\n'], ['page.src-_unresolved.txt.ingested', '147\n'], ['page.src-_unresolved.txt.in-progress', '147\n'],
      ['bare.source.json', '{}\n'], ['bare.src-_unresolved.txt.in-progress', '[]\n'], ['bare.source.lock', '{}\n'],
      ['swap.source.json', JSON.stringify({ ingested_at: now })], ['swap.src-_unresolved.txt.ingested', JSON.stringify({ claimed_at: now })],
      ['swap.source.lock', JSON.stringify({ version: 1, session_id: 'swap' })],
    ];
    for (const [name, text] of mine) aged(at(name), 1, text);
    for (const id of ['page', 'bare', 'swap']) await endSession(id);
    expect(mine.map(([name]) => [name, readFileSync(at(name), 'utf8')])).toEqual(mine);
  });

  test("a session's seat, speaker and segment records replace no file of theirs", async () => {
    const at = (name: string) => join(chosen, 'sourced', name);
    const mine: Array<[string, string]> = [
      ['novel.seat.json', '{"row":"C","seat":12}\n'], ['novel.speaker.json', '"keynote notes"\n'], ['novel.ledger.json', '[{"rent":900}]\n'],
    ];
    for (const [name, text] of mine) aged(at(name), 1, text);
    await endSession('novel');
    await endSession('novel', 'a new question', { GBRAIN_SESSION_AGENT: 'worker' });
    await compactSession('novel');
    expect(mine.map(([name]) => [name, readFileSync(at(name), 'utf8')])).toEqual(mine);
    await endSession('plain');
    await compactSession('plain');
    expect(JSON.parse(readFileSync(at('plain.ledger.json'), 'utf8'))).toHaveLength(1); // control: a free name is used
  });

  test('nothing is written through a link of theirs that has the name of an unfinished write', async () => {
    const diary = aged(join(tmp, 'documents', 'diary.md'), 1, 'my diary\n');
    const names = ['sess-new.src-_unresolved.txt', 'sess-new.source.json', 'sess-new.seat.json', 'sess-new.speaker.json', 'sess-new.ledger.json'];
    mkdirSync(join(chosen, 'sourced'), { recursive: true });
    const links = names.map(name => join(chosen, 'sourced', `${name}.tmp-${process.pid}`));
    for (const link of links) symlinkSync(diary, link);
    await endSession('sess-new', 'a new question', { GBRAIN_SESSION_AGENT: 'worker' });
    await compactSession('sess-new');
    expect(readFileSync(diary, 'utf8')).toBe('my diary\n');
    expect(missing(names.map(name => join(chosen, 'sourced', name)))).toEqual([]);
    expect(links.map(link => lstatSync(link).isSymbolicLink())).toEqual(links.map(() => true));
  });

  test('text they saved in another encoding is compared by its bytes', async () => {
    await endSession('sess-latin');
    const file = join(chosen, 'sourced', 'sess-latin.src-_unresolved.txt');
    const copies = () => readdirSync(dirname(file)).filter(name => name.includes('.replaced-')).map(name => join(dirname(file), name));
    const [first, second] = [Buffer.from('disse \xe0\n', 'latin1'), Buffer.from('disse \xe8\n', 'latin1')];
    writeFileSync(file, first);
    await endSession('sess-latin');
    expect(copies()).toHaveLength(1);
    writeFileSync(file, first);
    writeFileSync(copies()[0]!, second);
    await endSession('sess-latin');
    expect(copies().map(path => readFileSync(path).toString('latin1')).sort()).toEqual(['disse \xe0\n', 'disse \xe8\n']);
  });

  test('a copy that became a link to the transcript is not taken for the text', async () => {
    await endSession('sess-link');
    const file = join(chosen, 'sourced', 'sess-link.src-_unresolved.txt');
    writeFileSync(file, 'only here\n');
    await endSession('sess-link');
    const [copy] = readdirSync(dirname(file)).filter(name => name.includes('.replaced-'));
    writeFileSync(file, 'only here\n');
    rmSync(join(dirname(file), copy!));
    symlinkSync(file, join(dirname(file), copy!));
    await endSession('sess-link');
    expect(readFileSync(join(dirname(file), `${copy}-2`), 'utf8')).toBe('only here\n');
  });

  test('control: a session that only grew leaves no second copy and is read again', async () => {
    await endSession('sess-grows', 'a new question');
    const file = join(chosen, 'sourced', 'sess-grows.src-_unresolved.txt');
    writeFileSync(file, readFileSync(file, 'utf8').slice(0, 20));
    read(file);
    await endSession('sess-grows');
    expect(readFileSync(file, 'utf8')).toContain('an answer');
    expect(readdirSync(dirname(file)).filter(name => name.startsWith('sess-grows.src-'))).toEqual(['sess-grows.src-_unresolved.txt']);
  });

  test('a session is saved in a folder it may write to but not list or read back, as another program that collects the files may want', async () => {
    const file = join(chosen, 'sourced', 'sess-drop.src-_unresolved.txt');
    mkdirSync(dirname(file), { recursive: true });
    fs.chmodSync(dirname(file), 0o300);
    const read = fs.readFileSync;
    try {
      for (const question of ['a new question', 'a later question']) {
        const refused = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
          if (String(args[0]).startsWith(`${file}.`)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          return read(...args);
        }) as typeof read);
        try { await endSession('sess-drop', question); } finally { refused.mockRestore(); }
        expect(readFileSync(file, 'utf8')).toContain(question);
      }
    } finally { fs.chmodSync(dirname(file), 0o700); }
  });

  test("a new session never replaces a file of theirs that has its record's name", async () => {
    const record = aged(join(chosen, 'sourced', 'novel.source.json'), 1, 'chapter list\n');
    const lock = aged(join(chosen, 'sourced', 'novel.source.lock'), 1, 'chapter two\n');
    await endSession('novel');
    expect([record, lock].map(path => readFileSync(path, 'utf8'))).toEqual(['chapter list\n', 'chapter two\n']);
    rmSync(lock);
    await endSession('novel');
    expect(readFileSync(record, 'utf8')).toBe('chapter list\n');
    expect(existsSync(join(chosen, 'sourced', 'novel.src-_unresolved.txt'))).toBe(true);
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

test('a link inside gbrain\'s own folders is not followed by a cleanup', async () => {
  writeConfig(null);
  const own = join(tmp, '.gbrain', 'transcripts');
  mkdirSync(join(own, 'corpus'), { recursive: true });
  symlinkSync(chosen, join(own, 'corpus', 'sourced'));
  symlinkSync(chosen, join(own, 'live'));
  const mine = [read(aged(join(chosen, 'ordinary.txt'), 400)), aged(join(chosen, 'travel.receipt.json'), 1), aged(join(chosen, 'current.txt'), 1)];
  await endSession('current');
  expect(await runHook(['stop'], { stdin: JSON.stringify({ session_id: 'current', cwd: join(tmp, 'ws') }) })).toBe(0);
  expect(missing(mine)).toEqual([]);
});

test("control: gbrain's own live folder is still emptied", async () => {
  writeConfig(null);
  const live = join(tmp, '.gbrain', 'transcripts', 'live');
  const [old, current] = [aged(join(live, 'old.txt'), 8), aged(join(live, 'current.txt'), 1)];
  await endSession('current');
  expect(existsSync(current)).toBe(false);
  expect(await runHook(['stop'], { stdin: JSON.stringify({ session_id: 'other', cwd: join(tmp, 'ws') }) })).toBe(0);
  expect(existsSync(old)).toBe(false);
});

test('a sweep replaces no file that only has the name of its marks', async () => {
  const { acquireCorpusClaim, runMaintenanceSweep } = await import('../src/core/sweep.ts');
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  try {
    await engine.setConfig('memory.auto_writeback', 'off');
    await engine.setConfig('dream.synthesize.session_corpus_dir', chosen);
    const text = '[user]\nwe agreed on the second venue\n';
    const personal = aged(join(chosen, 'personal.md'), 9, 'my diary\n');
    aged(join(chosen, 'chapter.txt'), 1, text);
    symlinkSync(personal, join(chosen, 'chapter.txt.ingested'));
    aged(join(chosen, 'outline.txt'), 9, text);
    const theirs = ['outline.txt.ingested', 'outline.txt.progress', 'outline.txt.progress.lock', 'ordinary.txt.in-progress', 'poem.txt.progress']
      .map(name => aged(join(chosen, name), 1, 'my notes\n'));
    for (const name of ['novel.txt.ingested', 'novel.txt.progress']) theirs.push(aged(join(chosen, name), 3, 'my notes\n'));
    for (const path of theirs.slice(-2)) aged(path, 3, '{"chapter":7}\n');
    for (const name of ['ordinary.txt', 'poem.txt', 'free.txt', 'novel.txt']) aged(join(chosen, name), 2, text);
    const numbers = [['book.txt.progress', '147\n'], ['play.txt.in-progress', '147\n'], ['song.txt.progress.lock', '{}\n'], ['trip.txt.receipt.json', '{"merchant":"coffee shop","total":5.5}\n'], ['draft.txt.failures.json', '{"version":1,"last_code":"workshop","notes":"only draft"}\n']] as const;
    for (const [name, content] of numbers) { aged(join(chosen, name), 3, content); aged(join(chosen, name.slice(0, name.indexOf('.txt') + 4)), 9, text); }
    const report = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: { embeddings: { available: false }, extraction: { available: false }, search: 'keyword-only', mode: 'keyless' } });
    expect(readFileSync(personal, 'utf8')).toBe('my diary\n');
    expect(theirs.map(path => readFileSync(path, 'utf8'))).toEqual(theirs.map((_, i) => i < 5 ? 'my notes\n' : '{"chapter":7}\n'));
    expect(numbers.map(([name]) => [name, readFileSync(join(chosen, name), 'utf8')])).toEqual(numbers.map(([name, content]) => [name, content]));
    expect(report.skipped).toContainEqual({ reason: 'corpus_mark_not_ours', count: 9 });
    aged(join(chosen, 'ordinary.txt.in-progress'), 1, 'my notes\n');
    expect(await acquireCorpusClaim(join(chosen, 'ordinary.txt.in-progress'))).toBe(false);
    expect(readFileSync(join(chosen, 'ordinary.txt.in-progress'), 'utf8')).toBe('my notes\n');
    expect(readFileSync(join(chosen, 'free.txt.ingested'), 'utf8')).toContain('writeback_off'); // control: an ordinary file is still handled
  } finally { await engine.disconnect(); }
}, 120_000);

test('with fact extraction turned off a sweep deletes no transcript it began to read in a chosen folder', async () => {
  const { runMaintenanceSweep } = await import('../src/core/sweep.ts');
  const { __setChatTransportForTests, configureGateway, resetGateway } = await import('../src/core/ai/gateway.ts');
  const own = join(tmp, '.gbrain', 'transcripts', 'corpus');
  const long = Array.from({ length: 24 }, (_, i) => `[user]\n${`part ${i} of the long talk `.repeat(400)}\n`).join('');
  for (const [folder, stays] of [[chosen, true], [own, false]] as const) {
    writeConfig(folder);
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    try {
      await engine.setConfig('memory.auto_writeback', 'salient');
      await engine.setConfig('dream.synthesize.session_corpus_dir', folder);
      configureGateway({ env: { ANTHROPIC_API_KEY: 'test-key' } });
      __setChatTransportForTests(async () => ({
        text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'anthropic:test-stub', providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      }));
      const interview = aged(join(folder, 'long interview.txt'), 400, long);
      const sweep = () => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' }, budgetMs: 60_000 });
      const [first] = (await sweep()).corpus_files;
      expect(first!.windows_done).toBeGreaterThan(0);
      expect(first!.windows_remaining).toBeGreaterThan(0);
      const kept = (await buildMemoryWritebackCheck(engine)).details?.transcripts_kept;
      if (stays) expect(kept).toBeUndefined(); // nothing is due there, so doctor offers no command that deletes it
      else expect(kept).toHaveLength(1);
      await engine.setConfig('facts.extraction_enabled', 'false');
      await sweep();
      expect(existsSync(interview)).toBe(stays);
    } finally {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.disconnect();
    }
  }
}, 240_000);

test('a retry replaces no failure record of theirs, and writes through no link', async () => {
  const { runSweep } = await import('../src/commands/sweep.ts');
  const { recordCorpusFailure } = await import('../src/core/context/corpus-windows.ts');
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await engine.setConfig('dream.synthesize.session_corpus_dir', chosen);
    const files = ['linked', 'plain'].map(name => aged(join(chosen, `${name}.txt`), 1));
    for (const file of files) await recordCorpusFailure(file, null, 'turn', null, null, Date.now(), new Error('model refused'));
    const [link, plain] = files.map(file => `${file}.failures.json`) as [string, string];
    const elsewhere = join(tmp, 'documents', 'elsewhere.json');
    renameSync(link, elsewhere);
    symlinkSync(elsewhere, link);
    const diary = aged(join(tmp, 'documents', 'diary.md'), 1, 'my diary\n');
    symlinkSync(diary, `${plain}.tmp-${process.pid}`);
    const notes = `${aged(join(chosen, 'notes.txt'), 1)}.failures.json`;
    writeFileSync(notes, JSON.stringify({ held: 'my notes', attempts: { version: 1, key: 'turn', source_incarnation: null, count: 1, first_at: 1, last_at: 1, last_code: 'x', fingerprint: null, rearmed: false } }));
    const kept = [link, diary, notes];
    const before = [...kept, plain].map(path => readFileSync(path, 'utf8'));
    await runSweep(engine, ['--retry-failed', '--apply', '--json']);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect([...kept, plain].map((path, i) => readFileSync(path, 'utf8') === before[i])).toEqual([true, true, true, false]); // control: gbrain's own record is reset
  } finally {
    log.mockRestore();
    await engine.disconnect();
  }
}, 120_000);

test('doctor says that nothing in a chosen folder is deleted, and when old sessions in its own are', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  try {
    await engine.setConfig('memory.auto_writeback', 'salient');
    await engine.setConfig('dream.synthesize.session_corpus_dir', chosen);
    aged(join(chosen, 'planning.txt'), 40);
    aged(join(chosen, 'sourced', 'interview.src-retired.txt'), 40);
    const theirs = await buildMemoryWritebackCheck(engine);
    expect(theirs.message).toContain('gbrain deletes nothing in a folder you chose');
    expect(theirs.message).toContain('name a source that is no longer in this brain');
    expect(theirs.message).not.toContain('deleted at 90d');
    expect(theirs.details?.corpus_backlog).toMatchObject({ past_retention: 1, kept_past_retention: 1, source_missing: 1 });
    await engine.unsetConfig('dream.synthesize.session_corpus_dir');
    writeConfig(null);
    const own = join(tmp, '.gbrain', 'transcripts', 'corpus');
    aged(join(own, 'planning.txt'), 40);
    const ours = await buildMemoryWritebackCheck(engine);
    expect(ours.message).toContain('they are deleted at 90d');
    expect(ours.details?.corpus_backlog).toMatchObject({ past_retention: 1, deleted_after_days: 90 });
    expect(ours.details?.corpus_backlog).not.toHaveProperty('kept_past_retention');
  } finally { await engine.disconnect(); }
}, 120_000);
