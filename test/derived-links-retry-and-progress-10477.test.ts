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
import { appendCommittedBuckets, compareWalkRef, extractDbLinksScope, filterResumedWalkRefs, loadExtractDbLinksCheckpoint, MAX_CHECKPOINT_AGE_MS, saveExtractDbLinksCheckpoint, seedPendingRetry, type ExtractDbLinksCheckpoint } from '../src/core/extract-db-progress.ts';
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

    // Edit one page from batch 1 between Run 1 and Run 2 with an OLDER updated_at (simulating a concurrent
    // tx started before Run 1 that committed after Run 1 read it) so we prove revision-bucket verification
    // catches it without relying on updated_at > readAt.
    await engine.executeRaw("UPDATE pages SET compiled_truth = 'Updated [[companies/acme]]', updated_at = now() - interval '10 seconds', knowledge_revision = gen_random_uuid() WHERE slug = 'notes/p-001'");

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

  test('filterResumedWalkRefs uses deterministic JS code-unit order, verifies revision digests, and rejects stale/scope-mismatched checkpoints', async () => {
    // Simulate glibc en_US.UTF-8 collation order ('notes/a' < 'notes/ab' < 'notes/a-z' < 'notes/B'), which disagrees with JS UTF-16 order.
    const dbOrder = [
      { source_id: 'default', slug: 'notes/a' },
      { source_id: 'default', slug: 'notes/ab' },
      { source_id: 'default', slug: 'notes/a-z' },
      { source_id: 'default', slug: 'notes/B' },
    ];
    const revs = new Map<string, string>([
      ['default\0notes/a', 'rev-a'],
      ['default\0notes/ab', 'rev-ab'],
      ['default\0notes/a-z', 'rev-az'],
      ['default\0notes/B', 'rev-B'],
    ]);
    const revOf = (r: { source_id: string; slug: string }) => revs.get(`${r.source_id}\0${r.slug}`);
    const firstPass = filterResumedWalkRefs(dbOrder, null, revOf);
    expect(firstPass.pending.map(r => r.slug)).toEqual(['notes/B', 'notes/a', 'notes/a-z', 'notes/ab']);
    expect(compareWalkRef(firstPass.pending[0]!, firstPass.pending[1]!)).toBeLessThan(0);

    // Interrupt after flushing 'notes/a' with 'notes/B' deferred to retry.
    const buckets = appendCommittedBuckets([], [{ source_id: 'default', slug: 'notes/a', revision: 'rev-a' }]);
    const cp: ExtractDbLinksCheckpoint = {
      scope: 's',
      savedAt: '2026-12-01T00:00:01.000Z',
      buckets,
      retry: [{ source_id: 'default', slug: 'notes/B' }],
    };
    const completed = new Set<string>();
    const resumed = filterResumedWalkRefs(dbOrder, cp, revOf, completed);
    expect(resumed.pending.map(r => r.slug)).toEqual(['notes/B', 'notes/a-z', 'notes/ab']);
    expect([...completed]).toEqual(['default\0notes/a\0rev-a']);
    const seeded = seedPendingRetry(cp);
    expect(seeded.has('default\0notes/B')).toBe(true);

    // If 'notes/a' changes revision (even without updated_at bumping), the bucket digest mismatches and re-queues it.
    revs.set('default\0notes/a', 'rev-a-v2');
    const afterBump = filterResumedWalkRefs(dbOrder, cp, revOf, new Set<string>());
    expect(afterBump.pending.map(r => r.slug)).toEqual(['notes/B', 'notes/a', 'notes/a-z', 'notes/ab']);
    expect(afterBump.buckets).toEqual([]);

    // Scope changes when federation or wantedPages toggles; checkpoints past 24h TTL are discarded.
    const s1 = extractDbLinksScope({ includeFrontmatter: false, globalBasename: false, crossSource: false, linkDefaultSourceId: 'default', generation: null, federatedSourceIds: new Set(['a']), wantedPages: false });
    const s2 = extractDbLinksScope({ includeFrontmatter: false, globalBasename: false, crossSource: false, linkDefaultSourceId: 'default', generation: null, federatedSourceIds: new Set(['a', 'b']), wantedPages: false });
    const s3 = extractDbLinksScope({ includeFrontmatter: false, globalBasename: false, crossSource: false, linkDefaultSourceId: 'default', generation: null, federatedSourceIds: new Set(['a']), wantedPages: true });
    expect(s1).not.toBe(s2);
    expect(s1).not.toBe(s3);
    await saveExtractDbLinksCheckpoint(engine, { scope: s1, savedAt: '2026-12-01T00:00:00.000Z', buckets, retry: [] });
    expect(await loadExtractDbLinksCheckpoint(engine, s1, Date.parse('2026-12-01T01:00:00.000Z'))).not.toBeNull();
    expect(await loadExtractDbLinksCheckpoint(engine, s1, Date.parse('2026-12-01T00:00:00.000Z') + MAX_CHECKPOINT_AGE_MS + 1)).toBeNull();
  });
});
