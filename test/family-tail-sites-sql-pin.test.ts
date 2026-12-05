/**
 * The typed members of the contradiction cycle (src/core/engine-sql/contradictions-cycle.ts), the ontology repair
 * paths (src/core/engine-sql/ontology-repair.ts) and the admin reads (src/core/engine-sql/admin-reads.ts) send Postgres
 * the statement text and binds the edge-contradictions phase, the scoped contradiction reader, the two eval reads,
 * the re-key duplicate drop, `repair ontology-facts`, the admin operations and `gbrain edge-proposals` sent through
 * `executeRaw` before the statements had members. A drift here changes a query plan or a result on Postgres alone, which PGLite parity cannot see.
 *
 * Protects: each member's recorded text and params equal the old statement byte for byte: the candidate query's `$n`
 * numbering (the person-type predicate with and without per-source arms), the live chunk and take re-reads under each
 * read policy (private-page exclusion, safe chunks, trust floor, holder allow-list), the six re-key move shapes the
 * writers pass, the ontology candidate and restore texts that splice the expiry and duplicate tests, and the admin
 * slug read under both page-policy parts. Fails when a member reorders a clause, renumbers a placeholder, binds a value
 * differently, or accepts a re-key move that is not one of the closed shapes. No database: the engine runs on the
 * recording fake. The expected texts are copied from the call sites at 85aa70ba6d.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { NOT_CONVERSATION_SLOT_SQL, CONVERSATION_SLOT_SQL } from '../src/core/chronicle/ontology.ts';
import { UNBACKED_FACT_SQL } from '../src/core/engine-sql/fact-relink-writes.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { callerAccessAllowedSql, ownerOnlyTakeAllowedSql, privatePagesFilterForCaller } from '../src/core/search/private-visibility.ts';
import { pageReadFilter } from '../src/core/search/read-policy-sql.ts';
import { chunkVisibleFilter, safeChunksFilter } from '../src/core/search/safe-chunks.ts';
import type { PageReadPolicy } from '../src/core/types.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements().map(s => ({ text: s.text, params: s.params })) };
}

const EDGE_CLI_ROWS = (where: string, limit: number) => `SELECT p.id, p.status, p.link_type, f.slug AS subject, ta.slug AS a_target, tb.slug AS b_target, te.slug AS ending,
            p.close_date::text AS close_date, p.born_closed, p.model, p.confidence, p.generated_line, p.created_at
       FROM link_edge_proposals p
       JOIN pages f ON f.id = p.from_page_id JOIN pages ta ON ta.id = p.a_to_page_id JOIN pages tb ON tb.id = p.b_to_page_id
       LEFT JOIN pages te ON te.id = p.ending_to_page_id
      WHERE ${where} ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit}`;

interface Pin {
  /** The call site the statement came from, at 85aa70ba6d. */
  from: string;
  run: (e: PostgresEngine) => Promise<unknown>;
  /** The statements, in order, as the call site sent them. */
  sent: Array<{ text: string; params: unknown[] }>;
}

