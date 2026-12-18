/**
 * `gbrain sources detach|attach|archive|purge` and `gbrain files clean|unmirror` honour `--dry-run`: they say what they
 * would do and leave the files and the database as they were.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: with `--dry-run` each of these subcommands changes nothing and returns; without it each still acts.
 *  2. Regression: `sources` and `files` accept `--dry-run` for every subcommand and these six never read it. detach,
 *     attach, clean and unmirror change files on disk. On a classic (non-managed) brain archive and purge archived and
 *     permanently deleted the source, and after #12116 fail on the read-only engine instead of previewing. Every
 *     dry-run and preview test fails on master.
 *  3. Existing coverage: read-only-nowrite-guard pins the database guard, which never sees a file unlink; the sources
 *     suites pass `--dry-run` to `remove` and to subcommands that already read it.
 *  4. Seam: none. `runSources` and `runFiles` get the engine the CLI hands them for `--dry-run` (`createReadOnlyEngine`);
 *     `process.exit` is turned into a throw so a refused command cannot end the test run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { runSources } from '../src/commands/sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const SOURCE = 'dry-run-example';

for (const backend of testBackends()) describe(`sources and files --dry-run (${backend})`, () => {
  let engine: BrainEngine;
  let dir = '';
  const home = process.cwd();
  let exit: { mockRestore(): void };
  /** The engine `gbrain sources ... --dry-run` is handed by the CLI. */
  const dryRunEngine = () => createReadOnlyEngine(engine, 'connect:read_only');
  const state = () => engine.executeRaw<{ archived: boolean; pages: number }>(
    `SELECT archived, (SELECT count(*)::int FROM pages p WHERE p.source_id = s.id) AS pages FROM sources s WHERE s.id = $1`, [SOURCE]);
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-dry-run-'));
    exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`process.exit(${code})`); }) as never);
    await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [SOURCE]);
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [SOURCE]);
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter)
      VALUES ('notes/widget-log', $1, 'note', 'Widget log', 'Synthetic body', '{}'::jsonb)`, [SOURCE]);
  });

  afterEach(() => {
    process.chdir(home);
    exit.mockRestore();
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });

  test('sources detach --dry-run keeps the pin', async () => {
    const pin = file('.gbrain-source', `${SOURCE}\n`);
    process.chdir(dir);
    await runSources(dryRunEngine(), ['detach', '--dry-run']);
    expect(existsSync(pin)).toBe(true);
  });

  test('sources detach --preview keeps the pin', async () => {
    // The CLI opens `--preview` on the same read-only engine as `--dry-run`.
    const pin = file('.gbrain-source', `${SOURCE}\n`);
    process.chdir(dir);
    await runSources(dryRunEngine(), ['detach', '--preview']);
    expect(existsSync(pin)).toBe(true);
  });

  test('sources attach --dry-run leaves the existing pin as it is', async () => {
    const pin = file('.gbrain-source', 'other-example\n');
    process.chdir(dir);
    await runSources(dryRunEngine(), ['attach', SOURCE, '--dry-run']);
    expect(readFileSync(pin, 'utf8')).toBe('other-example\n');
  });

  test('files clean --yes --dry-run keeps the redirect pointers', async () => {
    const pointer = file('whiteboard.png.redirect.yaml', 'target: synthetic/whiteboard.png\n');
    await runFiles(dryRunEngine(), ['clean', dir, '--yes', '--dry-run']);
    expect(existsSync(pointer)).toBe(true);
  });

  test('files clean --dry-run previews without asking for --yes', async () => {
    const pointer = file('whiteboard.png.redirect.yaml', 'target: synthetic/whiteboard.png\n');
    await runFiles(dryRunEngine(), ['clean', '--dry-run', dir]);
    expect(existsSync(pointer)).toBe(true);
  });

  test('files unmirror --dry-run keeps the mirror marker', async () => {
    const marker = file('.supabase', 'bucket: synthetic\n');
    await runFiles(dryRunEngine(), ['unmirror', dir, '--dry-run']);
    expect(existsSync(marker)).toBe(true);
  });

  test('sources archive --dry-run leaves the source active', async () => {
    await runSources(dryRunEngine(), ['archive', SOURCE, '--dry-run']);
    expect(await state()).toEqual([{ archived: false, pages: 1 }]);
  }, 60_000);

  test('sources purge <id> --confirm-destructive --dry-run deletes nothing', async () => {
    await runSources(dryRunEngine(), ['purge', SOURCE, '--confirm-destructive', '--dry-run']);
    expect(await state()).toEqual([{ archived: false, pages: 1 }]);
  }, 60_000);

  test('sources purge --dry-run lists the expired archives and deletes none', async () => {
    await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '5 days', archive_expires_at = now() - interval '2 days' WHERE id = $1`, [SOURCE]);
    const log = spyOn(console, 'log');
    try {
      await runSources(dryRunEngine(), ['purge', '--dry-run']);
      expect(log.mock.calls.flat().join('\n')).toContain(SOURCE);
    } finally {
      log.mockRestore();
    }
    expect(await state()).toEqual([{ archived: true, pages: 1 }]);
  }, 60_000);

  test('without --dry-run the same subcommands still act', async () => {
    const pin = file('.gbrain-source', `${SOURCE}\n`);
    const pointer = file('whiteboard.png.redirect.yaml', 'target: synthetic/whiteboard.png\n');
    const marker = file('.supabase', 'bucket: synthetic\n');
    await runFiles(engine, ['clean', dir, '--yes']);
    await runFiles(engine, ['unmirror', dir]);
    expect([existsSync(pointer), existsSync(marker)]).toEqual([false, false]);
    process.chdir(dir);
    await runSources(engine, ['detach']);
    expect(existsSync(pin)).toBe(false);
    await runSources(engine, ['archive', SOURCE]);
    expect(await state()).toEqual([{ archived: true, pages: 1 }]);
    await runSources(engine, ['purge', SOURCE, '--confirm-destructive']);
    expect(await state()).toEqual([]);
  }, 120_000);
});
