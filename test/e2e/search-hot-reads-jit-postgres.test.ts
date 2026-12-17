/**
 * Real PostgreSQL 16 integration proof for statement-local `jitOff: true` on
 * hot search read paths:
 *  - src/core/mentions/siblings.ts (readIdentitySiblings, siblingCanonical)
 *  - src/core/postgres-engine.ts (readOrTokenShares in searchKeyword orFill/orFallback)
 *  - src/core/engine-sql/search-reads.ts + alias-fanout-reads.ts
 *    (findPagesByTitles, supersedingPageSlugs, aliasCanonicalRefs, readPageTwinCandidates)
 *
 * Uses a one-connection engine with `SET jit = on; SET jit_above_cost = 0` so
 * every statement that keeps JIT on deterministically compiles and emits a
 * `JIT` block in EXPLAIN (ANALYZE, FORMAT JSON) (positive control), while
 * each updated statement executes with `SET LOCAL jit = off` (zero JIT block)
 * without mutating session or caller-transaction `jit` settings or changing
 * visibility/results.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { readIdentitySiblings, siblingCanonical } from '../../src/core/mentions/siblings.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withReadDeadline } from '../../src/core/read-deadline.ts';
import { withRequestSignal } from '../../src/core/request-signal.ts';

const url = process.env.DATABASE_URL!;
type Raw = { sql: string; params: unknown[]; opts?: { jitOff?: boolean; prepare?: boolean } };

async function oneConnection(settings: string[]): Promise<PostgresEngine> {
  const engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: url, poolSize: 1 });
  for (const setting of settings) await engine.executeRaw(setting);
  return engine;
}

async function explainHasJit(engine: PostgresEngine, raw: Raw, opts?: { jitOff?: boolean }): Promise<boolean> {
  const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${raw.sql}`, raw.params, opts);
  return JSON.stringify(row!['QUERY PLAN']).includes('"JIT"');
}

function watchLiveJit(match: RegExp): { seen: string[]; restore: () => void } {
  const seen: string[] = [];
  const proto = PostgresEngine.prototype as unknown as {
    runUnsafe: (conn: { unsafe: (q: string) => Promise<unknown> }, sql: string, params?: unknown[], opts?: unknown) => Promise<unknown>;
  };
  const orig = proto.runUnsafe;
  // Also observe reserved/tx unsafe calls executed by runBoundedStatement / runJitOffStatement:
  // wrap conn.reserve & sql.unsafe on PostgresEngine's pool during the assertion window.
  proto.runUnsafe = async function (this: PostgresEngine, conn, sql, params, opts) {
    if (match.test(sql)) {
      const [row] = (await conn.unsafe("SELECT current_setting('jit') AS jit")) as Array<{ jit: string }>;
      seen.push(row!.jit);
    }
    return orig.call(this, conn, sql, params, opts);
  };
  return { seen, restore: () => { proto.runUnsafe = orig; } };
}

(hasDatabase() ? describe : describe.skip)('hot search reads run with statement-local jitOff (Postgres)', () => {
  let engine: PostgresEngine;
  let stalePageId = 0;

  beforeAll(async () => {
    engine = await setupDB();
    const pages: Array<[string, string, string, Record<string, unknown>, string]> = [
      ['accounts/widget-co', 'company', 'Account sheet: Widget Co', {}, 'Widget Co quarterly roadmap and deployment metrics.'],
      ['crm/widget-co', 'company', 'CRM record: Widget Co', {}, 'Widget Co account record and billing summary.'],
      ['accounts/widget-co-private', 'company', 'Billing record: Widget Co', { visibility: 'private' }, 'Private billing record for Widget Co.'],
      ['notes/canon-example', 'note', 'Canon Example', {}, 'Canonical architecture overview for nebulith quasar deployment.'],
      ['notes/stale-example', 'note', 'Stale Example', {}, 'Superseded architecture notes for nebulith quasar.'],
    ];
    for (const [slug, type, title, fm, body] of pages) {
      await importFromContent(engine, slug, serializeMarkdown(fm, body, '', { type, title, tags: [] }), { noEmbed: true, forceRechunk: true });
    }
    await engine.addLink('notes/canon-example', 'notes/stale-example', '', 'supersedes', 'manual');
    await engine.executeRaw(
      `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/old-canon-example', 'notes/canon-example') ON CONFLICT DO NOTHING`,
    );
    await engine.executeRaw('ANALYZE pages, content_chunks, links, slug_aliases');
    const [stale] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/stale-example'");
    stalePageId = Number(stale!.id);
  }, 120_000);

  afterAll(async () => {
    if (engine) {
      await engine.executeRaw("DELETE FROM slug_aliases WHERE source_id = 'default' AND alias_slug = 'notes/old-canon-example'");
    }
    await teardownDB();
  });

  test('readIdentitySiblings, siblingCanonical, and readOrTokenShares disable JIT per statement with exact result parity', async () => {
    const jitOn = await oneConnection(['SET jit = on', 'SET jit_above_cost = 0']);
    const jitOff = await oneConnection(['SET jit = off', 'SET jit_above_cost = 0']);
    try {
      const captured: Raw[] = [];
      const rawExec = jitOn.executeRaw.bind(jitOn);
      const spy = Object.assign(Object.create(jitOn), {
        executeRaw: (sql: string, params?: unknown[], opts?: Raw['opts']) => {
          if (/FROM pages|most_common_elems/.test(sql)) captured.push({ sql, params: params ?? [], opts });
          return rawExec(sql, params, opts);
        },
      }) as PostgresEngine;

      const remoteAccess = { hidePrivate: true, owner: false, restricted: false, identity: [], satisfiedRuleIds: [], privateReadableSources: [] };
      const [sibOn, sibOff, canonOn, canonOff, orOn, orOff] = await withCallerAccess(remoteAccess, async () => {
        const sOn = await readIdentitySiblings(spy, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true });
        const sOff = await readIdentitySiblings(jitOff, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true });
        const cOn = await siblingCanonical(spy, 'default', ['crm/widget-co', 'accounts/widget-co'], { excludePrivate: true });
        const cOff = await siblingCanonical(jitOff, 'default', ['crm/widget-co', 'accounts/widget-co'], { excludePrivate: true });
        const kOn = await spy.searchKeyword('nebulith quasar missingterm', { orFallback: true, orFill: true, excludePrivate: true });
        const kOff = await jitOff.searchKeyword('nebulith quasar missingterm', { orFallback: true, orFill: true, excludePrivate: true });
        return [sOn, sOff, cOn, cOff, kOn, kOff] as const;
      });

      // Exact result & privacy parity (private sibling excluded for remote caller)
      expect(sibOn).toEqual(sibOff);
      expect(sibOn.pages.map(p => p.slug)).toEqual(['crm/widget-co']);
      expect(canonOn).toBe(canonOff);
      expect(canonOn).toBe('accounts/widget-co');
      expect(orOn.map(r => r.slug)).toEqual(orOff.map(r => r.slug));
      expect(orOn.length).toBeGreaterThan(0);

      // Every captured hot statement carried { jitOff: true }, ran with zero JIT block, and triggers JIT when jitOff is omitted
      const sibStmt = captured.find(c => c.sql.includes('lower(title) LIKE'));
      const canonStmt = captured.find(c => c.sql.includes('slug = ANY($2::text[])'));
      const sharesStmt = captured.find(c => c.sql.includes('most_common_elems'));
      expect(sibStmt?.opts).toEqual({ jitOff: true });
      expect(canonStmt?.opts).toEqual({ jitOff: true });
      expect(sharesStmt?.opts).toEqual({ jitOff: true });

      for (const stmt of [sibStmt!, canonStmt!, sharesStmt!]) {
        expect(await explainHasJit(jitOn, stmt, { jitOff: true })).toBe(false);
        expect(await explainHasJit(jitOn, stmt)).toBe(true);
      }

      // Session-level jit remains unchanged ('on')
      expect(await jitOn.executeRaw("SELECT current_setting('jit') AS jit")).toEqual([{ jit: 'on' }]);
    } finally {
      await jitOn.disconnect();
      await jitOff.disconnect();
    }
  }, 60_000);

  test('search-reads and alias-fanout-reads private-filtered hot reads run with statement-local jitOff and keep session/tx jit intact', async () => {
    const jitOn = await oneConnection(['SET jit = on', 'SET jit_above_cost = 0']);
    const jitOff = await oneConnection(['SET jit = off', 'SET jit_above_cost = 0']);
    try {
      const remoteAccess = { hidePrivate: true, owner: false, restricted: false, identity: [], satisfiedRuleIds: [], privateReadableSources: [] };

      // 1. Exact result parity across jit=on vs jit=off for all four private-filtered search-reads paths
      await withCallerAccess(remoteAccess, async () => {
        const [fptOn, fptOff] = await Promise.all([
          jitOn.findPagesByTitles(['account sheet: widget co', 'billing record: widget co'], ['default'], ['company'], { excludePrivate: true }),
          jitOff.findPagesByTitles(['account sheet: widget co', 'billing record: widget co'], ['default'], ['company'], { excludePrivate: true }),
        ]);
        expect(fptOn).toEqual(fptOff);
        expect(fptOn.map(r => r.slug)).toEqual(['accounts/widget-co']);

        const [supOn, supOff] = await Promise.all([
          jitOn.supersedingPageSlugs([stalePageId], { excludePrivate: true }),
          jitOff.supersedingPageSlugs([stalePageId], { excludePrivate: true }),
        ]);
        expect([...supOn.entries()]).toEqual([...supOff.entries()]);
        expect(supOn.get(stalePageId)).toBe('notes/canon-example');

        const [aliasOn, aliasOff] = await Promise.all([
          jitOn.aliasCanonicalRefs([{ source_id: 'default', slug: 'notes/canon-example' }], { excludePrivate: true }),
          jitOff.aliasCanonicalRefs([{ source_id: 'default', slug: 'notes/canon-example' }], { excludePrivate: true }),
        ]);
        expect(aliasOn).toEqual(aliasOff);
        expect(aliasOn).toEqual([{ source_id: 'default', canonical_slug: 'notes/canon-example' }]);

        const [twinOn, twinOff] = await Promise.all([
          jitOn.readPageTwinCandidates('accounts/widget-co', { excludePrivate: true }),
          jitOff.readPageTwinCandidates('accounts/widget-co', { excludePrivate: true }),
        ]);
        expect(twinOn.map(r => r.id)).toEqual(twinOff.map(r => r.id));
        expect(twinOn.length).toBe(1);
        expect(await jitOn.readPageTwinCandidates('accounts/widget-co-private', { excludePrivate: true })).toEqual([]);
      });

      // 2. Inside a caller transaction: nested jitOff restores caller's jit='on'
      const txJit = await withCallerAccess(remoteAccess, () => jitOn.transaction(async tx => {
        const fpt = await tx.findPagesByTitles(['account sheet: widget co'], ['default'], ['company'], { excludePrivate: true });
        expect(fpt.map(r => r.slug)).toEqual(['accounts/widget-co']);
        const sup = await tx.supersedingPageSlugs([stalePageId], { excludePrivate: true });
        expect(sup.get(stalePageId)).toBe('notes/canon-example');
        const sib = await readIdentitySiblings(tx, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true });
        expect(sib.pages.map(p => p.slug)).toEqual(['crm/widget-co']);
        const [setting] = await tx.executeRaw<{ jit: string }>("SELECT current_setting('jit') AS jit");
        return setting!.jit;
      }));
      expect(txJit).toBe('on');

      // 3. Under withReadDeadline (BEGIN READ ONLY reserved connection): nested jitOff succeeds and does not call reserve()
      const dlRows = await withCallerAccess(remoteAccess, () =>
        withReadDeadline(Date.now() + 10_000, () =>
          jitOn.findPagesByTitles(['account sheet: widget co'], ['default'], ['company'], { excludePrivate: true }),
        ),
      );
      expect(dlRows.map(r => r.slug)).toEqual(['accounts/widget-co']);

      // 4. Direct verification on the reserved connection that each private-filtered search-reads statement runs
      //    inside BEGIN READ ONLY; SET LOCAL jit = off (and produces zero JIT block vs positive-control JIT block),
      //    while non-private reads stay on the shared pool with session jit = on.
      const jitOffEnvelopes: string[] = [];
      const capturedSearchReads: Raw[] = [];
      const pool = (jitOn as unknown as { _sql: { reserve: () => Promise<Record<string, unknown>> } })._sql;
      const origReserve = pool.reserve.bind(pool);
      pool.reserve = async () => {
        const res = await origReserve();
        const origUnsafe = (res.unsafe as (...a: unknown[]) => unknown).bind(res);
        res.unsafe = (q: string, p?: unknown[], o?: unknown) => {
          if (q.includes('SET LOCAL jit = off')) jitOffEnvelopes.push(q);
          if (/FROM pages|FROM links l|FROM slug_aliases a/.test(q)) capturedSearchReads.push({ sql: q, params: Array.isArray(p) ? p : [] });
          return origUnsafe(q, p, o);
        };
        return res;
      };
      try {
        await withCallerAccess(remoteAccess, async () => {
          await jitOn.findPagesByTitles(['account sheet: widget co'], ['default'], ['company'], { excludePrivate: true });
          await jitOn.supersedingPageSlugs([stalePageId], { excludePrivate: true });
          await jitOn.aliasCanonicalRefs([{ source_id: 'default', slug: 'notes/canon-example' }], { excludePrivate: true });
          await jitOn.readPageTwinCandidates('accounts/widget-co', { excludePrivate: true });
        });
      } finally {
        pool.reserve = origReserve;
      }
      expect(jitOffEnvelopes).toEqual([
        'BEGIN READ ONLY; SET LOCAL jit = off',
        'BEGIN READ ONLY; SET LOCAL jit = off',
        'BEGIN READ ONLY; SET LOCAL jit = off',
        'BEGIN READ ONLY; SET LOCAL jit = off',
      ]);
      expect(capturedSearchReads.length).toBe(4);
      for (const stmt of capturedSearchReads) {
        expect(await explainHasJit(jitOn, stmt, { jitOff: true })).toBe(false);
        expect(await explainHasJit(jitOn, stmt)).toBe(true);
      }

      // 5. Hot-standby simulation (default_transaction_read_only = on + rejecting BEGIN READ WRITE with SQLSTATE 0A000):
      //    all 7 hot reads (readIdentitySiblings, siblingCanonical, readOrTokenShares, findPagesByTitles,
      //    supersedingPageSlugs, aliasCanonicalRefs, readPageTwinCandidates) open BEGIN READ ONLY; SET LOCAL jit = off
      //    with zero 0A000 refusals and exact result parity.
      const roOn = await oneConnection(['SET default_transaction_read_only = on', 'SET jit = on', 'SET jit_above_cost = 0']);
      const roEnvelopes: string[] = [];
      const roPool = (roOn as unknown as { _sql: { reserve: () => Promise<Record<string, unknown>> } })._sql;
      const origRoReserve = roPool.reserve.bind(roPool);
      roPool.reserve = async () => {
        const res = await origRoReserve();
        const origUnsafe = (res.unsafe as (...a: unknown[]) => unknown).bind(res);
        res.unsafe = (q: string, p?: unknown[], o?: unknown) => {
          if (q.startsWith('BEGIN READ WRITE')) {
            const err = Object.assign(new Error('cannot set transaction read-write mode during recovery'), { code: '0A000' });
            const rej = Promise.reject(err);
            return Object.assign(rej, { execute: () => rej, simple: () => ({ execute: () => rej }) });
          }
          if (q.includes('SET LOCAL jit = off')) roEnvelopes.push(q);
          return origUnsafe(q, p, o);
        };
        return res;
      };
      try {
        await withCallerAccess(remoteAccess, async () => {
          const sib = await readIdentitySiblings(roOn, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true });
          expect(sib.pages.map(p => p.slug)).toEqual(['crm/widget-co']);
          expect(await siblingCanonical(roOn, 'default', ['crm/widget-co', 'accounts/widget-co'], { excludePrivate: true })).toBe('accounts/widget-co');
          const kw = await roOn.searchKeyword('nebulith quasar missingterm', { orFallback: true, orFill: true, excludePrivate: true });
          expect(kw.length).toBeGreaterThan(0);
          expect((await roOn.findPagesByTitles(['account sheet: widget co'], ['default'], ['company'], { excludePrivate: true })).map(r => r.slug)).toEqual(['accounts/widget-co']);
          expect((await roOn.supersedingPageSlugs([stalePageId], { excludePrivate: true })).get(stalePageId)).toBe('notes/canon-example');
          expect(await roOn.aliasCanonicalRefs([{ source_id: 'default', slug: 'notes/canon-example' }], { excludePrivate: true })).toEqual([{ source_id: 'default', canonical_slug: 'notes/canon-example' }]);
          expect((await roOn.readPageTwinCandidates('accounts/widget-co', { excludePrivate: true })).length).toBe(1);
        });
        expect(roEnvelopes).toEqual(Array(7).fill('BEGIN READ ONLY; SET LOCAL jit = off'));
        expect(await roOn.executeRaw("SELECT current_setting('jit') AS jit")).toEqual([{ jit: 'on' }]);
      } finally {
        roPool.reserve = origRoReserve;
        await roOn.disconnect();
      }

      const nonPrivateWatch = watchLiveJit(/FROM pages p WHERE p.id = ANY/);
      try {
        await jitOn.pageCollapseFacts([stalePageId], [stalePageId]);
        expect(nonPrivateWatch.seen).toEqual(['on']);
      } finally {
        nonPrivateWatch.restore();
      }

      // 6. Ambient requestSignal() works on live jitOff reads and rejects pre-aborted requests cleanly on real Postgres
      const liveAc = new AbortController();
      const liveRows = await withCallerAccess(remoteAccess, () =>
        withRequestSignal(liveAc.signal, () =>
          jitOn.findPagesByTitles(['account sheet: widget co'], ['default'], ['company'], { excludePrivate: true }),
        ),
      );
      expect(liveRows.map(r => r.slug)).toEqual(['accounts/widget-co']);
      const abortedAc = new AbortController();
      abortedAc.abort();
      await expect(withCallerAccess(remoteAccess, () =>
        withRequestSignal(abortedAc.signal, () =>
          jitOn.findPagesByTitles(['account sheet: widget co'], ['default'], ['company'], { excludePrivate: true }),
        ),
      )).rejects.toMatchObject({ name: 'AbortError' });

      // Session-level jit remains 'on'
      expect(await jitOn.executeRaw("SELECT current_setting('jit') AS jit")).toEqual([{ jit: 'on' }]);
    } finally {
      await jitOn.disconnect();
      await jitOff.disconnect();
    }
  }, 60_000);
});