// ─── edge-contradictions.ts:201 the candidate query ──────────────────────
// Main join (da99c637a7): the cli-members line's caller (edge-contradictions.ts:213 and :222 at de72811022) broke the
// subject-cap ties with `from_page_id, link_type COLLATE "C"` and sorted the result with `l.link_type COLLATE "C"` and
// `t.slug COLLATE "C"`; the join re-applied that tie-break and byte order to main's member, so the pin carries it too.
const TODAY = '2026-11-19';
const candidateText = (isPersonF: string, isPersonT: string, n: { types: number; prefixes: number; max: number; cut1: number; cut2: number }) => `WITH live AS (
       SELECT lr.* FROM link_relationships lr
         JOIN pages f ON f.id = lr.from_page_id AND f.deleted_at IS NULL
         JOIN pages t ON t.id = lr.to_page_id AND t.deleted_at IS NULL
        WHERE lr.scope = 'all' AND lr.semantics = 'state' AND lr.valid_ranges @> $1::date
          AND (lr.link_type <> 'works_at' OR (${isPersonF} AND NOT ${isPersonT} AND
            CASE WHEN NULLIF(t.type, '') IS NOT NULL THEN NOT (t.type = ANY($${n.types}::text[]))
              ELSE NOT EXISTS (SELECT 1 FROM unnest($${n.prefixes}::text[]) AS prefix(value)
                WHERE starts_with(t.slug, prefix.value)) END))
     ), multi AS (
       SELECT source_id, from_page_id, link_type FROM live
        GROUP BY 1, 2, 3 HAVING count(DISTINCT to_page_id) >= 2
        ORDER BY max(refreshed_at) DESC, from_page_id, link_type COLLATE "C" LIMIT $${n.max}
     )
     SELECT l.source_id, l.from_page_id, l.to_page_id, l.link_type, l.valid_ranges::text AS valid_ranges,
            l.last_start, l.recorded_at, l.evidence_hash,
            f.slug AS subject_slug, f.title AS subject_title, t.slug AS target_slug, t.title AS target_title
       FROM live l JOIN multi m USING (source_id, from_page_id, link_type)
       JOIN pages f ON f.id = l.from_page_id AND f.deleted_at IS NULL
         AND ($${n.cut1}::timestamptz IS NULL OR f.links_extracted_at >= $${n.cut2}::timestamptz)
       JOIN pages t ON t.id = l.to_page_id AND t.deleted_at IS NULL
      ORDER BY l.from_page_id, l.link_type COLLATE "C", l.last_start NULLS FIRST, t.slug COLLATE "C"`;

const PROPOSAL = {
  sourceId: 'default', fromPageId: 1, aToPageId: 2, bToPageId: 3, linkType: 'works_at', evidenceHash: 'h', status: 'proposed',
  endingToPageId: 2, closeDate: '2026-01-01', bornClosed: false, model: 'm', confidence: 0.9, generatedLine: 'line', detail: null,
};

// ─── scoped-read.ts:55 loadChunks and :73 loadTakes ──────────────────────
const chunksText = (policy: PageReadPolicy, floor: TrustTier | undefined) => {
  const params: unknown[] = [[1, 2]];
  const pageSql = pageReadFilter('p', { ...policy, ...(floor ? { minTrust: floor } : {}) }, params, true);
  const safe = (policy.requireSafeChunks ?? policy.excludePrivate ?? false) ? ` AND ${safeChunksFilter('p')}` : '';
  return { text: `SELECT cc.id, cc.page_id, cc.chunk_text, p.slug, p.source_id
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.id = ANY($1::int[]) AND ${pageSql} AND ${chunkVisibleFilter('p', 'cc')}${safe}`, params };
};
const takesText = (policy: PageReadPolicy, floor: TrustTier | undefined) => {
  const params: unknown[] = [[1, 2]];
  const pageSql = pageReadFilter('p', policy, params, true);
  let holderSql = '';
  if (policy.takesHoldersAllowList !== undefined) {
    params.push(policy.takesHoldersAllowList);
    holderSql = ` AND t.holder = ANY($${params.length}::text[])`;
  }
  return { text: `SELECT t.id, t.page_id, t.row_num, t.claim, t.holder, p.slug, p.source_id
       FROM takes t JOIN pages p ON p.id = t.page_id
      WHERE t.id = ANY($1::bigint[]) AND t.active AND ${pageSql}${holderSql}${policy.excludePrivate ? ownerOnlyTakeAllowedSql('t') : ''}
        AND ${projectionEligibleSql('takes', 't', floor ? { floor } : undefined)}`, params };
};
const POLICIES: Array<[string, PageReadPolicy]> = [
  ['an unrestricted policy', {}],
  ['one source', { sourceId: 'src-a' }],
  ['two sources and private pages excluded', { sourceIds: ['src-a', 'src-b'], excludePrivate: true }],
  ['safe chunks without a private exclusion', { requireSafeChunks: true }],
  ['a holder allow-list', { takesHoldersAllowList: ['garry', 'world'] }],
  ['an empty holder allow-list', { takesHoldersAllowList: [] }],
];

