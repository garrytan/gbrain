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
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { operations } from '../../src/core/operations.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { allowedOpNames, type McpSurface } from '../../src/mcp/surface.ts';
import { _resetSupersedeProbeForTests, hybridSearch, runPostFusionStages, stampContentFlags, stampUnverifiedExtractions } from '../../src/core/search/hybrid.ts';
import { entitySavedFacts } from '../../src/core/search/entity-facts.ts';
import { matchingSavedFacts } from '../../src/core/search/saved-facts-match.ts';
import { resolveQueryEntities, withAliasFanOut } from '../../src/core/search/alias-fanout.ts';
import { lookupAliasHop } from '../../src/core/search/alias-hop.ts';
import { reconcileTypeFilter } from '../../src/core/ops/search-type-filter.ts';
import { expandStructuralNeighbors } from '../../src/core/search/hybrid/rank.ts';
import { applyFeedbackStage } from '../../src/core/search/feedback-boost.ts';
import { _resetFeedbackSettingsCacheForTests } from '../../src/core/feedback/settings.ts';
import { collapseResults } from '../../src/core/search/collapse.ts';
import { structuralExactLookup } from '../../src/core/search/exact-lookup.ts';
import { capabilityMissing } from '../../src/core/engine-capability-errors.ts';
import { cutoffTimestampMs, filterRowsByDateBounds, isTimezoneLessIso, pageSatisfiesDateBoundsExact, resolveDateBoundary, resolveSearchDateBounds, toEpochMicros, withVectorCutoffGuard } from '../../src/core/search/date-bounds.ts';
import { collapseFactReads } from '../../src/core/facts/capture-dedup.ts';
import { expireSuperseded } from '../../src/core/facts/write-single.ts';
import { applyAliasMentionBoost } from '../../src/core/search/intent-weights.ts';
import { applyGeneratedDemotion } from '../../src/core/search/provenance-demotion.ts';
import { brainHasImageVectors, forgetImageVectorPresence } from '../../src/core/search/image-vector-presence.ts';
import { factEntitySlugs } from '../../src/core/mentions/siblings.ts';
import { filterHint, searchFilterHint } from '../../src/core/search/filter-hint.ts';
import { resolveSearchPagingWithDates } from '../../src/core/search/keyword-date-cursor.ts';
import { fetchTemporalDateRescue, parseQueryCalendarDate } from '../../src/core/search/temporal-date-boost.ts';
import { applySlotEnds } from '../../src/core/search/slot-ends.ts';
import { __resetProjectionReadinessCacheForTests } from '../../src/core/search/projection-readiness.ts';
import { writeGitHold, GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP } from '../../src/core/persistence/sync-holds.ts';
import { writeCoverage } from '../../src/core/notifier/store.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { rankOrFallbackByRarity } from '../../src/core/search/keyword-or-rarity.ts';
import { dateMicros } from '../../src/core/rust-engine/store-members/common.ts';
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
const rememberOp = operations.find(o => o.name === 'remember')!;
const forgetOp = operations.find(o => o.name === 'forget')!;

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
  await engine.executeRaw(`UPDATE links l SET created_at = '2025-11-01T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'notes/ev-cf-v2' AND l.link_type = 'supersedes'`);
  await engine.executeRaw(`UPDATE links l SET created_at = '2026-03-01T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'notes/ev-postcut-v3' AND l.link_type = 'supersedes'`);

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
  await engine.executeRaw(`UPDATE links l SET created_at = '2025-10-01T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'notes/backlink-pre'`);
  await engine.executeRaw(`UPDATE links l SET created_at = '2026-02-01T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'notes/backlink-post-1'`);
  await engine.executeRaw(`UPDATE links l SET created_at = '2026-03-15T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'notes/backlink-post-2'`);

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
  await engine.executeRaw(`UPDATE links l SET created_at = '2025-04-10T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'people/bob-example'`);
  await engine.executeRaw(`UPDATE links l SET created_at = '2026-03-20T00:00:00Z' FROM pages pf WHERE l.from_page_id = pf.id AND pf.slug = 'people/carol-postcut'`);

  // 8. Saved facts: pre-cutoff fact, post-cutoff fact, post-cutoff slot-end transition, and forgotten/expired pre-cutoff fact.
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, valid_from, created_at)
     VALUES
       ('default', 'companies/acme-example', 'Acme Example cobaltquota limit was 100 units in 2025.', 'fact', 'user_said', 'world', '2025-10-01T00:00:00Z'::timestamptz, '2025-10-01T00:00:00Z'::timestamptz),
       ('default', 'companies/acme-example', 'Actually Acme Example cobaltquota limit is now 999 units in 2026.', 'fact', 'user_said', 'world', '2026-03-01T00:00:00Z'::timestamptz, '2026-03-01T00:00:00Z'::timestamptz)`,
  );
  // Half-open [valid_from, valid_until) next-day midnight boundary: valid through CUTOFF (2026-01-01) and replaced at 2026-01-02T00:00:00Z.
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, valid_from, valid_until, created_at)
     VALUES
       ('default', 'companies/acme-example', 'Acme Example midnighttier quota was 42 units through 2026-01-01.', 'fact', 'user_said', 'world', '2025-05-01T00:00:00Z'::timestamptz, '2026-01-02T00:00:00Z'::timestamptz, '2025-05-01T00:00:00Z'::timestamptz),
       ('default', 'companies/acme-example', 'Acme Example midnighttier quota became 84 units on 2026-01-02.', 'fact', 'user_said', 'world', '2026-01-02T00:00:00Z'::timestamptz, NULL, '2026-01-02T00:00:00Z'::timestamptz)`,
  );
  // Slotted role stint: uses CONVERSATION_FACTS_SOURCE_PREFIX + CHANGE_CUE so unbounded applySlotEnds truly ends the 2025 stint.
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, dimension, value, value_hash, valid_from, created_at)
     VALUES
       ('default', 'people/alice-example', 'Alice Example role is Director of Ops.', 'fact', 'cli:extract-conversation-facts:chat-1', 'world', 'role', 'Director of Ops', md5('director of ops'), '2025-05-01T00:00:00Z'::timestamptz, '2025-05-01T00:00:00Z'::timestamptz),
       ('default', 'people/alice-example', 'Alice Example role was promoted to Chief Operating Officer.', 'fact', 'cli:extract-conversation-facts:chat-2', 'world', 'role', 'Chief Operating Officer', md5('chief operating officer'), '2026-02-15T00:00:00Z'::timestamptz, '2026-02-15T00:00:00Z'::timestamptz)`,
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

  // 10. Post-cutoff-only type for reconcileTypeFilter isolation.
  await seedPage(engine, 'runbooks/postcut-playbook', `Playbook created strictly after cutoff for reconciletypeprobe.`, {
    type: 'playbook',
    title: 'Postcut Playbook',
    frontmatter: { date: '2026-04-20', status: 'active' },
  });

  // 11. Duplicate meeting titles across cutoff for relational-recall exact-title disambiguation.
  await seedPage(engine, 'events/summit-2025', `Annual operations review held in 2025.`, {
    type: 'event',
    title: 'Shared Summit',
    frontmatter: { date: '2025-09-10', status: 'active' },
  });
  await seedPage(engine, 'events/summit-2026', `Annual operations review held in 2026.`, {
    type: 'event',
    title: 'Shared Summit',
    frontmatter: { date: '2026-04-10', status: 'active' },
  });
  await engine.addLink('people/bob-example', 'events/summit-2025', 'attended 2025', 'attended', 'manual');
  await engine.addLink('people/carol-postcut', 'events/summit-2026', 'attended 2026', 'attended', 'manual');

  // 12. Generated-page demotion with a link authored by a post-cutoff origin_page_id.
  await seedPage(engine, 'companies/zeta-corp', `Zeta Corp builds optical switches.`, {
    type: 'company',
    title: 'Zeta Corp',
    frontmatter: { date: '2025-06-01', status: 'active' },
  });
  await seedPage(engine, 'notes/zeta-primary-pre', `Zeta Corp zetalinktoken primary field report.`, {
    title: 'Zeta Primary Pre',
    frontmatter: { date: '2025-06-15', status: 'active' },
  });
  await seedPage(engine, 'notes/zeta-dream-pre', `Zeta Corp zetalinktoken automated synthesis.`, {
    title: 'Zeta Dream Pre',
    frontmatter: { date: '2025-06-20', status: 'active', dream_generated: true },
  });
  await engine.addLink('notes/zeta-primary-pre', 'companies/zeta-corp', 'primary cites zeta', 'references', 'manual');
  await engine.addLink('notes/zeta-dream-pre', 'companies/zeta-corp', 'post-cutoff dream link', 'references', 'manual', 'notes/origin-author-post');

  // 13. Sub-millisecond (microsecond) timestamp boundary page for exact-lookup / alias-hop / SQL parity.
  await seedPage(engine, 'notes/micro-boundary', `Microsecond boundary record microboundtoken.`, {
    title: 'Micro Boundary',
    frontmatter: { date: '2026-01-01', status: 'active', aliases: ['MicroBoundaryAlias'] },
  });
  await engine.executeRaw(
    `UPDATE pages SET effective_date = '2026-01-01T12:00:00.000500Z'::timestamptz WHERE source_id = 'default' AND slug = 'notes/micro-boundary'`,
  );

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
    let pgDatabaseUrl: string | undefined;
    let close: () => Promise<void>;
    let ids: Awaited<ReturnType<typeof seedTemporalCorpus>>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, databaseUrl: pgDatabaseUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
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

      // Half-open [valid_from, valid_until) next-day midnight boundary: fact valid through CUTOFF stays active.
      const midnightEntityCtx = searchCtx(engine, false);
      await queryOp.handler(midnightEntityCtx, { query: 'Acme Example midnighttier quota', until: CUTOFF });
      const midnightEntityFacts = ((midnightEntityCtx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact: string }> }).saved_facts ?? [];
      expect(midnightEntityFacts.some(f => f.fact.includes('42 units through 2026-01-01'))).toBe(true);
      expect(midnightEntityFacts.some(f => f.fact.includes('84 units on 2026-01-02'))).toBe(false);
      // Also verify matchingSavedFacts (non-entity query without entity name).
      const midnightMatchCtx = searchCtx(engine, false);
      await queryOp.handler(midnightMatchCtx, { query: 'midnighttier quota units', until: CUTOFF });
      const midnightMatchFacts = ((midnightMatchCtx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact: string }> }).saved_facts ?? [];
      expect(midnightMatchFacts.some(f => f.fact.includes('42 units through 2026-01-01'))).toBe(true);
      expect(midnightMatchFacts.some(f => f.fact.includes('84 units on 2026-01-02'))).toBe(false);

      // Post-cutoff slot-end transition: unbounded positive control drops 'Director of Ops' via applySlotEnds, while until=CUTOFF keeps it.
      const unboundedSlotCtx = searchCtx(engine, false);
      await searchOp.handler(unboundedSlotCtx, { query: 'Alice Example role' });
      const unboundedSlotFacts = ((unboundedSlotCtx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact: string }> }).saved_facts ?? [];
      expect(unboundedSlotFacts.some(f => f.fact.includes('Chief Operating Officer'))).toBe(true);
      expect(unboundedSlotFacts.some(f => f.fact.includes('Director of Ops'))).toBe(false);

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

        // Omitting until on a valid d1. cursor inherits the pinned until without leaking post-cutoff pages;
        // widening or changing until must still fail closed.
        const omittedUntil = { ...ret1!.next! };
        delete omittedUntil.until;
        const inheritedRes = await dispatchToolCall(engine, 'search', omittedUntil, mcpOpts(surface));
        expect(inheritedRes.isError).toBeFalsy();
        const inheritedRows = parseMcpRows(inheritedRes);
        expect(inheritedRows).toHaveLength(1);
        expect(inheritedRows[0]!.slug).not.toBe('notes/ev-postcut-v3');
        expect([...kw1Rows, ...inheritedRows].map(r => r.slug).sort()).toEqual(['notes/ev-cf-v1', 'notes/ev-cf-v2']);
        const widened = { ...ret1!.next!, until: '2026-06-01' };
        const widenedRes = await dispatchToolCall(engine, 'search', widened, mcpOpts(surface));
        expect(widenedRes.isError).toBe(true);
      }

      // Invalid, overflowing, out-of-range offset, and non-string since/until fail closed with structured invalid_params.
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, until: '2026-02-30' })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, until: '9999999999d' })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, until: '2026-01-01T12:00:00+23:59' })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, until: 20260101 })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(queryOp.handler(searchCtx(engine, false), { query: TOKEN, since: { bad: true } })).rejects.toMatchObject({ code: 'invalid_params' });
    });

    test('Round 1 hardening: type-filter reconciliation, explain_target, exact-slug redirect_to, relational title, provenance-demotion origin, readiness, recency, microsecond boundary, and relative cursor pinning', async () => {
      // 1. reconcileTypeFilter: post-cutoff-only type ('playbook') must be dropped under --until and excluded from available types.
      const typeCtx = searchCtx(engine, false);
      await queryOp.handler(typeCtx, { query: TOKEN, types: ['playbook'], until: CUTOFF });
      const typeNotice = String(((typeCtx.captured.retrieval ?? {}) as { type_filter_notice?: string }).type_filter_notice ?? '');
      expect(typeNotice).toContain('No pages have type playbook');
      expect(typeNotice).not.toContain('meeting');

      // 2. explain_target: post-cutoff slug returns target_not_found_or_not_visible (no existence leak).
      for (const op of [queryOp, searchOp]) {
        const expCtx = searchCtx(engine, false);
        await op.handler(expCtx, { query: TOKEN, until: CUTOFF, explain_target: 'notes/ev-postcut-v3' });
        const diag = ((expCtx.captured.retrieval ?? {}) as { explain_target?: { code?: string } }).explain_target;
        expect(diag?.code).toBe('target_not_found_or_not_visible');
      }

      // 3. Exact-slug lookup on redirect stub pointing to post-cutoff target must NOT stamp redirect_to.
      const exactStubRows = await queryOp.handler(searchCtx(engine, false), { query: 'notes/redirect-stub-pre', until: CUTOFF }) as Array<Record<string, unknown>>;
      const stubRow = exactStubRows.find(r => r.slug === 'notes/redirect-stub-pre');
      expect(stubRow).toBeDefined();
      expect(stubRow!.redirect_to).toBeUndefined();

      // 4. Relational recall fails closed under --until (no post-cutoff duplicate-title leak, origin_page_id leak, 2-hop intermediate leak, or relational_plan leak).
      const summitCtx = searchCtx(engine, false);
      const summitRows = await queryOp.handler(summitCtx, { query: 'Who attended Shared Summit?', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(summitRows.map(r => r.slug)).not.toContain('people/carol-postcut');
      expect(summitRows.map(r => r.slug)).not.toContain('events/summit-2026');
      expect(summitRows.some(r => Array.isArray(r.relational_path) && (r.relational_path as string[]).some(s => s.includes('2026') || s.includes('postcut')))).toBe(false);
      expect(((summitCtx.captured.retrieval ?? {}) as { relational_plan?: unknown }).relational_plan).toBeUndefined();

      // 5. Provenance demotion ignores links authored by post-cutoff origin_page_id under --until (positive control without --until demotes).
      const demoteControl = await queryOp.handler(searchCtx(engine, false), { query: 'Zeta Corp zetalinktoken' }) as Array<Record<string, unknown>>;
      expect(demoteControl.find(r => r.slug === 'notes/zeta-dream-pre')?.generated_demotion).toBe(0.5);
      const demoteBounded = await queryOp.handler(searchCtx(engine, false), { query: 'Zeta Corp zetalinktoken', until: CUTOFF }) as Array<Record<string, unknown>>;
      expect(demoteBounded.find(r => r.slug === 'notes/zeta-dream-pre')?.generated_demotion).toBeUndefined();

      // 6. Readiness & safe_index_pending ignore post-cutoff unsealed/pending pages under --until (with unbounded positive control).
      __resetProjectionReadinessCacheForTests();
      await engine.executeRaw(
        `UPDATE pages SET chunker_version = 0, text_projection_revision = NULL WHERE source_id = 'default' AND slug = 'notes/postcut-only'`,
      );
      try {
        const unboundedReadCtx = searchCtx(engine, true);
        await queryOp.handler(unboundedReadCtx, { query: TOKEN });
        const unboundedStages = (((unboundedReadCtx.captured.retrieval ?? {}) as { degraded?: Array<{ stage?: string }> }).degraded ?? []).map(d => d.stage);
        expect(unboundedStages).toContain('safe_index_pending');
        expect(unboundedStages).toContain('projection_pending');

        const readCtx = searchCtx(engine, true);
        await queryOp.handler(readCtx, { query: TOKEN, until: CUTOFF });
        const retMeta = (readCtx.captured.retrieval ?? {}) as { degraded?: Array<{ stage?: string }>; projection_readiness?: { status?: string } };
        const stages = (retMeta.degraded ?? []).map(d => d.stage);
        expect(stages).not.toContain('safe_index_pending');
        expect(stages).not.toContain('projection_pending');
        expect(retMeta.projection_readiness?.status).not.toBe('projection_pending');
      } finally {
        await engine.executeRaw(
          `UPDATE pages SET chunker_version = 999, text_projection_revision = knowledge_revision WHERE source_id = 'default' AND slug = 'notes/postcut-only'`,
        );
        __resetProjectionReadinessCacheForTests();
      }

      // 7. Multi-page recency_boost anchored at CUTOFF (not wall-clock Date.now()): v2 (61d before cutoff) gets a strong boost > v1 (214d before cutoff).
      const recRows = await queryOp.handler(searchCtx(engine, false), { query: TOKEN, until: CUTOFF, recency: 'on', explain: true }) as Array<Record<string, unknown>>;
      const recV2 = recRows.find(r => r.slug === 'notes/ev-cf-v2') as { score_details?: { boosts?: { recency?: { factor?: number } } } } | undefined;
      const recV1 = recRows.find(r => r.slug === 'notes/ev-cf-v1') as { score_details?: { boosts?: { recency?: { factor?: number } } } } | undefined;
      expect(recV2?.score_details?.boosts?.recency?.factor).toBeGreaterThan(1.05);
      expect(recV2!.score_details!.boosts!.recency!.factor!).toBeGreaterThan(recV1?.score_details?.boosts?.recency?.factor ?? 1);

      // 8. Inclusive ISO timestamp + sub-millisecond (microsecond) boundary parity across SQL arms, exact-lookup, and alias-hop.
      const beforeMicroSlug = await queryOp.handler(searchCtx(engine, false), { query: 'notes/micro-boundary', until: '2026-01-01T12:00:00.000000Z' }) as Array<Record<string, unknown>>;
      expect(beforeMicroSlug.map(r => r.slug)).not.toContain('notes/micro-boundary');
      const beforeMicroAlias = await queryOp.handler(searchCtx(engine, false), { query: 'MicroBoundaryAlias', until: '2026-01-01T12:00:00.000000Z' }) as Array<Record<string, unknown>>;
      expect(beforeMicroAlias.map(r => r.slug)).not.toContain('notes/micro-boundary');
      const atMicroSlug = await queryOp.handler(searchCtx(engine, false), { query: 'notes/micro-boundary', until: '2026-01-01T12:00:00.000500Z' }) as Array<Record<string, unknown>>;
      expect(atMicroSlug.map(r => r.slug)).toContain('notes/micro-boundary');
      const atMicroText = await queryOp.handler(searchCtx(engine, false), { query: 'microboundtoken', until: '2026-01-01T12:00:00.000500Z' }) as Array<Record<string, unknown>>;
      expect(atMicroText.map(r => r.slug)).toContain('notes/micro-boundary');

      // 9. Relative-date keyword paging pins resolved ISO timestamp in next & cursor (prevents Date.now() cursor drift).
      const relPage1 = await dispatchToolCall(engine, 'search', { query: TOKEN, match: 'keyword', limit: 1, since: '5000d', until: '1d', fields: 'full' }, mcpOpts('full'));
      const relRows1 = parseMcpRows(relPage1);
      expect(relRows1).toHaveLength(1);
      const relNext = ((relPage1._meta as { retrieval?: { next?: Record<string, unknown> } } | undefined)?.retrieval)?.next;
      expect(relNext).toBeDefined();
      expect(String(relNext!.since)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(String(relNext!.until)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const relPage2 = await dispatchToolCall(engine, 'search', relNext!, mcpOpts('full'));
      expect(parseMcpRows(relPage2)).toHaveLength(1);
      // Repeating the unchanged relative duration ('1d') reuses the pinned ISO bound without drift;
      // changing the relative duration ('2d') must fail closed with cursor mismatch.
      const repeatedRel = { ...relNext!, until: '1d' };
      const repeatedRes = await dispatchToolCall(engine, 'search', repeatedRel, mcpOpts('full'));
      expect(repeatedRes.isError).toBeFalsy();
      expect(parseMcpRows(repeatedRes)).toHaveLength(1);
      const changedRel = { ...relNext!, until: '2d' };
      expect((await dispatchToolCall(engine, 'search', changedRel, mcpOpts('full'))).isError).toBe(true);
    });

    async function seedDated(p: { slug: string; title: string; type?: string; body: string; effectiveDate: string; sourceId?: string; frontmatter?: Record<string, unknown> }): Promise<number> {
      const sourceId = p.sourceId ?? 'default';
      await seedPage(engine, p.slug, p.body, {
        title: p.title,
        type: p.type ?? 'note',
        sourceId,
        frontmatter: { ...(p.frontmatter ?? {}), date: p.effectiveDate.slice(0, 10) },
      });
      await engine.executeRaw(
        `UPDATE pages SET effective_date = $1::timestamptz, updated_at = $1::timestamptz, created_at = $1::timestamptz WHERE source_id = $2 AND slug = $3`,
        [p.effectiveDate, sourceId, p.slug],
      );
      const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = $2`, [sourceId, p.slug]);
      return Number(row!.id);
    }

    test('Pass 2 #1: temporal date rescue honors 2-digit tz offsets (+00 / -05) on query and search', async () => {
      await seedDated({
        slug: 'notes/roadmap-2025',
        title: 'Nebulaalpha Roadmap 2025',
        body: 'March 2026 nebulaalpha roadmap planning notes drafted in late 2025.',
        effectiveDate: '2025-11-01T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/roadmap-march-2026',
        title: 'March 2026 Nebulaalpha Roadmap',
        body: 'March 2026 nebulaalpha roadmap post-cutoff launch memo.',
        effectiveDate: '2026-03-15T00:00:00Z',
      });
      const qRows = await queryOp.handler(searchCtx(engine, false), { query: 'March 2026 nebulaalpha roadmap', until: '2026-01-01T12:00:00+00' }) as Array<Record<string, unknown>>;
      const sRows = await searchOp.handler(searchCtx(engine, false), { query: 'March 2026 nebulaalpha roadmap', until: '2026-01-01T12:00:00-05' }) as Array<Record<string, unknown>>;
      const mcpRes = await dispatchToolCall(engine, 'search', { query: 'March 2026 nebulaalpha roadmap', until: '2026-01-01T12:00:00+00', fields: 'full' }, mcpOpts('full'));
      expect(qRows.map(r => r.slug)).toContain('notes/roadmap-2025');
      expect(qRows.map(r => r.slug)).not.toContain('notes/roadmap-march-2026');
      expect(sRows.map(r => r.slug)).toContain('notes/roadmap-2025');
      expect(sRows.map(r => r.slug)).not.toContain('notes/roadmap-march-2026');
      const mcpSlugs = parseMcpRows(mcpRes).map(r => r.slug);
      expect(mcpSlugs).toContain('notes/roadmap-2025');
      expect(mcpSlugs).not.toContain('notes/roadmap-march-2026');
    });

    test('Pass 2 #2: timezone-less ISO cutoff parity on non-UTC DB session (exact-lookup + slot-ends)', async () => {
      await seedDated({
        slug: 'notes/tz-split-page',
        title: 'TZ Split Page',
        body: 'tzsplittoken page dated 2026-01-01T08:00:00Z.',
        effectiveDate: '2026-01-01T08:00:00Z',
      });
      await seedDated({
        slug: 'people/tz-alice',
        title: 'Tz Alice',
        type: 'person',
        body: 'Tz Alice engineering profile.',
        effectiveDate: '2025-05-01T00:00:00Z',
      });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, dimension, value, value_hash, dim_status)
         VALUES
           ('default', 'people/tz-alice', 'Tz Alice role is Director', 'fact', 'world', '2025-05-01T00:00:00Z', '2025-05-01T00:00:00Z', 'cli:extract-conversation-facts:tz1', 'role', 'Director', 'tz-h1', 'active'),
           ('default', 'people/tz-alice', 'Tz Alice promoted to VP', 'fact', 'world', '2026-01-01T08:00:00Z', '2026-01-01T08:00:00Z', 'cli:extract-conversation-facts:tz2', 'role', 'VP', 'tz-h2', 'active')`,
      );
      let tzEngine: BrainEngine = engine;
      let closeTz: (() => Promise<void>) | undefined;
      if (kind === 'postgres') {
        const pgTz = new PostgresEngine();
        await pgTz.connect({ database_url: pgDatabaseUrl!, poolSize: 1 });
        tzEngine = pgTz;
        closeTz = () => pgTz.disconnect();
      }
      await tzEngine.executeRaw(`SET TIME ZONE 'Asia/Tokyo'`);
      try {
        // Under Asia/Tokyo (UTC+9), '2026-01-01T12:00:00' is 2026-01-01T03:00:00Z, so 08:00:00Z is post-cutoff.
        const slugRows = await queryOp.handler(searchCtx(tzEngine, false), { query: 'notes/tz-split-page', until: '2026-01-01T12:00:00' }) as Array<Record<string, unknown>>;
        expect(slugRows.map(r => r.slug)).not.toContain('notes/tz-split-page');

        const factCtx = searchCtx(tzEngine, false);
        await queryOp.handler(factCtx, { query: 'Tz Alice role', until: '2026-01-01T12:00:00' });
        const facts = (((factCtx.captured.retrieval as { saved_facts?: Array<{ fact: string }> } | undefined)?.saved_facts ?? [])).map(f => f.fact);
        expect(facts.some(f => f.includes('Director'))).toBe(true);
        expect(facts.some(f => f.includes('VP'))).toBe(false);
      } finally {
        await tzEngine.executeRaw(`SET TIME ZONE 'UTC'`);
        await closeTz?.();
      }
    });

    test('Pass 2 #3: applySlotEnds sub-millisecond cutoff parity in SQL', async () => {
      await seedDated({
        slug: 'people/bob-micro',
        title: 'Bob Micro',
        type: 'person',
        body: 'Bob Micro profile.',
        effectiveDate: '2025-05-01T00:00:00Z',
      });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, dimension, value, value_hash, dim_status)
         VALUES
           ('default', 'people/bob-micro', 'Bob Micro role is Analyst', 'fact', 'world', '2025-05-01T00:00:00Z', '2025-05-01T00:00:00Z', 'cli:extract-conversation-facts:m1', 'role', 'Analyst', 'm-h1', 'active'),
           ('default', 'people/bob-micro', 'Bob Micro promoted to Lead', 'fact', 'world', '2026-01-01T12:00:00.000500Z', '2026-01-01T12:00:00.000500Z', 'cli:extract-conversation-facts:m2', 'role', 'Lead', 'm-h2', 'active')`,
      );
      const ctx = searchCtx(engine, false);
      await queryOp.handler(ctx, { query: 'Bob Micro role', until: '2026-01-01T12:00:00.000000Z' });
      const facts = (((ctx.captured.retrieval as { saved_facts?: Array<{ fact: string }> } | undefined)?.saved_facts ?? [])).map(f => f.fact);
      expect(facts.some(f => f.includes('Analyst'))).toBe(true);
      expect(facts.some(f => f.includes('Lead'))).toBe(false);
    });

    test('Pass 2 #4: two-pass structural expansion (nearSymbol and walkDepth) honors --until', async () => {
      const preId = await seedDated({
        slug: 'code/pre-mod',
        title: 'Pre Mod',
        type: 'code',
        body: 'preAnchorModToken function calling postHelper.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      const postId = await seedDated({
        slug: 'code/post-mod',
        title: 'Post Mod',
        type: 'code',
        body: 'postHelper future code module.',
        effectiveDate: '2026-04-01T00:00:00Z',
      });
      const vec = new Float32Array(1536);
      vec[0] = 1;
      const vecLit = '[' + Array.from(vec).join(',') + ']';
      await engine.executeRaw(`UPDATE content_chunks SET embedding = $1::vector, symbol_name_qualified = 'pre-mod.preAnchor' WHERE page_id = $2`, [vecLit, preId]);
      await engine.executeRaw(`UPDATE content_chunks SET symbol_name_qualified = 'post-mod.postHelper' WHERE page_id = $1`, [postId]);
      const [preChunk] = await engine.executeRaw<{ id: number }>(`SELECT id FROM content_chunks WHERE page_id = $1 LIMIT 1`, [preId]);
      const [postChunk] = await engine.executeRaw<{ id: number }>(`SELECT id FROM content_chunks WHERE page_id = $1 LIMIT 1`, [postId]);
      await engine.executeRaw(
        `INSERT INTO code_edges_chunk (source_id, from_chunk_id, from_symbol_qualified, to_chunk_id, edge_type, to_symbol_qualified)
         VALUES ('default', $1, 'pre-mod.preAnchor', $2, 'calls', 'post-mod.postHelper')`,
        [preChunk!.id, postChunk!.id],
      );
      // Positive control without until returns code/post-mod
      const rCtrl = await hybridSearch(engine, 'preAnchorModToken', { queryEmbedFn: async () => vec, walkDepth: 1, useCache: false });
      expect(rCtrl.map(r => r.slug)).toContain('code/post-mod');
      // Bounded with until excludes code/post-mod on both nearSymbol and walkDepth
      const rNear = await hybridSearch(engine, 'preAnchorModToken', { queryEmbedFn: async () => vec, nearSymbol: 'post-mod.postHelper', until: CUTOFF, useCache: false });
      const rWalk = await hybridSearch(engine, 'preAnchorModToken', { queryEmbedFn: async () => vec, walkDepth: 1, until: CUTOFF, useCache: false });
      expect(rNear.map(r => r.slug)).not.toContain('code/post-mod');
      expect(rWalk.map(r => r.slug)).not.toContain('code/post-mod');
    });

    test('Pass 2 #5: readSalienceScores excludes post-cutoff takes and emotional_weight under --until', async () => {
      const aId = await seedDated({
        slug: 'people/alice-sal',
        title: 'Alice Sal',
        type: 'person',
        body: 'salienceparitytoken shared note for Alice Sal.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      await seedDated({
        slug: 'people/bob-sal',
        title: 'Bob Sal',
        type: 'person',
        body: 'salienceparitytoken shared note for Bob Sal.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      await engine.executeRaw(`UPDATE pages SET emotional_weight = 2.0 WHERE id = $1`, [aId]);
      for (let i = 1; i <= 5; i++) {
        await engine.executeRaw(
          `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, created_at, active)
           VALUES ($1, $2, $3, 'opinion', 'self', 1.0, '2026-06-01', '2026-06-01T00:00:00Z', TRUE)`,
          [aId, i, `Post-cutoff take ${i} on Alice Sal`],
        );
      }
      const scores = await engine.getSalienceScores(
        [{ slug: 'people/alice-sal', source_id: 'default' }, { slug: 'people/bob-sal', source_id: 'default' }],
        CUTOFF_BOUNDS,
      );
      expect(scores.get('default::people/alice-sal') ?? 0).toBe(0);
      expect(scores.get('default::people/bob-sal') ?? 0).toBe(0);
    });

    test('Pass 2 #7: pre-cutoff fact superseded after --until remains visible in entitySavedFacts and matchingSavedFacts', async () => {
      await seedDated({ slug: 'companies/zeta-fact', title: 'Zeta Fact', type: 'company', body: 'Zeta Fact profile.', effectiveDate: '2025-06-01T00:00:00Z' });
      const [oldRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, valid_until, expired_at, created_at, source)
         VALUES ('default', 'companies/zeta-fact', 'Zeta Fact headquarters is located in Seattle', 'fact', 'world', '2025-06-01T00:00:00Z', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', '2025-06-01T00:00:00Z', 'remember')
         RETURNING id`,
      );
      const [newRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source)
         VALUES ('default', 'companies/zeta-fact', 'Zeta Fact headquarters moved to Austin', 'fact', 'world', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 'remember')
         RETURNING id`,
      );
      await engine.executeRaw(`UPDATE facts SET superseded_by = $1 WHERE id = $2`, [newRow!.id, oldRow!.id]);

      const entity = { pages: [{ slug: 'companies/zeta-fact', source_id: 'default' }], tokens: [0, 1] as [number, number] };
      const ef = await entitySavedFacts(engine, entity, { remote: false, excludePrivate: false, ...CUTOFF_BOUNDS });
      expect(ef.some(f => f.fact.includes('Seattle'))).toBe(true);
      expect(ef.some(f => f.fact.includes('Austin'))).toBe(false);

      const mf = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Zeta Fact headquarters Seattle');
      expect(mf.facts.some(f => f.fact.includes('Seattle'))).toBe(true);
      expect(mf.facts.some(f => f.fact.includes('Austin'))).toBe(false);
    });

    test('Pass 2 #8: post-cutoff identity siblings and basename collisions do not corrupt pre-cutoff alias fanout or entitySavedFacts', async () => {
      await seedDated({ slug: 'companies/nova-acct', title: 'Account: NovaCorp', type: 'company', body: 'NovaCorp account page.', effectiveDate: '2025-05-01T00:00:00Z' });
      await seedDated({ slug: 'companies/nova-crm', title: 'CRM: NovaCorp', type: 'company', body: 'NovaCorp CRM page.', effectiveDate: '2025-05-01T00:00:00Z' });
      // Two post-cutoff siblings push total past SIBLING_GROUP_CAP=3 if cutoff is ignored.
      await seedDated({ slug: 'companies/nova-deal', title: 'Deal: NovaCorp', type: 'company', body: 'Post-cutoff deal.', effectiveDate: '2026-06-01T00:00:00Z' });
      await seedDated({ slug: 'companies/nova-ops', title: 'Ops: NovaCorp', type: 'company', body: 'Post-cutoff ops.', effectiveDate: '2026-06-01T00:00:00Z' });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source)
         VALUES ('default', 'companies/nova-crm', 'NovaCorp account rep is Dana', 'fact', 'world', '2025-06-01T00:00:00Z', '2025-06-01T00:00:00Z', 'remember')`,
      );
      const ents = await resolveQueryEntities(engine, 'NovaCorp status', { sourceId: 'default', excludePrivate: false, ...CUTOFF_BOUNDS });
      expect(ents.length).toBeGreaterThan(0);
      expect(ents[0]!.pages.map(p => p.slug).sort()).toEqual(['companies/nova-acct', 'companies/nova-crm']);
      const novaFacts = await entitySavedFacts(engine, ents[0]!, { remote: false, excludePrivate: false, ...CUTOFF_BOUNDS });
      expect(novaFacts.some(f => f.fact.includes('Dana'))).toBe(true);

      // Bare-basename collision: post-cutoff orgs/acme-hq must not break pre-cutoff companies/acme-hq bare fact lookup.
      await seedDated({ slug: 'companies/acme-hq', title: 'Acme HQ', type: 'company', body: 'Acme HQ pre-cutoff.', effectiveDate: '2025-05-01T00:00:00Z' });
      await seedDated({ slug: 'orgs/acme-hq', title: 'Acme HQ Org', type: 'company', body: 'Post-cutoff org basename collision.', effectiveDate: '2026-06-01T00:00:00Z' });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source)
         VALUES ('default', 'acme-hq', 'Acme HQ bare-basename pre-cutoff fact', 'fact', 'world', '2025-06-01T00:00:00Z', '2025-06-01T00:00:00Z', 'remember')`,
      );
      const hqFacts = await entitySavedFacts(engine, { pages: [{ slug: 'companies/acme-hq', source_id: 'default' }], tokens: [0, 1] }, { remote: false, excludePrivate: false, ...CUTOFF_BOUNDS });
      expect(hqFacts.some(f => f.fact.includes('bare-basename pre-cutoff fact'))).toBe(true);
    });

    test('Pass 2 #11 + Info #2: bare-word redirect collapse honors --until and hides private post-cutoff redirect_to', async () => {
      await seedDated({
        slug: 'companies/orbitco',
        title: 'OrbitCo',
        type: 'company',
        body: 'OrbitCo canonical pre-cutoff company page.',
        effectiveDate: '2025-05-01T00:00:00Z',
      });
      await seedDated({
        slug: 'projects/orbitco',
        title: 'OrbitCo Postcut Project',
        type: 'project',
        body: 'Post-cutoff basename collision project.',
        effectiveDate: '2026-06-01T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/stub-xylophone',
        title: 'Stub Xylophone',
        body: 'xylophonestubtoken redirect stub.',
        frontmatter: { redirect_to: 'orbitco' },
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      const rows = await hybridSearch(engine, 'xylophonestubtoken', { until: CUTOFF, useCache: false });
      expect(rows.map(r => r.slug)).toContain('companies/orbitco');
      expect(rows.find(r => r.slug === 'notes/stub-xylophone')).toBeUndefined();

      // Informational #2: remote MCP query --until must not expose redirect_to pointing at a private post-cutoff page.
      await seedDated({
        slug: 'notes/private-postcut-target',
        title: 'Private Postcut Target',
        body: 'Private postcut canonical body.',
        frontmatter: { visibility: 'private' },
        effectiveDate: '2026-06-01T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/redirect-to-priv-post',
        title: 'Redirect To Priv Post',
        body: 'privredirectcanary redirect stub pointing to private postcut.',
        frontmatter: { status: 'superseded', superseded_by: 'notes/private-postcut-target' },
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      const privRes = await dispatchToolCall(engine, 'query', { query: 'privredirectcanary', until: CUTOFF, fields: 'full' }, mcpOpts('full'));
      const privRows = parseMcpRows(privRes);
      const privStub = privRows.find(r => r.slug === 'notes/redirect-to-priv-post');
      expect(privStub).toBeDefined();
      expect(privStub!.redirect_to).toBeUndefined();
    });

    test('Pass 2 #12: unscoped multi-source exact-slug lookup does not let a post-cutoff page shadow a pre-cutoff page in another source', async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('src-shadow-a', 'src-shadow-a'), ('src-shadow-b', 'src-shadow-b') ON CONFLICT (id) DO NOTHING`);
      await seedDated({ slug: 'people/shadow-person', sourceId: 'src-shadow-a', title: 'Shadow Person A', type: 'person', body: 'Post-cutoff shadow in src-a.', effectiveDate: '2026-06-01T00:00:00Z' });
      await seedDated({ slug: 'people/shadow-person', sourceId: 'src-shadow-b', title: 'Shadow Person B', type: 'person', body: 'Pre-cutoff shadow in src-b.', effectiveDate: '2025-06-01T00:00:00Z' });
      const hits = await structuralExactLookup(engine, 'people/shadow-person', { ...CUTOFF_BOUNDS });
      expect(hits.map(h => ({ source: h.source_id, slug: h.slug }))).toContainEqual({ source: 'src-shadow-b', slug: 'people/shadow-person' });
      expect(hits.some(h => h.source_id === 'src-shadow-a')).toBe(false);
    });

    test('B3: takeEffectiveTimestampSql handles malformed slash/char and year-0000 since_date without SQLSTATE 22007/22008 crashes', async () => {
      const aId = await seedDated({
        slug: 'notes/sal-b3-a',
        title: 'Salience B3 Alpha',
        body: 'b3saliencecanary shared baseline sentence for alpha.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/sal-b3-b',
        title: 'Salience B3 Beta',
        body: 'b3saliencecanary shared baseline sentence for beta.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      const vec = new Float32Array(1536);
      vec[0] = 1;
      const vecLit = '[' + Array.from(vec).join(',') + ']';
      const malformedDates = [
        '2026-01-01T12:00:00/1',
        '2026-01-01T12:00:00x9',
        '0000-01-01',
        '0000-02-29',
        '0000-05',
        '0000-01-01T00:00:00Z',
      ];
      for (let i = 0; i < malformedDates.length; i++) {
        await engine.executeRaw(
          `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, created_at, active, embedding)
           VALUES ($1, $2, $3, 'opinion', 'self', 1.0, $4, '2025-06-01T00:00:00Z', TRUE, $5::vector)`,
          [aId, i + 1, `b3takecanary pre-cutoff malformed date take ${i + 1}`, malformedDates[i], vecLit],
        );
      }
      // Post-cutoff valid take must be excluded under CUTOFF_BOUNDS.
      await engine.executeRaw(
        `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, created_at, active, embedding)
         VALUES ($1, 99, 'b3takecanary post-cutoff take excluded', 'opinion', 'self', 1.0, '2026-06-01', '2026-06-01T00:00:00Z', TRUE, $2::vector)`,
        [aId, vecLit],
      );

      // getSalienceScores must not crash with 22007/22008 and must count the 6 pre-cutoff takes (not 0 and not 7).
      const scores = await engine.getSalienceScores(
        [{ slug: 'notes/sal-b3-a', source_id: 'default' }, { slug: 'notes/sal-b3-b', source_id: 'default' }],
        CUTOFF_BOUNDS,
      );
      expect(scores.get('default::notes/sal-b3-a')).toBeCloseTo(Math.log(1 + malformedDates.length), 5);
      expect(scores.get('default::notes/sal-b3-b') ?? 0).toBe(0);

      // searchTakes and searchTakesVector must not crash with 22007/22008 and must isolate post-cutoff takes.
      const kwTakes = await engine.searchTakes('b3takecanary', { ...CUTOFF_BOUNDS, eligibility: {}, limit: 20 });
      expect(kwTakes.length).toBe(malformedDates.length);
      expect(kwTakes.some(t => t.claim.includes('post-cutoff'))).toBe(false);

      const vecTakes = await engine.searchTakesVector(vec, { ...CUTOFF_BOUNDS, eligibility: {}, limit: 20 });
      expect(vecTakes.length).toBe(malformedDates.length);
      expect(vecTakes.some(t => t.claim.includes('post-cutoff'))).toBe(false);

      // End-to-end hybridSearch with salience strong ranks sal-b3-a #1 (salience not stripped by SQLSTATE error).
      const ranked = await hybridSearch(engine, 'b3saliencecanary', { until: CUTOFF, salience: 'strong', recency: 'off', useCache: false });
      expect(ranked.map(r => r.slug).slice(0, 2)).toEqual(['notes/sal-b3-a', 'notes/sal-b3-b']);
    });

    test('B4 + 9999-12-31: empty until/since and max-year until: 9999-12-31 execute cleanly without overflow', async () => {
      const ctxEmpty = searchCtx(engine, false);
      const emptyRows = await queryOp.handler(ctxEmpty, { query: TOKEN, until: '   ' }) as Array<Record<string, unknown>>;
      expect(emptyRows.map(r => r.slug)).toContain('notes/ev-postcut-v3');

      const ctxMax = searchCtx(engine, false);
      const maxRows = await queryOp.handler(ctxMax, { query: TOKEN, until: '9999-12-31' }) as Array<Record<string, unknown>>;
      expect(maxRows.map(r => r.slug)).toContain('notes/ev-postcut-v3');
    });

    test('B5: applyFeedbackStage skips mutable unversioned retrieval_weights under --until', async () => {
      const aId = await seedDated({
        slug: 'notes/fb-page-a',
        title: 'Feedback Canary Alpha',
        body: 'fbweightcanary primary alpha record.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      const bId = await seedDated({
        slug: 'notes/fb-page-b',
        title: 'Feedback Canary Beta',
        body: 'fbweightcanary secondary beta record.',
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      await engine.executeRaw(`UPDATE pages SET content_hash = 'hash-fb-a' WHERE id = $1`, [aId]);
      await engine.executeRaw(`UPDATE pages SET content_hash = 'hash-fb-b' WHERE id = $1`, [bId]);
      await engine.executeRaw(
        `INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight, content_hash, updates, updated_at)
         VALUES
           ('default', 'page', 'notes/fb-page-a', 0.01, 'hash-fb-a', 10, '2026-06-01T00:00:00Z'),
           ('default', 'page', 'notes/fb-page-b', 0.99, 'hash-fb-b', 10, '2026-06-01T00:00:00Z')
         ON CONFLICT (source_id, element_kind, element_key) DO UPDATE SET weight = EXCLUDED.weight, content_hash = EXCLUDED.content_hash, updated_at = EXCLUDED.updated_at`,
      );
      await engine.setConfig('feedback.enabled', 'true');
      await engine.setConfig('feedback.influence', '0.5');
      _resetFeedbackSettingsCacheForTests();
      try {
        // Direct applyFeedbackStage positive control flips order when beforeDate is absent.
        const pair = [
          { page_id: aId, slug: 'notes/fb-page-a', title: 'A', type: 'note', source_id: 'default', chunk_text: 'x', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1.0, stale: false },
          { page_id: bId, slug: 'notes/fb-page-b', title: 'B', type: 'note', source_id: 'default', chunk_text: 'y', chunk_source: 'compiled_truth', chunk_id: 2, chunk_index: 0, score: 0.85, stale: false },
        ] as import('../../src/core/types.ts').SearchResult[];
        const unbDirect = await applyFeedbackStage(engine, pair.map(r => ({ ...r })), { reranked: false });
        expect(unbDirect.map(r => r.slug)).toEqual(['notes/fb-page-b', 'notes/fb-page-a']);
        expect(unbDirect[0]!.feedback_boost).toBeGreaterThan(1);

        // Direct applyFeedbackStage with beforeDate skips mutable retrieval_weights and preserves original order.
        const bndDirect = await applyFeedbackStage(engine, pair.map(r => ({ ...r })), { reranked: false, ...CUTOFF_BOUNDS } as Parameters<typeof applyFeedbackStage>[2]);
        expect(bndDirect.map(r => r.slug)).toEqual(['notes/fb-page-a', 'notes/fb-page-b']);
        expect(bndDirect[0]!.feedback_boost).toBeUndefined();

        // End-to-end hybridSearch keyless path: positive control flips, --until preserves pre-cutoff order.
        const unbHybrid = await hybridSearch(engine, 'fbweightcanary', { recency: 'off', salience: 'off', useCache: false });
        expect(unbHybrid.map(r => r.slug).slice(0, 2)).toEqual(['notes/fb-page-b', 'notes/fb-page-a']);
        const bndHybrid = await hybridSearch(engine, 'fbweightcanary', { until: CUTOFF, recency: 'off', salience: 'off', useCache: false });
        expect(bndHybrid.map(r => r.slug).slice(0, 2)).toEqual(['notes/fb-page-a', 'notes/fb-page-b']);
        expect(bndHybrid[0]!.feedback_boost).toBeUndefined();

        // End-to-end hybridSearch vector path (rank.ts applyFeedbackStage caller): --until preserves pre-cutoff order.
        const vec = new Float32Array(1536);
        vec[1] = 1;
        const vecLit = '[' + Array.from(vec).join(',') + ']';
        await engine.executeRaw(`UPDATE content_chunks SET embedding = $1::vector WHERE page_id IN ($2, $3)`, [vecLit, aId, bId]);
        const unbVec = await hybridSearch(engine, 'fbweightcanary', { queryEmbedFn: async () => vec, recency: 'off', salience: 'off', useCache: false });
        expect(unbVec.map(r => r.slug).slice(0, 2)).toEqual(['notes/fb-page-b', 'notes/fb-page-a']);
        const bndVec = await hybridSearch(engine, 'fbweightcanary', { queryEmbedFn: async () => vec, until: CUTOFF, recency: 'off', salience: 'off', useCache: false });
        expect(bndVec.map(r => r.slug).slice(0, 2)).toEqual(['notes/fb-page-a', 'notes/fb-page-b']);
        expect(bndVec[0]!.feedback_boost).toBeUndefined();
      } finally {
        await engine.setConfig('feedback.enabled', 'false');
        _resetFeedbackSettingsCacheForTests();
      }
    });

    test('collapseResults with skipRedirectReads hides post-cutoff redirect_to under --until', async () => {
      const stubId = await seedDated({
        slug: 'notes/skip-read-stub',
        title: 'Skip Read Stub',
        body: 'skipreadstubcanary stub pointing to post-cutoff target.',
        frontmatter: { redirect_to: 'notes/skip-read-future' },
        effectiveDate: '2025-06-01T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/skip-read-future',
        title: 'Skip Read Future',
        body: 'Post-cutoff target.',
        effectiveDate: '2026-06-01T00:00:00Z',
      });
      const collapsed = await collapseResults(engine, [{
        page_id: stubId, slug: 'notes/skip-read-stub', title: 'Skip Read Stub', type: 'note', source_id: 'default',
        chunk_text: 'skipreadstubcanary', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false,
      } as import('../../src/core/types.ts').SearchResult], { ...CUTOFF_BOUNDS, skipRedirectReads: true });
      expect(collapsed[0]!.redirect_to).toBeUndefined();
    });

    test('Pass 1 red-team #1: withdrawn (forget) and deleted/purged-page facts are never resurrected via --until (local & remote MCP)', async () => {
      const localCtx = searchCtx(engine, false);
      // 1) Forgotten fact via remember + backdate + forget
      const rem = await rememberOp.handler(localCtx, {
        fact: 'Alice Example holds cobaltpassphrasevault token',
        entity: 'people/alice-example',
        content_origin: 'user_said',
        provenance: 'test-redteam1',
      }) as { id?: number | string; fact_id?: number | string };
      const forgottenId = Number(rem.id ?? rem.fact_id);
      expect(Number.isFinite(forgottenId) && forgottenId > 0).toBe(true);
      await engine.executeRaw(
        `UPDATE facts SET valid_from = '2025-02-01T00:00:00Z', created_at = '2025-02-01T00:00:00Z', visibility = 'world' WHERE id = $1`,
        [forgottenId],
      );
      await forgetOp.handler(localCtx, { id: forgottenId, reason: 'retracted' });

      // 2) Fact on a deleted/purged page expired via expireFactsOfGonePages
      await seedDated({
        slug: 'notes/purged-nebula-briefing',
        title: 'Purged Nebula Briefing',
        type: 'note',
        body: 'Alice Example attended secret nebulabriefingvault session.',
        effectiveDate: '2025-02-01T00:00:00Z',
      });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, valid_from, created_at, source, source_markdown_slug, visibility, confidence, trust_tier)
         VALUES ('default', 'people/alice-example', 'Alice Example attended secret nebulabriefingvault session', 'fact',
           '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z', 'extract_facts', 'notes/purged-nebula-briefing', 'world', 0.95, 'trusted')`,
      );
      await engine.deletePage('notes/purged-nebula-briefing', { sourceId: 'default' });
      await engine.expireFactsOfGonePages(['default'], ['notes/purged-nebula-briefing']);

      // Neither local nor remote query/search with --until may resurrect either fact.
      for (const isRemote of [false, true]) {
        for (const op of [queryOp, searchOp]) {
          for (const q of ['Alice Example cobaltpassphrasevault', 'Alice Example nebulabriefingvault']) {
            const ctx = searchCtx(engine, isRemote);
            await op.handler(ctx, { query: q, until: '2025-06-01' });
            const retrieval = (ctx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact: string }> };
            const saved = (retrieval.saved_facts ?? []).map(f => f.fact).join(' ');
            expect(saved).not.toContain('cobaltpassphrasevault');
            expect(saved).not.toContain('nebulabriefingvault');
          }
        }
      }
      // Also verify entitySavedFacts directly keeps Alice's pre-cutoff active fact while never resurrecting withdrawn/purged facts.
      const alice = await resolveQueryEntities(engine, 'Alice Example', { sourceId: 'default', excludePrivate: true, beforeDate: '2025-06-02T00:00:00.000Z', beforeDateInclusive: false });
      expect(alice.length).toBeGreaterThan(0);
      const ef = await entitySavedFacts(engine, alice[0]!, { remote: true, excludePrivate: true, beforeDate: '2025-06-02T00:00:00.000Z', beforeDateInclusive: false });
      const joined = ef.map(f => f.fact).join(' ');
      expect(joined).toContain('Director of Ops');
      expect(joined).not.toContain('cobaltpassphrasevault');
      expect(joined).not.toContain('nebulabriefingvault');
    });

    test('Pass 1 red-team #2: query --until does not escalate to crag.think when search.crag_think=true', async () => {
      await engine.setConfig('search.crag_think', 'true');
      try {
        // Seed an undated post-cutoff page so weak confidence would otherwise trigger crag.think.
        await engine.executeRaw(
          `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, frontmatter, content_hash, effective_date, created_at, updated_at)
           VALUES ('notes/undated-crag-leak', 'default', 'Undated Crag Leak', 'note', 'quantumzephyrleaktoken secret', '', '{}'::jsonb, 'hash-crag-leak', NULL, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')`,
        );
        const cragCtx = searchCtx(engine, false);
        const rows = await queryOp.handler(cragCtx, {
          query: 'quantumzephyrleaktoken',
          until: '2025-06-01',
        }) as Array<{ slug: string }>;
        expect(rows.map(r => r.slug)).not.toContain('notes/undated-crag-leak');
        const crag = ((cragCtx.captured.retrieval ?? {}) as { crag?: { think?: unknown; escalate_to_think?: boolean } }).crag;
        expect(crag?.think).toBeUndefined();
        expect(crag?.escalate_to_think).not.toBe(true);
      } finally {
        await engine.setConfig('search.crag_think', 'false');
      }
    });

    test('Pass 1 red-team #4: timezone-less inclusive until under Asia/Tokyo keeps exact-boundary temporal rescue hits', async () => {
      let tzEngine: BrainEngine = engine;
      let closeTz: (() => Promise<void>) | undefined;
      if (kind === 'postgres') {
        const tzPg = new PostgresEngine();
        await tzPg.connect({ database_url: pgDatabaseUrl!, poolSize: 1 });
        tzEngine = tzPg;
        closeTz = () => tzPg.disconnect();
      }
      await tzEngine.executeRaw(`SET TIME ZONE 'Asia/Tokyo'`);
      try {
        await seedDated({
          slug: 'notes/tokyo-boundary-r4',
          title: 'Tokyo Boundary R4 Event',
          type: 'note',
          body: 'Tokyo boundaryr4token March 2025 event.',
          effectiveDate: '2025-03-31T15:00:00.000Z',
        });
        const parsed = parseQueryCalendarDate('March 2025 boundaryr4token');
        expect(parsed).not.toBeNull();
        const rescued = await fetchTemporalDateRescue({
          engine: tzEngine,
          searchOpts: { beforeDate: '2025-04-01T00:00:00', beforeDateInclusive: true, limit: 10 },
          operators: { hasExclusions: false, cleanQuery: 'March 2025 boundaryr4token', mustInclude: [], mustExclude: [], phrases: [], rawQuery: 'March 2025 boundaryr4token' },
          limit: 10,
        } as never, parsed);
        expect(rescued.map(r => r.slug)).toContain('notes/tokyo-boundary-r4');
      } finally {
        await tzEngine.executeRaw(`SET TIME ZONE 'UTC'`);
        await closeTz?.();
      }
    });

    test('Pass 1 red-team #5: future --until cutoff preserves currently-valid facts via LEAST(now(), cutoff)', async () => {
      await seedDated({ slug: 'people/atlas-r5', title: 'Atlas R5', type: 'person', body: 'Atlas R5 profile.', effectiveDate: '2025-01-01T00:00:00Z' });
      const futureExpiry = new Date(Date.now() + 5 * 86400000).toISOString();
      const laterUntil = new Date(Date.now() + 30 * 86400000).toISOString();
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, valid_from, valid_until, created_at, source, visibility, confidence, trust_tier)
         VALUES ('default', 'people/atlas-r5', 'Atlas R5 holds temporary futurebadge5token', 'fact',
           '2025-01-01T00:00:00Z', $1::timestamptz, '2025-01-01T00:00:00Z', 'remember', 'world', 0.95, 'trusted')`,
        [futureExpiry],
      );
      const entities = await resolveQueryEntities(engine, 'Atlas R5', { sourceId: 'default', excludePrivate: false, beforeDate: laterUntil, beforeDateInclusive: true });
      expect(entities.length).toBeGreaterThan(0);
      const ef = await entitySavedFacts(engine, entities[0]!, { remote: false, excludePrivate: false, beforeDate: laterUntil, beforeDateInclusive: true });
      expect(ef.map(f => f.fact).join(' ')).toContain('futurebadge5token');
      const mf = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', beforeDate: laterUntil, beforeDateInclusive: true }, 'Atlas R5 futurebadge5token');
      expect(mf.facts.map(f => f.fact).join(' ')).toContain('futurebadge5token');
    });

    test('Pass 1 red-team #7: aliasCanonicalRefs excludes post-cutoff slug_aliases rows under --until', async () => {
      await seedDated({ slug: 'people/alice-r7', title: 'Alice R7', type: 'person', body: 'Alice R7 pre-cutoff page.', effectiveDate: '2025-01-10T00:00:00Z' });
      await engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, created_at)
         VALUES ('default', 'people/alice-r7-old', 'people/alice-r7', '2026-06-01T00:00:00Z')`,
      );
      const pre = await engine.aliasCanonicalRefs([{ source_id: 'default', slug: 'people/alice-r7' }], {
        sourceId: 'default',
        beforeDate: '2025-06-02T00:00:00.000Z',
        beforeDateInclusive: false,
      });
      expect(pre).toEqual([]);
      const post = await engine.aliasCanonicalRefs([{ source_id: 'default', slug: 'people/alice-r7' }], {
        sourceId: 'default',
        beforeDate: '2026-07-01T00:00:00.000Z',
        beforeDateInclusive: false,
      });
      expect(post.map(r => r.canonical_slug)).toEqual(['people/alice-r7']);
    });

    test('GBRA-1595 Finding #3: retrospective facts from post-cutoff provenance pages never leak under --until (page-backed, context-head, ontology, superseder, slot-ends)', async () => {
      await seedDated({ slug: 'companies/provenance-co', title: 'Provenance Co', type: 'company', body: 'Provenance Co profile.', effectiveDate: '2025-05-01T00:00:00Z' });
      await seedDated({ slug: 'notes/prov-pre-page', title: 'Prov Pre Page', body: 'Pre-cutoff source memo.', effectiveDate: '2025-06-01T00:00:00Z' });
      await seedDated({ slug: 'notes/prov-post-page', title: 'Prov Post Page', body: 'Post-cutoff retrospective memo.', effectiveDate: '2026-06-15T00:00:00Z' });

      // (a) Page-backed fact with backdated valid_from=2025-07-01 but source_markdown_slug='notes/prov-post-page' (effective_date=2026-06-15).
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, source_markdown_slug, valid_from, created_at)
         VALUES
           ('default', 'companies/provenance-co', 'Provenance Co retrobackdatepre baseline was 10 servers.', 'fact', 'mcp:put_page', 'world', 'notes/prov-pre-page', '2025-06-01T00:00:00Z'::timestamptz, '2025-06-01T00:00:00Z'::timestamptz),
           ('default', 'companies/provenance-co', 'Provenance Co retrobackdatepost leaked retrospective detail.', 'fact', 'mcp:put_page', 'world', 'notes/prov-post-page', '2025-07-01T00:00:00Z'::timestamptz, '2025-07-01T00:00:00Z'::timestamptz)`,
      );
      // (b) PAGE_EXTRACTION_SOURCE_LIST DB-only row (source_markdown_slug IS NULL, context head = post-cutoff page slug) with backdated valid_from.
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, context, valid_from, created_at)
         VALUES
           ('default', 'companies/provenance-co', 'Provenance Co ctxheadpre extracted before cutoff.', 'fact', 'mcp:put_page', 'world', 'notes/prov-pre-page — excerpt', '2025-06-05T00:00:00Z'::timestamptz, '2025-06-05T00:00:00Z'::timestamptz),
           ('default', 'companies/provenance-co', 'Provenance Co ctxheadpost extracted from post-cutoff note.', 'fact', 'mcp:put_page', 'world', 'notes/prov-post-page — retrospective excerpt', '2025-07-05T00:00:00Z'::timestamptz, '2025-07-05T00:00:00Z'::timestamptz)`,
      );
      // (c) Ontology observations (dimension set, non-conversation source): post-cutoff provenance page must be hidden, purged-page observation preserved.
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, dimension, value, value_hash, source_markdown_slug, valid_from, created_at)
         VALUES
           ('default', 'companies/provenance-co', 'Provenance Co ontopostcut observation from post-cutoff page.', 'fact', 'mcp:put_page', 'world', 'location', 'Mars', md5('mars'), 'notes/prov-post-page', '2025-07-10T00:00:00Z'::timestamptz, '2025-07-10T00:00:00Z'::timestamptz),
           ('default', 'companies/provenance-co', 'Provenance Co ontopurged observation from purged pre-cutoff page.', 'fact', 'mcp:put_page', 'world', 'location', 'Denver', md5('denver'), 'notes/prov-purged-long-ago', '2025-06-10T00:00:00Z'::timestamptz, '2025-06-10T00:00:00Z'::timestamptz)`,
      );
      // (d) Retrospective superseder: pre-cutoff fact superseded by a backdated fact from a post-cutoff provenance page.
      const [supRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, source_markdown_slug, valid_from, created_at)
         VALUES ('default', 'companies/provenance-co', 'Provenance Co retrosupersede new retrospective claim.', 'fact', 'mcp:put_page', 'world', 'notes/prov-post-page', '2025-08-01T00:00:00Z'::timestamptz, '2025-08-01T00:00:00Z'::timestamptz)
         RETURNING id`,
      );
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, source_markdown_slug, valid_from, created_at, expired_at, superseded_by)
         VALUES ('default', 'companies/provenance-co', 'Provenance Co retrosupersede original pre-cutoff claim.', 'fact', 'mcp:put_page', 'world', 'notes/prov-pre-page', '2025-06-15T00:00:00Z'::timestamptz, '2025-06-15T00:00:00Z'::timestamptz, '2026-06-15T00:00:00Z'::timestamptz, $1)`,
        [Number(supRow!.id)],
      );
      // (e) Conversation slot-end transition backed by a post-cutoff provenance page with backdated valid_from.
      const [slotPre] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, dimension, value, value_hash, source_markdown_slug, valid_from, created_at)
         VALUES ('default', 'companies/provenance-co', 'Provenance Co role was Founding Partner.', 'fact', 'cli:extract-conversation-facts:c1', 'world', 'role', 'Founding Partner', md5('founding partner'), 'notes/prov-pre-page', '2025-05-15T00:00:00Z'::timestamptz, '2025-05-15T00:00:00Z'::timestamptz)
         RETURNING id`,
      );
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, dimension, value, value_hash, source_markdown_slug, valid_from, created_at)
         VALUES ('default', 'companies/provenance-co', 'Provenance Co role was promoted to Managing Partner.', 'fact', 'cli:extract-conversation-facts:c2', 'world', 'role', 'Managing Partner', md5('managing partner'), 'notes/prov-post-page', '2025-08-15T00:00:00Z'::timestamptz, '2025-08-15T00:00:00Z'::timestamptz)`,
      );

      // Unbounded positive controls: retrospective post-cutoff facts ARE visible without --until.
      const unboundedA = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default' }, 'Provenance Co retrobackdatepost');
      expect(unboundedA.facts.some(f => f.fact.includes('retrobackdatepost'))).toBe(true);
      const unboundedB = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default' }, 'Provenance Co ctxheadpost');
      expect(unboundedB.facts.some(f => f.fact.includes('ctxheadpost'))).toBe(true);
      const unboundedC = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default' }, 'Provenance Co ontopostcut');
      expect(unboundedC.facts.some(f => f.fact.includes('ontopostcut'))).toBe(true);

      // Under --until 2026-01-01: EVERY post-cutoff provenance-page fact is excluded!
      const boundedA = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co retrobackdatepost');
      expect(boundedA.facts.some(f => f.fact.includes('retrobackdatepost'))).toBe(false);
      const boundedAPre = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co retrobackdatepre');
      expect(boundedAPre.facts.some(f => f.fact.includes('retrobackdatepre'))).toBe(true);

      const boundedB = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co ctxheadpost');
      expect(boundedB.facts.some(f => f.fact.includes('ctxheadpost'))).toBe(false);
      const boundedBPre = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co ctxheadpre');
      expect(boundedBPre.facts.some(f => f.fact.includes('ctxheadpre'))).toBe(true);

      const boundedC = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co ontopostcut');
      expect(boundedC.facts.some(f => f.fact.includes('ontopostcut'))).toBe(false);
      const boundedCPurged = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co ontopurged');
      expect(boundedCPurged.facts.some(f => f.fact.includes('ontopurged'))).toBe(true);

      const boundedD = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...CUTOFF_BOUNDS }, 'Provenance Co retrosupersede');
      expect(boundedD.facts.some(f => f.fact.includes('original pre-cutoff claim'))).toBe(true);
      expect(boundedD.facts.some(f => f.fact.includes('new retrospective claim'))).toBe(false);

      // End-to-end query --until meta must also exclude the post-cutoff provenance fact.
      const qCtx = searchCtx(engine, false);
      await queryOp.handler(qCtx, { query: 'Provenance Co retrobackdatepost', until: CUTOFF });
      const savedTexts = (((qCtx.captured.retrieval ?? {}) as { saved_facts?: Array<{ fact?: string }> }).saved_facts ?? []).map(f => String(f.fact ?? ''));
      expect(savedTexts.some(t => t.includes('retrobackdatepost'))).toBe(false);

      // applySlotEnds at cutoff must NOT let the post-cutoff provenance-page transition end the pre-cutoff stint.
      const slotAlive = await applySlotEnds(
        engine,
        { sourceId: 'default', worldOnly: false, excludePrivate: false },
        [{ id: Number(slotPre!.id), source_id: 'default', entity_slug: 'companies/provenance-co', dimension: 'role', valid_until: null }],
        { activeOnly: true, ...CUTOFF_BOUNDS },
      );
      expect(slotAlive.map(r => r.id)).toContain(Number(slotPre!.id));
    });

    test('Pass 1 specialist #1 & #4: extreme relative durations reject with invalid_params and whitespace until preserves query parity', async () => {
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, match: 'keyword', until: '3000y' })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(searchOp.handler(searchCtx(engine, false), { query: TOKEN, match: 'keyword', until: '2026-01-01T24:00:00.000001Z' })).rejects.toMatchObject({ code: 'invalid_params' });
      const plain = await queryOp.handler(searchCtx(engine, false), { query: TOKEN }) as Array<{ slug: string }>;
      const ws = await queryOp.handler(searchCtx(engine, false), { query: TOKEN, until: '   ', since: '   ' }) as Array<{ slug: string }>;
      expect(ws.map(r => r.slug)).toEqual(plain.map(r => r.slug));
    });

    test('Pass 1 review fixes: relational fail-closed under --until, held/freshness omission, getEffectiveDates afterDate, and takes afterDate on evergreen pages', async () => {
      // 1. Relational 2-hop through post-cutoff intermediate node & post-cutoff origin_page_id must not leak rows, paths, or relational_plan under --until.
      await seedPage(engine, 'people/bob-founder', 'Bob Founder started companies in 2025.', { type: 'person', title: 'Bob Founder', frontmatter: { date: '2025-05-01', status: 'active' } });
      await seedPage(engine, 'companies/mid-postcut', 'Mid Postcut launched in April 2026.', { type: 'company', title: 'Mid Postcut', frontmatter: { date: '2026-04-01', status: 'active' } });
      await seedPage(engine, 'people/carol-precut', 'Carol Precut profile from 2025.', { type: 'person', title: 'Carol Precut', frontmatter: { date: '2025-05-15', status: 'active' } });
      await engine.addLink('people/bob-founder', 'companies/mid-postcut', 'founded in 2026', 'founded', 'manual', 'companies/mid-postcut');
      await engine.addLink('people/carol-precut', 'companies/mid-postcut', 'joined in 2026', 'works_at', 'manual', 'companies/mid-postcut');
      let relMeta: Record<string, unknown> | null = null;
      const relBounded = await hybridSearch(engine, 'Who works at companies founded by Bob Founder?', {
        until: CUTOFF,
        relationalRetrieval: true,
        relationalPlanner: true,
        onMeta: m => { relMeta = m as unknown as Record<string, unknown>; },
      });
      expect(relBounded.some(r => r.relational_path?.includes('companies/mid-postcut'))).toBe(false);
      expect((relMeta as Record<string, unknown> | null)?.relational_plan).toBeUndefined();

      // 2. getEffectiveDates with afterDate filters live pages in SQL and fails closed on missing/deleted rows without needing beforeDate.
      const afterDates = await engine.getEffectiveDates([
        { slug: 'notes/ev-cf-v1', source_id: 'default' },
        { slug: 'notes/ev-postcut-v3', source_id: 'default' },
        { slug: 'notes/nonexistent-page', source_id: 'default' },
      ], { sourceId: 'default', afterDate: '2026-01-01T00:00:00.000Z', afterDateInclusive: true });
      expect(afterDates.has('default::notes/ev-postcut-v3')).toBe(true);
      expect(afterDates.has('default::notes/ev-cf-v1')).toBe(false);
      expect(afterDates.has('default::notes/nonexistent-page')).toBe(false);

      // 3. Post-cutoff sync holds and live notifier freshness must NOT leak hit.stale, held_files, query-word oracle, or freshness under --until.
      const prePage = await engine.getPage('notes/ev-cf-v1');
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
      const incarnation = srcRow!.incarnation;
      try {
        await writeGitHold(engine, {
          source_id: 'default',
          incarnation,
          path: 'notes/ev-cf-v1.md',
          source_path: 'notes/ev-cf-v1.md',
          slug: 'notes/ev-cf-v1',
          page_id: prePage!.id,
          code: 'invalid_frontmatter',
          message: 'yaml parse error at line 2',
          upstream_version: 'postcut-rev-2026',
          observed_at: '2026-06-01T10:00:00.000Z',
          run_id: 'run-postcut-1',
          mode: 'legacy',
          meta: { recovery_version: 1 },
        });
        await writeGitHold(engine, {
          source_id: 'default',
          incarnation,
          path: 'notes/secret-mergerspy-2026.md',
          source_path: 'notes/secret-mergerspy-2026.md',
          slug: 'notes/secret-mergerspy-2026',
          page_id: null,
          code: 'invalid_frontmatter',
          message: 'yaml parse error at line 2',
          upstream_version: 'postcut-missing-2026',
          observed_at: '2026-06-01T12:00:00.000Z',
          run_id: 'run-postcut-2',
          mode: 'legacy',
          meta: { recovery_version: 1 },
        });
        await writeCoverage(engine, 'default', {
          head: 'deadbeef2026postcutoff',
          mode: 'poll',
          ownerHostId: 'test-host',
          ownerKind: 'serve',
          ownerPid: 1,
        });
        // Positive control without --until sees held_files, hit.stale, and freshness.
        const unbCtx = searchCtx(engine, false);
        const unbRows = await searchOp.handler(unbCtx, { query: `${TOKEN} OR mergerspy`, match: 'keyword' }) as Array<Record<string, unknown>>;
        expect(unbRows.find(r => r.slug === 'notes/ev-cf-v1')?.stale).toBeTruthy();
        expect((((unbCtx.captured.retrieval ?? {}) as { held_files?: unknown[] }).held_files ?? []).length).toBeGreaterThan(0);
        expect((((unbCtx.captured.retrieval ?? {}) as { freshness?: Array<{ observed_head?: string }> }).freshness ?? []).some(f => f.observed_head === 'deadbeef2026postcutoff')).toBe(true);

        // Under --until: neither search nor query leaks stale hold, held_files, query-word oracle, or observed_head.
        for (const [op, params] of [
          [searchOp, { query: `${TOKEN} OR mergerspy`, match: 'keyword', until: CUTOFF }],
          [queryOp, { query: `${TOKEN} mergerspy`, until: CUTOFF }],
        ] as const) {
          const bCtx = searchCtx(engine, false);
          const bRows = await op.handler(bCtx, params) as Array<Record<string, unknown>>;
          const preHit = bRows.find(r => r.slug === 'notes/ev-cf-v1');
          expect(preHit?.stale).not.toBeInstanceOf(Object);
          const ret = (bCtx.captured.retrieval ?? {}) as { held_files?: unknown[]; freshness?: unknown[]; degraded?: Array<{ stage?: string }> };
          expect(ret.held_files).toBeUndefined();
          expect(ret.freshness).toBeUndefined();
          expect((ret.degraded ?? []).some(d => d.stage === 'held_files')).toBe(false);
        }
      } finally {
        await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op IN ($1, $2)`, [GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP]);
        await engine.executeRaw(`DELETE FROM sync_notifier_sources WHERE source_id = 'default'`);
      }

      // 4. searchTakes with afterDate keeps recent takes written onto older evergreen pages while beforeDate still excludes post-cutoff pages.
      await seedPage(engine, 'people/evergreen-take-holder', 'Evergreen entity profile created in 2024.', {
        type: 'person',
        title: 'Evergreen Take Holder',
        frontmatter: { date: '2024-01-01', status: 'active' },
      });
      const evergreen = await engine.getPage('people/evergreen-take-holder');
      await engine.executeRaw(
        `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, active)
         VALUES ($1, 1, 'Quantum flywheel batteries beat lithium in 2026', 'take', 'evergreen-holder', 0.8, '2026-05-01', TRUE)`,
        [evergreen!.id],
      );
      const afterTakes = await engine.searchTakes('Quantum flywheel batteries', {
        sourceId: 'default',
        afterDate: '2026-01-01T00:00:00.000Z',
        afterDateInclusive: true,
      });
      expect(afterTakes.some(t => t.page_slug === 'people/evergreen-take-holder')).toBe(true);
      const beforeTakes = await engine.searchTakes('Quantum flywheel batteries', {
        sourceId: 'default',
        beforeDate: '2026-01-01T00:00:00.000Z',
        beforeDateInclusive: true,
      });
      expect(beforeTakes.some(t => t.page_slug === 'people/evergreen-take-holder')).toBe(false);

      // 5. searchFilterHint rethrows engine_capability_missing under beforeDate instead of swallowing it.
      const capErr = capabilityMissing('pages', 'probePageTypes (option beforeDate)');
      const wrappedHint = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
        probePageTypes: async () => { throw capErr; },
      }) as BrainEngine;
      await expect(searchFilterHint(
        { engine: wrappedHint },
        { sourceId: 'default', beforeDate: '2026-01-02T00:00:00.000Z', beforeDateInclusive: false },
        false,
        'meeting notes with Bob',
        [],
        undefined,
        { op: 'query', p: { query: 'meeting notes with Bob', until: '2026-01-01' } },
      )).rejects.toMatchObject({ code: 'engine_capability_missing' });
    });

    test('Pass 2/Step 11 Blocker 1: bare YYYY-MM-DD is timezone-less on non-UTC DB sessions (pageSatisfiesDateBoundsExact + applySlotEnds)', async () => {
      await seedPage(engine, 'notes/bare-tz-tokyo', 'Tokyo boundary page.', {
        type: 'note',
        title: 'Tokyo Boundary',
        frontmatter: { date: '2026-01-14T20:00:00.000Z' },
      });
      await seedPage(engine, 'notes/bare-tz-la', 'Los Angeles boundary page.', {
        type: 'note',
        title: 'LA Boundary',
        frontmatter: { date: '2026-01-15T04:00:00.000Z' },
      });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, dimension, value, value_hash, dim_status)
         VALUES
           ('default', 'people/bare-slot', 'Bare Slot role is Analyst', 'fact', 'world', '2026-01-10T00:00:00Z', '2026-01-10T00:00:00Z', 'cli:extract-conversation-facts:b1', 'role', 'Analyst', 'bs-h1', 'active'),
           ('default', 'people/bare-slot', 'Bare Slot promoted to Director', 'fact', 'world', '2026-01-15T04:00:00Z', '2026-01-15T04:00:00Z', 'cli:extract-conversation-facts:b2', 'role', 'Director', 'bs-h2', 'active')`,
      );
      let tzEngine: BrainEngine = engine;
      let closeTz: (() => Promise<void>) | undefined;
      if (kind === 'postgres') {
        const pgTz = new PostgresEngine();
        await pgTz.connect({ database_url: pgDatabaseUrl!, poolSize: 1 });
        tzEngine = pgTz;
        closeTz = () => pgTz.disconnect();
      }
      try {
        await tzEngine.executeRaw(`SET TIME ZONE 'Asia/Tokyo'`);
        const tokyoOk = await pageSatisfiesDateBoundsExact(
          tzEngine,
          { slug: 'notes/bare-tz-tokyo', source_id: 'default', effective_date: '2026-01-14T20:00:00.000Z' },
          { beforeDate: '2026-01-15', beforeDateInclusive: true },
        );
        expect(tokyoOk).toBe(false);

        await tzEngine.executeRaw(`SET TIME ZONE 'America/Los_Angeles'`);
        const laOk = await pageSatisfiesDateBoundsExact(
          tzEngine,
          { slug: 'notes/bare-tz-la', source_id: 'default', effective_date: '2026-01-15T04:00:00.000Z' },
          { beforeDate: '2026-01-15', beforeDateInclusive: true },
        );
        expect(laOk).toBe(true);

        const slotRows = await tzEngine.executeRaw<{ id: number; source_id: string; entity_slug: string; fact: string; dimension: string | null }>(
          `SELECT id, source_id, entity_slug, fact, dimension FROM facts WHERE source_id = 'default' AND entity_slug = 'people/bare-slot' ORDER BY id ASC`,
        );
        const keptSlot = await applySlotEnds(
          tzEngine,
          { sourceId: 'default', worldOnly: true, excludePrivate: false },
          slotRows.map(r => ({ ...r, id: Number(r.id) })),
          { activeOnly: true, entities: [{ source_id: 'default', slugs: ['people/bare-slot'] }], beforeDate: '2026-01-15', beforeDateInclusive: true },
        );
        expect(keptSlot.map(r => r.fact)).toEqual(['Bare Slot promoted to Director']);
      } finally {
        await tzEngine.executeRaw(`SET TIME ZONE 'UTC'`);
        await closeTz?.();
      }
    });

    test('Pass 2/Step 11 Blocker 2: keyword-date-cursor preserves since/until on error fixes, retains wrapped d1. cursor on remote mode, and never leaks placeholder', async () => {
      await seedPage(engine, 'notes/curfix-pre-1', 'curfixtoken pre one', { type: 'note', title: 'Curfix Pre 1', frontmatter: { date: '2025-05-01' } });
      await seedPage(engine, 'notes/curfix-pre-2', 'curfixtoken pre two', { type: 'note', title: 'Curfix Pre 2', frontmatter: { date: '2025-05-02' } });
      await seedPage(engine, 'notes/curfix-post', 'curfixtoken post leak', { type: 'note', title: 'Curfix Post', frontmatter: { date: '2026-06-01' } });
      const curPage1Ctx = searchCtx(engine, false);
      await searchOp.handler(curPage1Ctx, { query: 'curfixtoken', match: 'keyword', limit: 1, until: CUTOFF });
      const nextObj = (curPage1Ctx.captured.retrieval as { next?: { cursor?: string } } | undefined)?.next;
      expect(typeof nextObj?.cursor).toBe('string');
      const d1Cursor = nextObj!.cursor!;

      type CursorErrShape = { code?: string; fix?: { mcp?: { arguments?: Record<string, unknown> }; argv?: string[] } };
      const catchOpErr = async (fn: () => Promise<unknown>): Promise<CursorErrShape | null> => {
        try { await fn(); return null; } catch (e) { return e as CursorErrShape; }
      };

      // Non-string cursor (early-return path) preserves until in fix.mcp.arguments & fix.argv, and executing fix.mcp never returns post-cutoff pages.
      const nonStrErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, false), { query: 'curfixtoken', match: 'keyword', limit: 10, cursor: 123 as unknown as string, until: CUTOFF }));
      expect(nonStrErr?.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(nonStrErr?.fix?.argv).toContain('--until');
      const replayRows = await searchOp.handler(searchCtx(engine, false), nonStrErr!.fix!.mcp!.arguments!) as Array<{ slug: string }>;
      expect(replayRows.some(r => r.slug === 'notes/curfix-post')).toBe(false);

      // Non-keyword match with cursor + until preserves both cursor and until in fix.mcp.arguments.
      const hybridCurErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, false), { query: 'curfixtoken', match: 'hybrid', limit: 1, cursor: d1Cursor, until: CUTOFF }));
      expect(hybridCurErr?.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(hybridCurErr?.fix?.mcp?.arguments?.cursor).toBe(d1Cursor);

      const modeValidErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, true), { query: 'curfixtoken', match: 'keyword', limit: 1, mode: 'tokenmax', cursor: d1Cursor, until: CUTOFF }));
      expect(modeValidErr?.code).toBe('search_mode_local_only');
      expect(modeValidErr?.fix?.mcp?.arguments?.cursor).toBe(d1Cursor);
      expect(modeValidErr?.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      const modeRetryRows = await searchOp.handler(searchCtx(engine, true), modeValidErr!.fix!.mcp!.arguments!) as Array<{ slug: string }>;
      expect(modeRetryRows.length).toBe(1);
      expect(modeRetryRows[0]!.slug).not.toBe('notes/curfix-post');

      const modeBadErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, true), { query: 'curfixtoken', match: 'keyword', limit: 1, mode: 'tokenmax', cursor: 'd1.corrupt', until: CUTOFF }));
      expect(modeBadErr?.fix?.mcp?.arguments?.cursor).not.toBe('invalid-placeholder');

      // Specialist #3: local corrupt d1. cursor without mode, date-less cursor reused with until, and valid d1. cursor reused with changed query.
      const localCorruptErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, false), { query: 'curfixtoken', match: 'keyword', limit: 1, cursor: 'd1.corrupt', until: CUTOFF }));
      expect(localCorruptErr?.code).toBe('invalid_params');
      expect(localCorruptErr?.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(localCorruptErr?.fix?.mcp?.arguments?.cursor).toBeUndefined();

      const datelessPage1Ctx = searchCtx(engine, false);
      await searchOp.handler(datelessPage1Ctx, { query: 'curfixtoken', match: 'keyword', limit: 1 });
      const datelessCursor = (datelessPage1Ctx.captured.retrieval as { next?: { cursor?: string } } | undefined)?.next?.cursor;
      expect(typeof datelessCursor).toBe('string');
      const datelessErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, false), { query: 'curfixtoken', match: 'keyword', limit: 1, cursor: datelessCursor!, until: CUTOFF }));
      expect(datelessErr?.code).toBe('invalid_params');
      expect(datelessErr?.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(datelessErr?.fix?.mcp?.arguments?.cursor).toBeUndefined();

      const diffQueryErr = await catchOpErr(() => searchOp.handler(searchCtx(engine, false), { query: 'othercurfixtoken', match: 'keyword', limit: 1, cursor: d1Cursor, until: CUTOFF }));
      expect(diffQueryErr?.code).toBe('invalid_params');
      expect(diffQueryErr?.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(diffQueryErr?.fix?.mcp?.arguments?.cursor).toBeUndefined();
    });

    test('Pass 2/Step 11 Blocker 3: capture-dedup entityNames honors beforeDate cutoff and excludePrivate', async () => {
      await seedPage(engine, 'people/dedup-alice', 'Alice worked on Helios.', { type: 'person', title: 'Dedup Alice', frontmatter: { date: '2025-01-01' } });
      await seedPage(engine, 'projects/dedup-helios', 'Post-cutoff Helios project page.', { type: 'project', title: 'Helios', frontmatter: { date: '2026-06-01' } });
      await seedPage(engine, 'projects/dedup-zephyr', 'Private Zephyr project page.', { type: 'project', title: 'Zephyr', frontmatter: { date: '2025-01-01', visibility: 'private' } });
      const dedupFactRows = [
        { id: 910001, source_id: 'default', entity_slug: 'people/dedup-alice', fact: 'Helios launch target is Q3', visibility: 'world', attributed_to: null, created_at: '2025-04-01T00:00:00.000Z', fact_fingerprint: 'fp-helios-q3' },
        { id: 910002, source_id: 'default', entity_slug: 'projects/dedup-helios', fact: 'Helios launch target is Q3', visibility: 'world', attributed_to: null, created_at: '2025-04-02T00:00:00.000Z', fact_fingerprint: 'fp-helios-q3' },
      ];
      const unbCollapsed = await collapseFactReads(engine, dedupFactRows);
      expect(unbCollapsed.length).toBe(1);
      const cutCollapsed = await collapseFactReads(engine, dedupFactRows, { beforeDate: CUTOFF_BOUNDS.beforeDate, beforeDateInclusive: CUTOFF_BOUNDS.beforeDateInclusive });
      expect(cutCollapsed.length).toBe(2);

      const privDedupRows = [
        { id: 910003, source_id: 'default', entity_slug: 'people/dedup-alice', fact: 'Zephyr rollout starts Monday', visibility: 'world', attributed_to: null, created_at: '2025-04-01T00:00:00.000Z', fact_fingerprint: 'fp-zephyr-mon' },
        { id: 910004, source_id: 'default', entity_slug: 'projects/dedup-zephyr', fact: 'Zephyr rollout starts Monday', visibility: 'world', attributed_to: null, created_at: '2025-04-02T00:00:00.000Z', fact_fingerprint: 'fp-zephyr-mon' },
      ];
      const privExcluded = await collapseFactReads(engine, privDedupRows, { excludePrivate: true });
      expect(privExcluded.length).toBe(2);
    });

    test('Pass 2/Step 11 Blocker 4: post-cutoff take supersession preserves pre-cutoff salience and searchTakes hits without resurrecting pre-cutoff superseded or deactivated takes', async () => {
      await seedPage(engine, 'companies/take-lifecycle', 'Take lifecycle company profile.', {
        type: 'company',
        title: 'Take Lifecycle Co',
        frontmatter: { date: '2025-01-01' },
      });
      const tlPage = await engine.getPage('companies/take-lifecycle');
      await engine.executeRaw(
        `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, active, created_at)
         VALUES
           ($1, 1, 'Photonics interconnect beats copper in datacenters v1', 'take', 'analyst-a', 0.8, '2025-02-01', TRUE, '2025-02-01T00:00:00Z'),
           ($1, 2, 'Legacy tape archive beats flash v1', 'take', 'analyst-a', 0.5, '2025-02-01', TRUE, '2025-02-01T00:00:00Z'),
           ($1, 3, 'Withdrawn obsolete forecast never resurrected', 'take', 'analyst-a', 0.5, '2025-02-01', FALSE, '2025-02-01T00:00:00Z')`,
        [tlPage!.id],
      );
      const postSup = await engine.supersedeTake(tlPage!.id, 1, {
        claim: 'Photonics interconnect beats copper in datacenters v2',
        kind: 'take',
        holder: 'analyst-a',
        weight: 0.9,
        since_date: '2026-09-01',
      });
      await engine.executeRaw(
        `UPDATE takes SET created_at = '2026-09-01T00:00:00Z' WHERE page_id = $1 AND row_num = $2`,
        [tlPage!.id, postSup.newRow],
      );
      const preSup = await engine.supersedeTake(tlPage!.id, 2, {
        claim: 'Legacy tape archive beats flash v2',
        kind: 'take',
        holder: 'analyst-a',
        weight: 0.6,
        since_date: '2025-04-01',
      });
      await engine.executeRaw(
        `UPDATE takes SET created_at = '2025-04-01T00:00:00Z' WHERE page_id = $1 AND row_num = $2`,
        [tlPage!.id, preSup.newRow],
      );

      const salAtCut = await engine.getSalienceScores(
        [{ slug: 'companies/take-lifecycle', source_id: 'default' }],
        { beforeDate: CUTOFF_BOUNDS.beforeDate, beforeDateInclusive: CUTOFF_BOUNDS.beforeDateInclusive },
      );
      expect(salAtCut.get('default::companies/take-lifecycle')).toBeCloseTo(Math.log(3), 5);

      const photHits = await engine.searchTakes('Photonics interconnect beats copper', {
        sourceId: 'default',
        beforeDate: CUTOFF_BOUNDS.beforeDate,
        beforeDateInclusive: CUTOFF_BOUNDS.beforeDateInclusive,
      });
      expect(photHits.map(t => t.claim)).toEqual(['Photonics interconnect beats copper in datacenters v1']);
      const tapeHits = await engine.searchTakes('Legacy tape archive beats flash', {
        sourceId: 'default',
        beforeDate: CUTOFF_BOUNDS.beforeDate,
        beforeDateInclusive: CUTOFF_BOUNDS.beforeDateInclusive,
      });
      expect(tapeHits.map(t => t.claim)).toEqual(['Legacy tape archive beats flash v2']);
      const withdrawnHits = await engine.searchTakes('Withdrawn obsolete forecast', {
        sourceId: 'default',
        beforeDate: CUTOFF_BOUNDS.beforeDate,
        beforeDateInclusive: CUTOFF_BOUNDS.beforeDateInclusive,
      });
      expect(withdrawnHits.length).toBe(0);
    });

    test('Pass 2/Step 11 parity cleanups: emitFanoutNotices skips mention_index under --until and crag.escalate_to_think stays unset', async () => {
      await seedPage(engine, 'people/mention-target', 'Mention Target profile.', {
        type: 'person',
        title: 'Mention Target',
        frontmatter: { date: '2025-01-01', aliases: ['MentTargAlias'] },
      });
      await seedPage(engine, 'notes/mention-postcut', 'Post-cutoff note for mention coverage.', {
        type: 'note',
        title: 'Mention Postcut',
        frontmatter: { date: '2026-06-01' },
      });
      const prevAutoLink = await engine.getConfig('auto_link');
      try {
        await engine.setConfig('auto_link', 'true');
        const unbNotices: Array<{ code?: string }> = [];
        const unbMentionCtx = { ...searchCtx(engine, false), emitNotice: (n: { code?: string }) => { unbNotices.push(n); } };
        await queryOp.handler(unbMentionCtx, { query: 'Mention Target' });
        expect(unbNotices.some(n => n.code === 'mention_index')).toBe(true);
        const cutNotices: Array<{ code?: string }> = [];
        const cutMentionCtx = { ...searchCtx(engine, false), emitNotice: (n: { code?: string }) => { cutNotices.push(n); } };
        await queryOp.handler(cutMentionCtx, { query: 'Mention Target', until: CUTOFF });
        expect(cutNotices.some(n => n.code === 'mention_index')).toBe(false);
      } finally {
        if (prevAutoLink === null) await engine.executeRaw(`DELETE FROM config WHERE key = 'auto_link'`);
        else await engine.setConfig('auto_link', prevAutoLink);
      }

      const weakCtx = searchCtx(engine, false);
      await queryOp.handler(weakCtx, { query: 'zxqvnonexistentweakquerytoken999', until: CUTOFF });
      const weakCrag = (weakCtx.captured.retrieval as { crag?: { escalate_to_think?: boolean } } | undefined)?.crag;
      expect(weakCrag?.escalate_to_think).not.toBe(true);
    });

    test('v2 Pass 1 red-team #1 (CRITICAL): retrospective post-cutoff supersession via expireFact and mergeOntologyFact preserves pre-cutoff fact under --until without resurrecting independent pre-cutoff valid_until', async () => {
      await seedDated({
        slug: 'people/retro-alice',
        title: 'Retro Alice',
        type: 'person',
        body: 'Retro Alice profile page.',
        effectiveDate: '2025-01-01T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/retro-2025-doc',
        title: 'Retro 2025 Doc',
        type: 'note',
        body: 'Retro Alice led Helios division in 2025.',
        effectiveDate: '2025-01-15T00:00:00Z',
      });
      await seedDated({
        slug: 'notes/retro-june-2026-doc',
        title: 'Retro June 2026 Doc',
        type: 'note',
        body: 'Retrospective June 2026 update revising Retro Alice history back to Feb 2026.',
        effectiveDate: '2026-06-01T00:00:00Z',
      });

      // 1) expireFact path: old fact active in 2025, superseded on 2026-06-01 by a retrospective fact (valid_from 2026-02-01, provenance page 2026-06-01).
      const [oldExp] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, source_markdown_slug, confidence, trust_tier)
         VALUES ('default', 'people/retro-alice', 'Retro Alice led retroheliosprecut division', 'fact', 'world',
           '2025-01-15T00:00:00Z', '2025-01-15T00:00:00Z', 'extract_facts', 'notes/retro-2025-doc', 0.95, 'trusted')
         RETURNING id`,
      );
      const [newExp] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, source_markdown_slug, confidence, trust_tier)
         VALUES ('default', 'people/retro-alice', 'Retro Alice led retroheliospostcut division', 'fact', 'world',
           '2026-02-01T00:00:00Z', '2026-06-01T00:00:00Z', 'extract_facts', 'notes/retro-june-2026-doc', 0.95, 'trusted')
         RETURNING id`,
      );
      await engine.expireFact(Number(oldExp!.id), {
        supersededBy: Number(newExp!.id),
        at: new Date('2026-06-01T00:00:00Z'),
        successorFrom: new Date('2026-02-01T00:00:00Z'),
      });

      // 2) mergeOntologyFact path: old ontology fact active in 2025, superseded by retrospective 2026-06-01 provenance observation with valid_from 2026-02-01.
      const ont1 = await engine.mergeOntologyFact({
        sourceId: 'default',
        entitySlug: 'people/retro-alice',
        dimension: 'role',
        value: 'retroontprecut',
        status: 'active',
        confidence: 0.95,
        source: 'notes/retro-2025-doc',
        validFrom: '2025-01-15T00:00:00Z',
        visibility: 'world',
      });
      expect(ont1.action).toBe('inserted');
      const ont2 = await engine.mergeOntologyFact({
        sourceId: 'default',
        entitySlug: 'people/retro-alice',
        dimension: 'role',
        value: 'retroontpostcut',
        status: 'active',
        confidence: 0.95,
        source: 'notes/retro-june-2026-doc',
        validFrom: '2026-02-01T00:00:00Z',
        visibility: 'world',
      });
      expect(ont2.action).toBe('superseded_prior');

      // 3) Negative control: independent pre-cutoff valid_until (2025-06-01) later superseded on 2026-06-01 must stay excluded at 2026-03-01.
      const [indOld] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, valid_until, created_at, source, source_markdown_slug, confidence, trust_tier)
         VALUES ('default', 'people/retro-alice', 'Retro Alice held retroindexpired interim post', 'fact', 'world',
           '2025-01-15T00:00:00Z', '2025-06-01T00:00:00Z', '2025-01-15T00:00:00Z', 'extract_facts', 'notes/retro-2025-doc', 0.95, 'trusted')
         RETURNING id`,
      );
      await engine.expireFact(Number(indOld!.id), {
        supersededBy: Number(newExp!.id),
        at: new Date('2026-06-01T00:00:00Z'),
        successorFrom: new Date('2026-02-01T00:00:00Z'),
      });

      const retroCutoff = { beforeDate: '2026-03-01T00:00:00.000Z', beforeDateInclusive: true };
      const entities = await resolveQueryEntities(engine, 'Retro Alice', { sourceId: 'default', excludePrivate: false, ...retroCutoff });
      expect(entities.length).toBeGreaterThan(0);
      const ef = await entitySavedFacts(engine, entities[0]!, { remote: false, excludePrivate: false, ...retroCutoff });
      const efText = ef.map(f => f.fact).join(' | ');
      expect(efText).toContain('retroheliosprecut');
      expect(efText).toContain('retroontprecut');
      expect(efText).not.toContain('retroheliospostcut');
      expect(efText).not.toContain('retroontpostcut');
      expect(efText).not.toContain('retroindexpired');

      const matchedExp = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...retroCutoff }, 'Retro Alice retroheliosprecut division');
      expect(matchedExp.facts.map(f => f.fact).join(' ')).toContain('retroheliosprecut');
      const matchedOnt = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...retroCutoff }, 'Retro Alice retroontprecut');
      expect(matchedOnt.facts.map(f => f.fact).join(' ')).toContain('retroontprecut');
      const matchedInd = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...retroCutoff }, 'Retro Alice retroindexpired interim');
      expect(matchedInd.facts.map(f => f.fact).join(' ')).not.toContain('retroindexpired');
    });

    test('v2 Pass 1 red-team #2: searchFilterHint preserves active since/until bounds in fix.argv and fix.mcp.arguments', async () => {
      await seedDated({
        slug: 'meetings/hint-2025-sync',
        title: 'Hint 2025 Sync',
        type: 'meeting',
        body: 'meeting hintpreservetoken agenda.',
        effectiveDate: '2025-05-01T00:00:00Z',
      });
      try {
        const hint = await filterHint({
          op: 'query',
          query: 'meeting hintpreservetoken',
          rows: [{ type: 'note' }],
          packTypes: ['meeting', 'note'],
          hasPages: async () => true,
          filtered: { types: false, dates: true },
          activeDates: { since: '2025-01-01', until: '2025-12-31' },
        });
        expect(hint?.code).toBe('search_filter_hint');
        expect(hint?.fix?.argv).toEqual(['gbrain', 'query', 'meeting hintpreservetoken', '--types', 'meeting', '--since', '2025-01-01', '--until', '2025-12-31']);
        expect(hint?.fix?.mcp?.arguments).toEqual({ query: 'meeting hintpreservetoken', types: ['meeting'], since: '2025-01-01', until: '2025-12-31' });

        const notice = await searchFilterHint(
          { engine, sourceId: 'default' },
          { sourceId: 'default', beforeDate: '2026-01-01T00:00:00.000Z', beforeDateInclusive: false },
          false,
          'meeting hintpreservetoken',
          [{ type: 'note' }],
          undefined,
          { op: 'search', p: { query: 'meeting hintpreservetoken', since: '2025-01-01', until: '2025-12-31' } },
        );
        expect(notice).not.toBeNull();
        expect(notice!.fix?.argv).toContain('--since');
        expect(notice!.fix?.argv).toContain('2025-01-01');
        expect(notice!.fix?.argv).toContain('--until');
        expect(notice!.fix?.argv).toContain('2025-12-31');
        expect(notice!.fix?.mcp?.arguments?.since).toBe('2025-01-01');
        expect(notice!.fix?.mcp?.arguments?.until).toBe('2025-12-31');
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = 'meetings/hint-2025-sync'`);
      }
    });

    test('v2 Pass 1 specialist #1: enrichRestartFix preserves --since/--until when query is --until, --since, or --', () => {
      const ctx = searchCtx(engine, false);
      for (const query of ['--until', '--since', '--']) {
        let caught: { fix?: { argv?: string[] } } | null = null;
        try {
          resolveSearchPagingWithDates(ctx, { query, match: 'keyword', cursor: 'd1.corrupt', since: '2025-01-01', until: '2026-01-01' });
        } catch (e) {
          caught = e as { fix?: { argv?: string[] } };
        }
        expect(caught).not.toBeNull();
        const argv = caught!.fix!.argv!;
        const sep = argv.indexOf('--');
        expect(sep).toBeGreaterThan(0);
        const flags = argv.slice(0, sep);
        expect(flags).toContain('--since');
        expect(flags).toContain('2025-01-01');
        expect(flags).toContain('--until');
        expect(flags).toContain('2026-01-01');
        expect(argv[sep + 1]).toBe(query);
      }
    });

    test('v2 Pass 1 specialist #2: applySlotEnds timezone-less exclusive sub-ms cutoff under Asia/Tokyo drops superseded stint', async () => {
      let tzEngine: BrainEngine = engine;
      let closeTz: (() => Promise<void>) | undefined;
      if (kind === 'postgres') {
        const pgTz = new PostgresEngine();
        await pgTz.connect({ database_url: pgDatabaseUrl!, poolSize: 1 });
        tzEngine = pgTz;
        closeTz = () => pgTz.disconnect();
      }
      try {
        await seedDated({
          slug: 'people/subms-slot-alice',
          title: 'Subms Slot Alice',
          type: 'person',
          body: 'Subms Slot Alice profile.',
          effectiveDate: '2025-01-01T00:00:00Z',
        });
        await tzEngine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, dimension, value, value_hash, dim_status)
           VALUES
             ('default', 'people/subms-slot-alice', 'Subms Slot was Manager', 'fact', 'world', '2025-06-01T00:00:00Z', '2025-06-01T00:00:00Z', 'cli:extract-conversation-facts', 'role', 'Manager', 'subms-h1', 'active'),
             ('default', 'people/subms-slot-alice', 'Subms Slot promoted to VP', 'fact', 'world', '2026-01-15T03:00:00.000Z', '2026-01-15T03:00:00.000Z', 'cli:extract-conversation-facts', 'role', 'VP', 'subms-h2', 'active')`,
        );
        const slotRows = await tzEngine.executeRaw<{ id: number; source_id: string; entity_slug: string; fact: string; dimension: string }>(
          `SELECT id, source_id, entity_slug, fact, dimension FROM facts WHERE entity_slug = 'people/subms-slot-alice' ORDER BY valid_from`,
        );
        await tzEngine.executeRaw(`SET TIME ZONE 'Asia/Tokyo'`);
        // 2026-01-15T12:00:00.000500 Asia/Tokyo == 2026-01-15T03:00:00.000500Z (strictly after 03:00:00.000Z stint end).
        const kept = await applySlotEnds(
          tzEngine,
          { sourceId: 'default', worldOnly: false, excludePrivate: false },
          slotRows.map(r => ({ ...r, id: Number(r.id) })),
          {
            activeOnly: true,
            entities: [{ source_id: 'default', slugs: ['people/subms-slot-alice'] }],
            beforeDate: '2026-01-15T12:00:00.000500',
            beforeDateInclusive: false,
          },
        );
        expect(kept.map(r => r.fact)).toEqual(['Subms Slot promoted to VP']);
      } finally {
        await tzEngine.executeRaw(`SET TIME ZONE 'UTC'`);
        await closeTz?.();
      }
    });

    test('v3 Step 11 adversarial-native #1: OR-fallback rarity probe ignores post-cutoff pages under --until', async () => {
      const created: string[] = [];
      try {
        await seedDated({
          slug: 'notes/jan-quokka-r1',
          title: 'Jan Quokka Target',
          type: 'note',
          body: 'Unique rarequokkav3term memo.',
          effectiveDate: '2025-01-10T00:00:00Z',
        });
        created.push('notes/jan-quokka-r1');
        for (let i = 1; i <= 15; i++) {
          const slug = `notes/jan-acme-noise-${i}`;
          await seedDated({
            slug,
            title: `Jan Acme Noise ${i}`,
            type: 'note',
            body: 'commonacmev3term commonacmev3term commonacmev3term commonacmev3term note.',
            effectiveDate: '2025-01-11T00:00:00Z',
          });
          created.push(slug);
        }
        for (let i = 1; i <= 8; i++) {
          const slug = `notes/mar-quokka-post-${i}`;
          await seedDated({
            slug,
            title: `Mar Quokka Post ${i}`,
            type: 'note',
            body: 'Post-cutoff rarequokkav3term mention.',
            effectiveDate: '2026-03-10T00:00:00Z',
          });
          created.push(slug);
        }
        const rows = await engine.searchKeyword('commonacmev3term rarequokkav3term', {
          limit: 5,
          orFallback: true,
          beforeDate: '2026-02-02T00:00:00.000Z',
          beforeDateInclusive: false,
        });
        expect(rows.map(r => r.slug)).not.toContain('notes/mar-quokka-post-1');
        expect(rows[0]?.slug).toBe('notes/jan-quokka-r1');
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [created]);
      }
    });

    test('v3 Step 11 adversarial-native #2: cutoffFactLifecycleSql preserves retrospective superseded facts across JS Date and fence second truncation', async () => {
      const cleanupSlugs = ['people/trunc-alice', 'notes/trunc-pre', 'notes/trunc-post'];
      try {
        await seedDated({ slug: 'people/trunc-alice', title: 'Trunc Alice', type: 'person', body: 'Trunc Alice profile.', effectiveDate: '2025-01-01T00:00:00Z' });
        await seedDated({ slug: 'notes/trunc-pre', title: 'Trunc Pre', type: 'note', body: 'Pre-cutoff note.', effectiveDate: '2025-01-05T00:00:00Z' });
        await seedDated({ slug: 'notes/trunc-post', title: 'Trunc Post', type: 'note', body: 'Post-cutoff retrospective correction.', effectiveDate: '2026-03-01T00:00:00Z' });

        // Case A: JS Date millisecond truncation via expireSuperseded (microseconds stripped: .123456Z -> .123000Z).
        const [f1] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, source_markdown_slug)
           VALUES ('default', 'people/trunc-alice', 'Trunc Alice led truncmsalpha team', 'fact', 'world', '2025-01-05T00:00:00Z', '2025-01-05T00:00:00Z', 'remember', 'notes/trunc-pre')
           RETURNING id`,
        );
        const [f2] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, source_markdown_slug)
           VALUES ('default', 'people/trunc-alice', 'Trunc Alice actually led truncmsbeta team', 'fact', 'world', '2025-06-15T10:20:30.123456Z', '2026-03-01T00:00:00Z', 'remember', 'notes/trunc-post')
           RETURNING id`,
        );
        await expireSuperseded(engine, Number(f1.id), Number(f2.id));

        // Case B: Fence formatFenceDate whole-second truncation (.123456Z -> .000000Z).
        const [f3] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, source_markdown_slug)
           VALUES ('default', 'people/trunc-alice', 'Trunc Alice owned truncsecgamma budget', 'fact', 'world', '2025-01-05T00:00:00Z', '2025-01-05T00:00:00Z', 'remember', 'notes/trunc-pre')
           RETURNING id`,
        );
        const [f4] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, created_at, source, source_markdown_slug)
           VALUES ('default', 'people/trunc-alice', 'Trunc Alice owned truncsecdelta budget', 'fact', 'world', '2025-07-20T08:15:45.654321Z', '2026-03-01T00:00:00Z', 'remember', 'notes/trunc-post')
           RETURNING id`,
        );
        await engine.executeRaw(
          `UPDATE facts SET expired_at = '2026-03-01T00:00:00Z', superseded_by = $2, valid_until = '2025-07-20T08:15:45Z' WHERE id = $1`,
          [Number(f3.id), Number(f4.id)],
        );

        const cutoff = { beforeDate: '2026-01-02T00:00:00.000Z', beforeDateInclusive: false };
        const entities = await resolveQueryEntities(engine, 'Trunc Alice', { sourceId: 'default', excludePrivate: false, ...cutoff });
        expect(entities.length).toBeGreaterThan(0);
        const ef = await entitySavedFacts(engine, entities[0]!, { remote: false, excludePrivate: false, ...cutoff });
        const efText = ef.map(f => f.fact).join(' | ');
        expect(efText).toContain('truncmsalpha');
        expect(efText).toContain('truncsecgamma');
        expect(efText).not.toContain('truncmsbeta');
        expect(efText).not.toContain('truncsecdelta');

        const mf1 = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...cutoff }, 'Trunc Alice truncmsalpha');
        expect(mf1.facts.map(f => f.fact).join(' ')).toContain('truncmsalpha');
        const mf3 = await matchingSavedFacts(searchCtx(engine, false), { sourceId: 'default', ...cutoff }, 'Trunc Alice truncsecgamma');
        expect(mf3.facts.map(f => f.fact).join(' ')).toContain('truncsecgamma');
      } finally {
        await engine.executeRaw(`DELETE FROM facts WHERE source_id = 'default' AND entity_slug = 'people/trunc-alice'`);
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [cleanupSlugs]);
      }
    });

    test('v3 Step 11 outside-voice #3: post-cutoff originless manual links on existing pre-cutoff pages are excluded without breaking backdated imports', async () => {
      const cleanupSlugs = ['notes/live-sup-a', 'notes/live-sup-b', 'notes/live-sup-c'];
      try {
        await seedDated({ slug: 'notes/live-sup-a', title: 'Live Sup A', type: 'note', body: 'Live A content.', effectiveDate: '2025-02-01T00:00:00Z' });
        await seedDated({ slug: 'notes/live-sup-b', title: 'Live Sup B', type: 'note', body: 'Live B content.', effectiveDate: '2025-03-01T00:00:00Z' });
        await seedDated({ slug: 'notes/live-sup-c', title: 'Live Sup C', type: 'note', body: 'Live C content.', effectiveDate: '2025-04-01T00:00:00Z' });
        // Simulate a live brain where all three pages existed in the DB before cutoff (created_at in 2025).
        await engine.executeRaw(
          `UPDATE pages SET created_at = effective_date, updated_at = effective_date WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [cleanupSlugs],
        );
        const pageRows = await engine.executeRaw<{ id: number; slug: string }>(
          `SELECT id, slug FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [cleanupSlugs],
        );
        const idOf = (s: string) => Number(pageRows.find(r => r.slug === s)!.id);
        const idA = idOf('notes/live-sup-a'), idB = idOf('notes/live-sup-b'), idC = idOf('notes/live-sup-c');

        // Post-cutoff manual supersedes & references links (origin_page_id IS NULL, created_at = 2026-06-01).
        await engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, created_at)
           VALUES
             ($1, $2, 'supersedes', 'manual post-cutoff supersede', 'manual', NULL, '2026-06-01T00:00:00Z'),
             ($1, $2, 'references', 'manual post-cutoff ref', 'manual', NULL, '2026-06-01T00:00:00Z'),
             ($3, $2, 'references', 'manual pre-cutoff ref', 'manual', NULL, '2025-05-01T00:00:00Z')`,
          [idB, idA, idC],
        );

        const sup = await engine.supersedingPageSlugs([idA], CUTOFF_BOUNDS);
        expect(sup.has(idA)).toBe(false);
        const bl = await engine.getBacklinkCounts([idA], CUTOFF_BOUNDS);
        expect(bl.get(idA)).toBe(1); // Only idC's 2025-05-01 link counts, NOT idB's 2026-06-01 manual link.
        const adj = await engine.getAdjacencyBoosts([idA, idB, idC], CUTOFF_BOUNDS);
        expect(adj.get(idA)?.hits).toBe(1);
        const linked = await engine.pagesLinkingTo([idB, idC], [idA], CUTOFF_BOUNDS);
        expect(linked).toEqual([idC]);
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [cleanupSlugs]);
      }
    });

    test('v3 Step 11 outside-voice #4: live SQL round-half-to-even matches toEpochMicros and Rust dateMicros', async () => {
      const cases = [
        '2025-01-01T00:00:00.1234565Z',
        '2025-01-01T00:00:00.1234575Z',
        '2025-01-01T00:00:00.123456501Z',
        '2025-01-01T00:00:00.9999985Z',
        '2025-01-01T00:00:00.9999995Z',
        '1969-12-31T23:59:59.1234565Z',
        '1969-12-31T23:59:59.1234575Z',
        '1969-12-31T23:59:59.9999985Z',
        '1969-12-31T23:59:59.9999995Z',
      ];
      for (const ts of cases) {
        const [row] = await engine.executeRaw<{ us: string }>(
          `SELECT (EXTRACT(EPOCH FROM $1::text::timestamptz) * 1000000)::bigint::text AS us`,
          [ts],
        );
        expect(toEpochMicros(ts)?.toString(), `toEpochMicros(${ts})`).toBe(row.us);
        expect(dateMicros('searchKeyword', ts), `dateMicros(${ts})`).toBe(row.us);
      }
    });

    test('v3 Step 11 hardening: provenance-demotion source scope, collapse skipRedirectReads on exact slug, siblings fail-closed, intent-weights refusal, WeakMap cache, and capture-dedup cutoff', async () => {
      // 1. applyAliasMentionBoost rethrows capability refusals when failClosedOnRefusal=true (and degrades when false).
      const capErr = capabilityMissing('entity_identities', 'resolveAliases (option beforeDate)');
      await expect(applyAliasMentionBoost(
        [{ page_id: 1, slug: 'people/alice', title: 'Alice', type: 'person', source_id: 'default', chunk_text: 'x', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false }],
        'Alice',
        { keywordWeight: 1, vectorWeight: 1, suggestedRecency: null, exactMatchBoost: 1.5 },
        async () => { throw capErr; },
        true,
      )).rejects.toBe(capErr);
      await expect(applyAliasMentionBoost(
        [{ page_id: 1, slug: 'people/alice', title: 'Alice', type: 'person', source_id: 'default', chunk_text: 'x', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false }],
        'Alice',
        { keywordWeight: 1, vectorWeight: 1, suggestedRecency: null, exactMatchBoost: 1.5 },
        async () => { throw capErr; },
        false,
      )).resolves.toBeUndefined();

      // 2. brainHasImageVectors reuses WeakMap cache through withVectorCutoffGuard proxies.
      let probeCount = 0;
      const rawStub = {
        searchVector: async () => [],
        executeRaw: async () => { probeCount += 1; return [{ present: false }]; },
      } as unknown as BrainEngine;
      forgetImageVectorPresence(rawStub);
      const g1 = withVectorCutoffGuard(rawStub, true).engine;
      const g2 = withVectorCutoffGuard(rawStub, true).engine;
      await brainHasImageVectors(rawStub);
      await brainHasImageVectors(g1);
      await brainHasImageVectors(g2);
      expect(probeCount).toBe(1);

      // 3. unheldFoldedSlug fails closed (returns only original slug, not folded slug) when getEffectiveDates errors.
      const errStub = {
        getPage: async (slug: string) => ({ id: 9, slug, source_id: 'default', title: 'Unal', type: 'person', effective_date: new Date('2025-12-31T23:59:59.999Z') }),
        getEffectiveDates: async () => { throw new Error('transient db blip'); },
        executeRaw: async () => [],
      } as unknown as BrainEngine;
      const slugs = await factEntitySlugs(errStub, 'default', 'people/ünal-example', { beforeDate: '2026-01-01T00:00:00.000Z', beforeDateInclusive: false });
      expect(slugs).not.toContain('people/unal-example');

      // 4. collapseResults honors skipRedirectReads on exact_lookup='slug' under date bounds.
      let getPageCalls = 0;
      const redirectStub = {
        pageCollapseFacts: async () => [{ id: 42, target: 'notes/future-target', body: null, body_chars: 20, lead: null }],
        slugsEndingIn: async () => [],
        getPage: async () => { getPageCalls += 1; return null; },
      } as unknown as BrainEngine;
      const collapsed = await collapseResults(redirectStub, [{
        page_id: 42, slug: 'notes/old-stub', title: 'Old Stub', type: 'note', source_id: 'default',
        chunk_text: 'Redirecting', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0,
        score: 1, stale: false, exact_lookup: 'slug',
      }], { ...CUTOFF_BOUNDS, skipRedirectReads: true });
      expect(getPageCalls).toBe(0);
      expect(collapsed[0]?.redirect_to).toBeUndefined();

      // 5. collapseFactReads collapses rows expired strictly after cutoff when scope.beforeDate is active.
      const dedupRows = await collapseFactReads(engine, [
        { id: 99001, source_id: 'default', visibility: 'world', fact: 'Shared cutoff fact text', entity_slug: 'people/a', attributed_to: null, created_at: '2025-05-01T00:00:00Z', expired_at: '2026-06-01T00:00:00Z', valid_until: '2026-06-01T00:00:00Z' }, // expiry-clock-ok: static historical fixture evaluated against explicit CUTOFF_BOUNDS, not wall clock
        { id: 99002, source_id: 'default', visibility: 'world', fact: 'Shared cutoff fact text', entity_slug: 'people/a', attributed_to: null, created_at: '2025-06-01T00:00:00Z', expired_at: '2026-06-01T00:00:00Z', valid_until: '2026-06-01T00:00:00Z' }, // expiry-clock-ok: static historical fixture evaluated against explicit CUTOFF_BOUNDS, not wall clock
      ], { excludePrivate: false, ...CUTOFF_BOUNDS });
      expect(dedupRows.length).toBe(1);
      expect(dedupRows[0]?.collapsed_count).toBe(2);

      // 6. applyGeneratedDemotion passes sourceId into linkPolicy under beforeDate.
      let seenLinkPolicy: Record<string, unknown> | undefined;
      const demoteStub = {
        getConfig: async () => 'on',
        livePageIdsAt: async () => [200],
        pagesLinkingTo: async (_from: number[], _to: number[], policy?: Record<string, unknown>) => { seenLinkPolicy = policy; return []; },
        findPagesByTitles: async () => [{ slug: 'companies/zeta', source_id: 'default', t: 'zeta' }],
        resolveAliases: async () => new Map(),
        resolveCaseSensitiveAliases: async () => [],
        getEffectiveDates: async () => new Map([['default::companies/zeta', new Date('2025-01-01T00:00:00Z')]]),
        readPageTitle: async () => 'Zeta',
        executeRaw: async () => [],
      } as unknown as BrainEngine;
      await applyGeneratedDemotion(
        demoteStub,
        [{ page_id: 100, slug: 'notes/dream', title: 'Dream', type: 'note', source_id: 'default', chunk_text: 'x', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false }],
        'Zeta',
        { sourceId: 'default', excludePrivate: true, ...CUTOFF_BOUNDS },
        Promise.resolve([{ id: 100, frontmatter: { dream_generated: true }, compiled_truth: 'summary' }]),
      );
      expect(seenLinkPolicy?.sourceId).toBe('default');
      expect(seenLinkPolicy?.beforeDate).toBe(CUTOFF_BOUNDS.beforeDate);
    });

    test('v4 Pass 1 red-team #1 & specialist #3: post-cutoff originless manual links leak on backdated archive imports across graph reads, relationalFanout, relationalChainHop, and hybridSearch', async () => {
      const cleanupSlugs = ['people/v4-arch-a', 'companies/v4-arch-b', 'notes/v4-arch-old', 'notes/v4-arch-new'];
      try {
        await seedDated({ slug: 'people/v4-arch-a', title: 'V4 Arch Person', type: 'person', body: 'V4 archive person v4archtoken.', effectiveDate: '2025-01-10T00:00:00Z' });
        await seedDated({ slug: 'companies/v4-arch-b', title: 'V4 Arch Corp', type: 'company', body: 'V4 archive company v4archtoken.', effectiveDate: '2025-01-10T00:00:00Z' });
        await seedDated({ slug: 'notes/v4-arch-old', title: 'V4 Arch Spec Old', type: 'note', body: 'V4 archive spec old v4archspec.', effectiveDate: '2025-01-10T00:00:00Z' });
        await seedDated({ slug: 'notes/v4-arch-new', title: 'V4 Arch Spec New', type: 'note', body: 'V4 archive spec new v4archspec.', effectiveDate: '2025-01-12T00:00:00Z' });
        // Simulate archive import AFTER cutoff (created_at = 2026-03-01) with pre-cutoff effective_date (2025-01-10).
        await engine.executeRaw(
          `UPDATE pages SET created_at = '2026-03-01T00:00:00Z', updated_at = '2026-03-01T00:00:00Z' WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [cleanupSlugs],
        );
        const pageRows = await engine.executeRaw<{ id: number; slug: string }>(
          `SELECT id, slug FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [cleanupSlugs],
        );
        const idOf = (s: string) => Number(pageRows.find(r => r.slug === s)!.id);
        const idPerson = idOf('people/v4-arch-a'), idCorp = idOf('companies/v4-arch-b');
        const idOld = idOf('notes/v4-arch-old'), idNew = idOf('notes/v4-arch-new');

        // Test BOTH conjuncts of originlessLinkVisibleAtCutoffSql AND managed links_fence (origin_page_id NOT NULL):
        // - post-cutoff manual (+14d AND +2s inside 5m window) MUST be excluded
        // - post-cutoff markdown past 5m window (+6m) MUST be excluded
        // - post-cutoff managed links_fence (origin_page_id=from, origin_field='links_fence', link_source='manual', created_at > cutoff) MUST be excluded
        // - legacy originless markdown within 5m import window (+2s) MUST remain visible
        // - pre-cutoff managed links_fence (origin_page_id=from, origin_field='links_fence', created_at < cutoff) MUST remain visible
        await engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field, created_at)
           VALUES
             ($1, $2, 'supersedes', 'post-cutoff manual supersede on archive pages', 'manual', NULL, NULL, '2026-03-15T00:00:00Z'),
             ($1, $2, 'references', 'post-cutoff manual ref inside 5m import window', 'manual', NULL, NULL, '2026-03-01T00:00:02Z'),
             ($1, $2, 'references', 'post-cutoff markdown ref past 5m import window', 'markdown', NULL, NULL, '2026-03-01T00:06:00Z'),
             ($1, $2, 'supersedes', 'post-cutoff managed links_fence supersede', 'manual', $1, 'links_fence', '2026-03-15T00:00:00Z'),
             ($3, $4, 'works_at', 'post-cutoff managed links_fence works_at', 'manual', $3, 'links_fence', '2026-03-15T00:00:00Z'),
             ($3, $2, 'references', 'archive-import legacy markdown link', 'markdown', NULL, NULL, '2026-03-01T00:00:02Z')`,
          [idNew, idOld, idPerson, idCorp],
        );

        const sup = await engine.supersedingPageSlugs([idOld], CUTOFF_BOUNDS);
        expect(sup.has(idOld)).toBe(false);
        const bl = await engine.getBacklinkCounts([idOld], CUTOFF_BOUNDS);
        expect(bl.get(idOld)).toBe(1); // Only idPerson's archive-import legacy markdown link counts.
        const adj = await engine.getAdjacencyBoosts([idOld, idNew, idPerson], CUTOFF_BOUNDS);
        expect(adj.get(idOld)?.hits).toBe(1);
        const linked = await engine.pagesLinkingTo([idNew, idPerson], [idOld], CUTOFF_BOUNDS);
        expect(linked).toEqual([idPerson]);

        // Direct relationalFanout & relationalChainHop under CUTOFF_BOUNDS must exclude post-cutoff managed links_fence works_at.
        const fanout = await engine.relationalFanout(['people/v4-arch-a'], { ...CUTOFF_BOUNDS, sourceId: 'default', linkTypes: ['works_at'] });
        expect(fanout).toEqual([]);
        const hopEmpty = await engine.relationalChainHop([idPerson], {
          ...CUTOFF_BOUNDS,
          sourceId: 'default',
          linkTypes: ['works_at'],
          toward: 'object',
          subjectTypes: ['person'],
          objectTypes: ['company'],
          degreeLinkTypes: ['works_at'],
          neighborCap: 10,
        });
        expect(hopEmpty).toEqual([]);

        // Positive control for readChainHop deg_rows: add pre-cutoff links_fence works_at (origin_page_id NOT NULL, created_at < cutoff)
        // plus a post-cutoff links_fence references edge to idNew; from_degree must count only the 2 visible neighbors (idCorp + idOld), NOT idNew.
        await engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field, created_at)
           VALUES
             ($1, $2, 'works_at', 'pre-cutoff managed links_fence works_at', 'custom-hr', $1, 'links_fence', '2025-05-01T00:00:00Z'),
             ($1, $3, 'references', 'post-cutoff managed links_fence ref', 'manual', $1, 'links_fence', '2026-03-15T00:00:00Z')`,
          [idPerson, idCorp, idNew],
        );
        const hops = await engine.relationalChainHop([idPerson], {
          ...CUTOFF_BOUNDS,
          sourceId: 'default',
          linkTypes: ['works_at'],
          toward: 'object',
          subjectTypes: ['person'],
          objectTypes: ['company'],
          degreeLinkTypes: ['works_at', 'references'],
          neighborCap: 10,
        });
        expect(hops).toHaveLength(1);
        expect(hops[0]?.to_slug).toBe('companies/v4-arch-b');
        expect(hops[0]?.from_degree).toBe(2);

        // End-to-end hybridSearch under --until must not mark notes/v4-arch-old superseded.
        _resetSupersedeProbeForTests();
        const rows = await hybridSearch(engine, 'v4archspec', { until: CUTOFF, sourceId: 'default', limit: 10, expansion: false });
        const oldRow = rows.find(r => r.slug === 'notes/v4-arch-old');
        expect(oldRow).toBeDefined();
        expect(oldRow?.superseded).toBeUndefined();
        expect(oldRow?.superseded_by).toBeUndefined();
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [cleanupSlugs]);
      }
    });

    test('v4 Pass 1 red-team #2: post-cutoff timeline_entries do not flip stale=true under --until across keyword, chunks, titles, CJK, vector, and hybridSearch', async () => {
      const slug = 'notes/v4-stale-probe';
      const cjkSlug = 'notes/v4-stale-cjk';
      const vec = new Float32Array(1536);
      vec[0] = 0.7;
      vec[1] = 0.7;
      try {
        await seedDated({
          slug,
          title: 'V4 Stale Probe Alpha',
          type: 'note',
          body: 'V4 stale probe v4staleuniquekey content.',
          effectiveDate: '2025-01-10T00:00:00Z',
        });
        await seedDated({
          slug: cjkSlug,
          title: '東京時間陳腐化検査',
          type: 'note',
          body: '東京時間陳腐化検査のテスト本文です。',
          effectiveDate: '2025-01-10T00:00:00Z',
        });
        await engine.executeRaw(
          `UPDATE pages SET updated_at = '2025-01-10T00:00:00Z', created_at = '2025-01-10T00:00:00Z' WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [[slug, cjkSlug]],
        );
        const pages = await engine.executeRaw<{ id: number; slug: string }>(
          `SELECT id, slug FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [[slug, cjkSlug]],
        );
        const pageId = Number(pages.find(r => r.slug === slug)!.id);
        const cjkPageId = Number(pages.find(r => r.slug === cjkSlug)!.id);
        const vecLit = '[' + Array.from(vec).join(',') + ']';
        await engine.executeRaw(
          `UPDATE content_chunks SET embedding = $2::vector WHERE page_id = $1`,
          [pageId, vecLit],
        );
        await engine.executeRaw(
          `INSERT INTO timeline_entries (page_id, date, summary, created_at)
           VALUES
             ($1, '2026-03-15', 'Post-cutoff timeline entry', '2026-03-15T00:00:00Z'),
             ($2, '2026-03-15', 'Post-cutoff CJK timeline entry', '2026-03-15T00:00:00Z')`,
          [pageId, cjkPageId],
        );

        const kwCut = await engine.searchKeyword('v4staleuniquekey', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(kwCut.find(r => r.slug === slug)?.stale).toBe(false);
        const chunkCut = await engine.searchKeywordChunks('v4staleuniquekey', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(chunkCut.find(r => r.slug === slug)?.stale).toBe(false);
        const titleCut = await engine.searchTitles('V4 Stale Probe Alpha', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(titleCut.find(r => r.slug === slug)?.stale).toBe(false);
        const cjkCut = await engine.searchKeyword('東京時間陳腐化検査', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(cjkCut.find(r => r.slug === cjkSlug)?.stale).toBe(false);
        const cjkChunkCut = await engine.searchKeywordChunks('東京時間陳腐化検査', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(cjkChunkCut.find(r => r.slug === cjkSlug)?.stale).toBe(false);
        const vecCut = await engine.searchVector(vec, { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(vecCut.find(r => r.slug === slug)?.stale).toBe(false);
        const hybCut = await hybridSearch(engine, 'v4staleuniquekey', { until: CUTOFF, sourceId: 'default', limit: 5, expansion: false });
        expect(hybCut.find(r => r.slug === slug)?.stale).toBe(false);

        // Control: adding a pre-cutoff timeline_entries row (after updated_at, before cutoff) still flips stale=true on CJK (both engines) and keyword/chunks/titles/vector (PGLite).
        await engine.executeRaw(
          `INSERT INTO timeline_entries (page_id, date, summary, created_at)
           VALUES
             ($1, '2025-06-01', 'Pre-cutoff CJK timeline entry', '2025-06-01T00:00:00Z'),
             ($2, '2025-06-01', 'Pre-cutoff ASCII timeline entry', '2025-06-01T00:00:00Z')`,
          [cjkPageId, pageId],
        );
        const cjkPreStale = await engine.searchKeyword('東京時間陳腐化検査', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(cjkPreStale.find(r => r.slug === cjkSlug)?.stale).toBe(true);
        const cjkChunkPreStale = await engine.searchKeywordChunks('東京時間陳腐化検査', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 });
        expect(cjkChunkPreStale.find(r => r.slug === cjkSlug)?.stale).toBe(true);
        if (kind === 'pglite') {
          expect((await engine.searchKeyword('v4staleuniquekey', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 })).find(r => r.slug === slug)?.stale).toBe(true);
          expect((await engine.searchKeywordChunks('v4staleuniquekey', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 })).find(r => r.slug === slug)?.stale).toBe(true);
          expect((await engine.searchTitles('V4 Stale Probe Alpha', { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 })).find(r => r.slug === slug)?.stale).toBe(true);
          expect((await engine.searchVector(vec, { ...CUTOFF_BOUNDS, sourceId: 'default', limit: 5 })).find(r => r.slug === slug)?.stale).toBe(true);
        }
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [[slug, cjkSlug]]);
      }
    });

    test('v4 Pass 1 red-team #3: --since-only queries do not leak unfiltered relational_plan metadata', async () => {
      const cleanupSlugs = ['people/v4-chain-alice', 'companies/v4-chain-corp', 'people/v4-chain-frank'];
      try {
        await seedDated({ slug: 'people/v4-chain-alice', title: 'V4 Chain Alice', type: 'person', body: 'V4 Chain Alice is a seed investor.', effectiveDate: '2025-01-05T00:00:00Z' });
        await seedDated({ slug: 'companies/v4-chain-corp', title: 'V4 Chain Corp', type: 'company', body: 'A payments company.', effectiveDate: '2025-01-05T00:00:00Z' });
        await seedDated({ slug: 'people/v4-chain-frank', title: 'V4 Chain Frank', type: 'person', body: 'Frank builds payment rails.', effectiveDate: '2025-01-05T00:00:00Z' });
        const pageRows = await engine.executeRaw<{ id: number; slug: string }>(
          `SELECT id, slug FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [cleanupSlugs],
        );
        const idA = Number(pageRows.find(r => r.slug === 'people/v4-chain-alice')!.id);
        const idC = Number(pageRows.find(r => r.slug === 'companies/v4-chain-corp')!.id);
        const idF = Number(pageRows.find(r => r.slug === 'people/v4-chain-frank')!.id);
        await engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, created_at)
           VALUES
             ($1, $2, 'invested_in', 'Alice backed V4 Chain Corp', 'markdown', $1, '2025-01-05T00:00:00Z'),
             ($2, $3, 'founded', 'founded by Frank', 'markdown', $2, '2025-01-05T00:00:00Z')`,
          [idA, idC, idF],
        );
        const q = 'Who founded the companies that V4 Chain Alice invested in?';
        let controlMeta: Record<string, unknown> | null = null;
        await hybridSearch(engine, q, {
          sourceId: 'default',
          relationalRetrieval: true,
          relationalPlanner: true,
          expansion: false,
          limit: 5,
          onMeta: m => { controlMeta = m as unknown as Record<string, unknown>; },
        });
        expect((controlMeta as Record<string, unknown> | null)?.relational_plan).toMatchObject({ status: 'fired', anchor: 'V4 Chain Alice', answers: 1 });

        let relMeta: Record<string, unknown> | null = null;
        const rows = await hybridSearch(engine, q, {
          since: '2026-03-01',
          sourceId: 'default',
          relationalRetrieval: true,
          relationalPlanner: true,
          expansion: false,
          limit: 5,
          onMeta: m => { relMeta = m as unknown as Record<string, unknown>; },
        });
        expect(rows.map(r => r.slug)).not.toContain('people/v4-chain-frank');
        expect((relMeta as Record<string, unknown> | null)?.relational_plan).toBeUndefined();
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [cleanupSlugs]);
      }
    });

    test('v4 Pass 1 specialist #2: OR-fallback rarity scoping isolates excludePrivate and sourceId/sourceIds under beforeDate', async () => {
      const defaultSlugs: string[] = [];
      const foreignSource = 'v4-rarity-foreign';
      try {
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path, archived) VALUES ($1, 'Foreign Rarity Source', '/tmp/v4-rarity-foreign', false) ON CONFLICT (id) DO NOTHING`,
          [foreignSource],
        );
        await seedDated({
          slug: 'notes/v4-rar-pub',
          title: 'V4 Rarity Public',
          type: 'note',
          body: 'Unique v4rarprivateonly visible note.',
          effectiveDate: '2025-01-10T00:00:00Z',
        });
        defaultSlugs.push('notes/v4-rar-pub');
        for (let i = 1; i <= 15; i++) {
          const slug = `notes/v4-rar-noise-${i}`;
          await seedDated({
            slug,
            title: `V4 Rarity Noise ${i}`,
            type: 'note',
            body: 'v4rarcommon v4rarcommon v4rarcommon v4rarcommon noise.',
            effectiveDate: '2025-01-11T00:00:00Z',
          });
          defaultSlugs.push(slug);
        }
        // Seed 8 pre-cutoff private pages and 8 pre-cutoff foreign-source pages carrying v4rarprivateonly.
        for (let i = 1; i <= 8; i++) {
          const privSlug = `notes/v4-rar-priv-${i}`;
          await seedDated({
            slug: privSlug,
            title: `V4 Rarity Private ${i}`,
            type: 'note',
            body: 'Private v4rarprivateonly note.',
            effectiveDate: '2025-01-12T00:00:00Z',
            frontmatter: { visibility: 'private' },
          });
          defaultSlugs.push(privSlug);

          await seedPage(engine, `notes/v4-rar-for-${i}`, 'Foreign v4rarprivateonly note.', {
            title: `V4 Rarity Foreign ${i}`,
            type: 'note',
            sourceId: foreignSource,
            frontmatter: { effective_date: '2025-01-12T00:00:00Z' },
          });
          await engine.executeRaw(
            `UPDATE pages SET effective_date = '2025-01-12T00:00:00Z' WHERE source_id = $1 AND slug = $2`,
            [foreignSource, `notes/v4-rar-for-${i}`],
          );
        }

        const rowsBySource = await engine.searchKeyword('v4rarcommon v4rarprivateonly', {
          limit: 5,
          orFallback: true,
          beforeDate: '2026-02-02T00:00:00.000Z',
          beforeDateInclusive: false,
          excludePrivate: true,
          sourceId: 'default',
        });
        expect(rowsBySource[0]?.slug).toBe('notes/v4-rar-pub');
        expect(rowsBySource[0]?.keyword_relaxed).toBe(true);
        const rowsBySourceIds = await engine.searchKeyword('v4rarcommon v4rarprivateonly', {
          limit: 5,
          orFallback: true,
          beforeDate: '2026-02-02T00:00:00.000Z',
          beforeDateInclusive: false,
          excludePrivate: true,
          sourceIds: ['default'],
        });
        expect(rowsBySourceIds[0]?.slug).toBe('notes/v4-rar-pub');
        expect(rowsBySourceIds[0]?.keyword_relaxed).toBe(true);
      } finally {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [defaultSlugs]);
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [foreignSource]);
        await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [foreignSource]);
      }
    });
  });
}

