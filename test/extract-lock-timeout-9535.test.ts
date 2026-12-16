/**
 * #9535: derived-link page-guard lock_timeout is gated strictly to Postgres (never runs
 * pg_settings/set_config on PGLite or Rust), caps against a shorter caller timeout, restores
 * the prior setting, and defers SQLSTATE 55P03 as skipped_lock_busy without stalling siblings.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { DerivedLinkLockBusyError, lockDerivedLinkPages } from '../src/core/derived-link-lock.ts';
import { replaceDerivedLinks, replaceDerivedLinksBatchOrReplay } from '../src/core/derived-links.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readPostgresLockTimeout } from '../src/core/engine-sql/derived-link-lock.ts';

/** The prior-lock_timeout read issued once per page-guard acquisition on Postgres. */
const LOCK_TIMEOUT_READ = "current_setting('lock_timeout') AS value";

describe('lockDerivedLinkPages engine gating (#9535)', () => {
  test('never executes pg_settings or set_config SQL on pglite or rust engines', async () => {
    for (const kind of ['pglite', 'rust'] as const) {
      let rawCalls = 0;
      let locked: unknown = null;
      const tx = {
        kind,
        executeRaw: async () => { rawCalls++; return []; },
        lockPageKeys: async (keys: unknown) => { locked = keys; },
      } as unknown as BrainEngine;
      await lockDerivedLinkPages(tx, [{ sourceId: 'default', slug: 'notes/a' }], 1000);
      expect(rawCalls).toBe(0);
      expect(locked).toEqual([{ sourceId: 'default', slug: 'notes/a' }]);
    }
  });

  test('on postgres, honors shorter caller timeout, restores prior setting, and maps 55P03 without querying aborted tx', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const txOk = {
      kind: 'postgres',
      executeRaw: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes(LOCK_TIMEOUT_READ)) return [{ value: '500ms', ms: '500' }];
        return [];
      },
      lockPageKeys: async () => {},
    } as unknown as BrainEngine;
    await lockDerivedLinkPages(txOk, [{ sourceId: 'default', slug: 'notes/a' }], 1000);
    expect(calls.length).toBe(3);
    expect(calls[1]!.params).toEqual(['500ms']);
    expect(calls[2]!.params).toEqual(['500ms']);

    const busyCalls: string[] = [];
    const txBusy = {
      kind: 'postgres',
      executeRaw: async (sql: string) => {
        busyCalls.push(sql);
        if (sql.includes(LOCK_TIMEOUT_READ)) return [{ value: '0', ms: '0' }];
        return [];
      },
      lockPageKeys: async () => { throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }); },
    } as unknown as BrainEngine;
    await expect(lockDerivedLinkPages(txBusy, [{ sourceId: 'default', slug: 'notes/a' }], 1000)).rejects.toBeInstanceOf(DerivedLinkLockBusyError);
    expect(busyCalls.length).toBe(2); // read + set; NO restore query in aborted tx!
  });

  test('replaceDerivedLinksBatchOrReplay defers DerivedLinkLockBusyError as lock_busy while writing healthy siblings', async () => {
    const engine = {
      replaceDerivedLinksBatch: async () => { throw new DerivedLinkLockBusyError(); },
      replaceDerivedLinks: async (origin: { slug: string }) => {
        if (origin.slug === 'notes/busy') throw new DerivedLinkLockBusyError();
        return { created: 1, removed: 0 };
      },
    };
    const out = await replaceDerivedLinksBatchOrReplay(engine, [
      { origin: { slug: 'notes/busy', sourceId: 'default', expectedRevision: 'r1', sourceIncarnation: 'i1' }, links: [] },
      { origin: { slug: 'notes/free', sourceId: 'default', expectedRevision: 'r2', sourceIncarnation: 'i1' }, links: [] },
    ]);
    expect(out).toEqual(['lock_busy', { created: 1, removed: 0 }]);
  });

  test('replaceDerivedLinks locks wanted slug targets inside bounded lockDerivedLinkPages before replaceWantedLinks', async () => {
    let lockedKeys: Array<{ sourceId: string; slug: string }> = [];
    const fakeTx = {
      kind: 'postgres',
      executeRaw: async (sql: string) => {
        if (sql.includes(LOCK_TIMEOUT_READ)) return [{ value: '0', ms: '0' }];
        return [];
      },
      lockPageKeys: async (keys: Array<{ sourceId: string; slug: string }>) => {
        lockedKeys = keys;
        throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      },
    };
    const fakeEngine = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx),
      executeRaw: async () => [],
      markBeliefCommits: async () => {},
    } as unknown as BrainEngine;
    await expect(replaceDerivedLinks(
      fakeEngine,
      { slug: 'notes/origin', sourceId: 'default', expectedRevision: 'r1', sourceIncarnation: 'i1' },
      [],
      {
        semanticsPrimed: true,
        lockTimeoutMs: 1000,
        wanted: {
          producers: ['body'],
          rows: [
            { producer: 'body', ref_kind: 'slug', target_source_id: 'default', target_ref: 'notes/wanted-busy', link_type: 'references', context: '' },
            // Malformed slug and unregistered foreign source must be filtered out before lockPageKeys/validateSlug.
            { producer: 'body', ref_kind: 'slug', target_source_id: 'default', target_ref: 'people/../escape', link_type: 'references', context: '' },
            { producer: 'body', ref_kind: 'slug', target_source_id: 'unregistered-source', target_ref: 'notes/ghost', link_type: 'references', context: '' },
          ],
        },
      },
    )).rejects.toBeInstanceOf(DerivedLinkLockBusyError);
    expect(lockedKeys).toContainEqual({ sourceId: 'default', slug: 'notes/wanted-busy' });
    expect(lockedKeys).not.toContainEqual({ sourceId: 'default', slug: 'people/../escape' });
    expect(lockedKeys).not.toContainEqual({ sourceId: 'unregistered-source', slug: 'notes/ghost' });
  });

  test('replaceDerivedLinks bounds foreign sources FOR SHARE inside lock_timeout and maps 55P03 to DerivedLinkLockBusyError', async () => {
    const sqlOrder: string[] = [];
    const fakeTx = {
      kind: 'postgres',
      executeRaw: async (sql: string, params?: unknown[]) => {
        sqlOrder.push(sql.includes('set_config') ? `set_config:${String(params?.[0])}` : sql.includes('FOR SHARE') ? 'sources_for_share' : sql.includes(LOCK_TIMEOUT_READ) ? 'lock_timeout_read' : 'other');
        if (sql.includes(LOCK_TIMEOUT_READ)) return [{ value: '0', ms: '0' }];
        if (sql.includes('FROM sources')) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        return [];
      },
      lockPageKeys: async () => { sqlOrder.push('lockPageKeys'); },
    };
    const fakeEngine = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx),
      executeRaw: async () => [],
      markBeliefCommits: async () => {},
    } as unknown as BrainEngine;
    await expect(replaceDerivedLinks(
      fakeEngine,
      { slug: 'notes/origin', sourceId: 'default', expectedRevision: 'r1', sourceIncarnation: 'i1' },
      [],
      {
        semanticsPrimed: true,
        lockTimeoutMs: 1000,
        wanted: {
          producers: ['body'],
          rows: [{ producer: 'body', ref_kind: 'slug', target_source_id: 'foreign-src', target_ref: 'notes/ext', link_type: 'references', context: '' }],
        },
      },
    )).rejects.toBeInstanceOf(DerivedLinkLockBusyError);
    expect(sqlOrder).toEqual(['lock_timeout_read', 'set_config:1000ms', 'sources_for_share']);
  });
});

