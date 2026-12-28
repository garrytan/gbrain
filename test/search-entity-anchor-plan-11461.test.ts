/**
 * #11461: keep `namedEntity()` off full `pages_source_slug_key` / `pages` scans
 * under remote read policies (with `gbrain_access_origin_hidden_for`).
 *
 * Protects:
 * - Zero-match queries run one statement whose read-policy LATERAL probe executes 0 times; <3-char queries run no SQL.
 * - Matched candidate ids look up `pages` strictly via `pages_pkey` behind an
 *   OFFSET 0 LATERAL fence, so Postgres never flips to scanning all pages via
 *   `pages_source_slug_key` under default GUCs, `enable_incremental_sort = off`,
 *   large candidate id arrays, or generic plans, and never trips JIT from an
 *   overestimated CTE.
 * - Full semantic, visibility, permission, ranking, and remote=true equivalence
 *   with the legacy query across empty, single, nested-title, multiple, private,
 *   readable_by, lineage-restricted, deleted, archived, quarantined, and
 *   multi-source cases.
 *
 * Runs on both PGLite and real Postgres (via test/e2e/search-entity-anchor-plan-11461-postgres.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { applyEntityAnchoring, ENTITY_ANCHORING_KEY, namedEntity } from '../src/core/search/entity-anchor.ts';
import { pageReadFilter } from '../src/core/search/read-policy-sql.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { PageReadScope, SearchResult } from '../src/core/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { page, putPage } from './helpers/pinned-questions-fixture.ts';

interface PlanNode {
  'Node Type': string;
  'Join Type'?: string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Total Cost'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

interface CapturedStatement {
  sql: string;
  params: unknown[];
}

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

function parseExplainJson(rows: Array<{ 'QUERY PLAN': unknown }>): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (Array.isArray(parsed) ? parsed[0] : parsed).Plan as PlanNode;
}

function captureEngine(base: BrainEngine): { proxy: BrainEngine; statements: CapturedStatement[] } {
  const statements: CapturedStatement[] = [];
  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return (sql: string, params: unknown[] = []) => {
          statements.push({ sql, params });
          return target.executeRaw(sql, params);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { proxy, statements };
}

const SOURCES = Array.from({ length: 12 }, (_, i) => `anchor-11461-s${String(i + 1).padStart(2, '0')}`);
const ARCHIVED_SOURCE = 'anchor-11461-archived';
const OUT_OF_SCOPE_SOURCE = 'anchor-11461-ungranted';

const REMOTE_OWNER_LINEAGE_ACCESS = {
  identity: ['member:alice-example'],
  owner: true,
  lineage: true,
  restricted: true,
  hidePrivate: false,
  ownerReadsRestricted: false,
  satisfiedRuleIds: [],
  audienceKindMembers: [],
  privateReadableSources: [],
  privateFactSources: [],
  audience: null,
  audienceIdentities: [],
  actor: null,
} as const;

const REMOTE_NON_OWNER_ACCESS = {
  ...REMOTE_OWNER_LINEAGE_ACCESS,
  owner: false,
  hidePrivate: true,
  lineage: true,
} as const;

async function legacyNamedEntityRows(engine: BrainEngine, query: string, scope: PageReadScope) {
  const params: unknown[] = [query.toLowerCase()];
  const filter = pageReadFilter('p', scope, params, true);
  return engine.executeRaw<{ id: number; slug: string; title: string; type: string | null; source_id: string }>(
    `WITH titled AS MATERIALIZED (SELECT id FROM pages WHERE title IS NOT NULL AND length(title) >= 3 AND strpos($1, lower(title)) > 0)
     SELECT p.id, p.slug, p.title, p.type, p.source_id FROM pages p
     WHERE p.id IN (SELECT id FROM titled) AND ${filter}
     ORDER BY p.source_id, p.slug LIMIT 50`,
    params,
  );
}

for (const backend of testBackends()) describe(`namedEntity read-policy plan #11461 (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
    for (const s of [...SOURCES, OUT_OF_SCOPE_SOURCE]) {
      await engine.executeRaw('INSERT INTO sources (id, name, archived) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING', [s]);
    }
    await engine.executeRaw('INSERT INTO sources (id, name, archived) VALUES ($1, $1, true) ON CONFLICT (id) DO NOTHING', [ARCHIVED_SOURCE]);

    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, frontmatter, compiled_truth)
       SELECT 'anchor-11461-s' || lpad(((g % 12) + 1)::text, 2, '0'),
              CASE WHEN g % 4 = 0 THEN 'events/evt-' || g ELSE 'notes/note-' || g END,
              CASE WHEN g <= 80 THEN 'sharedtoken-' || lpad((g % 4)::text, 2, '0') ELSE 'Synthetic Filler Title ' || g END,
              CASE WHEN g % 4 = 0 THEN 'event' WHEN g % 4 = 1 THEN 'concept' WHEN g % 4 = 2 THEN 'atom' ELSE 'note' END,
              '{}'::jsonb,
              'filler body'
         FROM generate_series(1, 480) g`,
    );

    await putPage(engine, SOURCES[0]!, 'companies/acme-example', page('company', 'acme-example', 'acme-example builds widgets in Lisbon.'));
    await putPage(engine, SOURCES[1]!, 'companies/acme-example-labs', page('company', 'acme-example labs', 'acme-example labs builds sensors in Porto.'));
    await putPage(engine, SOURCES[2]!, 'companies/beta-example', page('company', 'beta-example', 'beta-example builds rotors.'));
    await putPage(engine, SOURCES[0]!, 'notes/building-plan', page('note', 'building', 'Notes about building widgets.'));
    await putPage(engine, SOURCES[0]!, 'notes/acme-update-public', page('note', 'acme public update', 'As of 2026-04-01, acme-example builds widgets in Madrid.', 'date: 2026-04-01\n'));
    await putPage(engine, SOURCES[0]!, 'notes/acme-update-private', page('note', 'acme private update', 'As of 2026-04-10, acme-example builds widgets in HiddenTown.', 'date: 2026-04-10\nvisibility: private\n'));
    await putPage(engine, SOURCES[3]!, 'companies/private-example', page('company', 'private-example', 'Private company notes.', 'visibility: private\n'));
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, frontmatter, page_readers, compiled_truth)
       VALUES ($1, 'companies/bobonly-example', 'bobonly-example', 'company', '{"readable_by":["member:bob-example"]}'::jsonb, ARRAY['member:bob-example']::text[], 'Restricted to bob')`,
      [SOURCES[4]!],
    );
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, frontmatter, compiled_truth)
       VALUES ($1, 'concepts/derived-secret-example', 'derived-secret-example', 'concept', '{"derived_from":["companies/bobonly-example"]}'::jsonb, 'Derived from restricted origin')`,
      [SOURCES[4]!],
    );
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, frontmatter, compiled_truth)
       VALUES ($1, 'companies/quarantined-example', 'quarantined-example', 'company', '{"quarantine":{"reason":"test"}}'::jsonb, 'Quarantined body')`,
      [SOURCES[5]!],
    );
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, frontmatter, compiled_truth, deleted_at)
       VALUES ($1, 'companies/deleted-example', 'deleted-example', 'company', '{}'::jsonb, 'Deleted body', now())`,
      [SOURCES[6]!],
    );
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, frontmatter, compiled_truth)
       VALUES ($1, 'companies/archived-example', 'archived-example', 'company', '{}'::jsonb, 'Archived body')`,
      [ARCHIVED_SOURCE],
    );
    await putPage(engine, OUT_OF_SCOPE_SOURCE, 'companies/ungranted-example', page('company', 'ungranted-example', 'Ungranted source company.'));

    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE sources');
  }, 120_000);

  afterAll(async () => { await close?.(); }, 60_000);

  test('<3-char queries skip SQL and 0-match queries execute 0 read-policy page probes in one statement', async () => {
    await withCallerAccess(REMOTE_OWNER_LINEAGE_ACCESS, async () => {
      const scope: PageReadScope = { sourceIds: SOURCES, excludePrivate: true };

      const shortCap = captureEngine(engine);
      expect(await namedEntity(shortCap.proxy, 'hi', scope)).toBeNull();
      expect(shortCap.statements).toHaveLength(0);

      const missCap = captureEngine(engine);
      expect(await namedEntity(missCap.proxy, 'completely unmatched query xyzzy now', scope)).toBeNull();
      expect(missCap.statements).toHaveLength(1);

      const missPlan = parseExplainJson(
        await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${missCap.statements[0]!.sql}`, missCap.statements[0]!.params),
      );
      const outerPageScans = collectNodes(missPlan).filter(n => n['Relation Name'] === 'pages' && n.Alias === 'p');
      expect(outerPageScans).toHaveLength(1);
      expect(outerPageScans[0]!['Index Name']).toBe('pages_pkey');
      expect(outerPageScans[0]!['Actual Loops']).toBe(0);
    });
  });

  test('matched query probes pages p strictly via pages_pkey inside single-statement LATERAL (never scans pages_source_slug_key)', async () => {
    await withCallerAccess(REMOTE_OWNER_LINEAGE_ACCESS, async () => {
      const scope: PageReadScope = { sourceIds: SOURCES, excludePrivate: true };
      const cap = captureEngine(engine);
      const hit = await namedEntity(cap.proxy, 'What is acme-example building now?', scope);
      expect(hit?.slug).toBe('companies/acme-example');
      expect(cap.statements).toHaveLength(1);

      const policyStmt = cap.statements.find(s => s.sql.includes('read_source') || s.sql.includes('gbrain_access_origin_hidden_for'));
      expect(policyStmt).toBeDefined();

      const assertKeyedPlan = (plan: PlanNode) => {
        const nodes = collectNodes(plan);
        const outerPageScans = nodes.filter(n => n['Relation Name'] === 'pages' && n.Alias === 'p');
        expect(outerPageScans).toHaveLength(1);
        expect(outerPageScans[0]!['Node Type']).toBe('Index Scan');
        expect(outerPageScans[0]!['Index Name']).toBe('pages_pkey');
        expect(nodes.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(false);
        expect(nodes.some(n => n['Node Type'] === 'Merge Join' || n['Join Type'] === 'Semi')).toBe(false);
      };

      const defaultPlan = parseExplainJson(
        await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${policyStmt!.sql}`, policyStmt!.params),
      );
      assertKeyedPlan(defaultPlan);
      if (backend === 'postgres') {
        expect(defaultPlan['Total Cost'] ?? 0).toBeLessThan(10_000);
      }

      const noIncSortPlan = await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL enable_incremental_sort = off');
        return parseExplainJson(
          await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${policyStmt!.sql}`, policyStmt!.params),
        );
      });
      assertKeyedPlan(noIncSortPlan);

      const manyCap = captureEngine(engine);
      await namedEntity(manyCap.proxy, 'sharedtoken-00 sharedtoken-01 sharedtoken-02 sharedtoken-03', scope);
      const manyPolicyStmt = manyCap.statements.find(s => s.sql.includes('read_source'));
      expect(manyPolicyStmt).toBeDefined();
      const manyPlan = await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL enable_incremental_sort = off');
        return parseExplainJson(
          await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${manyPolicyStmt!.sql}`, manyPolicyStmt!.params),
        );
      });
      assertKeyedPlan(manyPlan);

      if (backend === 'postgres') {
        const pgVer = Number((await engine.executeRaw<{ server_version_num: string }>('SHOW server_version_num'))[0]?.server_version_num ?? 0);
        if (pgVer >= 160000) {
          const genericPlan = parseExplainJson(
            await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${policyStmt!.sql}`),
          );
          assertKeyedPlan(genericPlan);
          expect(genericPlan['Total Cost'] ?? 0).toBeLessThan(10_000);
        }
      }
    });
  });

  test('preserves permissions, visibility, lineage, lifecycle, source scope, empty/multiple/nested matches, and ordering equivalence', async () => {
    const scope: PageReadScope = { sourceIds: SOURCES, excludePrivate: true };

    await withCallerAccess(REMOTE_NON_OWNER_ACCESS, async () => {
      expect((await namedEntity(engine, 'What is acme-example building now?', scope))?.slug).toBe('companies/acme-example');
      expect((await namedEntity(engine, 'What is acme-example labs building now?', scope))?.slug).toBe('companies/acme-example-labs');
      expect(await namedEntity(engine, 'Compare acme-example and beta-example now', scope)).toBeNull();
      expect(await namedEntity(engine, 'What is private-example doing now?', scope)).toBeNull();
      expect(await namedEntity(engine, 'What is bobonly-example doing now?', scope)).toBeNull();
      expect(await namedEntity(engine, 'What is derived-secret-example doing now?', scope)).toBeNull();
      expect(await namedEntity(engine, 'What is quarantined-example doing now?', scope)).toBeNull();
      expect(await namedEntity(engine, 'What is deleted-example doing now?', scope)).toBeNull();
      expect(await namedEntity(engine, 'What is archived-example doing now?', { ...scope, sourceIds: [...SOURCES, ARCHIVED_SOURCE] })).toBeNull();
      expect(await namedEntity(engine, 'What is ungranted-example doing now?', scope)).toBeNull();

      const qMany = 'sharedtoken-00 sharedtoken-01 sharedtoken-02 sharedtoken-03';
      const cap = captureEngine(engine);
      await namedEntity(cap.proxy, qMany, scope);
      const policyStmt = cap.statements.find(s => s.sql.includes('read_source'))!;
      const newRows = await engine.executeRaw(policyStmt.sql, policyStmt.params);
      const oldRows = await legacyNamedEntityRows(engine, qMany, scope);
      expect(newRows).toEqual(oldRows);
      expect(newRows).toHaveLength(50);
    });

    await withCallerAccess({ ...REMOTE_NON_OWNER_ACCESS, identity: ['member:bob-example'] }, async () => {
      expect((await namedEntity(engine, 'What is bobonly-example doing now?', scope))?.slug).toBe('companies/bobonly-example');
      expect((await namedEntity(engine, 'What is derived-secret-example doing now?', scope))?.slug).toBe('concepts/derived-secret-example');
      expect(await namedEntity(engine, 'What is private-example doing now?', scope)).toBeNull();
    });

    expect((await namedEntity(engine, 'What is private-example doing now?', { sourceIds: SOURCES, excludePrivate: false }))?.slug).toBe('companies/private-example');
    expect(await namedEntity(engine, 'What is acme-example doing now?', { sourceId: SOURCES[1] })).toBeNull();
    expect((await namedEntity(engine, 'What is acme-example doing now?', { sourceId: SOURCES[0] }))?.slug).toBe('companies/acme-example');

    const anchored = await applyEntityAnchoring(engine, 'Where does acme-example build widgets now?', [] as SearchResult[], { sourceIds: SOURCES, excludePrivate: false });
    expect(anchored.entity).toBe(`${SOURCES[0]}:companies/acme-example`);
    expect(anchored.results.slice(0, 3).map(r => [r.slug, r.entity_anchored])).toEqual([
      ['companies/acme-example', 'entity'],
      ['notes/acme-update-private', 'linked'],
      ['notes/acme-update-public', 'linked'],
    ]);

    await engine.setConfig(ENTITY_ANCHORING_KEY, 'true');
    try {
      const auth = { token: 't', clientId: 'anchor-plan-probe', scopes: ['read'], sourceId: SOURCES[0]!, allowedSources: SOURCES };
      const res = await dispatchToolCall(
        engine,
        'query',
        { query: 'Where does acme-example build widgets now?', limit: 6, expand: false },
        { remote: true, transport: 'stdio', sourceId: SOURCES[0]!, auth, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {} } },
      );
      const text = res.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      expect(text).not.toContain('HiddenTown');
      expect(text).not.toContain('acme-update-private');
      expect(text).toContain('acme-example');
    } finally {
      await engine.setConfig(ENTITY_ANCHORING_KEY, 'false');
    }
  });
});
