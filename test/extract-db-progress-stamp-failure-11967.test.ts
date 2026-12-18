/**
 * #11967: `extract all --source db` cleared its links-walk progress (#10477) at the end of its phases, before the
 * finally that stamps the pages both phases completed. That stamp first reads the pages' current revisions; when that
 * read failed, the command failed with its progress already gone, so the next run wrote every link batch again. The
 * progress is now cleared only after the stamp: the failed run stays resumable, and the retry stamps both pages
 * without a link write, then clears it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { DerivedLinkBatchItem } from '../src/core/derived-links.ts';
import { runExtract } from '../src/commands/extract.ts';
import { EXTRACT_DB_LINKS_PROGRESS_KEY } from '../src/core/extract-db-progress.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await engine.disconnect(); });

/** The engine with `executeRaw` failing on the completion stamp's revision read, and link batch writes recorded. */
function wrapped(failStampRead: boolean, writes: string[]): BrainEngine {
  const raw = engine.executeRaw.bind(engine);
  const batch = engine.replaceDerivedLinksBatch.bind(engine);
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return async (sql: string, params?: unknown[], opts?: unknown) => {
          if (failStampRead && sql.includes('AS t(source_id,slug,revision)') && sql.includes('knowledge_revision::text=t.revision')) throw new Error('synthetic revision read failure');
          return raw(sql, params as never, opts as never);
        };
      }
      if (prop === 'replaceDerivedLinksBatch') {
        return async (items: readonly DerivedLinkBatchItem[]) => { writes.push(...items.map(i => i.origin.slug)); return batch(items); };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as BrainEngine;
}

async function extractAll(e: BrainEngine): Promise<unknown> {
  const exit = process.exit;
  (process as unknown as { exit: (code?: number) => never }).exit = ((code?: number) => { throw new Error(`EXIT:${code ?? 0}`); }) as never;
  try { return await runExtract(e, ['all', '--source', 'db', '--json']).then(() => null, (error: unknown) => error); }
  finally { process.exit = exit; }
}

test('a failed completion read keeps the links progress, and the retry stamps both pages without a link write', async () => {
  await engine.putPage('notes/b', { type: 'note', title: 'B', compiled_truth: 'A plain note.', timeline: '', frontmatter: {} });
  await engine.putPage('notes/a', { type: 'note', title: 'A', compiled_truth: 'See [[notes/b]].', timeline: '', frontmatter: {} });

  const first: string[] = [];
  expect(await extractAll(wrapped(true, first))).toBeInstanceOf(Error);
  expect(first.sort()).toEqual(['notes/a', 'notes/b']);
  // On master the progress was cleared before the failing read.
  expect(await engine.getConfig(EXTRACT_DB_LINKS_PROGRESS_KEY)).not.toBeNull();

  const retry: string[] = [];
  expect(await extractAll(wrapped(false, retry))).toBeNull();
  expect(retry).toEqual([]);
  const [{ unstamped }] = await engine.executeRaw<{ unstamped: number }>(`SELECT count(*)::int AS unstamped FROM pages WHERE links_extracted_at IS NULL AND deleted_at IS NULL`);
  expect(unstamped).toBe(0);
  expect(await engine.getConfig(EXTRACT_DB_LINKS_PROGRESS_KEY)).toBeNull();
});
