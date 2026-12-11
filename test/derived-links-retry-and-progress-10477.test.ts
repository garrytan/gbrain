/**
 * #10477: replaceDerivedLinksBatchOrReplay retries transient connection drops once at batch
 * level before 1-by-1 fallback (with bounded per-origin retry), and extract all --source db
 * persists cross-rerun links-walk progress so an interrupted walk resumes instead of repeating.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { replaceDerivedLinksBatchOrReplay, type DerivedLinkBatchItem } from '../src/core/derived-links.ts';
import { PageRevisionConflictError } from '../src/core/page-state/types.ts';
import { runExtract } from '../src/commands/extract.ts';
import { compareWalkRef, filterResumedWalkRefs, seedPendingRetry, type ExtractDbLinksCheckpoint } from '../src/core/extract-db-progress.ts';
import { withEnv } from './helpers/with-env.ts';

function item(slug: string): DerivedLinkBatchItem {
  return {
    origin: { slug, sourceId: 'default', expectedRevision: 'rev-1', sourceIncarnation: 'inc-1' },
    links: [],
  };
}

describe('replaceDerivedLinksBatchOrReplay connection retry (#10477)', () => {
  test('retries a transient batch connection drop once at batch level before falling back to 1-by-1', async () => {
    await withEnv({ GBRAIN_BULK_MAX_RETRIES: '2', GBRAIN_BULK_RETRY_BASE_MS: '1', GBRAIN_BULK_RETRY_MAX_MS: '2' }, async () => {
      let batchCalls = 0;
      let singleCalls = 0;
      const engine = {
        replaceDerivedLinksBatch: async (items: readonly DerivedLinkBatchItem[]) => {
          batchCalls++;
          if (batchCalls === 1) throw Object.assign(new Error('getaddrinfo ENOTFOUND pooler.example.invalid'), { code: 'ENOTFOUND' });
          return items.map(() => ({ created: 1, removed: 0 }));
        },
        replaceDerivedLinks: async () => {
          singleCalls++;
          return { created: 1, removed: 0 };
        },
      };
      const out = await replaceDerivedLinksBatchOrReplay(engine, [item('notes/a'), item('notes/b')]);
      expect(batchCalls).toBe(2);
      expect(singleCalls).toBe(0);
      expect(out).toEqual([{ created: 1, removed: 0 }, { created: 1, removed: 0 }]);
    });
  });

  test('does not retry batch on non-connection errors; falls back to 1-by-1 preserving conflict deferrals and retrying transient single-page drops', async () => {
    await withEnv({ GBRAIN_BULK_MAX_RETRIES: '2', GBRAIN_BULK_RETRY_BASE_MS: '1', GBRAIN_BULK_RETRY_MAX_MS: '2' }, async () => {
      let batchCalls = 0;
      const singleAttempts: Record<string, number> = {};
      const engine = {
        replaceDerivedLinksBatch: async () => {
          batchCalls++;
          throw new PageRevisionConflictError('rev-1', 'rev-2');
        },
        replaceDerivedLinks: async (origin: { slug: string }) => {
          singleAttempts[origin.slug] = (singleAttempts[origin.slug] ?? 0) + 1;
          if (origin.slug === 'notes/a') throw new PageRevisionConflictError('rev-1', 'rev-2');
          if (origin.slug === 'notes/b' && singleAttempts[origin.slug] === 1) {
            throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' });
          }
          return { created: 2, removed: 0 };
        },
      };
      const out = await replaceDerivedLinksBatchOrReplay(engine, [item('notes/a'), item('notes/b')]);
      expect(batchCalls).toBe(1);
      expect(singleAttempts['notes/a']).toBe(1);
      expect(singleAttempts['notes/b']).toBe(2);
      expect(out).toEqual(['concurrent_write', { created: 2, removed: 0 }]);
    });
  });

  test('persistent batch drop falls back to 1-by-1 and recovers once connection returns', async () => {
    await withEnv({ GBRAIN_BULK_MAX_RETRIES: '2', GBRAIN_BULK_RETRY_BASE_MS: '1', GBRAIN_BULK_RETRY_MAX_MS: '2' }, async () => {
      let batchCalls = 0;
      let singleCalls = 0;
      const engine = {
        replaceDerivedLinksBatch: async () => {
          batchCalls++;
          throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
        },
        replaceDerivedLinks: async () => {
          singleCalls++;
          if (singleCalls === 1) throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
          return { created: 1, removed: 0 };
        },
      };
      const out = await replaceDerivedLinksBatchOrReplay(engine, [item('notes/a'), item('notes/b')]);
      expect(batchCalls).toBe(2);
      expect(singleCalls).toBe(3);
      expect(out).toEqual([{ created: 1, removed: 0 }, { created: 1, removed: 0 }]);
    });
  });
});

describe('extract all --source db cross-rerun links progress (#10477)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM links');
    await engine.executeRaw('DELETE FROM timeline_entries');
    await engine.executeRaw('DELETE FROM pages');
    await engine.unsetConfig('extract.all_db.links_progress');
  });

  test('resumes interrupted extract all --source db links walk without repeating committed batches, re-extracts edited pages, and clears progress after success', async () => {
    await engine.putPage('companies/acme', { type: 'company', title: 'Acme', compiled_truth: '# Acme', timeline: '', frontmatter: {} });
    // Seed 105 note pages (> BATCH_SIZE=100) so batch 1 commits 100 pages and batch 2 holds the remaining 6 pages.
    for (let i = 1; i <= 105; i++) {
      const slug = `notes/p-${String(i).padStart(3, '0')}`;
      await engine.putPage(slug, { type: 'note', title: `P ${i}`, compiled_truth: `See [[companies/acme]].`, timeline: '', frontmatter: {} });
    }

    // Run 1: fail on the second batch write (after batch 1 committed).
    let run1BatchCalls = 0;
    const origBatch = engine.replaceDerivedLinksBatch.bind(engine);
    const origSingle = engine.replaceDerivedLinks.bind(engine);
    const run1Engine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'replaceDerivedLinksBatch') {
          return async (items: readonly DerivedLinkBatchItem[]) => {
            run1BatchCalls++;
            if (run1BatchCalls === 2) throw new Error('fatal synthetic pool collapse');
            return origBatch(items);
          };
        }
        if (prop === 'replaceDerivedLinks') {
          return async () => { throw new Error('fatal synthetic pool collapse'); };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;

    const origExit = process.exit;
    let exitedCode: number | null = null;
    (process as unknown as { exit: (code?: number) => never }).exit = ((code?: number) => {
      exitedCode = code ?? 0;
      throw new Error(`EXIT:${exitedCode}`);
    }) as never;
    try {
      await expect(runExtract(run1Engine, ['all', '--source', 'db', '--json'])).rejects.toThrow('EXIT:1');
    } finally {
      process.exit = origExit;
    }
    expect(exitedCode as number | null).toBe(1);

    // Edit one page from batch 1 between Run 1 and Run 2 so we prove edited pages are NOT skipped.
    await engine.executeRaw("UPDATE pages SET compiled_truth = 'Updated [[companies/acme]]', updated_at = now() + interval '5 seconds', knowledge_revision = gen_random_uuid() WHERE slug = 'notes/p-001'");

    // Run 2: track which slugs actually get passed to replaceDerivedLinksBatch.
    const run2Slugs: string[] = [];
    const run2Engine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'replaceDerivedLinksBatch') {
          return async (items: readonly DerivedLinkBatchItem[]) => {
            run2Slugs.push(...items.map(i => i.origin.slug));
            return origBatch(items);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;

    await runExtract(run2Engine, ['all', '--source', 'db', '--json']);

    // Batch 1 unedited pages were skipped; batch 2 pages + the edited batch 1 page were processed!
    expect(run2Slugs.length).toBeLessThan(20);
    expect(run2Slugs).toContain('notes/p-001');
    expect(run2Slugs).toContain('notes/p-105');
    expect(run2Slugs).not.toContain('notes/p-010');

    // All 106 pages (including batch-1 pages skipped on rerun) got links_extracted_at stamped!
    const [{ unstamped }] = await engine.executeRaw<{ unstamped: number }>(
      'SELECT count(*)::int AS unstamped FROM pages WHERE links_extracted_at IS NULL',
    );
    expect(unstamped).toBe(0);

    // Run 3: checkpoint cleared after clean Run 2 -> full fresh walk processes all 106 pages again!
    const run3Slugs: string[] = [];
    const run3Engine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'replaceDerivedLinksBatch') {
          return async (items: readonly DerivedLinkBatchItem[]) => {
            run3Slugs.push(...items.map(i => i.origin.slug));
            return origBatch(items);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;
    await runExtract(run3Engine, ['all', '--source', 'db', '--json']);
    expect(run3Slugs.length).toBe(106);
  }, 120_000);

  test('filterResumedWalkRefs uses deterministic JS code-unit order independent of DB collation and preserves seeded retry entries', () => {
    const t = new Date('2026-12-01T00:00:00Z');
    // Simulate glibc en_US.UTF-8 collation order ('notes/a' < 'notes/ab' < 'notes/a-z' < 'notes/B'), which disagrees with JS UTF-16 order.
    const dbOrder = [
      { source_id: 'default', slug: 'notes/a', updated_at: t },
      { source_id: 'default', slug: 'notes/ab', updated_at: t },
      { source_id: 'default', slug: 'notes/a-z', updated_at: t },
      { source_id: 'default', slug: 'notes/B', updated_at: t },
    ];
    const firstPassOrder = filterResumedWalkRefs(dbOrder, null);
    expect(firstPassOrder.map(r => r.slug)).toEqual(['notes/B', 'notes/a', 'notes/a-z', 'notes/ab']);
    expect(compareWalkRef(firstPassOrder[0]!, firstPassOrder[1]!)).toBeLessThan(0);

    // Interrupt after flushing index 1 ('notes/a') with 'notes/B' deferred to retry.
    const cp: ExtractDbLinksCheckpoint = {
      scope: 's',
      readAt: '2026-12-01T00:00:01Z',
      cursor: { source_id: 'default', slug: 'notes/a' },
      retry: [{ source_id: 'default', slug: 'notes/B' }],
    };
    const resumed = new Map<string, string>();
    const pending = filterResumedWalkRefs(dbOrder, cp, resumed);
    expect(pending.map(r => r.slug)).toEqual(['notes/B', 'notes/a-z', 'notes/ab']);
    expect([...resumed.keys()]).toEqual(['default\0notes/a']);
    const seeded = seedPendingRetry(cp);
    expect(seeded.has('default\0notes/B')).toBe(true);
  });
});
