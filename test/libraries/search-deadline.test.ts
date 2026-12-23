/** The search deadline covers the search, not the time a cold child process needs to start. */
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { attachLibraryHost, indexLibraryHost } from '../../src/libraries/runtime.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { openLibraryCatalog, readCatalogState, snapshotDbPath } from '../../src/libraries/catalog.ts';
import { runIsolatedSnapshotFts } from '../../src/libraries/search-runner.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { withEnv } from '../helpers/with-env.ts';

const CHILD = join(import.meta.dir, '../../src/libraries/search-child.ts');
const child = (script: string) => ({ cmd: [process.execPath, '-e', script], env: { PATH: process.env.PATH ?? '' } });
const code = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e.code);

let engine: PGLiteEngine;
let home: string;
let snapshot: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gb-lib-deadline-'));
  const corpus = join(home, 'corpus');
  mkdirSync(corpus);
  writeFileSync(join(corpus, 'a.jsonl'), `${JSON.stringify({ publication: 'Synthetic Call', issue_date: '1906-04-19', page: '1', headline: 'Relief camps', text: 'Relief committees fed refugees.' })}\n`);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const gbrainHome = home;
  const lib = await attachLibraryHost(engine, { librarySlug: 'deadline-lib', title: 'Deadline', adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: corpus, configuredBackupBucket: null, gbrainHome });
  await indexLibraryHost(engine, { librarySlug: 'deadline-lib', gbrainHome });
  const dir = resolveLibraryDir(gbrainHome, lib.library_id);
  const catalog = openLibraryCatalog(dir, { readonly: true });
  snapshot = snapshotDbPath(dir, readCatalogState(catalog).active_snapshot_id!);
  catalog.close();
}, 60_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('library search deadline', () => {
  test('a child that takes longer to start than the deadline still returns its results', async () => {
    const slowStart = child(`await Bun.sleep(600); (await import(${JSON.stringify(CHILD)})).runSearchChildSubprocess()`);
    const { result, searchMs } = await runIsolatedSnapshotFts(snapshot, { ftsQuery: '"refugees"', limit: 3 }, 500, slowStart);
    expect(result.hits).toHaveLength(1);
    expect(searchMs).toBeLessThan(500);
  }, 20_000);

  test('a child that is ready but does not answer is stopped at the deadline', async () => {
    const started = Date.now();
    const hung = child(`await Bun.write(Bun.stdout, '\\n'); await Bun.sleep(30_000)`);
    expect(await code(runIsolatedSnapshotFts(snapshot, { ftsQuery: '"refugees"', limit: 3 }, 100, hung))).toBe('library_deadline_exceeded');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  test('a child that never gets ready is stopped too', async () => {
    const started = Date.now();
    expect(await code(runIsolatedSnapshotFts(snapshot, { ftsQuery: '"refugees"', limit: 3 }, 100, child('await Bun.sleep(30_000)')))).toBe('library_deadline_exceeded');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  test('an ordinary question says so when its library search timed out', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const ask = async () => JSON.stringify(await dispatchToolCall(engine, 'search', { query: 'relief committees refugees' }, { remote: true, transport: 'stdio', sourceId: 'default' }));
      await engine.setConfig('libraries.search_timeout_ms', '2000');
      expect(await ask()).toContain('gbrain-library-quote');
      await engine.setConfig('libraries.search_timeout_ms', '300');
      // An exclusive lock makes the child wait past the deadline.
      const lock = new Database(snapshot);
      lock.run('BEGIN EXCLUSIVE');
      try {
        const timedOut = await ask();
        expect(timedOut).not.toContain('gbrain-library-quote');
        expect(timedOut).toContain('library_deadline_exceeded');
      } finally {
        lock.run('ROLLBACK');
        lock.close();
      }
    });
  }, 60_000);
});
