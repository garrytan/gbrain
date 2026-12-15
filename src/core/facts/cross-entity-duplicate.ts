/**
 * #11411: Non-blocking cross-entity duplicate lookup for `remember`.
 *
 * `remember` deduplicates and supersedes only within one entity (by design:
 * "Prefers email" on two people stays two facts). When two sessions file the
 * same standing preference under different entities, surfacing a non-blocking
 * info notice lets the agent keep both if distinct or retire one safely.
 *
 * Design invariants:
 * - Fail-safe: any DB or vector error returns `[]` and never fails `remember`.
 * - Privacy- and eligibility-safe: applies `projectionEligibleSql` (hiding
 *   deleted-page, quarantined, needs_rederive, and below-min-trust facts),
 *   `privateFactFilterForReader` / `privateEntityFilterForCaller`,
 *   `remoteProvenanceFloorSql`, `onOwnedMemoryPageSql`, and SQL-level
 *   `slugPrefixes` filtering before LIMIT.
 * - Safe withdrawal guidance: flags exact matches where forgetting either copy
 *   shares or wildcards the other copy's withdrawal subject (entity-less,
 *   unbacked bare name, or same owned member page) so the notice never
 *   recommends a `forget(id)` that would expire both copies.
 */
import type { BrainEngine } from '../engine.ts';
import { factWithdrawalSubjectSql, memberFactAdmitSql, onOwnedMemoryPageSql, withdrawalCoversFactSql } from '../access/member-facts.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { normalizeSlugPrefix, slugUnderBoundPrefixes } from '../ops/context.ts';
import { boundedReads } from '../persistence/bounded-reads.ts';
import type { ClaimPhaseClock } from '../persistence/claim-phase.ts';
import { withReadDeadline } from '../read-deadline.ts';
import {
  privateEntityFilterForCaller,
  privateFactFilterForReader,
  remoteProvenanceFloorSql,
  resolveExcludePrivatePages,
  worldOnlyFacts,
} from '../search/private-visibility.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
import { parseEmbedding } from '../utils.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import { claimsDivergeWithVeto, NEAR_DUPLICATE_THRESHOLD } from './capture-dedup.ts';
import { cosineSimilarity } from './classify.ts';
import { readDedupVetoMode } from './idf-veto.ts';
import { readSupersessionThreshold } from './supersession-threshold.ts';
import { factFingerprintsLateralSql, notWithdrawnFactSql } from './withdrawal-join-sql.ts';
import { runHnswFactLookup } from '../engine-sql/hnsw-fact-scan.ts';

export interface CrossEntityDuplicateMatch {
  id: number;
  entitySlug: string | null;
  match: 'exact' | 'near_duplicate';
  /** True when forgetting an exact match (or the saved row) covers both copies' withdrawal subject. */
  withdrawalCoversSurvivor?: boolean;
}

export interface CrossEntityDuplicateLookupOpts {
  sourceId: string;
  savedId: number;
  fact: string;
  entitySlug: string | null;
  visibility: 'world' | 'private';
  remote: boolean;
  memberPageSlug?: string | null;
  slugPrefixes?: readonly string[] | null;
  eligibility?: ReadEligibility;
}

interface CandidateRow {
  id: number | string;
  entity_slug: string | null;
  source_markdown_slug: string | null;
  fact: string;
  dimension: string | null;
  valid_until: Date | string | null;
  withdrawal_covers_survivor?: boolean;
  embedding?: unknown;
}

const MAX_MATCHES = 5;
const EXACT_CANDIDATE_LIMIT = 50;
const SEMANTIC_CANDIDATE_LIMIT = 20;
const COARSE_DISTANCE_CEILING = 1 - NEAR_DUPLICATE_THRESHOLD + 0.01;

function meaningfulOperators(text: string): string {
  return (text.match(/(?:<=|>=|!=|==|[<>≤≥≠=+\-−])/g) ?? []).join(' ');
}

function allowedByPrefixes(row: { entity_slug: string | null; source_markdown_slug: string | null }, prefixes: readonly string[] | null | undefined): boolean {
  if (!prefixes) return true;
  if (prefixes.length === 0) return false;
  if (row.entity_slug && !slugUnderBoundPrefixes(prefixes, row.entity_slug)) return false;
  if (row.source_markdown_slug && !slugUnderBoundPrefixes(prefixes, row.source_markdown_slug)) return false;
  return true;
}

