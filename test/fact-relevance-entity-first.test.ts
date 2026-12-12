/**
 * #11283: readUnslottedTransitionRows, readSlotRows, and laterRetractions must
 * narrow and materialize candidate rows for the requested (source_id, entity_slug)
 * pairs via index-backed filters BEFORE evaluating the read policy's privacy
 * anti-joins, while preserving every privacy, visibility, and source-scope rule.
 *
 * Uses synthetic placeholders only. Keyless PGLite (real PostgreSQL planner).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  laterRetractions,
  readSlotRows,
  readUnslottedTransitionRows,
  type FactCandidate,
  type FactPoolScope,
} from '../src/core/search/fact-relevance.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import * as factsRecall from '../src/core/engine-sql/facts-recall.ts';

function spyEngine(engine: PGLiteEngine): { proxy: PGLiteEngine; queries: Array<{ sql: string; params: unknown[] }> } {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const proxy = new Proxy(engine, {
    get(target, prop) {
      const spied = (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return target.executeRaw(sql, params);
      };
      if (prop === 'executeRaw') return spied;
      // The slot readers are typed members (engine-sql/facts-recall.ts); run their statement through the spy.
      if (prop === 'listSlotRows') return (scope: FactPoolScope, slots: Parameters<typeof factsRecall.listSlotRows>[2], opts?: factsRecall.SlotRowsOptions) => factsRecall.listSlotRows(spied as never, scope, slots, opts);
      if (prop === 'readUnslottedTransitionRows') return (q: factsRecall.UnslottedTransitionQuery) => factsRecall.readUnslottedTransitionRows(spied as never, q);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as PGLiteEngine;
  return { proxy, queries };
}

/** Collect every node type and relation/CTE name in an EXPLAIN (FORMAT JSON) plan tree. */
function collectPlanNodes(node: Record<string, unknown>, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  out.push(node);
  const children = node.Plans as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(children)) {
    for (const child of children) collectPlanNodes(child, out);
  }
  return out;
}

