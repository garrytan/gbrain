/**
 * An unmanaged PGLite import and stale link drain give the event loop a turn while they work.
 *
 * 1. Protects: `runImport`'s file loop returns to the event loop every GBRAIN_SYNC_YIELD_EVERY files, and the
 *    unmanaged `extractStaleFromDB` drain once per batch, so a timer, a Ctrl-C (SIGINT) handler or the SIGTERM cleanup
 *    runs while they walk. On a database-only PGLite brain `gbrain import`, the import of a first or `--full`
 *    `gbrain sync` and `gbrain extract --stale` then stop when they are interrupted instead of finishing every file
 *    and page first (and exiting 0, the signal never handled).
 * 2. Fails when: either loop runs on PGLite's microtask chain alone. A timer queued once the walk has started then
 *    fires only after the last file or page.
 * 3. PGLite only: on Postgres every statement is socket I/O, which already returns to the event loop. Synthetic data.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ImportAbortError, runImport } from '../src/commands/import.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { withEnv } from './helpers/with-env.ts';

const FILES = 160;
const YIELD_EVERY = 16;
const root = mkdtempSync(join(tmpdir(), 'gbrain-pglite-turn-'));
const vault = join(root, 'vault');
let engine: PGLiteEngine;

function writeVault(): void {
  mkdirSync(join(vault, 'notes'), { recursive: true });
  for (let i = 0; i < FILES; i++) {
    writeFileSync(join(vault, 'notes', `note-${String(i).padStart(3, '0')}.md`),
      `---\ntype: note\ntitle: Note ${i}\n---\n\nNote ${i} links to [[notes/note-${String((i + 1) % FILES).padStart(3, '0')}]].\n`);
  }
}
/** An abort the walk can only meet on a macrotask turn: `arm()`, called from inside the walk, queues it as a timer. */
function abortOnNextTurn(): { signal: AbortSignal; arm: () => void } {
  const controller = new AbortController();
  let armed = false;
  return { signal: controller.signal, arm: () => { if (!armed) { armed = true; setTimeout(() => controller.abort(new Error('timer')), 0); } } };
}
const count = async (sql: string) => (await engine.executeRaw<{ n: number }>(sql))[0]!.n;

beforeAll(async () => {
  writeVault();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe('unmanaged PGLite walks leave the microtask queue while they work', () => {
  test('runImport stops at the next turn after a timer queued at its first file aborts it, not after the last file', async () => {
    await withEnv({ GBRAIN_HOME: join(root, 'home-import'), GBRAIN_SYNC_YIELD_EVERY: String(YIELD_EVERY) }, async () => {
      const abort = abortOnNextTurn();
      let thrown: unknown = null;
      try {
        await runImport(engine, [vault, '--no-embed', '--fresh'], { signal: abort.signal, noExtract: true, onFileResult: async () => { abort.arm(); return undefined; } });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ImportAbortError);
      const pages = await count('SELECT count(*)::int AS n FROM pages');
      expect(pages).toBeGreaterThan(0);
      expect(pages).toBeLessThanOrEqual(YIELD_EVERY);
    });
  }, 120_000);

  test('extractStaleFromDB stops after the batch in which a timer aborted it', async () => {
    await withEnv({ GBRAIN_HOME: join(root, 'home-extract') }, async () => {
      // Every page imported, none extracted yet.
      await runImport(engine, [vault, '--no-embed'], { noExtract: true });
      expect(await count('SELECT count(*)::int AS n FROM pages')).toBe(FILES);
      expect(await count('SELECT count(*)::int AS n FROM pages WHERE links_extracted_at IS NOT NULL')).toBe(0);
      const abort = abortOnNextTurn();
      // The first batch's stamp write queues the abort, so only a turn between batches can deliver it.
      const markPagesExtractedBatch = engine.markPagesExtractedBatch;
      engine.markPagesExtractedBatch = (async (...args: Parameters<PGLiteEngine['markPagesExtractedBatch']>) => {
        abort.arm();
        return markPagesExtractedBatch.apply(engine, args);
      }) as PGLiteEngine['markPagesExtractedBatch'];
      let result: Awaited<ReturnType<typeof extractStaleFromDB>>;
      try {
        result = await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: false, mentions: false, signal: abort.signal });
      } finally {
        engine.markPagesExtractedBatch = markPagesExtractedBatch;
      }
      expect(result.pagesProcessed).toBeGreaterThan(0);
      expect(result.pagesProcessed).toBeLessThan(FILES);
      expect(result.staleRemaining).toBeGreaterThan(0);
      // The finished batch keeps its links and stamps: the walk stops between batches.
      expect(await count('SELECT count(*)::int AS n FROM pages WHERE links_extracted_at IS NOT NULL')).toBe(result.pagesProcessed);
    });
  }, 120_000);
});
