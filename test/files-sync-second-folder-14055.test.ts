/**
 * #14055: `gbrain files sync <folder>` stores a file under its path inside the folder, so two folders can hold different
 * files under one stored name. Only the folder the stored bytes came from replaces them; any other needs --yes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY = 'contracts/contract.pdf';

for (const backend of testBackends()) describe(`files sync of a second folder (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, root: string, work: string;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    root = mkdtempSync(join(tmpdir(), 'gbrain-files-14055-'));
    mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
    writeFileSync(join(root, 'home', '.gbrain', 'config.json'), JSON.stringify({ engine: backend, storage: { backend: 'local', bucket: 'files', localPath: join(root, 'store') } }));
  }, 240_000);
  afterAll(async () => { process.exitCode = 0; await close(); rmSync(root, { recursive: true, force: true }); }, 60_000);
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM files');
    rmSync(join(root, 'store'), { recursive: true, force: true }); mkdirSync(join(root, 'store'));
    work = mkdtempSync(join(root, 'work-'));
    put('alpha', 'alpha signs'); put('beta', 'beta signs');
  });

  const put = (folder: string, text: string, path = KEY) => { const file = join(work, folder, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file; };
  const stored = (path = KEY) => readFileSync(join(root, 'store', path), 'utf8');
  const files = (...args: string[]) => withEnv({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SOURCE: undefined }, async () => {
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    const said: string[] = [], { log, error } = console;
    console.log = console.error = (...parts: unknown[]) => { said.push(parts.join(' ')); };
    try { await runFiles(engine, args); } finally { console.log = log; console.error = error; }
    const exit = Number(currentExitCode());
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    return { exit, conflicts: said.filter(line => line.includes('CONFLICT')), last: said.at(-1)!.replace('Files sync complete: ', '') };
  });
  const sync = (folder: string, ...flags: string[]) => files('sync', join(work, folder), ...flags);

  test('the first file is kept, the rest of the second folder is stored, and --yes replaces it', async () => {
    put('beta', 'annex', 'contracts/annex.pdf');
    expect(await sync('alpha')).toMatchObject({ exit: 0, last: '1 uploaded, 0 skipped (unchanged)' });
    for (const last of ['1 uploaded, 0 skipped (unchanged), 1 conflict(s)', '0 uploaded, 1 skipped (unchanged), 1 conflict(s)']) {
      const second = await sync('beta');
      expect(second).toMatchObject({ exit: 1, last });
      expect(second.conflicts[0]).toMatch(/contract\.pdf: .*another folder \(alpha-[0-9a-f]{12}\).*--yes/);
      expect([stored(), stored('contracts/annex.pdf')]).toEqual(['alpha signs', 'annex']);
    }
    put('alpha', 'alpha signs twice');
    expect(await sync('alpha')).toMatchObject({ exit: 0, last: '1 uploaded, 0 skipped (unchanged)' });
    expect(await sync('beta', '--yes')).toMatchObject({ exit: 0 });
    expect(stored()).toBe('beta signs');
    expect((await sync('alpha')).exit).toBe(1);
    expect(stored()).toBe('beta signs');
  });

  test('a moved folder goes on with the files it did not change before its next sync', async () => {
    await sync('alpha');
    renameSync(join(work, 'alpha'), join(work, 'moved'));
    expect(await sync('moved')).toMatchObject({ exit: 0, last: '0 uploaded, 1 skipped (unchanged)' });
    put('moved', 'alpha signs twice');
    expect(await sync('moved')).toMatchObject({ exit: 0, last: '1 uploaded, 0 skipped (unchanged)' });
  });

  test('a copy with the same bytes does not take the file away from the first folder', async () => {
    await sync('alpha');
    put('copy', 'alpha signs');
    expect(await sync('copy')).toMatchObject({ exit: 0, last: '0 uploaded, 1 skipped (unchanged)' });
    put('alpha', 'alpha signs twice');
    expect(await sync('alpha')).toMatchObject({ exit: 0, last: '1 uploaded, 0 skipped (unchanged)' });
    put('copy', 'the copy signs');
    expect((await sync('copy')).exit).toBe(1);
    expect(stored()).toBe('alpha signs twice');
  });

  test('a file an older gbrain stored is kept as well, and its own folder takes it over once the bytes agree', async () => {
    await sync('alpha');
    await engine.executeRaw("UPDATE files SET metadata = metadata - 'sync_folders' - 'sync_hash'");
    expect((await sync('beta')).conflicts[0]).toContain('nothing says it came from this folder');
    expect(stored()).toBe('alpha signs');
    expect((await sync('alpha')).exit).toBe(0);
    put('alpha', 'alpha signs twice');
    expect(await sync('alpha')).toMatchObject({ exit: 0, last: '1 uploaded, 0 skipped (unchanged)' });
  });

  test('a file uploaded by name since is not replaced by the folder', async () => {
    await engine.putPage('contracts', { type: 'note', title: 'Contracts', compiled_truth: 'Signed.' });
    await sync('alpha');
    await files('upload', put('new', 'signed copy', 'contract.pdf'), '--page', 'contracts');
    expect(stored()).toBe('signed copy');
    expect((await sync('alpha')).exit).toBe(1);
    expect(stored()).toBe('signed copy');
  });
});