function buildSlugPrefixClause(prefixes: readonly string[] | null | undefined, nextParam: number): { sql: string; params: unknown[] } {
  if (!prefixes) return { sql: '', params: [] };
  const normalized = prefixes.map(normalizeSlugPrefix).filter(p => p !== '');
  if (normalized.length === 0) return { sql: 'AND FALSE', params: [] };
  const p = `$${nextParam}::text[]`;
  const matchCol = (col: string) =>
    `(${col} IS NULL OR EXISTS (SELECT 1 FROM unnest(${p}) pfx WHERE (right(pfx, 1) = '/' AND starts_with(lower(${col}), pfx)) OR (right(pfx, 1) != '/' AND (lower(${col}) = pfx OR starts_with(lower(${col}), pfx || '/')))))`;
  return { sql: `AND ${matchCol('f.entity_slug')} AND ${matchCol('f.source_markdown_slug')}`, params: [normalized] };
}

function buildVisibilityClause(opts: {
  remote: boolean;
  visibility: 'world' | 'private';
  memberPageSlug: string | null;
  excludePrivate: boolean;
  slugPrefixes: readonly string[] | null | undefined;
  eligibility: ReadEligibility | undefined;
  nextParam: number;
}): { sql: string; scalarSql: string; correlatedSql: string; params: unknown[] } {
  const scalarParts: string[] = [];
  const correlatedParts: string[] = [projectionEligibleSql('facts', 'f', opts.eligibility)];
  const params: unknown[] = [];
  let paramIdx = opts.nextParam;

  if (opts.memberPageSlug) {
    // Member-page saves enforce live page readers/folder policy (memberFactAdmitSql) plus entity-page restrictions.
    scalarParts.push(`AND f.source_markdown_slug = $${paramIdx++}`);
    params.push(opts.memberPageSlug);
    if (opts.remote) {
      correlatedParts.push(memberFactAdmitSql('f'));
      correlatedParts.push(privateEntityFilterForCaller('f', true));
    }
  } else {
    scalarParts.push(`AND NOT ${onOwnedMemoryPageSql('f')}`);
    if (opts.remote) {
      scalarParts.push("AND f.visibility = 'world'");
      correlatedParts.push(privateFactFilterForReader('f', true));
      if (opts.excludePrivate) correlatedParts.push(remoteProvenanceFloorSql('f'));
    } else if (opts.visibility === 'world') {
      scalarParts.push("AND f.visibility = 'world'");
    } else {
      scalarParts.push("AND f.visibility IN ('world', 'private')");
    }
  }

  const pfx = buildSlugPrefixClause(opts.slugPrefixes, paramIdx);
  if (pfx.sql) {
    scalarParts.push(pfx.sql);
    params.push(...pfx.params);
  }
  const scalarSql = scalarParts.join(' ');
  const correlatedSql = correlatedParts.join(' AND ');
  return { sql: [scalarSql, `AND ${correlatedSql}`].filter(Boolean).join(' '), scalarSql, correlatedSql, params };
}

const NOT_WITHDRAWN_SQL = notWithdrawnFactSql({
  subjectSql: withdrawalCoversFactSql('w', 'f'),
  sourceIdExpr: '$1',
  fpExpr: 'fp.fp',
  fpV1Expr: 'fp.fp_v1',
});

const NOT_WITHDRAWN_SEMANTIC_SQL = notWithdrawnFactSql({
  subjectSql: withdrawalCoversFactSql('w', 'f'),
  sourceIdExpr: '$1',
  keyMatch: 'equal',
});

const SAVED_ROW_ACTIVE_SQL = `EXISTS (
  SELECT 1 FROM facts sf
  WHERE sf.id = $2
    AND sf.source_id = $1
    AND sf.expired_at IS NULL
    AND sf.superseded_by IS NULL
    AND (sf.valid_until IS NULL OR sf.valid_until > now())
)`;

