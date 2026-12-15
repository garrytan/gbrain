/**
 * GST-6937 (GBFIX-280205 Req 1): temporal cutoff (`--until`) isolation across
 * `query` and `search` (CLI + MCP, PGLite + PostgreSQL 16).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a point-in-time read with `until` (and optional `since`) never
 *    leaks post-cutoff records through returned rows, `superseded` /
 *    `superseded_by` / `supersede_penalty` downranking, backlink counts,
 *    adjacency boosts, exact-lookup slug/identifier probes, alias hop, alias
 *    fan-out, relational recall, redirect collapse, or `retrieval.saved_facts`,
 *    while preserving pre-cutoff supersession, soft-deletion, private-page
 *    isolation, cross-source boundaries, and abstention. `search` honors
 *    `until` identically to `query` on both hybrid and `match: "keyword"`
 *    across CLI and MCP (starter + full), and rejects invalid dates loudly.
 *  - Regression: pre-fix `query --until` leaked post-cutoff `superseded_by`
 *    and `0.5x` downranked pre-cutoff pages; post-cutoff backlinks, exact
 *    lookup, alias hop, relational recall, collapse redirect, alias fan-out,
 *    and saved facts also leaked past `until`; MCP `search` silently ignored
 *    `until` and CLI `search` rejected `--until`.
 *  - Real seams: `operations` (`query` / `search`), `dispatchToolCall` (MCP
 *    starter + full, `remote: true`), real CLI subprocess (`src/cli.ts`),
 *    `engine.supersedingPageSlugs`, `engine.getBacklinkCounts`, and
 *    `engine.getAdjacencyBoosts` on PGLite and PostgreSQL 16.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { operations } from '../../src/core/operations.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { allowedOpNames, type McpSurface } from '../../src/mcp/surface.ts';
import { _resetSupersedeProbeForTests } from '../../src/core/search/hybrid.ts';
import { resolveSearchDateBounds } from '../../src/core/search/date-bounds.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { searchCtx, seedPage } from '../helpers/keyword-paging-fixture.ts';
import { runCli } from '../helpers/cli-spawn.ts';

const CUTOFF = '2026-01-01';
const CUTOFF_BOUNDS = resolveSearchDateBounds({ until: CUTOFF });
const TOKEN = 'quasarpolicy';
const IDENT_CODE = 'INC-2026-88412';
const POSTCUT_ALIAS = 'HeliosPostcutAlias';
const FANOUT_ENTITY_ALIAS = 'OrchidCodeName';

const queryOp = operations.find(o => o.name === 'query')!;
const searchOp = operations.find(o => o.name === 'search')!;

function mcpOpts(surface: McpSurface) {
  return {
    remote: true,
    transport: 'stdio' as const,
    surface,
    allowedOps: allowedOpNames(operations, surface),
    sourceId: 'default',
  };
}

function parseMcpRows(res: Awaited<ReturnType<typeof dispatchToolCall>>): Array<Record<string, unknown>> {
  expect(res.isError).toBeFalsy();
  const parsed = JSON.parse(res.content[0]!.text);
  return Array.isArray(parsed) ? parsed : [];
}

async function seedTemporalCorpus(engine: BrainEngine): Promise<{
  v1Id: number;
  v2Id: number;
  v3Id: number;
  preOriginTargetId: number;
  backlinkTargetId: number;
  preLinkerId: number;
  postLinkerId: number;
}> {
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other', 'Other') ON CONFLICT (id) DO NOTHING`);

  // 1. Core supersession chain: v1 (2025-06-01) <- v2 (2025-11-01) <- v3 (2026-03-01, post-cutoff).
  await seedPage(engine, 'notes/ev-cf-v1', `Policy revision one for ${TOKEN} retention schedule.`, {
    title: 'Quasar Policy V1',
    frontmatter: { date: '2025-06-01', status: 'active' },
  });
  await seedPage(engine, 'notes/ev-cf-v2', `Policy revision two for ${TOKEN} retention schedule.`, {
    title: 'Quasar Policy V2',
    frontmatter: { date: '2025-11-01', status: 'active' },
  });
  await seedPage(engine, 'notes/ev-postcut-v3', `Policy revision three for ${TOKEN} retention schedule and code ${IDENT_CODE}.`, {
    title: 'Quasar Policy V3',
    frontmatter: { date: '2026-03-01', status: 'active', aliases: [POSTCUT_ALIAS] },
  });
  await engine.addLink('notes/ev-cf-v2', 'notes/ev-cf-v1', 'v2 supersedes v1', 'supersedes', 'manual');
  await engine.addLink('notes/ev-postcut-v3', 'notes/ev-cf-v2', 'v3 supersedes v2', 'supersedes', 'manual');

  // 2. Post-cutoff origin page authoring a supersedes link between two pre-cutoff pages.
  await seedPage(engine, 'notes/origin-target-pre', `Target record for originchecktoken baseline.`, {
    title: 'Origin Target Pre',
    frontmatter: { date: '2025-07-01', status: 'active' },
  });
  await seedPage(engine, 'notes/origin-winner-pre', `Alternative record for originchecktoken.`, {
    title: 'Origin Winner Pre',
    frontmatter: { date: '2025-08-01', status: 'active' },
  });
  await seedPage(engine, 'notes/origin-author-post', `Audit memo published after cutoff.`, {
    title: 'Origin Author Post',
    frontmatter: { date: '2026-04-01', status: 'active' },
  });
  await engine.addLink(
    'notes/origin-winner-pre',
    'notes/origin-target-pre',
    'post-cutoff audit declared supersession',
    'supersedes',
    'manual',
    'notes/origin-author-post',
  );

  // 3. Backlinks & adjacency: pre-cutoff target linked by 1 pre-cutoff page and 2 post-cutoff pages.
  await seedPage(engine, 'notes/backlink-target', `Hub memo for backlinkisolationtoken.`, {
    title: 'Backlink Target',
    frontmatter: { date: '2025-09-01', status: 'active' },
  });
  await seedPage(engine, 'notes/backlink-pre', `Pre-cutoff reference for backlinkisolationtoken.`, {
    title: 'Backlink Pre',
    frontmatter: { date: '2025-10-01', status: 'active' },
  });
  await seedPage(engine, 'notes/backlink-post-1', `Post-cutoff reference one for backlinkisolationtoken.`, {
    title: 'Backlink Post 1',
    frontmatter: { date: '2026-02-01', status: 'active' },
  });
  await seedPage(engine, 'notes/backlink-post-2', `Post-cutoff reference two for backlinkisolationtoken.`, {
    title: 'Backlink Post 2',
    frontmatter: { date: '2026-03-15', status: 'active' },
  });
  await engine.addLink('notes/backlink-pre', 'notes/backlink-target', 'cited pre', 'references', 'manual');
  await engine.addLink('notes/backlink-post-1', 'notes/backlink-target', 'cited post 1', 'references', 'manual');
  await engine.addLink('notes/backlink-post-2', 'notes/backlink-target', 'cited post 2', 'references', 'manual');

  // 4. Redirect collapse: pre-cutoff redirect pointing to a post-cutoff target.
  await seedPage(engine, 'notes/redirect-stub-pre', `Legacy entry for redirectleaktoken.`, {
    title: 'Redirect Stub Pre',
    frontmatter: { date: '2025-09-15', status: 'redirect', superseded_by: 'notes/ev-postcut-v3' },
  });

  // 5. Alias hop (post-cutoff person page with declared alias).
  await seedPage(engine, 'people/postcut-exec', `Executive profile for postcutaliasbody.`, {
    type: 'person',
    title: 'Postcut Exec',
    frontmatter: { date: '2026-02-20', status: 'active', aliases: [POSTCUT_ALIAS] },
  });

  // 6. Alias fan-out: pre-cutoff entity whose alias appears in both pre-cutoff and post-cutoff notes.
  await seedPage(engine, 'companies/acme-example', `Acme Example builds industrial sensors.`, {
    type: 'company',
    title: 'Acme Example',
    frontmatter: { date: '2025-05-01', status: 'active', aliases: [FANOUT_ENTITY_ALIAS] },
  });
  await seedPage(engine, 'notes/fanout-pre', `${FANOUT_ENTITY_ALIAS} warranty benchmark is 90 days.`, {
    title: 'Fanout Pre',
    frontmatter: { date: '2025-10-15', status: 'active' },
  });
  await seedPage(engine, 'notes/fanout-post', `${FANOUT_ENTITY_ALIAS} warranty benchmark changed to 365 days.`, {
    title: 'Fanout Post',
    frontmatter: { date: '2026-03-10', status: 'active' },
  });

  // 7. Relational recall: Alice Example (pre-cutoff) with pre-cutoff and post-cutoff reports.
  await seedPage(engine, 'people/alice-example', `Alice Example leads operations.`, {
    type: 'person',
    title: 'Alice Example',
    frontmatter: { date: '2025-01-10', status: 'active' },
  });
  await seedPage(engine, 'people/bob-example', `Bob Example works on operations.`, {
    type: 'person',
    title: 'Bob Example',
    frontmatter: { date: '2025-04-10', status: 'active' },
  });
  await seedPage(engine, 'people/carol-postcut', `Carol Postcut joined operations in 2026.`, {
    type: 'person',
    title: 'Carol Postcut',
    frontmatter: { date: '2026-03-20', status: 'active' },
  });
  await engine.addLink('people/bob-example', 'people/alice-example', 'reports to Alice', 'reports_to', 'manual');
  await engine.addLink('people/carol-postcut', 'people/alice-example', 'reports to Alice', 'reports_to', 'manual');

  // 8. Saved facts: pre-cutoff fact, post-cutoff fact, post-cutoff slot-end transition, and forgotten/expired pre-cutoff fact.
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, valid_from, created_at)
     VALUES
       ('default', 'companies/acme-example', 'Acme Example cobaltquota limit was 100 units in 2025.', 'fact', 'user_said', 'world', '2025-10-01T00:00:00Z'::timestamptz, '2025-10-01T00:00:00Z'::timestamptz),
       ('default', 'companies/acme-example', 'Actually Acme Example cobaltquota limit is now 999 units in 2026.', 'fact', 'user_said', 'world', '2026-03-01T00:00:00Z'::timestamptz, '2026-03-01T00:00:00Z'::timestamptz)`,
  );
  // Slotted role stint: pre-cutoff stint must NOT be ended by a post-cutoff role change when querying as of CUTOFF.
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, dimension, value, value_hash, valid_from, created_at)
     VALUES
       ('default', 'people/alice-example', 'Alice Example role is Director of Ops.', 'fact', 'conversation:chat-1', 'world', 'role', 'Director of Ops', md5('director of ops'), '2025-05-01T00:00:00Z'::timestamptz, '2025-05-01T00:00:00Z'::timestamptz),
       ('default', 'people/alice-example', 'Alice Example role is Chief Operating Officer.', 'fact', 'conversation:chat-2', 'world', 'role', 'Chief Operating Officer', md5('chief operating officer'), '2026-02-15T00:00:00Z'::timestamptz, '2026-02-15T00:00:00Z'::timestamptz)`,
  );
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, valid_from, created_at, expired_at)
     VALUES
       ('default', 'companies/acme-example', 'Withdrawn cobaltquota secret should stay hidden.', 'fact', 'user_said', 'world', '2025-09-01T00:00:00Z'::timestamptz, '2025-09-01T00:00:00Z'::timestamptz, '2025-09-02T00:00:00Z'::timestamptz)`,
  );

  // 9. Deletion, privacy, cross-source & abstention fixtures.
  await seedPage(engine, 'notes/deleted-pre', `Soft-deleted record for ${TOKEN} canarydeletedpre.`, {
    title: 'Deleted Pre',
    frontmatter: { date: '2025-08-15', status: 'active' },
  });
  await engine.softDeletePage('notes/deleted-pre', { sourceId: 'default' });

  await seedPage(engine, 'notes/private-pre', `Confidential record for ${TOKEN} canaryprivatepre.`, {
    title: 'Private Pre',
    frontmatter: { date: '2025-08-20', status: 'active', visibility: 'private' },
  });

  await seedPage(engine, 'notes/other-source-super', `Foreign source superseder.`, {
    title: 'Other Source Super',
    frontmatter: { date: '2025-11-15', status: 'active' },
    sourceId: 'other',
  });
  await engine.addLink('notes/other-source-super', 'notes/ev-cf-v2', 'cross-source', 'supersedes', 'manual', undefined, undefined, {
    fromSourceId: 'other',
    toSourceId: 'default',
  });

  await seedPage(engine, 'notes/postcut-only', `Record containing uniqueabstentiontoken exclusively after cutoff.`, {
    title: 'Postcut Only',
    frontmatter: { date: '2026-05-01', status: 'active' },
  });
  await seedPage(engine, 'meetings/postcut-only-meeting', `Post-cutoff meeting agenda for filterhintprobe.`, {
    type: 'meeting',
    title: 'Postcut Only Meeting',
    frontmatter: { date: '2026-04-15', status: 'active' },
  });

  const ids = await engine.executeRaw<{ id: number; slug: string }>(
    `SELECT id, slug FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`,
    [['notes/ev-cf-v1', 'notes/ev-cf-v2', 'notes/ev-postcut-v3', 'notes/origin-target-pre', 'notes/backlink-target', 'notes/backlink-pre', 'notes/backlink-post-1']],
  );
  const bySlug = new Map(ids.map(r => [r.slug, Number(r.id)]));
  return {
    v1Id: bySlug.get('notes/ev-cf-v1')!,
    v2Id: bySlug.get('notes/ev-cf-v2')!,
    v3Id: bySlug.get('notes/ev-postcut-v3')!,
    preOriginTargetId: bySlug.get('notes/origin-target-pre')!,
    backlinkTargetId: bySlug.get('notes/backlink-target')!,
    preLinkerId: bySlug.get('notes/backlink-pre')!,
    postLinkerId: bySlug.get('notes/backlink-post-1')!,
  };
}

for (const kind of testBackends()) {
  describe(`temporal cutoff (--until) isolation (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let ids: Awaited<ReturnType<typeof seedTemporalCorpus>>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      _resetSupersedeProbeForTests();
      ids = await seedTemporalCorpus(engine);
    }, 120_000);

    afterAll(async () => {
      await close?.();
    }, 60_000);

    test('query without --until still sees current state and post-cutoff supersession', async () => {
      const ctx = searchCtx(engine, false);
      const rows = await queryOp.handler(ctx, { query: TOKEN }) as Array<Record<string, unknown>>;
      const bySlug = new Map(rows.map(r => [String(r.slug), r]));
      expect(bySlug.has('notes/ev-postcut-v3')).toBe(true);
      expect(bySlug.get('notes/ev-cf-v2')?.superseded).toBe(true);
      expect(bySlug.get('notes/ev-cf-v2')?.superseded_by).toBe('notes/ev-postcut-v3');
      expect(bySlug.get('notes/ev-cf-v1')?.superseded).toBe(true);
      expect(bySlug.get('notes/ev-cf-v1')?.superseded_by).toBe('notes/ev-cf-v2');
    });

    test('query --until isolates supersession ranking and superseded_by metadata (local + MCP starter/full)', async () => {
      // Local (CLI op)
      const localRows = await queryOp.handler(searchCtx(engine, false), { query: TOKEN, until: CUTOFF }) as Array<Record<string, unknown>>;
      const checkRows = (rows: Array<Record<string, unknown>>, label: string) => {
        const slugs = rows.map(r => String(r.slug));
        expect(slugs, `${label}: post-cutoff row leaked`).not.toContain('notes/ev-postcut-v3');
        expect(slugs, `${label}: deleted row leaked`).not.toContain('notes/deleted-pre');
        const v2 = rows.find(r => r.slug === 'notes/ev-cf-v2');
        const v1 = rows.find(r => r.slug === 'notes/ev-cf-v1');
        expect(v2, `${label}: pre-cutoff canon missing`).toBeDefined();
        expect(v1, `${label}: pre-cutoff superseded missing`).toBeDefined();
        // Zero post-cutoff supersession leak: v2 is current as of CUTOFF.
        expect(v2!.superseded, `${label}: v2 falsely superseded`).toBeUndefined();
        expect(v2!.superseded_by, `${label}: v2 leaked post-cutoff superseded_by`).toBeUndefined();
        expect(v2!.supersede_penalty, `${label}: v2 falsely penalized`).toBeUndefined();
        // Pre-cutoff supersession preserved: v2 supersedes v1.
        expect(v1!.superseded, `${label}: v1 pre-cutoff supersession lost`).toBe(true);
        expect(v1!.superseded_by, `${label}: v1 superseded_by mismatch`).toBe('notes/ev-cf-v2');
        expect(v1!.supersede_penalty).toBe(0.5);
        expect(slugs.indexOf('notes/ev-cf-v2')).toBeLessThan(slugs.indexOf('notes/ev-cf-v1'));
      };
      checkRows(localRows, 'local query');

      for (const surface of ['starter', 'full'] as const) {
        const res = await dispatchToolCall(engine, 'query', { query: TOKEN, until: CUTOFF, fields: 'full' }, mcpOpts(surface));
        const mcpRows = parseMcpRows(res);
        checkRows(mcpRows, `mcp ${surface} query`);
        // Private page must never leak to remote callers under --until.
        expect(mcpRows.map(r => r.slug)).not.toContain('notes/private-pre');
      }
    });

    test('supersedingPageSlugs, getBacklinkCounts, and getAdjacencyBoosts enforce beforeDate cutoff (including link origin)', async () => {
      const supersUnbounded = await engine.supersedingPageSlugs([ids.v1Id, ids.v2Id, ids.preOriginTargetId], {
        sourceId: 'default',
      });
      expect(supersUnbounded.get(ids.v1Id)).toBe('notes/ev-cf-v2');
      expect(supersUnbounded.get(ids.v2Id)).toBe('notes/ev-postcut-v3');
      expect(supersUnbounded.get(ids.preOriginTargetId)).toBe('notes/origin-winner-pre');

      const supers = await engine.supersedingPageSlugs([ids.v1Id, ids.v2Id, ids.preOriginTargetId], {
        sourceId: 'default',
        ...CUTOFF_BOUNDS,
      });
      expect(supers.get(ids.v1Id)).toBe('notes/ev-cf-v2');
      expect(supers.has(ids.v2Id)).toBe(false);
      // Link whose origin_page_id is post-cutoff must also be excluded.
      expect(supers.has(ids.preOriginTargetId)).toBe(false);

      const blUnbounded = await engine.getBacklinkCounts([ids.backlinkTargetId], { sourceId: 'default' });
      const blBounded = await engine.getBacklinkCounts([ids.backlinkTargetId], { sourceId: 'default', ...CUTOFF_BOUNDS });
      expect(blUnbounded.get(ids.backlinkTargetId)).toBe(3);
      expect(blBounded.get(ids.backlinkTargetId)).toBe(1);

      const adjUnbounded = await engine.getAdjacencyBoosts([ids.backlinkTargetId, ids.preLinkerId, ids.postLinkerId], { sourceId: 'default' });
      const adjBounded = await engine.getAdjacencyBoosts([ids.backlinkTargetId, ids.preLinkerId, ids.postLinkerId], { sourceId: 'default', ...CUTOFF_BOUNDS });
      expect(adjUnbounded.get(ids.backlinkTargetId)?.hits).toBe(2);
      expect(adjBounded.get(ids.backlinkTargetId)?.hits).toBe(1);
    });

    test('query --until blocks post-cutoff leaks across exact-lookup, alias hop, alias fan-out, relational recall, redirect collapse, and saved_facts', async () => {
      // Exact-lookup slug probe
      const slugRows = await queryOp.handler(searchCtx(engine, false), { query: 'notes/ev-postcut-v3', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(slugRows.map(r => r.slug)).not.toContain('notes/ev-postcut-v3');

      // Exact-lookup identifier probe
      const identRows = await queryOp.handler(searchCtx(engine, false), { query: IDENT_CODE, until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(identRows.map(r => r.slug)).not.toContain('notes/ev-postcut-v3');

      // Alias hop
      const aliasRows = await queryOp.handler(searchCtx(engine, false), { query: POSTCUT_ALIAS, until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(aliasRows.map(r => r.slug)).not.toContain('people/postcut-exec');
      expect(aliasRows.map(r => r.slug)).not.toContain('notes/ev-postcut-v3');

      // Alias fan-out
      const fanoutRows = await queryOp.handler(searchCtx(engine, false), { query: 'Acme Example warranty benchmark', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(fanoutRows.map(r => r.slug)).toContain('notes/fanout-pre');
      expect(fanoutRows.map(r => r.slug)).not.toContain('notes/fanout-post');

      // Relational recall (pre-cutoff reportee stays visible; post-cutoff reportee blocked)
      const relRows = await queryOp.handler(searchCtx(engine, false), { query: 'who reports to Alice Example?', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(relRows.map(r => r.slug)).toContain('people/bob-example');
      expect(relRows.map(r => r.slug)).not.toContain('people/carol-postcut');

      // Redirect collapse (neither injects post-cutoff target nor leaks redirect_to metadata)
      const redirRows = await queryOp.handler(searchCtx(engine, false), { query: 'redirectleaktoken', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(redirRows.map(r => r.slug)).toContain('notes/redirect-stub-pre');
      expect(redirRows.map(r => r.slug)).not.toContain('notes/ev-postcut-v3');
      expect(redirRows.find(r => r.slug === 'notes/redirect-stub-pre')?.redirect_to).toBeUndefined();

      // Saved facts metadata (entitySavedFacts + matchingSavedFacts)
      const factCtx = searchCtx(engine, false);
      await queryOp.handler(factCtx, { query: 'Acme Example cobaltquota limit', until: CUTOFF });
      const retrieval = (factCtx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact: string; corrected_by?: number }> };
      const texts = (retrieval.saved_facts ?? []).map(f => f.fact);
      expect(texts.some(t => t.includes('999 units in 2026'))).toBe(false);
      expect(texts.some(t => t.includes('Withdrawn cobaltquota'))).toBe(false);
      expect(texts.some(t => t.includes('100 units in 2025'))).toBe(true);
      for (const f of retrieval.saved_facts ?? []) {
        expect(f.corrected_by).toBeUndefined();
      }

      // Post-cutoff slot-end transition must NOT end/hide pre-cutoff active role fact
      const slotCtx = searchCtx(engine, false);
      await queryOp.handler(slotCtx, { query: 'Alice Example role', until: CUTOFF });
      const slotFacts = ((slotCtx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact: string }> }).saved_facts ?? [];
      expect(slotFacts.some(f => f.fact.includes('Director of Ops'))).toBe(true);
      expect(slotFacts.some(f => f.fact.includes('Chief Operating Officer'))).toBe(false);

      // Post-cutoff-only page type must NOT leak via search_filter_hint notice under --until
      // (positive control: without --until, the meeting hint fires).
      const controlNotices: Array<{ code: string; why?: string }> = [];
      await queryOp.handler({ ...searchCtx(engine, false), emitNotice: (n) => controlNotices.push(n) }, { query: `${TOKEN} meeting` });
      expect(controlNotices.some(n => n.code === 'search_filter_hint' && String(n.why ?? '').includes('"meeting"'))).toBe(true);
      const boundedNotices: Array<{ code: string; why?: string }> = [];
      await queryOp.handler({ ...searchCtx(engine, false), emitNotice: (n) => boundedNotices.push(n) }, { query: `${TOKEN} meeting`, until: CUTOFF });
      expect(boundedNotices.some(n => n.code === 'search_filter_hint' && String(n.why ?? '').includes('"meeting"'))).toBe(false);

      // Abstention on post-cutoff-only token
      const abstainRows = await queryOp.handler(searchCtx(engine, false), { query: 'uniqueabstentiontoken', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(abstainRows).toEqual([]);
    });

    test('search and query honor combined since+until window, recency anchored at cutoff, and reject unknown params', async () => {
      // Combined window [2025-10-01 .. 2026-01-01] keeps v2 (2025-11-01) and excludes both v1 (2025-06-01) and v3 (2026-03-01).
      const qWin = await queryOp.handler(searchCtx(engine, false), { query: TOKEN, since: '2025-10-01', until: CUTOFF, recency: 'on' }) as Array<Record<string, unknown>>;
      expect(qWin.map(r => r.slug)).toEqual(['notes/ev-cf-v2']);
      expect(qWin[0]!.superseded).toBeUndefined();
      expect(qWin[0]!.superseded_by).toBeUndefined();

      const sWinHybrid = await searchOp.handler(searchCtx(engine, false), { query: TOKEN, since: '2025-10-01', until: CUTOFF, recency: 'on' }) as Array<Record<string, unknown>>;
      expect(sWinHybrid.map(r => r.slug)).toEqual(['notes/ev-cf-v2']);

      const sWinKw = await searchOp.handler(searchCtx(engine, false), { query: TOKEN, match: 'keyword', since: '2025-10-01', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(sWinKw.map(r => r.slug)).toEqual(['notes/ev-cf-v2']);

      // MCP search rejects an unknown date-like parameter (never silently ignores it).
      for (const surface of ['starter', 'full'] as const) {
        const unknownParam = await dispatchToolCall(engine, 'search', { query: TOKEN, before: CUTOFF }, mcpOpts(surface));
        expect(unknownParam.isError).toBe(true);
      }
    });

    test('search --until honors cutoff identically across hybrid and match: "keyword" (local + MCP starter/full)', async () => {
      // Local hybrid search
      const localHybrid = await searchOp.handler(searchCtx(engine, false), { query: TOKEN, until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(localHybrid.map(r => r.slug)).not.toContain('notes/ev-postcut-v3');
      expect(localHybrid.map(r => r.slug)).not.toContain('notes/deleted-pre');
      const v2 = localHybrid.find(r => r.slug === 'notes/ev-cf-v2');
      const v1 = localHybrid.find(r => r.slug === 'notes/ev-cf-v1');
      expect(v2).toBeDefined();
      expect(v2!.superseded).toBeUndefined();
      expect(v2!.superseded_by).toBeUndefined();
      expect(v1?.superseded).toBe(true);
      expect(v1?.superseded_by).toBe('notes/ev-cf-v2');

      // MCP starter + full: hybrid AND match: "keyword"
      for (const surface of ['starter', 'full'] as const) {
        const hybridRes = await dispatchToolCall(engine, 'search', { query: TOKEN, until: CUTOFF, fields: 'full' }, mcpOpts(surface));
        const hybridRows = parseMcpRows(hybridRes);
        expect(hybridRows.map(r => r.slug)).not.toContain('notes/ev-postcut-v3');
        expect(hybridRows.map(r => r.slug)).not.toContain('notes/private-pre');
        const mcpV2 = hybridRows.find(r => r.slug === 'notes/ev-cf-v2');
        expect(mcpV2).toBeDefined();
        expect(mcpV2!.superseded).toBeUndefined();
        expect(mcpV2!.superseded_by).toBeUndefined();

        // Keyword mode: exact pagination + total excludes post-cutoff + cursor binds until.
        const kw1 = await dispatchToolCall(engine, 'search', { query: TOKEN, match: 'keyword', limit: 1, until: CUTOFF, fields: 'full' }, mcpOpts(surface));
        const kw1Rows = parseMcpRows(kw1);
        expect(kw1Rows).toHaveLength(1);
        expect(kw1Rows[0]!.slug).not.toBe('notes/ev-postcut-v3');
        const ret1 = (kw1._meta as { retrieval?: { total?: number; next?: Record<string, unknown> } } | undefined)?.retrieval;
        expect(ret1?.total).toBe(2); // v1 + v2 only (excludes post-cutoff v3, deleted-pre, and private-pre)
        expect(ret1?.next?.until).toBe(CUTOFF);

        // Follow cursor to page 2: still excludes post-cutoff.
        const kw2 = await dispatchToolCall(engine, 'search', ret1!.next!, mcpOpts(surface));
        const kw2Rows = parseMcpRows(kw2);
        expect(kw2Rows).toHaveLength(1);
        expect([...kw1Rows, ...kw2Rows].map(r => r.slug).sort()).toEqual(['notes/ev-cf-v1', 'notes/ev-cf-v2']);

        // Tampering with cursor (removing or changing until) must fail closed.
        const tampered = { ...ret1!.next! };
        delete tampered.until;
        const badRes = await dispatchToolCall(engine, 'search', tampered, mcpOpts(surface));
        expect(badRes.isError).toBe(true);
      }

      // Invalid until on search fails closed explicitly.
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, until: '2026-02-30' })).rejects.toThrow(/Invalid until/);
    });
  });
}

for (const kind of testBackends()) {
  describe(`CLI subprocess parity (${kind}): gbrain query --until and gbrain search --until`, () => {
    let homeDir: string;
    let closePg: (() => Promise<void>) | undefined;
    let pgUrl: string | undefined;

    beforeAll(async () => {
      homeDir = mkdtempSync(join(tmpdir(), `gb-until-cli-${kind}-`));
      mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        pgUrl = pg.databaseUrl;
        closePg = pg.close;
        await seedTemporalCorpus(pg.engine);
        writeFileSync(join(homeDir, '.gbrain', 'config.json'), JSON.stringify({
          engine: 'postgres',
          database_url: pg.databaseUrl,
          embedding_dimensions: 1536,
        }));
      } else {
        const dbPath = join(homeDir, 'brain.pglite');
        writeFileSync(join(homeDir, '.gbrain', 'config.json'), JSON.stringify({
          engine: 'pglite',
          database_path: dbPath,
          embedding_dimensions: 1536,
        }));
        const engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite', database_path: dbPath } as never);
        await engine.initSchema();
        await seedTemporalCorpus(engine);
        await engine.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      await closePg?.();
      if (homeDir) rmSync(homeDir, { recursive: true, force: true });
    }, 60_000);

    test('gbrain query --until, gbrain search --until, and gbrain search --match keyword --until all enforce cutoff with zero leakage', async () => {
      const cliEnv = pgUrl ? { DATABASE_URL: pgUrl } : undefined;
      const commands: Array<{ label: string; argv: string[]; checkSupersede: boolean }> = [
        { label: `${kind} cli query --until`, argv: ['query', TOKEN, '--until', CUTOFF, '--json'], checkSupersede: true },
        { label: `${kind} cli search --until`, argv: ['search', TOKEN, '--until', CUTOFF, '--json'], checkSupersede: true },
        { label: `${kind} cli search --match keyword --until`, argv: ['search', TOKEN, '--match', 'keyword', '--until', CUTOFF, '--json'], checkSupersede: false },
      ];
      for (const c of commands) {
        const res = await runCli(c.argv, { home: homeDir, env: cliEnv, timeoutMs: 60_000 });
        expect(res.exitCode, `${c.label} stderr: ${res.stderr}`).toBe(0);
        const rows = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
        const slugs = rows.map(r => String(r.slug));
        expect(slugs, `${c.label} leaked post-cutoff row`).not.toContain('notes/ev-postcut-v3');
        expect(slugs, `${c.label} leaked soft-deleted row`).not.toContain('notes/deleted-pre');
        expect(slugs, `${c.label} missing pre-cutoff canon`).toContain('notes/ev-cf-v2');
        if (c.checkSupersede) {
          const v2 = rows.find(r => r.slug === 'notes/ev-cf-v2')!;
          const v1 = rows.find(r => r.slug === 'notes/ev-cf-v1')!;
          expect(v2.superseded, `${c.label} v2 falsely superseded`).toBeUndefined();
          expect(v2.superseded_by, `${c.label} v2 leaked post-cutoff superseded_by`).toBeUndefined();
          expect(v1.superseded).toBe(true);
          expect(v1.superseded_by).toBe('notes/ev-cf-v2');
        }
      }

      // Combined --since + --until on CLI search & query.
      for (const cmd of ['query', 'search'] as const) {
        const winRes = await runCli([cmd, TOKEN, '--since', '2025-10-01', '--until', CUTOFF, '--json'], { home: homeDir, env: cliEnv, timeoutMs: 60_000 });
        expect(winRes.exitCode, `${kind} cli ${cmd} since+until stderr: ${winRes.stderr}`).toBe(0);
        const rows = JSON.parse(winRes.stdout) as Array<Record<string, unknown>>;
        expect(rows.map(r => r.slug)).toEqual(['notes/ev-cf-v2']);
      }

      // Invalid --until on CLI search must fail closed (non-zero exit).
      const bad = await runCli(['search', TOKEN, '--until', '2026-02-30', '--json'], { home: homeDir, env: cliEnv, timeoutMs: 60_000 });
      expect(bad.exitCode).not.toBe(0);
    }, 120_000);
  });
}