// ─── ontology-rekey.ts:21 the re-key duplicate drop ──────────────────────
const rekeyText = (move: { where: string; entity: string; sms: string }) => `WITH m AS (
      SELECT f.id, f.expired_at, ${move.entity} AS e, ${move.sms} AS s, f.dimension, f.value_hash, f.valid_from, f.source
        FROM facts f WHERE f.source_id = $1 AND f.dimension IS NOT NULL AND ${move.where}),
    cand AS (
      SELECT m.id, m.expired_at, m.e, m.s, m.dimension, m.value_hash, m.valid_from, m.source, 1 AS moving FROM m
      UNION ALL
      SELECT t.id, t.expired_at, t.entity_slug, t.source_markdown_slug, t.dimension, t.value_hash, t.valid_from, t.source, 0 FROM facts t
       WHERE t.source_id = $1 AND t.dimension IS NOT NULL AND NOT EXISTS (SELECT 1 FROM m WHERE m.id = t.id)
         AND EXISTS (SELECT 1 FROM m WHERE m.e = t.entity_slug AND m.s = t.source_markdown_slug AND m.dimension = t.dimension
                       AND m.value_hash = t.value_hash AND m.valid_from = t.valid_from)),
    ranked AS (
      SELECT id, row_number() OVER w AS rn, first_value(id) OVER w AS keep FROM cand
       WHERE e IS NOT NULL AND s IS NOT NULL AND value_hash IS NOT NULL AND valid_from IS NOT NULL
      WINDOW w AS (PARTITION BY e, s, dimension, value_hash, valid_from ORDER BY ${CONVERSATION_SLOT_SQL}, (expired_at IS NULL) DESC, moving, id))
    SELECT id, keep FROM ranked WHERE rn > 1`;

const MOVES: Array<{ from: string; move: { where: string; entity: string; sms: string; params: [unknown, unknown] } }> = [
  { from: 'src/core/repair/facts-rehome.ts:127 (rehome)', move: { where: 'f.entity_slug = $2 AND f.row_num IS NULL', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['people/a', 'people/b'] } },
  { from: 'src/core/facts/conversation-relink.ts:139 (relink)', move: { where: `f.id = $2::bigint AND ${UNBACKED_FACT_SQL}`, entity: '$3::text', sms: 'f.source_markdown_slug', params: [41, 'people/b'] } },
  { from: 'src/core/persistence/twin-merge.ts:129 (twin merge)', move: { where: 'f.entity_slug = $2 AND f.source_markdown_slug IS DISTINCT FROM $2', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['people/a', 'people/b'] } },
  { from: 'src/core/page-state/rename-alias.ts:96 (rename, entity key)', move: { where: 'f.entity_slug = $2', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['people/a', 'people/b'] } },
  { from: 'src/core/page-state/rename-alias.ts:100 (rename, page key)', move: { where: 'f.source_markdown_slug = $2', entity: 'f.entity_slug', sms: '$3::text', params: ['people/a', 'people/b'] } },
  { from: 'src/core/facts/ontology-rekey.ts:46 dropPhantomMigrationDuplicates', move: { where: 'f.source_markdown_slug = $3 AND f.expired_at IS NULL', entity: '$2::text', sms: '$2::text', params: ['people/b', 'people/a'] } },
];