export async function findCrossEntityDuplicates(
  sourceEngine: BrainEngine,
  opts: CrossEntityDuplicateLookupOpts,
  clock?: ClaimPhaseClock,
): Promise<CrossEntityDuplicateMatch[]> {
  const trimmed = opts.fact.trim();
  if (!trimmed) return [];

  try {
    const engine = boundedReads(sourceEngine, clock);
    const privacy = () => resolveExcludePrivatePages(sourceEngine, true);
    const excludePrivate = !opts.remote ? false : engine === sourceEngine
      ? await privacy()
      : await withReadDeadline(clock?.deadlineAt, privacy, clock?.signal);
    const memberPageSlug = opts.memberPageSlug ?? null;
    const visExact = buildVisibilityClause({
      remote: opts.remote,
      visibility: opts.visibility,
      memberPageSlug,
      excludePrivate,
      slugPrefixes: opts.slugPrefixes,
      eligibility: opts.eligibility,
      nextParam: 6,
    });

    const slotScope = {
      sourceId: opts.sourceId,
      worldOnly: opts.remote ? worldOnlyFacts(true) : opts.visibility === 'world',
      excludePrivate,
      minTrust: opts.eligibility?.floor,
      suppressFlagged: opts.eligibility?.suppressFlagged,
    };

    const exactRows = await engine.executeRaw<CandidateRow>(
      `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.dimension, f.valid_until,
              ((${factWithdrawalSubjectSql('f')} = '*') OR EXISTS (
                SELECT 1 FROM facts sf
                WHERE sf.id = $2 AND sf.source_id = $1
                  AND (${factWithdrawalSubjectSql('sf')} = '*' OR ${factWithdrawalSubjectSql('sf')} = ${factWithdrawalSubjectSql('f')})
              )) AS withdrawal_covers_survivor
       FROM facts f ${factFingerprintsLateralSql()}
       WHERE f.source_id = $1
         AND f.id != $2
         AND ${SAVED_ROW_ACTIVE_SQL}
         AND f.entity_slug IS DISTINCT FROM $3
         AND f.expired_at IS NULL
         AND f.superseded_by IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
         AND gbrain_fact_fingerprint(f.fact) = gbrain_fact_fingerprint($4)
         AND f.source != ALL($5::text[])
         AND ${NOT_WITHDRAWN_SQL}
         ${visExact.sql}
       ORDER BY f.id DESC
       LIMIT ${EXACT_CANDIDATE_LIMIT}`,
      [opts.sourceId, opts.savedId, opts.entitySlug, trimmed, [...AUDIT_ROW_SOURCES], ...visExact.params],
      { jitOff: true },
    );

    const matches: CrossEntityDuplicateMatch[] = [];
    const seen = new Set<number>();
    const savedOps = meaningfulOperators(trimmed);
    const vetoMode = exactRows.length > 0 ? await readDedupVetoMode(engine) : null;
    const exactFiltered = exactRows.filter(row =>
      allowedByPrefixes(row, opts.slugPrefixes)
      && meaningfulOperators(row.fact) === savedOps
      && !(vetoMode && claimsDivergeWithVeto(trimmed, row.fact, { mode: vetoMode })),
    );
    const exactCurrent = exactFiltered.length > 0
      ? await applySlotEnds(engine, slotScope, exactFiltered.map(r => ({ ...r, id: Number(r.id), source_id: opts.sourceId })), { activeOnly: true, requireComplete: true })
      : [];
    for (const row of exactCurrent) {
      if (matches.length >= MAX_MATCHES) break;
      const id = Number(row.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const withdrawalCoversSurvivor = row.withdrawal_covers_survivor === true;
      matches.push({ id, entitySlug: row.entity_slug, match: 'exact', ...(withdrawalCoversSurvivor ? { withdrawalCoversSurvivor: true } : {}) });
    }
    if (matches.length >= 3) return matches;

    // Semantic near-identical check (reuses the saved row's stored embedding; zero extra provider calls).
    // Wrapped separately so a semantic-stage error never drops exact matches already found.
    try {
    const [savedRow] = await engine.executeRaw<{ embedding: unknown; embedding_model: string | null; embedding_type?: string | null; embedding_typmod?: number | string | null }>(
      `SELECT embedding, embedding_model, pg_typeof(embedding)::text AS embedding_type,
              (SELECT a.atttypmod FROM pg_attribute a WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped) AS embedding_typmod
       FROM facts
       WHERE id = $1 AND source_id = $2
         AND expired_at IS NULL AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until > now())`,
      [opts.savedId, opts.sourceId],
    );
    const savedEmbedding = parseEmbedding(savedRow?.embedding);
    const embeddingModel = savedRow?.embedding_model ?? null;
    if (!savedEmbedding || !embeddingModel) return matches;

    const embeddingType = typeof savedRow?.embedding_type === 'string' ? savedRow.embedding_type.toLowerCase() : '';
    const vectorCast = embeddingType === 'halfvec' || embeddingType.endsWith('.halfvec') ? '::halfvec' : '::vector';
    const typmod = savedRow?.embedding_typmod != null ? Number(savedRow.embedding_typmod) : -1;
    const declaredDims = Number.isFinite(typmod) && typmod > 0;

    const calibrated = (await readSupersessionThreshold(engine, embeddingModel, savedEmbedding.length)).threshold;
    const floor = Math.max(calibrated ?? NEAR_DUPLICATE_THRESHOLD, NEAR_DUPLICATE_THRESHOLD);
    const vecLiteral = `[${Array.from(savedEmbedding).join(',')}]`;
    const visSemantic = buildVisibilityClause({
      remote: opts.remote,
      visibility: opts.visibility,
      memberPageSlug,
      excludePrivate,
      slugPrefixes: opts.slugPrefixes,
      eligibility: opts.eligibility,
      nextParam: declaredDims ? 8 : 9,
    });

    const semanticParams: unknown[] = [
      opts.sourceId,
      opts.savedId,
      opts.entitySlug,
      embeddingModel,
      [...AUDIT_ROW_SOURCES],
      vecLiteral,
      trimmed,
      ...(declaredDims ? [] : [savedEmbedding.length]),
      ...visSemantic.params,
    ];

    const visHasMore = buildVisibilityClause({
      remote: opts.remote,
      visibility: opts.visibility,
      memberPageSlug,
      excludePrivate,
      slugPrefixes: opts.slugPrefixes,
      eligibility: opts.eligibility,
      nextParam: declaredDims ? 6 : 7,
    });
    const baseWhere = (dimsClause: string, vis: typeof visSemantic) => `WHERE f.source_id = $1
           AND f.id != $2
           AND ${SAVED_ROW_ACTIVE_SQL}
           AND f.entity_slug IS DISTINCT FROM $3
           AND f.expired_at IS NULL
           AND f.superseded_by IS NULL
           AND (f.valid_until IS NULL OR f.valid_until > now())
           AND f.embedding IS NOT NULL
           AND f.embedding_model = $4
           ${dimsClause}
           AND f.source != ALL($5::text[])
           ${vis.scalarSql}
           AND CASE WHEN (f.embedded_text_hash = md5(f.fact) AND ${vis.correlatedSql} AND ${NOT_WITHDRAWN_SEMANTIC_SQL}) THEN true ELSE false END`;
    const semanticWhere = baseWhere(declaredDims ? '' : 'AND vector_dims(f.embedding) = $8', visSemantic);
    const hasMoreWhere = baseWhere(declaredDims ? '' : 'AND vector_dims(f.embedding) = $6', visHasMore);
    const hasMoreBaseParams: unknown[] = [
      opts.sourceId,
      opts.savedId,
      opts.entitySlug,
      embeddingModel,
      [...AUDIT_ROW_SOURCES],
      ...(declaredDims ? [] : [savedEmbedding.length]),
      ...visHasMore.params,
    ];
    const hasMoreSeenParam = hasMoreBaseParams.length + 1;

    const semanticCandidates = await runHnswFactLookup<CandidateRow & { within_ceiling: boolean }>(
      (sql, params, execOpts) => engine.executeRaw(sql, params, execOpts),
      {
        indexedSql: `SELECT nearest.id, nearest.entity_slug, nearest.source_markdown_slug, nearest.fact, nearest.dimension, nearest.valid_until, nearest.embedding,
                (nearest.distance <= ${COARSE_DISTANCE_CEILING}) AS within_ceiling,
                (gbrain_fact_fingerprint(nearest.fact) = gbrain_fact_fingerprint($7) AND ((${factWithdrawalSubjectSql('nearest')} = '*') OR EXISTS (
                  SELECT 1 FROM facts sf
                  WHERE sf.id = $2 AND sf.source_id = $1
                    AND (${factWithdrawalSubjectSql('sf')} = '*' OR ${factWithdrawalSubjectSql('sf')} = ${factWithdrawalSubjectSql('nearest')})
                ))) AS withdrawal_covers_survivor
         FROM (
           SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.dimension, f.valid_until, f.embedding, f.source_id,
                  (f.embedding <=> $6${vectorCast}) AS distance
           FROM facts f
           ${semanticWhere}
           ORDER BY f.embedding <=> $6${vectorCast}
           FETCH FIRST ${SEMANTIC_CANDIDATE_LIMIT} ROWS WITH TIES
         ) nearest
         ORDER BY nearest.distance ASC, nearest.id DESC
         LIMIT ${SEMANTIC_CANDIDATE_LIMIT}`,
        exactSql: `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.dimension, f.valid_until, f.embedding,
                ((f.embedding <=> $6${vectorCast}) <= ${COARSE_DISTANCE_CEILING}) AS within_ceiling,
                (gbrain_fact_fingerprint(f.fact) = gbrain_fact_fingerprint($7) AND ((${factWithdrawalSubjectSql('f')} = '*') OR EXISTS (
                  SELECT 1 FROM facts sf
                  WHERE sf.id = $2 AND sf.source_id = $1
                    AND (${factWithdrawalSubjectSql('sf')} = '*' OR ${factWithdrawalSubjectSql('sf')} = ${factWithdrawalSubjectSql('f')})
                ))) AS withdrawal_covers_survivor
         FROM facts f
         ${semanticWhere}
         ORDER BY (f.embedding <=> $6${vectorCast}) + 0 ASC, f.id DESC
         LIMIT ${SEMANTIC_CANDIDATE_LIMIT}`,
        params: semanticParams,
        limit: SEMANTIC_CANDIDATE_LIMIT,
        hasMore: {
          sql: `SELECT 1 FROM facts f ${hasMoreWhere} AND f.id <> ALL($${hasMoreSeenParam}::bigint[]) LIMIT 1`,
          params: found => [...hasMoreBaseParams, found.map(r => Number(r.id))],
        },
        jitOff: true,
      },
    );
    const semanticRows = semanticCandidates.filter(r => r.within_ceiling);

    if (semanticRows.length === 0) return matches;
    const semanticVetoMode = vetoMode ?? await readDedupVetoMode(engine);
    const semanticFiltered = semanticRows.filter(row => {
      const id = Number(row.id);
      if (seen.has(id)) return false;
      if (!allowedByPrefixes(row, opts.slugPrefixes)) return false;
      const candEmbedding = parseEmbedding(row.embedding);
      if (!candEmbedding || candEmbedding.length !== savedEmbedding.length) return false;
      if (cosineSimilarity(savedEmbedding, candEmbedding) < floor) return false;
      if (meaningfulOperators(row.fact) !== savedOps) return false;
      if (claimsDivergeWithVeto(trimmed, row.fact, { mode: semanticVetoMode })) return false;
      return true;
    });
    const semanticCurrent = semanticFiltered.length > 0
      ? await applySlotEnds(engine, slotScope, semanticFiltered.map(r => ({ ...r, id: Number(r.id), source_id: opts.sourceId })), { activeOnly: true, requireComplete: true })
      : [];
    for (const row of semanticCurrent) {
      if (matches.length >= MAX_MATCHES) break;
      const id = Number(row.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const withdrawalCoversSurvivor = row.withdrawal_covers_survivor === true;
      matches.push({ id, entitySlug: row.entity_slug, match: 'near_duplicate', ...(withdrawalCoversSurvivor ? { withdrawalCoversSurvivor: true } : {}) });
    }
    return matches;
    // silent-read-ok: preserve exact matches if the optional semantic lookup fails
    } catch { // capability-refusal-ok: degrade to exact matches on any engine
      return matches;
    }
  // silent-read-ok: advisory cross-entity duplicate notice is non-blocking; a lookup failure must never fail an already-committed remember
  } catch { // capability-refusal-ok: advisory notice degrades cleanly to omitted notice on any engine
    return [];
  }
}