describe('date-bounds & Rust store-member temporal fail-closed contracts', () => {
  test('toEpochMicros, isTimezoneLessIso, resolveDateBoundary, cutoffTimestampMs, and dateMicros enforce exact parity', () => {
    expect(toEpochMicros('2026-04-01 00:00:00+00')).toBe(toEpochMicros('2026-04-01T00:00:00Z'));
    expect(toEpochMicros('2026-04-01 00:00:00-05')).toBe(toEpochMicros('2026-04-01T05:00:00Z'));
    expect(toEpochMicros('2026-04-01 00:00:00.000500+00')).toBe(toEpochMicros('2026-04-01T00:00:00Z')! + 500n);
    // Blocker 1: bare YYYY-MM-DD and timezone-less timestamps must be recognized as timezone-less.
    expect(isTimezoneLessIso('2026-01-15')).toBe(true);
    expect(isTimezoneLessIso('2026-01-15T12:00:00')).toBe(true);
    expect(isTimezoneLessIso('2026-01-15T12:00:00Z')).toBe(false);
    expect(isTimezoneLessIso('2026-01-15T12:00:00-05')).toBe(false);
    expect(isTimezoneLessIso('2026-01-15T12:00:00+09:00')).toBe(false);
    // Specialist #1 + Pass 2 specialist #2: date-independent relative duration bounds outside 0001..9999 reject with invalid_params.
    expect(() => resolveDateBoundary('3000y', 'until')).toThrow(/out of range/);
    expect(() => resolveDateBoundary('9999y', 'since')).toThrow(/out of range/);
    // Specialist #2: pre-1970 sub-ms exclusive cutoff floor-divides cleanly.
    expect(cutoffTimestampMs({ beforeDate: '1969-12-31T23:59:59.999500Z', beforeDateInclusive: false })).toBe(-1);
    expect(cutoffTimestampMs({ beforeDate: '1970-01-01T00:00:00.000000Z', beforeDateInclusive: false })).toBe(-1);
    // Red-team #4 + Pass 2 parity: sub-ms past 24:00:00, lowercase t, year 0000, and 7-9 digit half-away-from-zero rounding align across TS and Rust.
    expect(() => resolveDateBoundary('2026-01-01T24:00:00.000001Z', 'until')).toThrow();
    expect(resolveDateBoundary('2026-01-01T24:00:00.000000Z', 'until')).toBe('2026-01-01T24:00:00.000000Z');
    const roundedMicros = BigInt(Date.parse('2026-01-15T12:00:01Z')) * 1000n;
    expect(toEpochMicros('2026-01-15T12:00:00.9999999Z')).toBe(roundedMicros);
    expect(dateMicros('searchKeyword', '2026-01-15T12:00:00.9999999Z')).toBe(roundedMicros.toString());
    expect(dateMicros('searchKeyword', '2026-01-01T12:00:00.123456789Z')).toBe(
      (BigInt(Date.parse('2026-01-01T12:00:00Z')) * 1000n + 123457n).toString(),
    );
    expect(dateMicros('searchKeyword', '2025-12-31t12:00:00z')).toBe(
      (BigInt(Date.parse('2025-12-31T12:00:00Z')) * 1000n).toString(),
    );
    expect(toEpochMicros('0000-01-01T00:00:00Z')).toBeNull();
    expect(() => dateMicros('searchKeyword', '0000-01-01T00:00:00Z')).toThrow();
    expect(() => dateMicros('searchKeyword', '2026-01-01T24:00:00.000001Z')).toThrow();
  });

  test('v4 Pass 1 specialist #1: STORE_MEMBERS.searchKeyword refuses date-bounded rarity probes only when readTermPages runs and rankOrFallbackByRarity rethrows capability refusals', async () => {
    const capErr = capabilityMissing('keyword_search', 'searchKeyword (date-bounded OR fallback rarity)');
    await expect(rankOrFallbackByRarity({
      query: 'alpha beta',
      rows: [],
      limit: 5,
      offset: 0,
      runRare: async () => [],
      readTermPages: async () => { throw capErr; },
    })).rejects.toBe(capErr);

    const stubBrain = {
      getAllConfig: async () => [],
      getConfig: async () => null,
      listAllSources: async () => [{ id: 'default', archived: false }],
      searchKeywordArm: async () => [],
      searchKeywordPages: async () => [],
      keywordRareTermPages: async () => { throw new Error('should not invoke unscoped keywordRareTermPages'); },
    } as never;

    await expect(STORE_MEMBERS.searchKeyword(stubBrain, 'alpha beta', {
      orFallback: true,
      beforeDate: CUTOFF_BOUNDS.beforeDate,
    })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(STORE_MEMBERS.searchKeyword(stubBrain, 'alpha beta', {
      orFallback: true,
      orFill: true,
      afterDate: '2025-01-01T00:00:00.000Z',
    })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    // offset > 0 skips rarity probes in rankOrFallbackByRarity, so date-bounded OR retry should not spuriously refuse.
    await expect(STORE_MEMBERS.searchKeyword(stubBrain, 'alpha beta', {
      orFallback: true,
      offset: 5,
      beforeDate: CUTOFF_BOUNDS.beforeDate,
    })).resolves.toEqual([]);

    // v4 Pass 2 specialist #1 (CRITICAL): Rust keyword/title/page store-members compute stale from unbounded latest_entry_micros;
    // must fail closed when beforeDate is set and any returned row has stale === true, while preserving exact stale === false rows.
    const staleRow = {
      page_id: 1, slug: 'notes/a', title: 'A', type: 'note', source_id: 'default',
      chunk_id: 1, chunk_index: 0, chunk_text: 'alpha', chunk_source: 'compiled_truth', score: 1, stale: true,
    };
    const freshRow = { ...staleRow, stale: false };
    const staleBrainBase = {
      getAllConfig: async () => [],
      getConfig: async () => null,
      listAllSources: async () => [{ id: 'default', archived: false }],
      searchKeywordArm: async () => [staleRow],
      searchKeywordChunks: async () => [staleRow],
      searchKeywordPages: async () => [staleRow],
      searchTitlesAttempts: async () => [{ rows: [staleRow], cut: false }],
    };
    const staleBrain = staleBrainBase as never;
    const freshBrain = {
      ...staleBrainBase,
      searchKeywordArm: async () => [freshRow],
      searchKeywordChunks: async () => [freshRow],
      searchKeywordPages: async () => [freshRow],
      searchTitlesAttempts: async () => [{ rows: [freshRow], cut: false }],
    } as never;
    const beforeOpts = { beforeDate: CUTOFF_BOUNDS.beforeDate, beforeDateInclusive: false };
    await expect(STORE_MEMBERS.searchKeyword(staleBrain, 'alpha', beforeOpts)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(STORE_MEMBERS.searchKeywordChunks(staleBrain, 'alpha', beforeOpts)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(STORE_MEMBERS.searchKeywordPages(staleBrain, 'alpha', beforeOpts, { limit: 5, offset: 0 })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(STORE_MEMBERS.searchTitles(staleBrain, 'A', beforeOpts)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    // Exact stale === false rows under beforeDate stay admitted without refusing.
    expect((await STORE_MEMBERS.searchKeyword(freshBrain, 'alpha', beforeOpts))[0]?.stale).toBe(false);
    expect((await STORE_MEMBERS.searchKeywordChunks(freshBrain, 'alpha', beforeOpts))[0]?.stale).toBe(false);
    expect((await STORE_MEMBERS.searchKeywordPages(freshBrain, 'alpha', beforeOpts, { limit: 5, offset: 0 }))[0]?.stale).toBe(false);
    expect((await STORE_MEMBERS.searchTitles(freshBrain, 'A', beforeOpts))[0]?.stale).toBe(false);
  });

  test('Pass 1 specialist #2: --since-only never passes beforeDate to Rust getEffectiveDates and fails closed on missing rows', async () => {
    const rustMock = {
      getEffectiveDates: async (_refs: unknown, opts?: { beforeDate?: string }) => {
        if (opts?.beforeDate) throw capabilityMissing('pages', 'getEffectiveDates (option beforeDate)');
        return new Map([['default::people/alice', new Date('2026-01-01T00:00:00.000Z')]]);
      },
    } as unknown as BrainEngine;
    await expect(pageSatisfiesDateBoundsExact(
      rustMock,
      { slug: 'people/alice', source_id: 'default', effective_date: new Date('2026-01-01T00:00:00.000Z') },
      { afterDate: '2026-01-01T00:00:00.000Z', afterDateInclusive: true },
    )).resolves.toBe(true);
    await expect(filterRowsByDateBounds(
      rustMock,
      [{ slug: 'people/alice', source_id: 'default' }, { slug: 'people/missing', source_id: 'default' }],
      { afterDate: '2026-01-01T00:00:00.000Z', afterDateInclusive: true },
    )).resolves.toEqual([{ slug: 'people/alice', source_id: 'default' }]);

    // Rust STORE_MEMBERS.getEffectiveDates honors afterDate at microsecond precision without refusing, while still refusing beforeDate.
    const stubBrain = {
      getEffectiveDates: async () => [
        { slug: 'notes/before', source_id: 'default', ts: '2025-12-31T23:59:59.999999Z' },
        { slug: 'notes/exact', source_id: 'default', ts: '2026-01-01T00:00:00.000000Z' },
        { slug: 'notes/after', source_id: 'default', ts: '2026-01-01T00:00:00.000001Z' },
      ],
    } as never;
    const inclusive = await STORE_MEMBERS.getEffectiveDates(
      stubBrain,
      [{ slug: 'notes/before', source_id: 'default' }, { slug: 'notes/exact', source_id: 'default' }, { slug: 'notes/after', source_id: 'default' }],
      { afterDate: '2026-01-01T00:00:00.000000Z', afterDateInclusive: true },
    );
    expect([...inclusive.keys()].sort()).toEqual(['default::notes/after', 'default::notes/exact']);
    const exclusive = await STORE_MEMBERS.getEffectiveDates(
      stubBrain,
      [{ slug: 'notes/before', source_id: 'default' }, { slug: 'notes/exact', source_id: 'default' }, { slug: 'notes/after', source_id: 'default' }],
      { afterDate: '2026-01-01T00:00:00.000000Z', afterDateInclusive: false },
    );
    expect([...exclusive.keys()]).toEqual(['default::notes/after']);
  });

  test('Pass 1 red-team #2 & #6: hybridSearch propagates searchVector capability/datetime errors across salvage arms, and filter-hint/explain_target rethrow capability refusals', async () => {
    const capErr = capabilityMissing('vector_search', 'searchVector (option beforeDate)');
    const dtErr = Object.assign(new Error('date/time field value out of range'), { code: '22008' });
    for (const fatal of [capErr, dtErr]) {
      let vecCalls = 0;
      const stubEngine = {
        getConfig: async () => null,
        getAllConfig: async () => ({}),
        listAllSources: async () => [{ id: 'default' }],
        searchKeyword: async () => [],
        searchTitles: async () => [],
        searchVector: async () => {
          vecCalls += 1;
          if (vecCalls === 1) throw new Error('statement timeout');
          throw fatal;
        },
        getEffectiveDates: async () => new Map(),
        getBacklinkCounts: async () => new Map(),
        getSalienceScores: async () => new Map(),
        getAdjacencyBoosts: async () => new Map(),
        aliasCanonicalRefs: async () => new Set(),
        supersedingPageSlugs: async () => new Map(),
        hasSupersedeEdges: async () => false,
        getContentFlagsByPageIds: async () => new Map(),
        getUnverifiedExtractionPageIds: async () => new Map(),
        resolveAliases: async () => new Map(),
        executeRaw: async () => [{ present: false }],
      } as unknown as BrainEngine;
      await expect(hybridSearch(stubEngine, 'test query', {
        until: '2026-01-01',
        expansion: true,
        expandFn: async () => ['variant query'],
        queryEmbedFn: async () => new Float32Array([1, 0, 0, 0]),
      })).rejects.toBe(fatal);
    }

    // Red-team #6: prepareExplainTarget rethrows capability refusals instead of swallowing.

    const expStub = {
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      listAllSources: async () => [{ id: 'default' }],
      probeTargetRows: async () => { throw capErr; },
    } as unknown as BrainEngine;
    await expect(queryOp.handler(searchCtx(expStub, false), {
      query: 'test',
      until: '2026-01-01',
      explain_target: 'notes/a',
    })).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('applySlotEnds fails closed on unparseable beforeDate', async () => {
    const stubEngine = {
      executeRaw: async () => [{ id: 1, source_id: 'default', entity_slug: 'people/alice-example', fact: 'Alice role is VP', dimension: 'role', value: 'VP', value_hash: 'h', valid_from: '2025-05-01T00:00:00Z', created_at: '2025-05-01T00:00:00Z' }],
    } as unknown as BrainEngine;
    await expect(applySlotEnds(stubEngine, { sourceId: 'default', worldOnly: false, excludePrivate: false }, [{ id: 1, source_id: 'default', entity_slug: 'people/alice-example' }], {
      activeOnly: true,
      beforeDate: 'not-a-valid-timestamp',
    })).rejects.toThrow(/Invalid beforeDate cutoff/);
  });

  test('Rust store-members refuse beforeDate fail-closed with engine_capability_missing', async () => {
    const brain = {} as never;
    const cutoff = { beforeDate: '2026-01-02T00:00:00.000Z', beforeDateInclusive: false };
    const checks: Array<[string, () => Promise<unknown>]> = [
      ['getEffectiveDates', () => STORE_MEMBERS.getEffectiveDates(brain, [{ slug: 'notes/a', source_id: 'default' }], cutoff)],
      ['probePageTypes', () => STORE_MEMBERS.probePageTypes(brain, [['note']], cutoff)],
      ['pagesLinkingTo', () => STORE_MEMBERS.pagesLinkingTo(brain, [1], [2], cutoff)],
      ['supersedingPageSlugs', () => STORE_MEMBERS.supersedingPageSlugs(brain, [1], cutoff)],
      ['getBacklinkCounts', () => STORE_MEMBERS.getBacklinkCounts(brain, [1], cutoff)],
      ['getAdjacencyBoosts', () => STORE_MEMBERS.getAdjacencyBoosts(brain, [1], cutoff)],
      ['getSalienceScores', () => STORE_MEMBERS.getSalienceScores(brain, [{ slug: 'notes/a', source_id: 'default' }], cutoff)],
      ['resolveAliases', () => STORE_MEMBERS.resolveAliases(brain, ['acme'], cutoff)],
      ['readProjectionReadiness', () => STORE_MEMBERS.readProjectionReadiness(brain, cutoff)],
      ['probeTargetRows', () => STORE_MEMBERS.probeTargetRows(brain, 'notes/a', cutoff)],
      ['aliasCanonicalRefs', () => STORE_MEMBERS.aliasCanonicalRefs(brain, [{ slug: 'notes/a', source_id: 'default' }], cutoff)],
      ['countPendingProjectionPages', () => STORE_MEMBERS.countPendingProjectionPages(brain, cutoff, { all: true, types: [], patterns: [], pageIds: [1], exactTopPageId: null, imageArm: false })],
      ['projectionRebuildProgress', () => STORE_MEMBERS.projectionRebuildProgress(brain, cutoff)],
      ['relationalFanout', () => STORE_MEMBERS.relationalFanout(brain, ['people/a'], cutoff)],
      ['relationalChainHop', () => STORE_MEMBERS.relationalChainHop(brain, [1], { ...cutoff, linkTypes: ['works_at'], toward: 'object', subjectTypes: ['person'], objectTypes: ['company'], degreeLinkTypes: ['works_at'], neighborCap: 10 })],
      ['resolveChainAnchorRows', () => STORE_MEMBERS.resolveChainAnchorRows(brain, 'people/a', cutoff)],
      ['slugsEndingIn', () => STORE_MEMBERS.slugsEndingIn(brain, 'default', 'orbitco', cutoff)],
      ['searchTakes', () => STORE_MEMBERS.searchTakes(brain, 'quantum', cutoff)],
      ['searchTakesVector', () => STORE_MEMBERS.searchTakesVector(brain, new Float32Array(4), cutoff)],
    ];
    for (const [name, fn] of checks) {
      await expect(fn(), `Rust store-member ${name} must fail closed on beforeDate`).rejects.toMatchObject({ code: 'engine_capability_missing' });
    }

    // adversarial-native #3: beforeDateInclusive without beforeDate must be ignored (no capability refusal).
    const noopBrain = {
      getEffectiveDates: async () => [],
      getBacklinkCounts: async () => [],
      getAdjacencyBoosts: async () => [],
      supersedingPageSlugs: async () => [],
      resolveAliases: async () => [],
      getSalienceScores: async () => [],
    } as never;
    const noCutoff = { beforeDateInclusive: true };
    await expect(STORE_MEMBERS.getEffectiveDates(noopBrain, [{ slug: 'notes/a', source_id: 'default' }], noCutoff)).resolves.toBeInstanceOf(Map);
    await expect(STORE_MEMBERS.getBacklinkCounts(noopBrain, [1], noCutoff)).resolves.toBeInstanceOf(Map);
    await expect(STORE_MEMBERS.getAdjacencyBoosts(noopBrain, [1], noCutoff)).resolves.toBeInstanceOf(Map);
    await expect(STORE_MEMBERS.supersedingPageSlugs(noopBrain, [1], noCutoff)).resolves.toBeInstanceOf(Map);
    await expect(STORE_MEMBERS.resolveAliases(noopBrain, ['acme'], noCutoff)).resolves.toBeInstanceOf(Map);
    await expect(STORE_MEMBERS.getSalienceScores(noopBrain, [{ slug: 'notes/a', source_id: 'default' }], noCutoff)).resolves.toBeInstanceOf(Map);
  });

  test('Pass 2 #10: fail-soft catch blocks rethrow CapabilityRefusalError instead of swallowing', async () => {
    const capErr = () => Promise.reject(capabilityMissing('raw_sql', 'test'));
    const stubRow = {
      page_id: 1, slug: 'notes/a', title: 'A', type: 'note', source_id: 'default',
      chunk_text: 'x', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false,
    } as import('../../src/core/types.ts').SearchResult;
    const cutoff = { beforeDate: '2026-01-02T00:00:00.000Z', beforeDateInclusive: false };

    await expect(stampContentFlags({ getContentFlagsByPageIds: capErr } as unknown as BrainEngine, [stubRow], cutoff)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(stampUnverifiedExtractions({ getUnverifiedExtractionPageIds: capErr } as unknown as BrainEngine, [stubRow], cutoff)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(runPostFusionStages({
      getBacklinkCounts: capErr, getSalienceScores: async () => new Map(), getEffectiveDates: async () => new Map(),
      getAdjacencyBoosts: async () => new Map(), aliasCanonicalRefs: async () => new Set(), supersedingPageSlugs: async () => new Map(),
      hasSupersedeEdges: async () => false,
    } as unknown as BrainEngine, [{ ...stubRow }], { applyBacklinks: true, salience: 'off', recency: 'off', ...cutoff })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(runPostFusionStages({
      getBacklinkCounts: async () => new Map(), getSalienceScores: capErr, getEffectiveDates: async () => new Map(),
      getAdjacencyBoosts: async () => new Map(), aliasCanonicalRefs: async () => new Set(), supersedingPageSlugs: async () => new Map(),
      hasSupersedeEdges: async () => false,
    } as unknown as BrainEngine, [{ ...stubRow }], { applyBacklinks: false, salience: 'strong', recency: 'off', ...cutoff })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(runPostFusionStages({
      getBacklinkCounts: async () => new Map(), getSalienceScores: async () => new Map(), getEffectiveDates: capErr,
      getAdjacencyBoosts: async () => new Map(), aliasCanonicalRefs: async () => new Set(), supersedingPageSlugs: async () => new Map(),
      hasSupersedeEdges: async () => false,
    } as unknown as BrainEngine, [{ ...stubRow }], { applyBacklinks: false, salience: 'off', recency: 'on', ...cutoff })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(runPostFusionStages({
      getBacklinkCounts: async () => new Map(), getSalienceScores: async () => new Map(), getEffectiveDates: async () => new Map(),
      getAdjacencyBoosts: capErr, aliasCanonicalRefs: async () => new Set(), supersedingPageSlugs: async () => new Map(),
      hasSupersedeEdges: async () => false,
    } as unknown as BrainEngine, [{ ...stubRow }], { applyBacklinks: false, salience: 'off', recency: 'off', graphSignalsEnabled: true, ...cutoff })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(withAliasFanOut({
      getConfig: async () => '2',
      resolveAliases: capErr,
      resolveCaseSensitiveAliases: async () => [],
      findPagesByTitles: async () => [],
      readPageAliasRows: async () => [],
      executeRaw: capErr,
    } as unknown as BrainEngine, [stubRow], 'Acme Corp update', { sourceId: 'default', excludePrivate: false, ...cutoff }, cutoff, () => [])).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(lookupAliasHop({ resolveAliases: capErr } as unknown as BrainEngine, 'Acme Corp', cutoff)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(matchingSavedFacts(searchCtx({
      getConfig: async () => null,
      executeRaw: capErr,
    } as unknown as BrainEngine, false), { sourceId: 'default', ...cutoff }, 'Acme headquarters Seattle')).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(reconcileTypeFilter(searchCtx({
      listAllSources: async () => [{ id: 'default' }],
      getConfig: async () => null,
      executeRaw: capErr,
    } as unknown as BrainEngine, false), { sourceId: 'default', ...cutoff }, false, ['playbook'])).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('Rust-shaped engine (lacks raw_sql): unfiltered calls preserve parity while cutoff-bearing calls fail closed', async () => {
    const capErr = () => Promise.reject(capabilityMissing('raw_sql', 'test'));
    const rustCaps = new Set(['pages', 'keyword_search', 'vector_search', 'links', 'graph', 'facts', 'salience']);
    const rustEngine = {
      capabilities: rustCaps,
      listAllSources: async () => [{ id: 'default' }],
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      resolveAliases: async (_norms: string[], scope?: { beforeDate?: string }) => {
        if (scope?.beforeDate) throw capabilityMissing('pages', 'resolveAliases (option beforeDate)');
        return new Map([['zorbit', [{ slug: 'entities/zorbit', source_id: 'default' }]]]);
      },
      findPagesByTitles: async () => [],
      getPage: async (slug: string, opts?: { beforeDate?: string }) => {
        if (opts?.beforeDate) throw capabilityMissing('pages', 'getPage (option beforeDate)');
        return slug === 'entities/zorbit' ? { id: 1, slug: 'entities/zorbit', title: 'Zorbit', type: 'company', source_id: 'default', compiled_truth: 'Zorbit', timeline: '', frontmatter: {} } : null;
      },
      resolveSlugWithAlias: async (slug: string) => slug,
      readRetirementHop: async () => null,
      findByTitleFuzzy: async () => null,
      resolveCaseSensitiveAliases: capErr,
      readPageAliasRows: capErr,
      readPageTitle: capErr,
      executeRaw: capErr,
      relationalFanout: async (_slugs: string[], opts?: { beforeDate?: string }) => {
        if (opts?.beforeDate) throw capabilityMissing('graph', 'relationalFanout (option beforeDate)');
        return [];
      },
      slugsEndingIn: async (_sourceId: string, _word: string, policy?: { beforeDate?: string; excludePrivate?: boolean }) => {
        if (policy?.beforeDate || policy?.excludePrivate) throw capabilityMissing('pages', 'slugsEndingIn (option policy)');
        return ['companies/orbitco'];
      },
    } as unknown as BrainEngine;
    const stubRow = {
      page_id: 1, slug: 'notes/a', title: 'A', type: 'note', source_id: 'default',
      chunk_text: 'x', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false,
    } as import('../../src/core/types.ts').SearchResult;
    const cutoff = { beforeDate: '2026-01-02T00:00:00.000Z', beforeDateInclusive: false };

    // Unfiltered calls on Rust-shaped engine succeed without triggering raw_sql refusals.
    const entities = await resolveQueryEntities(rustEngine, 'Zorbit', { sourceId: 'default', excludePrivate: true });
    expect(entities.length).toBe(1);
    const fanout = await withAliasFanOut(rustEngine, [stubRow], 'Zorbit', { sourceId: 'default', excludePrivate: true }, {}, () => []);
    expect(fanout.results.length).toBe(1);
    expect(await reconcileTypeFilter(searchCtx(rustEngine, false), { sourceId: 'default' }, true, ['playbook'])).toEqual({ types: ['playbook'] });
    expect((await matchingSavedFacts(searchCtx(rustEngine, false), { sourceId: 'default' }, 'Zorbit headquarters Seattle')).facts).toEqual([]);
    expect(await entitySavedFacts(rustEngine, entities[0]!, { remote: false, excludePrivate: true })).toEqual([]);

    // Same calls WITH beforeDate cutoff fail closed with engine_capability_missing.
    await expect(resolveQueryEntities(rustEngine, 'Zorbit', { sourceId: 'default', excludePrivate: true, ...cutoff })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(withAliasFanOut(rustEngine, [stubRow], 'Zorbit', { sourceId: 'default', excludePrivate: true, ...cutoff }, cutoff, () => [])).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(reconcileTypeFilter(searchCtx(rustEngine, false), { sourceId: 'default', ...cutoff }, true, ['playbook'])).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(matchingSavedFacts(searchCtx(rustEngine, false), { sourceId: 'default', ...cutoff }, 'Zorbit headquarters Seattle')).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(entitySavedFacts(rustEngine, entities[0]!, { remote: false, excludePrivate: true, ...cutoff })).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('B1: expandStructuralNeighbors preserves exact caller dedupOpts on unfiltered Rust-shaped two-pass queries and fails closed with beforeDate', async () => {
    let rawSqlCalls = 0;
    const rustEngine = {
      capabilities: new Set(['pages', 'keyword_search', 'vector_search', 'links', 'graph', 'facts', 'salience']),
      executeRaw: async () => { rawSqlCalls++; throw capabilityMissing('raw_sql', 'executeRaw'); },
    } as unknown as BrainEngine;
    const callerDedup = { maxPerPage: 1, cosineThreshold: 0.77, maxTypeRatio: 0.4 };
    const fused = [{
      page_id: 1, slug: 'code/a', title: 'A', type: 'code', source_id: 'default',
      chunk_text: 'fn a', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false,
    }] as import('../../src/core/types.ts').SearchResult[];
    const req = {
      engine: rustEngine,
      opts: { walkDepth: 1, nearSymbol: 'mod.fn', dedupOpts: callerDedup },
      searchOpts: {},
      limit: 10,
      operators: { hasExclusions: false, cleanQuery: 'a' },
    } as unknown as Parameters<typeof expandStructuralNeighbors>[0];

    const out = await expandStructuralNeighbors(req, fused);
    expect(rawSqlCalls).toBe(0);
    expect(out).toEqual(callerDedup);
    expect((out as Record<string, unknown> | undefined)?.fused).toBeUndefined();
    expect((out as Record<string, unknown> | undefined)?.dedupOpts).toBeUndefined();

    // With beforeDate cutoff, a Rust-shaped engine must fail closed instead of swallowing capability refusal.
    const cutoffReq = { ...req, searchOpts: { beforeDate: '2026-01-02T00:00:00.000Z', beforeDateInclusive: false } } as unknown as Parameters<typeof expandStructuralNeighbors>[0];
    await expect(expandStructuralNeighbors(cutoffReq, fused)).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('B4: empty/whitespace since and until omit beforeDateInclusive/afterDateInclusive and never crash unfiltered Rust store-members', async () => {
    for (const input of [{ until: '' }, { until: '   ' }, { since: '' }, { since: '   ' }, { since: '  ', until: '  ' }]) {
      const bounds = resolveSearchDateBounds(input);
      expect(bounds.beforeDate).toBeUndefined();
      expect(bounds.beforeDateInclusive).toBeUndefined();
      expect(bounds.afterDate).toBeUndefined();
      expect(bounds.afterDateInclusive).toBeUndefined();
    }
    expect(resolveSearchDateBounds({ until: '9999-12-31' })).toEqual({
      afterDate: undefined,
      afterDateInclusive: undefined,
      beforeDate: '9999-12-31T23:59:59.999999Z',
      beforeDateInclusive: true,
    });

    // Passing empty-string date bounds into Rust STORE_MEMBERS must never trigger option beforeDateInclusive/afterDateInclusive refusal.
    const stubBrain = {
      getConfig: async () => null,
      storedSeedId: async () => null,
      getEffectiveDates: async () => [],
      supersedingPageSlugs: async () => [],
      getBacklinkCounts: async () => [],
      getAdjacencyBoosts: async () => [],
      getSalienceScores: async () => [],
      resolveAliases: async () => [],
      probeTargetRows: async () => [],
      aliasCanonicalRefs: async () => [],
      getContentFlagsByPageIds: async () => [],
      getUnverifiedExtractionPageIds: async () => [],
      probePageTypes: async () => ({ present: [true], available: null }),
      readProjectionReadiness: async () => ({ status: 'ready' }),
      searchTakes: async () => [],
      searchTakesVector: async () => [],
    } as never;
    const emptyBounds = resolveSearchDateBounds({ since: '', until: '' });
    const whitespaceBounds = resolveSearchDateBounds({ since: '   ', until: '   ' });
    for (const bounds of [emptyBounds, whitespaceBounds]) {
      await expect(STORE_MEMBERS.getEffectiveDates(stubBrain, [{ slug: 'notes/a', source_id: 'default' }], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.supersedingPageSlugs(stubBrain, [1], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.getBacklinkCounts(stubBrain, [1], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.getAdjacencyBoosts(stubBrain, [1], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.getSalienceScores(stubBrain, [{ slug: 'notes/a', source_id: 'default' }], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.resolveAliases(stubBrain, ['acme'], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.probeTargetRows(stubBrain, 'notes/a', bounds)).resolves.toBeInstanceOf(Array);
      await expect(STORE_MEMBERS.aliasCanonicalRefs(stubBrain, [{ slug: 'notes/a', source_id: 'default' }], bounds)).resolves.toBeInstanceOf(Array);
      await expect(STORE_MEMBERS.getContentFlagsByPageIds(stubBrain, [1], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.getUnverifiedExtractionPageIds(stubBrain, [1], bounds)).resolves.toBeInstanceOf(Map);
      await expect(STORE_MEMBERS.probePageTypes(stubBrain, [['note']], bounds)).resolves.toBeDefined();
      await expect(STORE_MEMBERS.searchTakes(stubBrain, 'quantum', bounds)).resolves.toBeInstanceOf(Array);
      await expect(STORE_MEMBERS.searchTakesVector(stubBrain, new Float32Array(4), bounds)).resolves.toBeInstanceOf(Array);
    }
  });

  test('p4 shadow + adversarial fixes: unfiltered Rust collapseResults, collapseFactReads, collapseHotFacts, and hybrid best-effort stages stay non-fatal while cutoff calls fail closed', async () => {
    const capErr = () => Promise.reject(capabilityMissing('raw_sql', 'test'));
    const rustCaps = new Set(['pages', 'keyword_search', 'vector_search', 'links', 'graph', 'facts', 'salience']);
    let seenSlugsPolicy: unknown = 'uncalled';
    const stubRow = {
      page_id: 1, slug: 'notes/stub', title: 'Stub', type: 'note', source_id: 'default',
      chunk_text: 'See canonical target.', chunk_source: 'compiled_truth' as const, chunk_id: 1, chunk_index: 0, score: 1, stale: false,
    } as import('../../src/core/types.ts').SearchResult;
    const rustStub = {
      capabilities: rustCaps,
      executeRaw: capErr,
      getContentFlagsByPageIds: capErr,
      getUnverifiedExtractionPageIds: capErr,
      getBacklinkCounts: capErr,
      getSalienceScores: capErr,
      getEffectiveDates: capErr,
      getAdjacencyBoosts: capErr,
      aliasCanonicalRefs: async () => new Set<string>(),
      supersedingPageSlugs: async () => new Map(),
      hasSupersedeEdges: async () => false,
      pageCollapseFacts: async () => [{ id: 1, target: 'target', body: null, body_chars: 20, lead: 'See canonical target.' }],
      slugsEndingIn: async (_sourceId: string, _word: string, policy?: unknown) => {
        seenSlugsPolicy = policy;
        if (policy) throw capabilityMissing('pages', 'slugsEndingIn (option policy)');
        return ['notes/target'];
      },
      getPage: async () => null,
    } as unknown as BrainEngine;

    // 1. collapseResults with excludePrivate on unfiltered Rust engine omits policy on slugsEndingIn and does not throw;
    //    cutoff-bearing call still passes policy and fails closed.
    await expect(collapseResults(rustStub, [{ ...stubRow }], { excludePrivate: true })).resolves.toBeInstanceOf(Array);
    expect(seenSlugsPolicy).toBeUndefined();
    await expect(collapseResults(rustStub, [{ ...stubRow }], { excludePrivate: true, beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    // 2. collapseFactReads and collapseHotFacts on unfiltered Rust engine skip raw SQL instead of crashing;
    //    cutoff-bearing calls still fail closed.
    const { collapseFactReads, collapseHotFacts } = await import('../../src/core/facts/capture-dedup.ts');
    const nowDate = new Date('2026-01-01T00:00:00.000Z');
    const unfpFacts = [
      { id: 1, fact: 'Alice leads eng', entity_slug: 'people/alice', attributed_to: null, source_id: 'default', visibility: 'world', created_at: nowDate },
      { id: 2, fact: 'Alice leads eng', entity_slug: 'people/alice', attributed_to: null, source_id: 'default', visibility: 'world', created_at: nowDate },
    ];
    await expect(collapseFactReads(rustStub, unfpFacts)).resolves.toEqual(unfpFacts);
    await expect(collapseFactReads(rustStub, unfpFacts, { beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    const sharedFpFacts = [
      { id: 1, fact: 'Alice works at Acme', entity_slug: 'people/alice', attributed_to: null, created_at: nowDate, fact_fingerprint: 'fp-1' },
      { id: 2, fact: 'Alice works at Acme', entity_slug: 'companies/acme', attributed_to: null, created_at: nowDate, fact_fingerprint: 'fp-1' },
    ];
    await expect(collapseHotFacts(rustStub, 'default', sharedFpFacts)).resolves.toBeInstanceOf(Array);
    await expect(collapseHotFacts(rustStub, 'default', sharedFpFacts, undefined, { beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    // 3. Unfiltered best-effort hybrid stages degrade instead of crashing on capability refusal.
    await expect(stampContentFlags(rustStub, [{ ...stubRow }], { minTrust: 'operator_curated' })).resolves.toBeUndefined();
    await expect(stampUnverifiedExtractions(rustStub, [{ ...stubRow }], { minTrust: 'operator_curated' })).resolves.toBeUndefined();
    await expect(runPostFusionStages(rustStub, [{ ...stubRow }], { applyBacklinks: true, salience: 'strong', recency: 'on', graphSignalsEnabled: true }))
      .resolves.toBeUndefined();

    // 4. Remote PGLite owner-IPC client: hello.capabilities includes 'raw_sql' (lacksRawSql === false),
    //    yet executeRaw and probeTargetRows refuse remote callers with engine_capability_missing.
    //    Unfiltered calls must degrade cleanly while --until cutoff calls fail closed.
    const ipcRemoteStub = {
      capabilities: new Set(['raw_sql', 'pages', 'keyword_search', 'vector_search', 'links', 'graph', 'facts', 'salience']),
      executeRaw: capErr,
      probeTargetRows: capErr,
      listAllSources: async () => [{ id: 'default' }],
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      resolveAliases: capErr,
      resolveCaseSensitiveAliases: capErr,
      findPagesByTitles: capErr,
      readPageAliasRows: capErr,
      getAdjacencyBoosts: capErr,
      listPages: capErr,
      probePageTypes: capErr,
    } as unknown as BrainEngine;
    await expect(collapseFactReads(ipcRemoteStub, unfpFacts)).resolves.toEqual(unfpFacts);
    await expect(collapseFactReads(ipcRemoteStub, unfpFacts, { beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(collapseHotFacts(ipcRemoteStub, 'default', sharedFpFacts)).resolves.toBeInstanceOf(Array);
    await expect(collapseHotFacts(ipcRemoteStub, 'default', sharedFpFacts, undefined, { beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(matchingSavedFacts(searchCtx(ipcRemoteStub, true), { sourceId: 'default' }, 'Alice telemetry'))
      .resolves.toEqual({ facts: [], correctedBy: new Map() });
    await expect(matchingSavedFacts(searchCtx(ipcRemoteStub, true), { sourceId: 'default', beforeDate: '2026-01-02T00:00:00.000Z' }, 'Alice telemetry'))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(entitySavedFacts(ipcRemoteStub, { pages: [{ slug: 'people/alice', source_id: 'default' }], tokens: [0, 0] }, { remote: true, excludePrivate: true }))
      .resolves.toEqual([]);
    await expect(entitySavedFacts(ipcRemoteStub, { pages: [{ slug: 'people/alice', source_id: 'default' }], tokens: [0, 0] }, { remote: true, excludePrivate: true, beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(reconcileTypeFilter(searchCtx(ipcRemoteStub, true), { sourceId: 'default' }, true, ['person']))
      .resolves.toEqual({ types: ['person'] });
    await expect(reconcileTypeFilter(searchCtx(ipcRemoteStub, true), { sourceId: 'default', beforeDate: '2026-01-02T00:00:00.000Z' }, true, ['person']))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
    const { readIdentitySiblings } = await import('../../src/core/mentions/siblings.ts');
    await expect(readIdentitySiblings(ipcRemoteStub, 'default', { slug: 'people/alice', title: 'Alice' }, { excludePrivate: true }))
      .resolves.toEqual({ pages: [], capped: false });
    await expect(readIdentitySiblings(ipcRemoteStub, 'default', { slug: 'people/alice', title: 'Alice' }, { excludePrivate: true, beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(lookupAliasHop(ipcRemoteStub, 'Alice', {})).resolves.toBeNull();
    await expect(lookupAliasHop(ipcRemoteStub, 'Alice', { beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    // 5. Segmented redirect target on remote owner-IPC: pageLeadSource calls executeRaw;
    //    unfiltered collapseResults must degrade to null while --until fails closed.
    const segTarget = {
      id: 2, slug: 'notes/seg-target', title: 'Seg Target', type: 'note', source_id: 'default',
      body_storage: 'segmented', body_bytes: 200_000,
      effective_date: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
      created_at: new Date('2026-01-01T00:00:00.000Z'),
    };
    const ipcSegStub = {
      ...ipcRemoteStub,
      pageCollapseFacts: async () => [{ id: 1, target: 'notes/seg-target', body: null, body_chars: 20, lead: 'See [[notes/seg-target]]' }],
      getPage: async () => segTarget,
      livePageIdsAt: async () => [2],
    } as unknown as BrainEngine;
    await expect(collapseResults(ipcSegStub, [{ ...stubRow }], { excludePrivate: true })).resolves.toBeInstanceOf(Array);
    await expect(collapseResults(ipcSegStub, [{ ...stubRow }], { excludePrivate: true, beforeDate: '2026-01-02T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    // 6. applyIdentityBoosts -> applyAliasMentionBoost: unfiltered Rust member caller or remote client
    //    whose resolveAliases refuses degrades cleanly, while beforeDate fails closed.
    const { applyIdentityBoosts } = await import('../../src/core/search/hybrid/request.ts');
    const idStubEngine = {
      ...ipcRemoteStub,
      generatedPagesIn: async () => new Set<string>(),
      resolveAliases: async () => { throw capabilityMissing('pages', 'resolveAliases'); },
    } as unknown as BrainEngine;
    const baseIdentityReq = {
      engine: idStubEngine,
      query: 'Alice',
      opts: { excludePrivate: true },
      resolvedMode: { title_boost: false, title_qualified: false, relational_planner: false },
      intentWeightingOn: false,
      suggestions: { intent: 'entity' },
      intentWeights: { keywordWeight: 1, vectorWeight: 1, suggestedRecency: null, exactMatchBoost: 1.5 },
    } as unknown as Parameters<typeof applyIdentityBoosts>[0];
    await expect(applyIdentityBoosts({ ...baseIdentityReq, searchOpts: {} } as never, [{ ...stubRow }]))
      .resolves.toBeUndefined();
    await expect(applyIdentityBoosts({ ...baseIdentityReq, searchOpts: { beforeDate: '2026-01-02T00:00:00.000Z' } } as never, [{ ...stubRow }]))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    // 7. p8/red-team#1: date-bounded hybridSearch keeps vectorPoolUnderfill on the live HybridRequest
    //    (not a detached clone) so onMeta receives vector_pool_underfilled diagnostics.
    const vecUnderfillRow = {
      ...stubRow,
      slug: 'notes/underfill-hit',
      title: 'Underfill Hit',
      chunk_text: 'quantum photonics note',
    };
    const vecUnderfillEngine = {
      capabilities: new Set(['raw_sql', 'pages', 'keyword_search', 'vector_search', 'links', 'graph', 'facts', 'salience']),
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      listAllSources: async () => [{ id: 'default' }],
      searchKeyword: async () => [vecUnderfillRow],
      searchTitles: async () => [],
      searchVector: async (_emb: unknown, sOpts?: { onVectorPoolMeta?: (m: unknown) => void }) => {
        sOpts?.onVectorPoolMeta?.({ underfilled: true, returned: 1, target: 40, attempts: 2, retries: 1 });
        return [vecUnderfillRow];
      },
      resolveAliases: async () => new Map(),
      resolveCaseSensitiveAliases: async () => [],
      findPagesByTitles: async () => [],
      readPageAliasRows: async () => [],
      aliasCanonicalRefs: async () => [],
      supersedingPageSlugs: async () => new Map(),
      hasSupersedeEdges: async () => false,
      getBacklinkCounts: async () => new Map(),
      getSalienceScores: async () => new Map(),
      getEffectiveDates: async () => new Map([['default::notes/underfill-hit', '2026-01-01T00:00:00.000Z']]),
      getAdjacencyBoosts: async () => new Map(),
      getContentFlagsByPageIds: async () => new Map(),
      getUnverifiedExtractionPageIds: async () => new Set<number>(),
      pageCollapseFacts: async () => [],
      generatedPagesIn: async () => new Set<string>(),
      executeRaw: async () => [],
    } as unknown as BrainEngine;
    let capturedMeta: Record<string, unknown> | undefined;
    await hybridSearch(vecUnderfillEngine, 'quantum photonics', {
      limit: 5,
      beforeDate: '2026-01-02T00:00:00.000Z',
      queryEmbedFn: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]),
      onMeta: (m) => { capturedMeta = m as unknown as Record<string, unknown>; },
    });
    expect(capturedMeta?.vector_pool_underfilled).toBeDefined();

    // 8. p8/outside-voice#4: unfiltered exact_lookup === 'slug' skips unnecessary slugsEndingIn lookup.
    let bareCalls = 0;
    const exactSlugStub = {
      ...rustStub,
      slugsEndingIn: async () => { bareCalls += 1; return ['notes/target']; },
    } as unknown as BrainEngine;
    await collapseResults(exactSlugStub, [{ ...stubRow, exact_lookup: 'slug' }], {});
    expect(bareCalls).toBe(0);
  });
});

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