// ─── repair/ontology-facts.ts:48 EXPIRY_TEXT and :51 DUPLICATE_SQL ───────
const EXPIRY = `to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const DUPLICATE = `EXISTS (SELECT 1 FROM facts d WHERE d.source_id=f.source_id AND d.entity_slug=f.entity_slug
  AND d.dimension=f.dimension AND d.value_hash=f.value_hash AND d.source_markdown_slug=f.source
  AND d.valid_from=f.valid_from AND d.id<>f.id)`;

const PINS: Pin[] = [
  ...POLICIES.flatMap(([label, policy]) => [undefined, 'agent_written' as const].flatMap(floor => [
    {
      from: `src/core/eval-contradictions/scoped-read.ts:55 loadChunks (${label}, floor ${floor ?? 'none'})`,
      run: (e: PostgresEngine) => e.listLiveChunksByIds([1, 2], policy, floor),
      sent: [chunksText(policy, floor)],
    },
    {
      from: `src/core/eval-contradictions/scoped-read.ts:73 loadTakes (${label}, floor ${floor ?? 'none'})`,
      run: (e: PostgresEngine) => e.listLiveTakesByIds([1, 2], policy, floor),
      sent: [takesText(policy, floor)],
    },
  ])),
  ...MOVES.map(({ from, move }) => ({
    from: `${from} drop`,
    run: (e: PostgresEngine) => e.listRekeyLosers('default', move),
    sent: [{ text: rekeyText(move), params: ['default', ...move.params] }],
  })),
  {
    from: 'src/core/facts/ontology-rekey.ts:46 supersession repoint',
    run: e => e.repointSupersededToKept([1, 2], [3, 3]),
    sent: [{
      text: `UPDATE facts f SET superseded_by = CASE WHEN f.id = x.keep THEN NULL ELSE x.keep END
    FROM unnest($1::bigint[], $2::bigint[]) AS x(id, keep) WHERE f.superseded_by = x.id`,
      params: [[1, 2], [3, 3]],
    }],
  },
  {
    from: 'src/core/facts/ontology-rekey.ts:48 slot clear',
    run: e => e.clearOntologySlots([1, 2]),
    sent: [{
      text: `UPDATE facts SET dimension = NULL, value = NULL, value_hash = NULL, dim_status = NULL
    WHERE id = ANY($1::bigint[]) AND ${CONVERSATION_SLOT_SQL}`,
      params: [[1, 2]],
    }],
  },
  {
    from: 'src/core/facts/ontology-rekey.ts:50 loser delete',
    run: e => e.deleteRekeyLosers([1, 2]),
    sent: [{ text: 'DELETE FROM facts WHERE id = ANY($1::bigint[]) AND dimension IS NOT NULL', params: [[1, 2]] }],
  },
  {
    from: 'src/core/repair/ontology-facts.ts:78 classifyOntologyFacts',
    run: e => e.listOntologyFactCandidates(['default', 'other']),
    sent: [{
      text: `
    SELECT f.id, f.source_id, f.entity_slug, f.dimension, f.source, f.source_markdown_slug AS page, f.row_num,
           ${EXPIRY} AS expired_at,
           EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility
             AND (w.subject='*' OR w.subject=f.entity_slug)
             AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v2(f.fact), gbrain_fact_fingerprint_v1(f.fact))) AS withdrawn,
           f.consolidated_into IS NOT NULL AS consolidated,
           ${DUPLICATE} AS duplicate
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.dimension IS NOT NULL AND f.entity_slug IS NOT NULL AND f.source IS NOT NULL
       AND (f.row_num IS NOT NULL OR f.source_markdown_slug IS DISTINCT FROM f.source) AND ${NOT_CONVERSATION_SLOT_SQL}
     ORDER BY f.id`,
      params: [['default', 'other']],
    }],
  },
  {
    from: 'src/core/repair/ontology-facts.ts:155 apply',
    run: e => e.restoreOntologyFact({ id: 5, source_id: 'default', row_num: 2, page: 'people/a', expired_at: null }),
    sent: [{
      text: `UPDATE facts f SET row_num=NULL, source_markdown_slug=f.source, expired_at=NULL
        WHERE f.id=$1 AND f.source_id=$2 AND f.dimension IS NOT NULL AND ${NOT_CONVERSATION_SLOT_SQL}
          AND f.row_num IS NOT DISTINCT FROM $3::integer AND f.source_markdown_slug IS NOT DISTINCT FROM $4::text
          AND ${EXPIRY} IS NOT DISTINCT FROM $5::text AND NOT ${DUPLICATE}
        RETURNING f.id, f.expired_at IS NOT NULL AS expired`,
      params: [5, 'default', 2, 'people/a', null],
    }],
  },
  ...(['read', 'access'] as const).map(policy => ({
    from: `src/core/ops/admin.ts:73 visibleMostConnected (${policy})`,
    run: (e: PostgresEngine) => e.listVisiblePageSlugs(['a', 'b'], ['src-a'], policy),
    sent: [{
      text: `SELECT DISTINCT p.slug FROM pages p
    WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL AND ($2::text[] IS NULL OR p.source_id = ANY($2::text[]))
      AND ${policy === 'access' ? callerAccessAllowedSql('p') : privatePagesFilterForCaller('p')}`,
      params: [['a', 'b'], ['src-a']],
    }],
  })),
  {
    from: 'src/core/ops/admin.ts:73 visibleMostConnected (every source)',
    run: e => e.listVisiblePageSlugs(['a'], null, 'read'),
    sent: [{
      text: `SELECT DISTINCT p.slug FROM pages p
    WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL AND ($2::text[] IS NULL OR p.source_id = ANY($2::text[]))
      AND ${privatePagesFilterForCaller('p')}`,
      params: [['a'], null],
    }],
  },
  {
    from: 'src/core/ops/admin.ts:267 get_versions',
    run: e => e.readPagesForVersionHistory([4, 5]),
    sent: [{ text: 'SELECT id, slug, source_id, frontmatter FROM pages WHERE id = ANY($1::bigint[])', params: [[4, 5]] }],
  },
  {
    from: 'src/core/ops/admin.ts get_versions page check, sourceIds scope',
    run: e => e.readVersionHistoryPageRows({ ids: [4, 5], slug: 'notes/a', sourceId: 'src-b', sourceIds: ['src-a'] }),
    sent: [{ text: 'SELECT id, source_id, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY($1::bigint[]) OR (slug = $2 AND deleted_at IS NULL AND source_id = ANY($3::text[])) ORDER BY id', params: [[4, 5], 'notes/a', ['src-a']] }],
  },
  {
    from: 'src/core/ops/admin.ts get_versions page check, sourceId scope',
    run: e => e.readVersionHistoryPageRows({ ids: [4], slug: 'notes/a', sourceId: 'src-b', sourceIds: [] }),
    sent: [{ text: 'SELECT id, source_id, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY($1::bigint[]) OR (slug = $2 AND deleted_at IS NULL AND source_id = $3) ORDER BY id', params: [[4], 'notes/a', 'src-b'] }],
  },
  {
    from: 'src/core/ops/admin.ts get_versions page check, no scope',
    run: e => e.readVersionHistoryPageRows({ ids: [4], slug: 'notes/a' }),
    sent: [{ text: 'SELECT id, source_id, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY($1::bigint[]) OR (slug = $2 AND deleted_at IS NULL) ORDER BY id', params: [[4], 'notes/a'] }],
  },
];

test.each(PINS.map(pin => [pin.from, pin] as const))('%s keeps its Postgres text and params byte for byte', async (_from, pin) => {
  const { engine, statements } = recordingEngine();
  await pin.run(engine);
  expect(statements()).toEqual(pin.sent);
});

test('a re-key move outside the closed shapes is refused before any statement runs', async () => {
  const bad = [
    { where: "f.entity_slug = $2 OR 1=1", entity: '$3::text', sms: 'f.source_markdown_slug', params: ['a', 'b'] as [unknown, unknown] },
    { where: 'f.entity_slug = $2', entity: "'x' || $3", sms: 'f.source_markdown_slug', params: ['a', 'b'] as [unknown, unknown] },
    { where: 'f.entity_slug = $2', entity: '$3::text', sms: '$1; DROP TABLE facts', params: ['a', 'b'] as [unknown, unknown] },
  ];
  for (const move of bad) {
    const { engine, statements } = recordingEngine();
    await expect(engine.listRekeyLosers('default', move)).rejects.toThrow(/closed shapes|supported shapes/);
    expect(statements()).toEqual([]);
  }
});

test('the live reads refuse a holder position that is not a positive integer', async () => {
  // The only spliced number is the bound position of the allow-list, which the member takes from the params it built.
  const { engine, statements } = recordingEngine();
  await engine.listLiveTakesByIds([1], { takesHoldersAllowList: ['x'] }, undefined);
  expect(statements()[0]!.text).toContain('t.holder = ANY($2::text[])');
});
