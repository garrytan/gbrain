/**
 * Cat 40 Hard F2 engine parity: the strict keyword count and the keyword-mode
 * walk behave the same on PGLite and Postgres (Postgres arm runs when
 * DATABASE_URL is set; the PGLite arm always runs).
 *
 * Both engines delegate to src/core/engine-sql/keyword-pages.ts, but Postgres
 * runs it inside withScopedReadTransaction with a statement timeout and
 * returns float8 scores through postgres.js; a keyset cursor that does not
 * round-trip there would repeat or skip pages only on Postgres.
 *
 * Authoring gate: (1) every page `total` reports is reachable on both engines,
 * with a dominant page, mixed types, a mid-walk write and private fence text;
 * (2) fails if either engine's scores lose precision through the cursor, if
 * the count drifts from the rows, or if the OR retry leaks into the count;
 * (3) the unit suite runs PGLite only; (4) no seam.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import { renderCliError } from '../../src/core/agent-output.ts';
import { __resetCliRoutingForTests, installCliRouting } from '../../src/core/fix-routing.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { parseOpArgs } from '../../src/cli/main.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { McpSurface } from '../../src/mcp/surface.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import {
  DOMINANT_SLUG, FILTER_TERM, MIXED_TYPES, TERM, callSearch, cleanupFilteredKeywordCorpus, federatedMcpOpts,
  seedFilteredKeywordCorpus, seedKeywordCorpus, seedPage, visibleNextFromMcp, walkKeyword, walkKeywordMcp,
} from '../helpers/keyword-paging-fixture.ts';

const backends = process.env.DATABASE_URL ? ['pglite', 'postgres'] as const : ['pglite'] as const;
const arms: Partial<Record<(typeof backends)[number], { engine: BrainEngine; matching: string[] }>> = {};
const closers: Array<() => Promise<void>> = [];

beforeAll(async () => {
  for (const backend of backends) {
    let engine: BrainEngine;
    if (backend === 'postgres') {
      const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = isolated.engine;
      closers.push(isolated.close);
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      closers.push(() => engine.disconnect());
    }
    arms[backend] = { engine, matching: await seedKeywordCorpus(engine) };
  }
}, 300_000);

afterAll(async () => { for (const close of closers) await close(); });

for (const backend of backends) {
  describe(`keyword paging on ${backend}`, () => {
    const arm = () => arms[backend]!;

    test('walk past 3 x limit recovers every page total reports, the dominant page once', async () => {
      const { pages, slugs } = await walkKeyword(arm().engine, { query: TERM, limit: 4 });
      expect(pages.length).toBeGreaterThan(3);
      expect(pages[0].retrieval.total).toBe(arm().matching.length);
      expect(new Set(slugs).size).toBe(slugs.length);
      expect([...slugs].sort()).toEqual([...arm().matching].sort());
      expect(slugs.filter(s => s === DOMINANT_SLUG).length).toBe(1);
    });

    test('a query only the OR retry matches: total 0', async () => {
      expect((await arm().engine.searchKeyword('zephyrine obsidianite', { orFallback: true })).length).toBe(2);
      const page = await callSearch(arm().engine, { query: 'zephyrine obsidianite', match: 'keyword' });
      expect(page.retrieval).toMatchObject({ total: 0, truncated: false });
      expect(page.rows).toEqual([]);
      expect((await callSearch(arm().engine, { query: 'zephyrine obsidianite' })).retrieval.keyword_total).toBe(0);
    });

    test('page boundaries and mixed types', async () => {
      const n = arm().matching.length;
      const exact = await walkKeyword(arm().engine, { query: TERM, limit: n / 4 });
      expect(exact.pages.map(p => p.retrieval.truncated)).toEqual([true, true, true, false]);
      expect(exact.pages[3].retrieval.next).toBeUndefined();
      const typed = await walkKeyword(arm().engine, { query: TERM, limit: 3, types: ['meeting'] });
      expect(typed.pages[0].retrieval.total).toBe(MIXED_TYPES);
      expect(typed.slugs.length).toBe(MIXED_TYPES);
    });

    test('a write mid-walk repeats nothing and loses no unchanged page', async () => {
      const { slugs } = await walkKeyword(arm().engine, { query: TERM, limit: 5 }, true, 50, async page => {
        if (page === 1) await seedPage(arm().engine, 'notes/zz-mid-walk', `A ${TERM} note written mid-walk.`);
      });
      expect(new Set(slugs).size).toBe(slugs.length);
      for (const slug of arm().matching) expect(slugs).toContain(slug);
      await arm().engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/zz-mid-walk'`);
    });

    test('short, oversized, short under a small evidence budget keeps every row in order', async () => {
      const e = arm().engine;
      await seedPage(e, 'meetings/sos-1', `${TERM} ${TERM} ${TERM} sos short one.`, { type: 'meeting' });
      await seedPage(e, 'meetings/sos-2', `${TERM} sos oversized middle. ${'Filler sentence about logistics planning. '.repeat(400)}`, { type: 'meeting' });
      await seedPage(e, 'meetings/sos-3', `${TERM} sos short three.`, { type: 'meeting' });
      // Delivery's own omission contract, without W5's whole-page cut (default on), which stops at the oversized page.
      await e.setConfig('search.page_rank_cut', 'off');
      try {
        const page = await callSearch(e, { query: `${TERM} sos`, match: 'keyword', types: ['meeting'], return_unit: 'page', token_budget: 60 });
        expect(page.rows.map(r => r.slug)).toEqual(['meetings/sos-1', 'meetings/sos-2', 'meetings/sos-3']);
        expect(page.rows.filter(r => r.evidence_omitted).map(r => r.slug)).toEqual(['meetings/sos-2']);
      } finally {
        await e.unsetConfig('search.page_rank_cut');
        await e.executeRaw(`DELETE FROM pages WHERE slug LIKE 'meetings/sos-%'`);
      }
    });

    test('a CJK count equals its rows, with type and source filters renumbering the placeholders', async () => {
      const e = arm().engine;
      await seedPage(e, 'notes/cjk-glucose-a', '오늘 혈당 기록을 정리했다.');
      await seedPage(e, 'meetings/cjk-glucose-b', '회의에서 혈당 관리 방안을 논의했다.', { type: 'meeting' });
      try {
        expect(await e.countKeywordPages('혈당', { types: ['meeting'], sourceId: 'default' })).toBe(1);
        const hybrid = await callSearch(e, { query: '혈당', source_id: 'default' });
        expect(hybrid.retrieval.keyword_total).toBe(2);
        expect(hybrid.retrieval.degraded ?? []).not.toContainEqual(expect.objectContaining({ stage: 'keyword_count_unavailable' }));
        const typed = await walkKeyword(e, { query: '혈당', types: ['meeting'], limit: 5 });
        expect(typed.pages[0].retrieval.total).toBe(1);
        expect(typed.slugs).toEqual(['meetings/cjk-glucose-b']);
      } finally {
        await e.executeRaw(`DELETE FROM pages WHERE slug LIKE '%/cjk-glucose-%'`);
      }
    });

    test('private fence text is not counted for remote callers', async () => {
      const e = arm().engine;
      await seedPage(e, 'notes/fenced', 'Public body.\n<!--- gbrain:takes:begin -->\nThe marmoset deal is risky.\n<!--- gbrain:takes:end -->');
      try {
        expect((await callSearch(e, { query: 'marmoset' }, true)).retrieval.keyword_total).toBe(0);
        expect((await callSearch(e, { query: 'marmoset', match: 'keyword' }, true)).retrieval.total).toBe(0);
      } finally {
        await e.executeRaw(`DELETE FROM pages WHERE slug = 'notes/fenced'`);
      }
    });

    test('filtered pagination conformance (GST-6558): limit 1 walk equals one-shot across where, source_ids, min_trust, and grants', async () => {
      const e = arm().engine;
      await seedFilteredKeywordCorpus(e);
      try {
        const cases: Array<{ label: string; surface: McpSurface; params: Record<string, unknown>; expectedCount: number }> = [
          { label: 'where', surface: 'full', params: { query: FILTER_TERM, where: { status: 'active', cycle: 2024 } }, expectedCount: 3 },
          { label: 'source_ids core', surface: 'core', params: { query: FILTER_TERM, source_ids: ['other'] }, expectedCount: 4 },
          { label: 'source_ids starter', surface: 'starter', params: { query: FILTER_TERM, source_ids: ['other'] }, expectedCount: 4 },
          { label: 'source_ids full', surface: 'full', params: { query: FILTER_TERM, source_ids: ['other'] }, expectedCount: 4 },
          { label: 'min_trust', surface: 'full', params: { query: FILTER_TERM, min_trust: 'operator_curated' }, expectedCount: 4 },
          { label: 'combined', surface: 'full', params: { query: FILTER_TERM, types: ['note'], where: { status: 'active' }, source_ids: ['other'], min_trust: 'operator_curated' }, expectedCount: 2 },
        ];
        for (const c of cases) {
          const opts = federatedMcpOpts({ surface: c.surface });
          const oneShot = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(e, { ...c.params, limit: 50 }, () => opts));
          const walked = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(e, { ...c.params, limit: 1 }, () => opts));
          expect(oneShot.results.every(r => !r.isError), `${backend}/${c.label}: one-shot`).toBe(true);
          expect(walked.results.every(r => !r.isError), `${backend}/${c.label}: walk`).toBe(true);
          expect(walked.keys, `${backend}/${c.label}: keys`).toEqual(oneShot.keys);
          expect(walked.keys.length, `${backend}/${c.label}: count`).toBe(c.expectedCount);
          expect(walked.totals.every(t => t === c.expectedCount), `${backend}/${c.label}: totals`).toBe(true);
        }

        // Surface denial controls retained on core & starter.
        for (const surface of ['core', 'starter'] as const) {
          const denied = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { query: FILTER_TERM, match: 'keyword', where: { status: 'active' } }, federatedMcpOpts({ surface })));
          expect(denied.isError).toBe(true);
          expect(JSON.parse(denied.content[0]!.text).code).toBe('param_not_on_surface');
        }

        // Canonical reordering passes; tampering rejects with runnable restart fix.
        const fullOpts = federatedMcpOpts({ surface: 'full' });
        const first = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { query: FILTER_TERM, match: 'keyword', limit: 1, where: { cycle: 2024, status: 'active' }, source_ids: ['other', 'default'], min_trust: 'operator_curated' }, fullOpts));
        const next = visibleNextFromMcp(first)!;
        const canonOk = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { ...next, where: { status: ['active'], cycle: 2024 }, source_ids: ['default', 'other'] }, fullOpts));
        expect(canonOk.isError).toBeUndefined();
        const tampered = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { ...next, min_trust: 'agent_written' }, fullOpts));
        expect(tampered.isError).toBe(true);
        const tBody = JSON.parse(tampered.content[0]!.text) as { code: string; suggestion: string; fix?: { mcp?: { arguments: Record<string, unknown> } } };
        expect(tBody.code).toBe('invalid_params');
        expect(tBody.suggestion).not.toContain('the next object from the previous response');
        expect(tBody.fix?.mcp?.arguments?.cursor).toBeUndefined();
        expect(tBody.fix?.mcp?.arguments?.match).toBe('keyword');

        // Narrowed source grant mid-walk refuses explicit source_ids on page 2.
        const narrowed = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(
          e,
          { query: FILTER_TERM, source_ids: ['other', 'default'], limit: 1 },
          page => federatedMcpOpts({ surface: 'starter', allowedSources: page === 0 ? ['default', 'other'] : ['default'] }),
        ));
        expect(narrowed.results[0]?.isError).toBeUndefined();
        expect(narrowed.results[1]?.isError).toBe(true);
        expect(JSON.parse(narrowed.results[1]!.content[0]!.text).code).toBe('permission_denied');

        // Local member preview omits runnable retry while keeping --as restart prose;
        // normal local federated and remote restarts stay runnable and preserve source scope on both engines.
        const searchOp = operations.find(o => o.name === 'search')!;
        await e.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('third', 'Third', '{"federated": false}'::jsonb) ON CONFLICT (id) DO NOTHING`);
        await seedPage(e, 'notes/parsec-third', `The ${FILTER_TERM} milestone review for acme-example.`, {
          type: 'note', sourceId: 'third', trustTier: 'operator_curated', frontmatter: { status: 'active', cycle: 2024 },
        });
        await seedPage(e, 'notes/parsec-private-other', `The ${FILTER_TERM} milestone review for acme-example.`, {
          type: 'note', sourceId: 'other', trustTier: 'operator_curated', frontmatter: { status: 'active', cycle: 2024, visibility: 'private' },
        });
        installCliRouting(() => ({ source: 'default' }));
        try {
          const staleCursor = Buffer.from(JSON.stringify({ v: 99, s: 0.5, p: 1, n: 1, f: 'stale' })).toString('base64url');
          const fedBase = { engine: e, remote: false, sourceId: 'default', localFederatedSourceIds: ['default', 'other'], emitMeta: () => {} };
          const fedCtx = fedBase as never;
          const memberCtx = { ...fedBase, accessIdentity: ['member:alice-example'], applyRemoteReadPolicy: true } as never;

          // Member preview: private page hidden, cursor refusal omits runnable fix with --as prose.
          const previewRows = await withCallerAccess(
            { identity: ['member:alice-example'], hidePrivate: true, applyRemoteReadPolicy: true, privateReadableSources: [] },
            () => searchOp.handler(memberCtx, { query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' } }) as Promise<Array<{ slug: string }>>,
          );
          expect(previewRows.some(r => r.slug === 'notes/parsec-private-other')).toBe(false);
          let memberErr: unknown;
          try {
            await withCallerAccess(
              { identity: ['member:alice-example'], hidePrivate: true, applyRemoteReadPolicy: true, privateReadableSources: [] },
              () => searchOp.handler(memberCtx, { query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: staleCursor }),
            );
          } catch (err) { memberErr = err; }
          const memberEnv = JSON.parse(renderCliError(memberErr, { json: true, command: 'search', tty: false }).stdout!) as { code: string; suggestion: string; fix?: unknown };
          expect(memberEnv.code).toBe('invalid_params');
          expect(memberEnv.fix).toBeUndefined();
          expect(memberEnv.suggestion).toContain('--as member');

          // Normal local federated control: runnable retry stays present, preserves [default, other], excludes third.
          let fedErr: unknown;
          try {
            await searchOp.handler(fedCtx, { query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: staleCursor });
          } catch (err) { fedErr = err; }
          const fedEnv = JSON.parse(renderCliError(fedErr, { json: true, command: 'search', tty: false }).stdout!) as { fix?: { argv?: string[] } };
          expect(fedEnv.fix?.argv).toBeDefined();
          const parsedFed = parseOpArgs(searchOp as never, fedEnv.fix!.argv!.slice(2));
          const fedRetryRows = await searchOp.handler(fedCtx, parsedFed) as Array<{ source_id?: string }>;
          expect(new Set(fedRetryRows.map(r => r.source_id))).toEqual(new Set(['default', 'other']));
          expect(fedRetryRows.some(r => r.source_id === 'third')).toBe(false);

          // Remote multi-source HTTP control: runnable retry stays present, excludes ungranted third.
          const remoteRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: staleCursor }, fullOpts));
          expect(remoteRes.isError).toBe(true);
          const remoteBody = JSON.parse(remoteRes.content[0]!.text) as { fix?: { argv?: string[] } };
          expect(remoteBody.fix?.argv).toBeDefined();
          const remoteRetry = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', parseOpArgs(searchOp as never, remoteBody.fix!.argv!.slice(2)), fullOpts));
          expect(remoteRetry.isError).toBeUndefined();
          const remoteRows = JSON.parse(remoteRetry.content[0]!.text) as Array<{ source_id?: string }>;
          expect(new Set(remoteRows.map(r => r.source_id))).toEqual(new Set(['default', 'other']));
          expect(remoteRows.some(r => r.source_id === 'third')).toBe(false);
        } finally {
          __resetCliRoutingForTests();
          await e.executeRaw(`DELETE FROM pages WHERE slug = 'notes/parsec-private-other'`);
          await e.executeRaw(`DELETE FROM pages WHERE source_id = 'third'`);
          await e.executeRaw(`DELETE FROM sources WHERE id = 'third'`);
        }
      } finally {
        await cleanupFilteredKeywordCorpus(e);
      }
    });
  });
}

if (backends.length === 2) {
  test('both engines enumerate the same pages in the same order', async () => {
    const [a, b] = await Promise.all(backends.map(k => walkKeyword(arms[k]!.engine, { query: TERM, limit: 6 })));
    expect(b.slugs).toEqual(a.slugs);
  });

  test('both engines enumerate the same filtered pages in the same order at limit 1 (GST-6558)', async () => {
    await Promise.all(backends.map(k => seedFilteredKeywordCorpus(arms[k]!.engine)));
    try {
      const fullOpts = federatedMcpOpts({ surface: 'full' });
      const [a, b] = await Promise.all(backends.map(k =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(
          arms[k]!.engine,
          { query: FILTER_TERM, where: { status: 'active' }, source_ids: ['other', 'default'], min_trust: 'agent_written', limit: 1 },
          () => fullOpts,
        ))));
      expect(b.keys).toEqual(a.keys);
      expect(b.totals).toEqual(a.totals);
      expect(a.keys.length).toBe(5);
    } finally {
      await Promise.all(backends.map(k => cleanupFilteredKeywordCorpus(arms[k]!.engine)));
    }
  });
}