describe('#11283: entity-first materialization ahead of privacy anti-joins', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
  });

  test('readUnslottedTransitionRows materializes entity candidates before privacy anti-joins', async () => {
    await engine.executeRaw(`
      INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT 'default', 'people/person-' || g, 'person', 'Person ' || g, 'Bio'
      FROM generate_series(1, 25) g
    `);
    await engine.executeRaw(`
      INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, visibility)
      SELECT 'default', 'people/person-' || ((g % 25) + 1),
             'Person moved to City ' || g, 'fact', 'cli:extract-conversation-facts',
             timestamptz '2026-01-01 00:00:00Z' + (g || ' hours')::interval, 'world'
      FROM generate_series(1, 500) g
    `);
    await engine.executeRaw('ANALYZE facts');
    await engine.executeRaw('ANALYZE pages');

    const { proxy, queries } = spyEngine(engine);
    const scope: FactPoolScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };
    const rows = await readUnslottedTransitionRows(proxy, scope, [
      { source_id: 'default', entity_slug: 'people/person-1' },
    ]);
    expect(rows.length).toBe(20);
    expect(rows.every(r => r.entity_slug === 'people/person-1')).toBe(true);
    expect(queries).toHaveLength(1);

    const { sql, params } = queries[0]!;
    const matIdx = sql.indexOf('AS MATERIALIZED');
    const entityAnyIdx = sql.search(/f\.entity_slug\s*=\s*ANY/);
    const unnestIdx = sql.search(/\(f\.source_id,\s*f\.entity_slug\)\s+IN\s*\(SELECT\s+\*\s+FROM\s+unnest/);
    const policyIdx = sql.search(/NOT EXISTS \(SELECT 1 FROM pages/);
    expect(matIdx).toBeGreaterThanOrEqual(0);
    expect(entityAnyIdx).toBeGreaterThan(matIdx);
    expect(unnestIdx).toBeGreaterThan(matIdx);
    expect(policyIdx).toBeGreaterThan(unnestIdx);

    // Real PostgreSQL planner proof: privacy anti-joins execute on the materialized CTE (20 rows), not all 500 facts.
    const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
      params,
    );
    const nodes = collectPlanNodes(planRow!['QUERY PLAN'][0]!.Plan);
    const cteInit = nodes.find(n => n['Subplan Name'] === 'CTE cand');
    const cteScan = nodes.find(n => n['Node Type'] === 'CTE Scan' && n['CTE Name'] === 'cand');
    const antiJoins = nodes.filter(n => n['Join Type'] === 'Anti');
    expect(cteInit).toBeTruthy();
    expect(cteScan).toBeTruthy();
    expect(antiJoins.length).toBeGreaterThan(0);
    // Every privacy anti-join sees only the narrowed candidate set (20 rows), never the whole 500-row table.
    for (const aj of antiJoins) {
      expect(Number(aj['Actual Rows'])).toBeLessThanOrEqual(20);
    }
  });

  test('readSlotRows (exact and includeScoped) materializes slot candidates before privacy anti-joins', async () => {
    await engine.executeRaw(`
      INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT 'default', 'people/person-' || g, 'person', 'Person ' || g, 'Bio'
      FROM generate_series(1, 20) g
    `);
    await engine.executeRaw(`
      INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, visibility, dimension, value, value_hash)
      SELECT 'default', 'people/person-' || ((g % 20) + 1),
             'Person leads track ' || g, 'fact', 'cli:extract-conversation-facts',
             timestamptz '2026-01-01 00:00:00Z' + (g || ' hours')::interval, 'world',
             CASE WHEN ((g - 1) / 20) % 2 = 0 THEN 'lead' ELSE 'lead:infra' END,
             'track ' || g, md5('track ' || g)
      FROM generate_series(1, 400) g
    `);
    await engine.executeRaw('ANALYZE facts');
    await engine.executeRaw('ANALYZE pages');

    const scope: FactPoolScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };

    // Exact slot match (includeScoped: false)
    {
      const { proxy, queries } = spyEngine(engine);
      const rows = await readSlotRows(proxy, scope, [
        { source_id: 'default', entity_slug: 'people/person-1', dimension: 'lead' },
      ]);
      expect(rows.length).toBe(10);
      expect(rows.every(r => r.dimension === 'lead')).toBe(true);
      expect(queries).toHaveLength(1);
      const { sql, params } = queries[0]!;
      const matIdx = sql.indexOf('AS MATERIALIZED');
      const policyIdx = sql.search(/NOT EXISTS \(SELECT 1 FROM pages/);
      expect(matIdx).toBeGreaterThanOrEqual(0);
      expect(sql.search(/f\.entity_slug\s*=\s*ANY/)).toBeGreaterThan(matIdx);
      expect(sql.search(/f\.dimension\s*=\s*ANY/)).toBeGreaterThan(matIdx);
      expect(policyIdx).toBeGreaterThan(sql.search(/unnest\(/));

      const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
        params,
      );
      const nodes = collectPlanNodes(planRow!['QUERY PLAN'][0]!.Plan);
      expect(nodes.some(n => n['Node Type'] === 'CTE Scan' && n['CTE Name'] === 'cand')).toBe(true);
      for (const aj of nodes.filter(n => n['Join Type'] === 'Anti')) {
        expect(Number(aj['Actual Rows'])).toBeLessThanOrEqual(10);
      }
    }

    // Scoped slot match (includeScoped: true returns both 'lead' and 'lead:infra')
    {
      const { proxy, queries } = spyEngine(engine);
      const rows = await readSlotRows(
        proxy,
        scope,
        [{ source_id: 'default', entity_slug: 'people/person-1', dimension: 'lead' }],
        { includeScoped: true },
      );
      expect(rows.length).toBe(20);
      expect(new Set(rows.map(r => r.dimension))).toEqual(new Set(['lead', 'lead:infra']));
      expect(queries).toHaveLength(1);
      const { sql, params } = queries[0]!;
      const matIdx = sql.indexOf('AS MATERIALIZED');
      const policyIdx = sql.search(/NOT EXISTS \(SELECT 1 FROM pages/);
      expect(matIdx).toBeGreaterThanOrEqual(0);
      expect(sql.search(/f\.entity_slug\s*=\s*ANY/)).toBeGreaterThan(matIdx);
      expect(policyIdx).toBeGreaterThan(sql.search(/unnest\(/));

      const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
        params,
      );
      const nodes = collectPlanNodes(planRow!['QUERY PLAN'][0]!.Plan);
      expect(nodes.some(n => n['Node Type'] === 'CTE Scan' && n['CTE Name'] === 'cand')).toBe(true);
      for (const aj of nodes.filter(n => n['Join Type'] === 'Anti')) {
        expect(Number(aj['Actual Rows'])).toBeLessThanOrEqual(20);
      }
    }
  });

  test('laterRetractions materializes entity candidates before privacy anti-joins', async () => {
    await engine.executeRaw(`
      INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, visibility)
      VALUES
        ('default', 'people/alice-example', 'Alice Example scheduled a keynote in Austin', 'event', 'cli:extract-conversation-facts', '2026-02-01T00:00:00Z', 'world'),
        ('default', 'people/alice-example', 'Alice Example cancelled the keynote in Austin', 'event', 'cli:extract-conversation-facts', '2026-02-05T00:00:00Z', 'world')
    `);
    const [seed] = await engine.executeRaw<FactCandidate>(
      "SELECT id, fact, kind, entity_slug, source_id, source, valid_from, valid_until, created_at, claim_metric, claim_period, source_markdown_slug, visibility, attributed_to, dimension, value, value_hash FROM facts WHERE fact LIKE '%scheduled%'",
    );
    const { proxy, queries } = spyEngine(engine);
    const scope: FactPoolScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };
    const retractions = await laterRetractions(proxy, scope, [{ ...seed!, id: Number(seed!.id), entity: true }]);
    expect(retractions.get(Number(seed!.id))?.length).toBe(1);
    expect(queries).toHaveLength(1);
    const sql = queries[0]!.sql;
    const matIdx = sql.indexOf('AS MATERIALIZED');
    const policyIdx = sql.search(/NOT EXISTS \(SELECT 1 FROM pages/);
    expect(matIdx).toBeGreaterThanOrEqual(0);
    expect(sql.search(/f\.entity_slug\s*=\s*ANY/)).toBeGreaterThan(matIdx);
    expect(policyIdx).toBeGreaterThan(sql.search(/unnest\(/));
  });

  test('preserves exact privacy, reader, visibility, and multi-source pair isolation semantics', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a', 'Source A'), ('source-b', 'Source B')");
    // Public provenance page, private provenance page, reader-restricted provenance page, and private entity page.
    await engine.putPage('meetings/public-sync', { type: 'meeting', title: 'Public Sync', compiled_truth: 'Notes' }, { sourceId: 'source-a' });
    await engine.putPage('meetings/private-sync', {
      type: 'meeting', title: 'Private Sync', compiled_truth: 'Private notes', frontmatter: { visibility: 'private' },
    }, { sourceId: 'source-a' });
    await engine.putPage('meetings/restricted-sync', {
      type: 'meeting', title: 'Restricted Sync', compiled_truth: 'Restricted notes', frontmatter: { readable_by: ['member:bob-example'] },
    }, { sourceId: 'source-a' });
    await engine.putPage('people/secret-entity', {
      type: 'person', title: 'Secret Entity', compiled_truth: 'Secret', frontmatter: { visibility: 'private' },
    }, { sourceId: 'source-a' });
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Public' }, { sourceId: 'source-a' });
    await engine.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Public' }, { sourceId: 'source-b' });

    const insertFact = async (opts: {
      sourceId: string;
      entity: string;
      fact: string;
      provenance: string | null;
      visibility?: 'world' | 'private';
      dimension?: string | null;
      value?: string | null;
      validFrom: string;
    }) => {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, visibility, source_markdown_slug, dimension, value, value_hash)
         VALUES ($1, $2, $3, 'fact', 'cli:extract-conversation-facts', $4::timestamptz, $5, $6, $7, $8, $9)`,
        [
          opts.sourceId,
          opts.entity,
          opts.fact,
          opts.validFrom,
          opts.visibility ?? 'world',
          opts.provenance,
          opts.dimension ?? null,
          opts.value ?? null,
          opts.value ? valueHash(opts.value) : null,
        ],
      );
    };

    // Unslotted transition facts on source-a / alice-example
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice Example moved to Seattle', provenance: 'meetings/public-sync', validFrom: '2026-03-01T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice Example moved to Private City', provenance: 'meetings/private-sync', validFrom: '2026-03-02T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice Example moved to Restricted City', provenance: 'meetings/restricted-sync', validFrom: '2026-03-03T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice Example moved to Hidden Visibility City', provenance: 'meetings/public-sync', visibility: 'private', validFrom: '2026-03-04T00:00:00Z' });
    // Fact about private entity page (even from public provenance)
    await insertFact({ sourceId: 'source-a', entity: 'people/secret-entity', fact: 'Secret Entity moved to Zurich', provenance: 'meetings/public-sync', validFrom: '2026-03-05T00:00:00Z' });
    // Cross-source decoy rows to verify pair isolation: (source-a, bob) and (source-b, alice) must NOT match when asking for (source-a, alice) and (source-b, bob).
    await insertFact({ sourceId: 'source-a', entity: 'people/bob-example', fact: 'Bob Example moved to Cross Source A', provenance: 'meetings/public-sync', validFrom: '2026-03-06T00:00:00Z' });
    await insertFact({ sourceId: 'source-b', entity: 'people/alice-example', fact: 'Alice Example moved to Cross Source B', provenance: null, validFrom: '2026-03-06T00:00:00Z' });
    await insertFact({ sourceId: 'source-b', entity: 'people/bob-example', fact: 'Bob Example moved to Denver', provenance: null, validFrom: '2026-03-07T00:00:00Z' });

    // Slotted facts with same privacy matrix
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice lives in Portland', provenance: 'meetings/public-sync', dimension: 'location', value: 'Portland', validFrom: '2026-02-01T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice lives in Secret Town', provenance: 'meetings/private-sync', dimension: 'location', value: 'Secret Town', validFrom: '2026-02-02T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice lives in Restricted Town', provenance: 'meetings/restricted-sync', dimension: 'location', value: 'Restricted Town', validFrom: '2026-02-03T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/alice-example', fact: 'Alice lives in Private Fact Town', provenance: 'meetings/public-sync', visibility: 'private', dimension: 'location', value: 'Private Fact Town', validFrom: '2026-02-04T00:00:00Z' });
    await insertFact({ sourceId: 'source-a', entity: 'people/secret-entity', fact: 'Secret Entity lives in Basel', provenance: 'meetings/public-sync', dimension: 'location', value: 'Basel', validFrom: '2026-02-05T00:00:00Z' });

    const remoteScope: FactPoolScope = { sourceIds: ['source-a', 'source-b'], worldOnly: true, excludePrivate: true };
    const transitionRows = await readUnslottedTransitionRows(engine, remoteScope, [
      { source_id: 'source-a', entity_slug: 'people/alice-example' },
      { source_id: 'source-a', entity_slug: 'people/secret-entity' },
      { source_id: 'source-b', entity_slug: 'people/bob-example' },
    ]);
    expect(transitionRows.map(r => r.fact)).toEqual([
      'Alice Example moved to Seattle',
      'Bob Example moved to Denver',
    ]);

    // Unauthorized member still cannot read private or bob-only restricted provenance.
    const charlieRows = await withCallerAccess({ identity: ['member:charlie-example'], actor: { system: 'test', external_id: 'charlie', member: 'charlie-example' } }, () =>
      readUnslottedTransitionRows(engine, remoteScope, [
        { source_id: 'source-a', entity_slug: 'people/alice-example' },
      ]),
    );
    expect(charlieRows.map(r => r.fact)).toEqual(['Alice Example moved to Seattle']);

    // Scope confinement: requesting source-b when scope only allows source-a returns nothing from source-b.
    const confined = await readUnslottedTransitionRows(engine, { sourceIds: ['source-a'], worldOnly: true, excludePrivate: true }, [
      { source_id: 'source-b', entity_slug: 'people/bob-example' },
    ]);
    expect(confined).toEqual([]);

    // Local unrestricted caller (excludePrivate: false, worldOnly: false) sees all four alice-example rows + secret-entity.
    const localTransitionRows = await readUnslottedTransitionRows(engine, { sourceIds: ['source-a'], worldOnly: false, excludePrivate: false }, [
      { source_id: 'source-a', entity_slug: 'people/alice-example' },
      { source_id: 'source-a', entity_slug: 'people/secret-entity' },
    ]);
    expect(localTransitionRows).toHaveLength(5);

    // Same privacy guarantees on readSlotRows.
    const remoteSlots = await readSlotRows(engine, { sourceIds: ['source-a'], worldOnly: true, excludePrivate: true }, [
      { source_id: 'source-a', entity_slug: 'people/alice-example', dimension: 'location' },
      { source_id: 'source-a', entity_slug: 'people/secret-entity', dimension: 'location' },
    ]);
    expect(remoteSlots.map(r => r.value)).toEqual(['Portland']);

    const localSlots = await readSlotRows(engine, { sourceIds: ['source-a'], worldOnly: false, excludePrivate: false }, [
      { source_id: 'source-a', entity_slug: 'people/alice-example', dimension: 'location' },
      { source_id: 'source-a', entity_slug: 'people/secret-entity', dimension: 'location' },
    ]);
    expect(localSlots).toHaveLength(5);
  });
});