for (const backend of testBackends()) describe(`extract lock_timeout integration (${backend}, #9535)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 180_000);

  test('the lock_timeout read reports the same milliseconds as pg_settings for every unit', async () => {
    await engine.transaction(async tx => {
      for (const set of ['0', '1', '150', '2000', '60000', '90000', '3600000', '86400000', '2147483647']) {
        await tx.executeRaw("SELECT set_config('lock_timeout', $1, true)", [set]);
        const [shown] = await tx.executeRaw<{ setting: string }>("SELECT setting FROM pg_settings WHERE name = 'lock_timeout'");
        const read = await readPostgresLockTimeout(tx);
        expect({ set, ms: read.ms }).toEqual({ set, ms: Number(shown!.setting) });
      }
    });
  });

  test('the lock_timeout read does not build every server setting through pg_settings', async () => {
    const sent: string[] = [];
    await readPostgresLockTimeout({ executeRaw: async (sql: string) => { sent.push(sql); return [{ value: '0', ms: '0' }]; } } as never);
    expect(sent).toHaveLength(1);
    const plan = JSON.stringify(await engine.executeRaw(`EXPLAIN (FORMAT JSON) ${sent[0]}`));
    expect(plan).not.toContain('pg_show_all_settings');
  });

  test('extractStaleFromDB runs cleanly on PGLite without pg_settings and defers locked pages on Postgres', async () => {
    await engine.putPage('companies/target', { type: 'company', title: 'Target', compiled_truth: '# Target', timeline: '', frontmatter: {} });
    await engine.putPage('notes/busy', { type: 'note', title: 'Busy', compiled_truth: 'See [[companies/target]].', timeline: '', frontmatter: {} });
    await engine.putPage('notes/free', { type: 'note', title: 'Free', compiled_truth: 'See [[companies/target]].', timeline: '', frontmatter: {} });

    if (backend !== 'postgres') {
      // Also prove a non-postgres (e.g. rust) engine never receives lockTimeoutMs on replaceDerivedLinks.
      const seenLockTimeouts: Array<number | undefined> = [];
      const origReplace = engine.replaceDerivedLinks.bind(engine);
      const rustLike = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'kind') return 'rust';
          if (prop === 'replaceDerivedLinks') {
            return async (origin: Parameters<BrainEngine['replaceDerivedLinks']>[0], links: Parameters<BrainEngine['replaceDerivedLinks']>[1], opts?: Parameters<BrainEngine['replaceDerivedLinks']>[2]) => {
              seenLockTimeouts.push(opts?.lockTimeoutMs);
              return origReplace(origin, links, opts);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as unknown as BrainEngine;
      const res = await extractStaleFromDB(rustLike, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, mentions: false });
      expect(res.pagesProcessed).toBeGreaterThanOrEqual(2);
      expect(res.skippedLockBusy ?? 0).toBe(0);
      expect(seenLockTimeouts.length).toBeGreaterThanOrEqual(2);
      expect(seenLockTimeouts.every(v => v === undefined)).toBe(true);
      return;
    }

    // On Postgres: hold the page_keys write guard for notes/busy on a second transaction while extractStaleFromDB runs.
    // Pass mentions: false so the follow-on mention pass (which locks pages FOR SHARE without #9535's derived-link timeout)
    // does not block on the held guard after derived-link extraction cleanly defers notes/busy.
    let releaseLock!: () => void;
    let lockHeld!: () => void;
    let released = false;
    const heldPromise = new Promise<void>(r => { lockHeld = r; });
    const releasePromise = new Promise<void>(r => { releaseLock = r; });
    const holder = engine.transaction(async tx => {
      await tx.lockPageKeys([{ sourceId: 'default', slug: 'notes/busy' }]);
      lockHeld();
      await releasePromise;
      released = true;
    });
    const safety = setTimeout(releaseLock, 15_000);
    await heldPromise;
    try {
      const res = await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, mentions: false });
      expect(released).toBe(false);
      expect(res.skippedLockBusy).toBe(1);
      expect(res.pagesProcessed).toBeGreaterThanOrEqual(1);
      const rows = await engine.executeRaw<{ slug: string; extracted: boolean }>(
        "SELECT slug, links_extracted_at IS NOT NULL AS extracted FROM pages WHERE slug IN ('notes/busy', 'notes/free') ORDER BY slug",
      );
      expect(rows).toEqual([
        { slug: 'notes/busy', extracted: false },
        { slug: 'notes/free', extracted: true },
      ]);
    } finally {
      clearTimeout(safety);
      releaseLock();
      await holder;
    }

    const retry = await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, mentions: false });
    expect(retry.skippedLockBusy ?? 0).toBe(0);
    expect(retry.pagesProcessed).toBe(1);
    const afterRetry = await engine.executeRaw<{ slug: string; extracted: boolean }>(
      "SELECT slug, links_extracted_at IS NOT NULL AS extracted FROM pages WHERE slug IN ('notes/busy', 'notes/free') ORDER BY slug",
    );
    expect(afterRetry).toEqual([
      { slug: 'notes/busy', extracted: true },
      { slug: 'notes/free', extracted: true },
    ]);
  }, 60_000);
});
