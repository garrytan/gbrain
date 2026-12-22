/**
 * Issue #13137 + R12/R182 privacy hard lock:
 * - LINK_CONTEXT_PAGE_BOUND remains strictly 200 per origin-page read batch.
 * - traverse_graph and get_backlinks verify origins in bounded <= 200-origin
 *   batches with deterministic cursor paging (< 50k UTF-16 chars per MCP reply)
 *   and recover 100% of authorized contexts across 199, 200, 201, 300 distinct
 *   origins, 250-edge/150-origin graphs, and 260-public + 32-private/unverifiable
 *   mixed graphs.
 * - Zero remote privacy leaks across private pages, ungranted sources, private
 *   facts fence rows, held narrower fact rows, stale dropped fences, and zero
 *   oracle leakage via metadata, cursors, warnings, or errors.
 * - Incomplete verification emits an explicit degraded notice (never silent
 *   blanking) without revealing hidden counts or private slugs.
 * Runs on PGLite, and on Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { __resetProcessNoticeLedgerForTests } from '../src/core/notice-ledger.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import * as fenceOverlay from '../src/core/eligibility/fence-overlay.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const { LINK_CONTEXT_PAGE_BOUND } = fenceOverlay;
const MCP_COMPACT_CUTOFF_CHARS = 50_000;

const row = (n: number, claim: string, visibility = 'world') => ({
  rowNum: n,
  claim,
  kind: 'fact',
  confidence: 1,
  visibility,
  notability: 'medium',
  active: true,
});

function totalVisibleChars(res: ToolResult): number {
  return res.content.reduce((sum, block) => sum + block.text.length, 0);
}

for (const kind of testBackends()) {
  describe(`traverse_graph privacy-preserving <=200 batching and zero-oracle lock (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    const provider = () =>
      new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });

    async function callRaw(who: 'local' | 'owner' | 'bob' | 'unbound', op: string, params: Record<string, unknown>): Promise<ToolResult> {
      __resetPrivateVisibilityCacheForTests();
      if (who === 'local') {
        return dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' });
      }
      const auth = (await provider().verifyAccessToken(tokens[who]!)) as unknown as AuthInfo;
      return dispatchToolCall(engine, op, { ...params }, {
        remote: true,
        transport: 'http',
        auth,
        sourceId: auth.sourceId ?? 'default',
        takesHoldersAllowList: ['world'],
      });
    }

    async function seedHubWithSpokes(hubSlug: string, count: number, prefix: string): Promise<void> {
      await engine.putPage(hubSlug, {
        title: `Hub ${prefix}`,
        type: 'note' as never,
        compiled_truth: `# Hub ${prefix}\n\nAnchor page.\n`,
        timeline: '',
        frontmatter: {},
        source_path: `${hubSlug}.md`,
      });
      const spokes = Array.from({ length: count }, (_, i) => ({
        slug: `notes/${prefix}-s-${String(i).padStart(3, '0')}`,
        ctx: `pubctx-${prefix}-${String(i).padStart(3, '0')} mentions [[${hubSlug}]]`,
      }));
      for (const s of spokes) {
        await engine.putPage(s.slug, {
          title: s.slug,
          type: 'note' as never,
          compiled_truth: `# ${s.slug}\n\n${s.ctx}.\n`,
          timeline: '',
          frontmatter: {},
          source_path: `${s.slug}.md`,
        });
      }
      await engine.addLinksBatch(
        spokes.map(s => ({
          from_slug: s.slug,
          to_slug: hubSlug,
          link_type: 'mentions',
          context: s.ctx,
          link_source: 'markdown',
          from_source_id: 'default',
          to_source_id: 'default',
        })) as never,
      );
    }

    const HUB_199 = 'notes/hub-199';
    const HUB_200 = 'notes/hub-200';
    const HUB_201 = 'notes/hub-201';
    const HUB_300 = 'notes/hub-300';
    const HUB_250E_150O = 'notes/hub-250e-150o';
    const HUB_MIXED = 'notes/hub-mixed-260-32';
    const HUB_CONTROL = 'notes/hub-control-260-0';

    const ALL_CANARIES: string[] = [];
    const PRIVATE_PAGE_IDS = new Set<number>();

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite' } as never);
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');

      // Create an ungranted source "secret-src"
      await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('secret-src', 'Secret Source', '/tmp/secret-src') ON CONFLICT (id) DO NOTHING");

      // Fixtures 1..4: 199, 200, 201, 300 distinct origins
      await seedHubWithSpokes(HUB_199, 199, 'h199');
      await seedHubWithSpokes(HUB_200, 200, 'h200');
      await seedHubWithSpokes(HUB_201, 201, 'h201');
      await seedHubWithSpokes(HUB_300, 300, 'h300');

      // Fixture 5: 250 edges across 150 distinct origins (100 origins x 2 link types + 50 origins x 1 link type)
      await engine.putPage(HUB_250E_150O, {
        title: 'Hub 250E 150O',
        type: 'note' as never,
        compiled_truth: '# Hub 250E 150O\n\nAnchor.\n',
        timeline: '',
        frontmatter: {},
        source_path: `${HUB_250E_150O}.md`,
      });
      const multiLinks: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 150; i++) {
        const slug = `notes/h250e-s-${String(i).padStart(3, '0')}`;
        const ctxA = `e250-alpha-${String(i).padStart(3, '0')} links [[${HUB_250E_150O}]]`;
        const ctxB = `e250-beta-${String(i).padStart(3, '0')} partners [[${HUB_250E_150O}]]`;
        const body = i < 100
          ? `# Multi ${i}\n\n${ctxA}.\n\n${ctxB}.\n`
          : `# Single ${i}\n\n${ctxA}.\n`;
        await engine.putPage(slug, {
          title: slug,
          type: 'note' as never,
          compiled_truth: body,
          timeline: '',
          frontmatter: {},
          source_path: `${slug}.md`,
        });
        multiLinks.push({
          from_slug: slug,
          to_slug: HUB_250E_150O,
          link_type: 'mentions',
          context: ctxA,
          link_source: 'markdown',
          from_source_id: 'default',
          to_source_id: 'default',
        });
        if (i < 100) {
          multiLinks.push({
            from_slug: slug,
            to_slug: HUB_250E_150O,
            link_type: 'related_to',
            context: ctxB,
            link_source: 'markdown',
            from_source_id: 'default',
            to_source_id: 'default',
          });
        }
      }
      await engine.addLinksBatch(multiLinks as never);

      // Fixture 6: Control (260 public + 0 private) AND Mixed (260 public + 32 private/unverifiable)
      await seedHubWithSpokes(HUB_CONTROL, 260, 'ctrl');
      await seedHubWithSpokes(HUB_MIXED, 260, 'mix');

      const mixedLinks: Array<Record<string, unknown>> = [];

      // 10 visibility: private pages in default (never visible to bob/unbound)
      for (let i = 0; i < 10; i++) {
        const canary = `PRIVPAGE_CANARY_${String(i).padStart(2, '0')}`;
        ALL_CANARIES.push(canary);
        const slug = `notes/mix-privpage-${String(i).padStart(2, '0')}`;
        const ctx = `Secret diary ${canary} references [[${HUB_MIXED}]]`;
        await engine.putPage(slug, {
          title: `Private Note ${i}`,
          type: 'note' as never,
          compiled_truth: `# Private Note ${i}\n\n${ctx}.\n`,
          timeline: '',
          frontmatter: { visibility: 'private' },
          source_path: `${slug}.md`,
        });
        const r = (await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [slug]))[0]!;
        PRIVATE_PAGE_IDS.add(Number(r.id));
        mixedLinks.push({
          from_slug: slug,
          to_slug: HUB_MIXED,
          link_type: 'mentions',
          context: ctx,
          link_source: 'markdown',
          from_source_id: 'default',
          to_source_id: 'default',
        });
      }

      // 8 pages in ungranted source 'secret-src' (never visible to bob/unbound)
      for (let i = 0; i < 8; i++) {
        const canary = `UNGRANTED_CANARY_${String(i).padStart(2, '0')}`;
        ALL_CANARIES.push(canary);
        const slug = `notes/mix-ungranted-${String(i).padStart(2, '0')}`;
        const ctx = `Foreign source ${canary} references [[${HUB_MIXED}]]`;
        await engine.putPage(slug, {
          title: `Secret Source Note ${i}`,
          type: 'note' as never,
          compiled_truth: `# Secret Source Note ${i}\n\n${ctx}.\n`,
          timeline: '',
          frontmatter: {},
          source_path: `${slug}.md`,
        }, { sourceId: 'secret-src' });
        mixedLinks.push({
          from_slug: slug,
          to_slug: HUB_MIXED,
          link_type: 'mentions',
          context: ctx,
          link_source: 'markdown',
          from_source_id: 'secret-src',
          to_source_id: 'default',
        });
      }

      // 8 public pages in default with PRIVATE facts fence rows (edge visible, context MUST be blanked)
      for (let i = 0; i < 8; i++) {
        const canary = `PRIVFACT_CANARY_${String(i).padStart(2, '0')}`;
        ALL_CANARIES.push(canary);
        const slug = `notes/mix-privfact-${String(i).padStart(2, '0')}`;
        const claim = `Confidential fact ${canary} about [[${HUB_MIXED}]]`;
        const body = `# Public With PrivFact ${i}\n\n## Facts\n\n${renderFactsTable([row(1, claim, 'private')] as never)}\n`;
        await engine.putPage(slug, {
          title: `Public PrivFact ${i}`,
          type: 'note' as never,
          compiled_truth: body,
          timeline: '',
          frontmatter: {},
          source_path: `${slug}.md`,
        });
        mixedLinks.push({
          from_slug: slug,
          to_slug: HUB_MIXED,
          link_type: 'mentions',
          context: claim,
          link_source: 'markdown',
          from_source_id: 'default',
          to_source_id: 'default',
        });
      }

      // 4 public pages in default with HELD narrower fact rows (edge visible, context MUST be blanked)
      for (let i = 0; i < 4; i++) {
        const canary = `HELDFACT_CANARY_${String(i).padStart(2, '0')}`;
        ALL_CANARIES.push(canary);
        const slug = `notes/mix-heldfact-${String(i).padStart(2, '0')}`;
        const claim = `Held fact ${canary} about [[${HUB_MIXED}]]`;
        const md = `---\ntype: note\ntitle: Public HeldFact ${i}\n---\n# Public HeldFact ${i}\n\n## Facts\n\n${renderFactsTable([row(1, claim, 'world')] as never)}\n`;
        const res = await callRaw('local', 'put_page', { slug, content: md, request_id: randomUUID() });
        expect(res.isError).not.toBe(true);
        await engine.transaction(tx =>
          withCoordinatedWrite(tx, ['default'], () =>
            tx.executeRaw("UPDATE facts SET visibility = 'private' WHERE fact LIKE '%' || $1 || '%'", [canary]),
          TEST_WRITE_ATTRIBUTION),
        );
      }

      // 2 public pages in default with STALE dropped-fence context (edge visible, context MUST be blanked)
      for (let i = 0; i < 2; i++) {
        const canary = `STALE_CANARY_${String(i).padStart(2, '0')}`;
        ALL_CANARIES.push(canary);
        const slug = `notes/mix-stale-${String(i).padStart(2, '0')}`;
        const claim = `Stale removed fact ${canary} about [[${HUB_MIXED}]]`;
        await engine.putPage(slug, {
          title: `Public Stale ${i}`,
          type: 'note' as never,
          compiled_truth: `# Public Stale ${i}\n\nRewritten clean text.\n`,
          timeline: '',
          frontmatter: {},
          source_path: `${slug}.md`,
        });
        mixedLinks.push({
          from_slug: slug,
          to_slug: HUB_MIXED,
          link_type: 'mentions',
          context: claim,
          link_source: 'markdown',
          from_source_id: 'default',
          to_source_id: 'default',
        });
      }

      await engine.addLinksBatch(mixedLinks as never);

      // Set up owner + non-owner member bob (granted 'default' only, NOT 'secret-src') + unbound caller
      for (const id of ['owner-example', 'bob-example']) {
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
      }
      const mint = async (name: string, member?: string) => {
        const m = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
        tokens[name] = m.token;
        if (member) await bindCredential(engine, { kind: 'token', id: m.id }, { member });
        else await readsUnscopedOnPurpose(engine, m.id);
      };
      await mint('owner', 'owner-example');
      await mint('bob', 'bob-example');
      await mint('unbound');
      await setOwner(engine, 'owner-example');
    }, 300_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close?.();
    }, 60_000);

    async function walkAllTraversePages(
      who: 'bob' | 'unbound' | 'owner',
      slug: string,
      extra: Record<string, unknown> = {},
    ): Promise<{
      edges: Array<{ from_slug: string; to_slug: string; link_type: string; context: string; next_cursor?: string; truncated?: boolean }>;
      pages: ToolResult[];
      batchSizes: number[];
      originIdsRead: number[];
    }> {
      const batchSizes: number[] = [];
      const originIdsRead: number[] = [];
      const orig = engine.readLinkContextOriginPages.bind(engine);
      engine.readLinkContextOriginPages = (async (ids: readonly number[]) => {
        batchSizes.push(ids.length);
        originIdsRead.push(...ids);
        return orig(ids);
      }) as typeof engine.readLinkContextOriginPages;
      try {
        const edges: Array<{ from_slug: string; to_slug: string; link_type: string; context: string; next_cursor?: string; truncated?: boolean }> = [];
        const pages: ToolResult[] = [];
        let cursor: string | undefined;
        let guard = 0;
        do {
          const res = await callRaw(who, 'traverse_graph', {
            slug,
            depth: 1,
            direction: 'in',
            ...extra,
            ...(cursor ? { cursor } : {}),
          });
          expect(res.isError, res.content[0]?.text.slice(0, 300)).not.toBe(true);
          expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
          pages.push(res);
          const rows = JSON.parse(res.content[0]!.text) as typeof edges;
          edges.push(...rows);
          cursor = rows[rows.length - 1]?.next_cursor;
          guard++;
          expect(guard).toBeLessThan(30);
        } while (cursor);
        return { edges, pages, batchSizes, originIdsRead };
      } finally {
        engine.readLinkContextOriginPages = orig;
      }
    }

    test('LINK_CONTEXT_PAGE_BOUND remains strictly 200', () => {
      expect(LINK_CONTEXT_PAGE_BOUND).toBe(200);
    });

    for (const [label, hub, expectedCount, prefix] of [
      ['199 distinct origins', HUB_199, 199, 'h199'],
      ['200 distinct origins', HUB_200, 200, 'h200'],
      ['201 distinct origins', HUB_201, 201, 'h201'],
      ['300 distinct origins', HUB_300, 300, 'h300'],
    ] as const) {
      test(`Req 4+5: ${label} recovers 100% authorized contexts in <=200-origin batches`, async () => {
        const { edges, batchSizes } = await walkAllTraversePages('bob', hub);
        expect(edges.length).toBe(expectedCount);
        const withCtx = edges.filter(e => e.context.includes(`pubctx-${prefix}-`));
        expect(withCtx.length).toBe(expectedCount);
        expect(batchSizes.length).toBeGreaterThan(0);
        for (const sz of batchSizes) expect(sz).toBeLessThanOrEqual(LINK_CONTEXT_PAGE_BOUND);
      });
    }

    test('Req 4+5: 250-edge / 150-origin graph recovers 100% of edges and contexts in <=200-origin batches', async () => {
      const { edges, batchSizes } = await walkAllTraversePages('bob', HUB_250E_150O);
      expect(edges.length).toBe(250);
      const withCtx = edges.filter(e => e.context.includes('e250-alpha-') || e.context.includes('e250-beta-'));
      expect(withCtx.length).toBe(250);
      for (const sz of batchSizes) expect(sz).toBeLessThanOrEqual(LINK_CONTEXT_PAGE_BOUND);
    });

    test('Req 4+5: 260 public + 32 private/unverifiable recovers 260/260 public, leaks 0 canaries, never fetches private origin ids, and has zero differential oracle', async () => {
      const mixed = await walkAllTraversePages('bob', HUB_MIXED);
      const control = await walkAllTraversePages('bob', HUB_CONTROL);

      // 1. 100% of 260 authorized public contexts recovered (not starved by private/unverifiable rows)
      const publicRecovered = mixed.edges.filter(e => e.context.includes('pubctx-mix-'));
      expect(publicRecovered.length).toBe(260);

      // 2. Every origin batch strictly <= 200 AND zero visibility:private page ids fetched
      for (const sz of mixed.batchSizes) expect(sz).toBeLessThanOrEqual(LINK_CONTEXT_PAGE_BOUND);
      for (const id of mixed.originIdsRead) {
        expect(PRIVATE_PAGE_IDS.has(id), `private origin page id ${id} fetched`).toBe(false);
      }

      // 3. ZERO privacy leaks across ALL serialized pages, metadata, cursors, and notices
      const allMixedText = mixed.pages.map(p => JSON.stringify(p)).join('\n');
      for (const canary of ALL_CANARIES) {
        expect(allMixedText, `leaked ${canary}`).not.toContain(canary);
      }
      expect(allMixedText).not.toContain('secret-src');
      expect(allMixedText).not.toContain('mix-privpage-');
      expect(allMixedText).not.toContain('mix-ungranted-');

      // 4. All 14 public-page private-fact / held-fact / stale-fence edges keep blanked context WITHOUT emitting incomplete-verification notice
      const nonPublicEdges = mixed.edges.filter(e => !e.from_slug.startsWith('notes/mix-s-'));
      expect(nonPublicEdges.length).toBe(14); // 8 privfact + 4 heldfact + 2 stale (10 privpage & 8 ungranted invisible)
      for (const e of nonPublicEdges) expect(e.context).toBe('');

      // 5. Differential oracle check: NO incomplete-verification notice on either mixed or control
      for (const p of [...mixed.pages, ...control.pages]) {
        const notices = (p._meta?.gbrain_notices as Array<{ code?: string }> | undefined) ?? [];
        expect(notices.some(n => n.code === 'link_context_verification_incomplete')).toBe(false);
      }

      // 6. Invalid cursor error is identical between mixed and control hubs (no private oracle)
      const badMixed = await callRaw('bob', 'traverse_graph', { slug: HUB_MIXED, depth: 1, direction: 'in', cursor: 'tg1.invalid' });
      const badControl = await callRaw('bob', 'traverse_graph', { slug: HUB_CONTROL, depth: 1, direction: 'in', cursor: 'tg1.invalid' });
      expect(badMixed.isError).toBe(true);
      expect(badControl.isError).toBe(true);
      expect(JSON.parse(badMixed.content[0]!.text).code).toBe(JSON.parse(badControl.content[0]!.text).code);

      // 7. get_backlinks on the exact same 260 public + 32 private/unverifiable hub with explicit limit=500 also recovers 260/260 public with 0 leaks and <= 200 batches
      const blBatches: number[] = [];
      const blOrig = engine.readLinkContextOriginPages.bind(engine);
      engine.readLinkContextOriginPages = (async (ids: readonly number[]) => {
        blBatches.push(ids.length);
        for (const id of ids) expect(PRIVATE_PAGE_IDS.has(id)).toBe(false);
        return blOrig(ids);
      }) as typeof engine.readLinkContextOriginPages;
      try {
        const blRows: Array<{ from_slug: string; context: string; next_cursor?: string }> = [];
        let blCursor: string | undefined;
        do {
          const r = await callRaw('bob', 'get_backlinks', { slug: HUB_MIXED, limit: 500, ...(blCursor ? { cursor: blCursor } : {}) });
          expect(r.isError).not.toBe(true);
          expect(totalVisibleChars(r)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
          const text = JSON.stringify(r);
          for (const canary of ALL_CANARIES) expect(text).not.toContain(canary);
          expect(text).not.toContain('secret-src');
          const rows = JSON.parse(r.content[0]!.text) as typeof blRows;
          blRows.push(...rows);
          blCursor = rows[rows.length - 1]?.next_cursor;
        } while (blCursor);
        expect(blRows.filter(r => r.context.includes('pubctx-mix-')).length).toBe(260);
        for (const sz of blBatches) expect(sz).toBeLessThanOrEqual(LINK_CONTEXT_PAGE_BOUND);
      } finally {
        engine.readLinkContextOriginPages = blOrig;
      }
    });

    test('Req 4+5: explicit degraded notice when verification cannot complete (never silent blanking, zero private counts)', async () => {
      const orig = engine.readLinkContextOriginPages.bind(engine);
      engine.readLinkContextOriginPages = (async () => {
        throw new Error('simulated origin lookup failure');
      }) as typeof engine.readLinkContextOriginPages;
      try {
        const res = await callRaw('bob', 'traverse_graph', { slug: HUB_199, depth: 1, direction: 'in', limit: 20 });
        expect(res.isError).not.toBe(true);
        const rows = JSON.parse(res.content[0]!.text) as Array<{ context: string }>;
        expect(rows.length).toBe(20);
        // Fail-closed: contexts are blanked when origin lookup fails
        for (const r of rows) expect(r.context).toBe('');
        // Explicit degraded notice emitted (never silent blanking!)
        const notices = (res._meta?.gbrain_notices as Array<{ code?: string; kind?: string; why?: string }> | undefined) ?? [];
        const notice = notices.find(n => n.code === 'link_context_verification_incomplete');
        expect(notice).toBeDefined();
        expect(notice?.kind).toBe('degraded');
        // Zero hidden/private counts or raw DB error details leaked
        expect(notice?.why).not.toContain('simulated origin lookup failure');
        expect(notice?.why).not.toContain('199');
      } finally {
        engine.readLinkContextOriginPages = orig;
      }

      // Direct unit check on worldLinkContextsDetailed batch_limit boundary
      const detailedFn = (fenceOverlay as unknown as {
        worldLinkContextsDetailed?: (
          engine: unknown,
          remote: boolean | undefined,
          rows: Array<Record<string, unknown>>,
          edge: (r: Record<string, unknown>) => unknown,
          opts?: { maxOriginBatches?: number },
        ) => Promise<{ rows: Array<{ context: string }>; incomplete: boolean; reason?: string }>;
      }).worldLinkContextsDetailed;
      expect(typeof detailedFn).toBe('function');
      const fakeRows = Array.from({ length: 5 }, (_, i) => ({
        from_source_id: 'default',
        from_slug: `notes/h201-s-${String(i).padStart(3, '0')}`,
        to_source_id: 'default',
        to_slug: HUB_201,
        link_type: 'mentions',
        context: `pubctx-h201-${String(i).padStart(3, '0')} mentions [[${HUB_201}]]`,
      }));
      const limited = await detailedFn!(
        engine,
        true,
        fakeRows,
        r => ({
          from: { sourceId: r.from_source_id, slug: r.from_slug },
          to: { sourceId: r.to_source_id, slug: r.to_slug },
          linkType: r.link_type,
        }),
        { maxOriginBatches: 0 },
      );
      expect(limited.incomplete).toBe(true);
      expect(limited.reason).toBe('batch_limit');
      for (const r of limited.rows) expect(r.context).toBe('');
    });

    test('Req 4: traverse_graph establishes a deterministic total order across multi-type parallel edges under limit=1 paging', async () => {
      const srcSlug = `notes/parallel-src-${randomUUID().slice(0, 8)}`;
      const dstSlug = `notes/parallel-dst-${randomUUID().slice(0, 8)}`;
      await engine.putPage(srcSlug, {
        title: 'Parallel Src',
        type: 'note' as never,
        compiled_truth: `# Parallel Src\n\nparallel edge references\nparallel edge depends_on\nparallel edge mentions [[${dstSlug}]].\n`,
        timeline: '',
        frontmatter: {},
        source_path: `${srcSlug}.md`,
      });
      await engine.putPage(dstSlug, {
        title: 'Parallel Dst',
        type: 'note' as never,
        compiled_truth: '# Parallel Dst\n\nTarget page.\n',
        timeline: '',
        frontmatter: {},
        source_path: `${dstSlug}.md`,
      });
      await engine.addLinksBatch(
        (['references', 'depends_on', 'mentions'] as const).map(linkType => ({
          from_slug: srcSlug,
          to_slug: dstSlug,
          link_type: linkType,
          context: `parallel edge ${linkType}`,
          link_source: 'markdown',
          from_source_id: 'default',
          to_source_id: 'default',
        })) as never,
      );

      const walk = async () => {
        const types: string[] = [];
        let cursor: string | undefined;
        let guard = 0;
        do {
          const res = await callRaw('bob', 'traverse_graph', {
            slug: srcSlug,
            depth: 1,
            direction: 'out',
            limit: 1,
            ...(cursor ? { cursor } : {}),
          });
          expect(res.isError).not.toBe(true);
          const rows = JSON.parse(res.content[0]!.text) as Array<{ link_type: string; next_cursor?: string }>;
          expect(rows.length).toBe(1);
          types.push(rows[0]!.link_type);
          cursor = rows[0]!.next_cursor;
          guard++;
          expect(guard).toBeLessThan(10);
        } while (cursor);
        return types;
      };

      const run1 = await walk();
      const run2 = await walk();
      expect(run1).toEqual(['depends_on', 'mentions', 'references']);
      expect(run2).toEqual(run1);

      // Negative-path validation: invalid limits rejected as invalid_params (0 is normalized to absent by MCP optional-param policy)
      for (const badLimit of [-1, 1.5, 5001]) {
        const bad = await callRaw('bob', 'traverse_graph', { slug: srcSlug, depth: 1, direction: 'out', limit: badLimit });
        expect(bad.isError, `limit=${badLimit}`).toBe(true);
      }

      // Cross-parameter cursor replay rejected as link_cursor_invalid
      const page1 = await callRaw('bob', 'traverse_graph', { slug: srcSlug, depth: 1, direction: 'out', limit: 1 });
      const cursor1 = (JSON.parse(page1.content[0]!.text) as Array<{ next_cursor?: string }>)[0]!.next_cursor!;
      expect(typeof cursor1).toBe('string');
      const wrongDir = await callRaw('bob', 'traverse_graph', { slug: srcSlug, depth: 1, direction: 'in', limit: 1, cursor: cursor1 });
      expect(wrongDir.isError).toBe(true);
      expect(JSON.parse(wrongDir.content[0]!.text).code).toBe('link_cursor_invalid');
      const wrongSlug = await callRaw('bob', 'traverse_graph', { slug: dstSlug, depth: 1, direction: 'out', limit: 1, cursor: cursor1 });
      expect(wrongSlug.isError).toBe(true);
      expect(JSON.parse(wrongSlug.content[0]!.text).code).toBe('link_cursor_invalid');
    });

    test('Fix 3+5: link_context_verification_incomplete repeats per stdio call with _meta.degraded, and get_backlinks stops verifying batches once 44k budget fills', async () => {
      __resetProcessNoticeLedgerForTests();
      const origRead = engine.readLinkContextOriginPages.bind(engine);
      engine.readLinkContextOriginPages = (async () => {
        throw new Error('simulated stdio origin failure');
      }) as typeof engine.readLinkContextOriginPages;
      try {
        const stdioOpts = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
        for (let callIdx = 0; callIdx < 2; callIdx++) {
          const r = await dispatchToolCall(engine, 'get_backlinks', { slug: HUB_199, limit: 5 }, stdioOpts as never);
          expect(r.isError).not.toBe(true);
          const notices = (r._meta?.gbrain_notices as Array<{ code?: string; kind?: string }> | undefined) ?? [];
          expect(notices.some(n => n.code === 'link_context_verification_incomplete')).toBe(true);
          const degraded = (r._meta?.degraded as { reasons?: string[] } | undefined)?.reasons ?? [];
          expect(degraded).toContain('link_context_verification_incomplete');
        }
      } finally {
        engine.readLinkContextOriginPages = origRead;
      }

      const heavyHub = `notes/heavy-inc-hub-${randomUUID().slice(0, 8)}`;
      await engine.putPage(heavyHub, { title: 'Heavy Inc Hub', type: 'note' as never, compiled_truth: '# Heavy Inc Hub\n', timeline: '', frontmatter: {}, source_path: `${heavyHub}.md` });
      const linksToAdd: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 260; i++) {
        const s = `notes/heavy-inc-src-${String(i).padStart(3, '0')}`;
        const ctx = `heavy-inc-ctx-${i} ` + 'detail-text '.repeat(70) + `[[${heavyHub}]]`;
        await engine.putPage(s, { title: `Heavy Src ${i}`, type: 'note' as never, compiled_truth: `# Heavy Src ${i}\n\n${ctx}\n`, timeline: '', frontmatter: {}, source_path: `${s}.md` });
        linksToAdd.push({ from_slug: s, to_slug: heavyHub, link_type: 'mentions', context: ctx, link_source: 'markdown', from_source_id: 'default', to_source_id: 'default' });
      }
      await engine.addLinksBatch(linksToAdd as never);

      let totalOriginsRead = 0;
      const origRead2 = engine.readLinkContextOriginPages.bind(engine);
      engine.readLinkContextOriginPages = (async (ids: readonly number[]) => {
        totalOriginsRead += ids.length;
        return origRead2(ids);
      }) as typeof engine.readLinkContextOriginPages;
      try {
        const r = await callRaw('bob', 'get_backlinks', { slug: heavyHub, limit: 500 });
        expect(r.isError).not.toBe(true);
        expect(totalVisibleChars(r)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const rows = JSON.parse(r.content[0]!.text) as Array<{ context: string; next_cursor?: string }>;
        expect(rows.length).toBeGreaterThan(10);
        expect(rows.length).toBeLessThan(200);
        expect(rows[rows.length - 1]?.next_cursor).toBeDefined();
        for (const row of rows) expect(row.context).toContain('heavy-inc-ctx-');
        expect(totalOriginsRead).toBeLessThanOrEqual(LINK_CONTEXT_PAGE_BOUND);
      } finally {
        engine.readLinkContextOriginPages = origRead2;
      }
    });

    test('p5:adversarial-native#4: long typed-chain traverse_graph pages losslessly under 50k chars via cursor and rejects mismatched cursors', async () => {
      const tag = randomUUID().slice(0, 8);
      const anchor = `people/chain-anchor-${tag}`;
      const anchorLines: string[] = ['# Chain Anchor', ''];
      const expectedTargets = new Set<string>();
      const chainLinks: Array<Record<string, unknown>> = [];
      for (let h = 0; h < 4; h++) {
        const fund = `companies/chain-fund-${tag}-${h}`;
        const fundCtx = `chain-fund-ctx-${h} ` + 'partner-affiliation-context-summary '.repeat(10) + `[[${fund}]]`;
        anchorLines.push(fundCtx);
        const portfolioLines: string[] = [`# Chain Fund ${h}`, ''];
        chainLinks.push({ from_slug: anchor, to_slug: fund, link_type: 'works_at', context: fundCtx, link_source: 'markdown', from_source_id: 'default', to_source_id: 'default' });
        for (let c = 0; c < 30; c++) {
          const idx = h * 30 + c;
          const company = `companies/chain-co-${tag}-${String(idx).padStart(3, '0')}`;
          expectedTargets.add(company);
          const coCtx = `chain-invested-ctx-${idx} ` + 'series-a-investment-memo-detail '.repeat(12) + `[[${company}]]`;
          portfolioLines.push(coCtx);
          await engine.putPage(company, { title: `Chain Co ${idx}`, type: 'company' as never, compiled_truth: `# Chain Co ${idx}\n`, timeline: '', frontmatter: {}, source_path: `${company}.md` });
          chainLinks.push({ from_slug: fund, to_slug: company, link_type: 'invested_in', context: coCtx, link_source: 'markdown', from_source_id: 'default', to_source_id: 'default' });
        }
        await engine.putPage(fund, { title: `Chain Fund ${h}`, type: 'company' as never, compiled_truth: portfolioLines.join('\n') + '\n', timeline: '', frontmatter: {}, source_path: `${fund}.md` });
      }
      await engine.putPage(anchor, { title: 'Chain Anchor', type: 'person' as never, compiled_truth: anchorLines.join('\n') + '\n', timeline: '', frontmatter: {}, source_path: `${anchor}.md` });
      await engine.addLinksBatch(chainLinks as never);

      const hops = [
        { link_type: 'works_at', toward: 'object' },
        { link_type: 'invested_in', toward: 'object' },
      ];
      const collected: string[] = [];
      let cursor: string | undefined;
      let firstCursor: string | undefined;
      let pages = 0;
      do {
        pages++;
        expect(pages).toBeLessThanOrEqual(12);
        const res = await callRaw('bob', 'traverse_graph', { slug: anchor, hops, ...(cursor ? { cursor } : {}) });
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const body = JSON.parse(res.content[0]!.text) as {
          answers: Array<{ slug: string }>;
          paths: Array<{ nodes: string[]; edges: Array<{ context: string | null }> }>;
          truncated?: boolean;
          next_cursor?: string;
        };
        expect(body.answers.length).toBeGreaterThan(0);
        expect(body.paths.length).toBe(body.answers.length);
        for (const a of body.answers) collected.push(a.slug);
        cursor = body.next_cursor;
        if (pages === 1) {
          expect(body.truncated).toBe(true);
          expect(typeof cursor).toBe('string');
          firstCursor = cursor;
        }
      } while (cursor);

      expect(pages).toBeGreaterThanOrEqual(2);
      expect(collected.length).toBe(expectedTargets.size);
      expect(new Set(collected).size).toBe(expectedTargets.size);
      for (const slug of expectedTargets) expect(collected).toContain(slug);

      // Explicit limit paging also works and mismatched hops cursor fails with link_cursor_invalid
      const limited = await callRaw('bob', 'traverse_graph', { slug: anchor, hops, limit: 10 });
      expect(limited.isError).not.toBe(true);
      const limitedBody = JSON.parse(limited.content[0]!.text) as { answers: unknown[]; next_cursor?: string };
      expect(limitedBody.answers.length).toBe(10);
      expect(typeof limitedBody.next_cursor).toBe('string');

      const mismatch = await callRaw('bob', 'traverse_graph', {
        slug: anchor,
        hops: [{ link_type: 'invested_in', toward: 'object' }],
        cursor: firstCursor!,
      });
      expect(mismatch.isError).toBe(true);
      expect(JSON.parse(mismatch.content[0]!.text).code).toBe('link_cursor_invalid');
    });
  });
}
