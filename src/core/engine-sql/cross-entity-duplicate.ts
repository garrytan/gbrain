/**
 * The candidate reads of `remember`'s cross-entity duplicate notice (facts/cross-entity-duplicate.ts
 * findCrossEntityDuplicates): SQL once for both engines. Each statement is the one the caller sent through `executeRaw`
 * before it became a typed member (`findCrossEntityExactCandidates`, `readFactEmbeddingForDuplicate`,
 * `findCrossEntitySemanticCandidates`), byte for byte, with the same positional parameters
 * (test/cross-entity-duplicate-sql-pin.test.ts).
 */
import type { BrainEngine } from '../engine.ts';
import { factWithdrawalSubjectSql, memberFactAdmitSql, onOwnedMemoryPageSql, withdrawalCoversFactSql } from '../access/member-facts.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { normalizeSlugPrefix } from '../ops/context.ts';
import { privateEntityFilterForCaller, privateFactFilterForReader, remoteProvenanceFloorSql } from '../search/private-visibility.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { factFingerprintsLateralSql, notWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** `EXACT_CANDIDATE_LIMIT`: the exact candidates read before the caller's operator, veto and slot filters. */
export const EXACT_CANDIDATE_LIMIT = 50;

/** The lookup's shape. `excludePrivate` is the remote caller's resolved private-page policy (false for a local caller). */
export interface CrossEntityExactQuery {
  sourceId: string;
  savedId: number;
  /** The saved claim, trimmed. */
  fact: string;
  entitySlug: string | null;
  visibility: 'world' | 'private';
  remote: boolean;
  excludePrivate: boolean;
  memberPageSlug: string | null;
  slugPrefixes?: readonly string[] | null;
  eligibility?: ReadEligibility;
}

/** The semantic stage's shape: the exact lookup plus the saved row's stored embedding and its model. */
export interface CrossEntitySemanticQuery extends CrossEntityExactQuery {
  embeddingModel: string;
  embedding: Float32Array;
}

/** The saved row's stored embedding (the engine's vector form) and model. */
export interface FactEmbeddingForDuplicateRow {
  embedding: unknown;
  embedding_model: string | null;
}

/** `SEMANTIC_CANDIDATE_LIMIT`: the nearest candidates read before the caller's floor, operator, veto and slot filters. */
export const SEMANTIC_CANDIDATE_LIMIT = 20;

/** One exact candidate, newest id first. */
export interface CrossEntityCandidateRow {
  id: number | string;
  entity_slug: string | null;
  source_markdown_slug: string | null;
  fact: string;
  dimension: string | null;
  valid_until: Date | string | null;
  withdrawal_covers_survivor?: boolean;
  embedding?: unknown;
}

export function buildSlugPrefixClause(prefixes: readonly string[] | null | undefined, nextParam: number): { sql: string; params: unknown[] } {
  if (!prefixes) return { sql: '', params: [] };
  const normalized = prefixes.map(normalizeSlugPrefix).filter(p => p !== '');
  if (normalized.length === 0) return { sql: 'AND FALSE', params: [] };
  const p = `$${nextParam}::text[]`;
  const matchCol = (col: string) =>
    `(${col} IS NULL OR EXISTS (SELECT 1 FROM unnest(${p}) pfx WHERE (right(pfx, 1) = '/' AND starts_with(lower(${col}), pfx)) OR (right(pfx, 1) != '/' AND (lower(${col}) = pfx OR starts_with(lower(${col}), pfx || '/')))))`;
  return { sql: `AND ${matchCol('f.entity_slug')} AND ${matchCol('f.source_markdown_slug')}`, params: [normalized] };
}

export function buildVisibilityClause(opts: {
  remote: boolean;
  visibility: 'world' | 'private';
  memberPageSlug: string | null;
  excludePrivate: boolean;
  slugPrefixes: readonly string[] | null | undefined;
  eligibility: ReadEligibility | undefined;
  nextParam: number;
}): { sql: string; params: unknown[] } {
  const parts: string[] = [`AND ${projectionEligibleSql('facts', 'f', opts.eligibility)}`];
  const params: unknown[] = [];
  let paramIdx = opts.nextParam;

  if (opts.memberPageSlug) {
    // Member-page saves enforce live page readers/folder policy (memberFactAdmitSql) plus entity-page restrictions.
    parts.push(`AND f.source_markdown_slug = $${paramIdx++}`);
    params.push(opts.memberPageSlug);
    if (opts.remote) {
      parts.push(`AND ${memberFactAdmitSql('f')}`);
      parts.push(`AND ${privateEntityFilterForCaller('f', true)}`);
    }
  } else {
    parts.push(`AND NOT ${onOwnedMemoryPageSql('f')}`);
    if (opts.remote) {
      parts.push("AND f.visibility = 'world'");
      parts.push(`AND ${privateFactFilterForReader('f', true)}`);
      if (opts.excludePrivate) parts.push(`AND ${remoteProvenanceFloorSql('f')}`);
    } else if (opts.visibility === 'world') {
      parts.push("AND f.visibility = 'world'");
    } else {
      parts.push("AND f.visibility IN ('world', 'private')");
    }
  }

  const pfx = buildSlugPrefixClause(opts.slugPrefixes, paramIdx);
  if (pfx.sql) {
    parts.push(pfx.sql);
    params.push(...pfx.params);
  }
  return { sql: parts.join(' '), params };
}

/** The withdrawal anti-join over the fingerprints computed once per row by `factFingerprintsLateralSql()`. */
export const NOT_WITHDRAWN_SQL = notWithdrawnFactSql({
  subjectSql: withdrawalCoversFactSql('w', 'f'),
  sourceIdExpr: '$1',
  fpExpr: 'fp.fp',
  fpV1Expr: 'fp.fp_v1',
});

/**
 * The semantic stage's coarse distance ceiling: 1 - NEAR_DUPLICATE_THRESHOLD (facts/capture-dedup.ts, 0.92) + 0.01, so the
 * caller's calibrated floor (never below the threshold) still sees every row it could keep.
 */
export const COARSE_DISTANCE_CEILING = 1 - 0.92 + 0.01;

export const SAVED_ROW_ACTIVE_SQL = `EXISTS (
  SELECT 1 FROM facts sf
  WHERE sf.id = $2
    AND sf.source_id = $1
    AND sf.expired_at IS NULL
    AND sf.superseded_by IS NULL
    AND (sf.valid_until IS NULL OR sf.valid_until > now())
)`;

/** The exact candidate statement and its parameters, as the caller built them. */
export function crossEntityExactStatement(q: CrossEntityExactQuery): { sql: string; params: unknown[] } {
  const visExact = buildVisibilityClause({
    remote: q.remote,
    visibility: q.visibility,
    memberPageSlug: q.memberPageSlug,
    excludePrivate: q.excludePrivate,
    slugPrefixes: q.slugPrefixes,
    eligibility: q.eligibility,
    nextParam: 6,
  });
  return {
    sql: `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.dimension, f.valid_until,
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
    params: [q.sourceId, q.savedId, q.entitySlug, q.fact, [...AUDIT_ROW_SOURCES], ...visExact.params],
  };
}

/** The exact candidates of a cross-entity duplicate lookup (see the module docs), newest id first, at most 50, id as a number. */
export async function findCrossEntityExactCandidates(tx: Raw, q: CrossEntityExactQuery): Promise<CrossEntityCandidateRow[]> {
  const { sql, params } = crossEntityExactStatement(q);
  const rows = await tx.executeRaw<CrossEntityCandidateRow>(sql, params, { jitOff: true });
  // postgres.js hands a bigint id back as a BigInt; every engine returns a plain number.
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** The saved row's embedding read, as the caller built it. */
export function factEmbeddingForDuplicateStatement(sourceId: string, savedId: number): { sql: string; params: unknown[] } {
  return {
    sql: `SELECT embedding, embedding_model FROM facts
       WHERE id = $1 AND source_id = $2
         AND expired_at IS NULL AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until > now())`,
    params: [savedId, sourceId],
  };
}

/** The saved row's stored embedding and model while it is active and not superseded, else null. */
export async function readFactEmbeddingForDuplicate(tx: Raw, sourceId: string, savedId: number): Promise<FactEmbeddingForDuplicateRow | null> {
  const { sql, params } = factEmbeddingForDuplicateStatement(sourceId, savedId);
  const [row] = await tx.executeRaw<FactEmbeddingForDuplicateRow>(sql, params);
  return row ?? null;
}

/** The semantic candidate statement and its parameters, as the caller built them. */
export function crossEntitySemanticStatement(q: CrossEntitySemanticQuery): { sql: string; params: unknown[] } {
  const vecLiteral = `[${Array.from(q.embedding).join(',')}]`;
  const visSemantic = buildVisibilityClause({
    remote: q.remote,
    visibility: q.visibility,
    memberPageSlug: q.memberPageSlug,
    excludePrivate: q.excludePrivate,
    slugPrefixes: q.slugPrefixes,
    eligibility: q.eligibility,
    nextParam: 9,
  });
  return {
    sql: `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.dimension, f.valid_until, f.embedding,
              (fp.fp = gbrain_fact_fingerprint($8) AND ((${factWithdrawalSubjectSql('f')} = '*') OR EXISTS (
                SELECT 1 FROM facts sf
                WHERE sf.id = $2 AND sf.source_id = $1
                  AND (${factWithdrawalSubjectSql('sf')} = '*' OR ${factWithdrawalSubjectSql('sf')} = ${factWithdrawalSubjectSql('f')})
              ))) AS withdrawal_covers_survivor
       FROM facts f ${factFingerprintsLateralSql()}
       WHERE f.source_id = $1
         AND f.id != $2
         AND ${SAVED_ROW_ACTIVE_SQL}
         AND f.entity_slug IS DISTINCT FROM $3
         AND f.expired_at IS NULL
         AND f.superseded_by IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.embedding IS NOT NULL
         AND f.embedding_model = $4
         AND f.embedded_text_hash = md5(f.fact)
         AND vector_dims(f.embedding) = $5
         AND (f.embedding <=> $7::vector) <= ${COARSE_DISTANCE_CEILING}
         AND f.source != ALL($6::text[])
         AND ${NOT_WITHDRAWN_SQL}
         ${visSemantic.sql}
       ORDER BY 1 - (f.embedding <=> $7::vector) DESC, f.id DESC
       LIMIT ${SEMANTIC_CANDIDATE_LIMIT}`,
    params: [
      q.sourceId,
      q.savedId,
      q.entitySlug,
      q.embeddingModel,
      q.embedding.length,
      [...AUDIT_ROW_SOURCES],
      vecLiteral,
      q.fact,
      ...visSemantic.params,
    ],
  };
}

/**
 * The near-identical candidates of a cross-entity duplicate lookup: the exact lookup's filters, but rows with a
 * comparable stored embedding (same model, same length, embedded from the current text) instead of the same
 * fingerprint, nearest first, at most 20, with their embedding. `withdrawal_covers_survivor` also needs the same
 * fingerprint. Id as a number.
 */
export async function findCrossEntitySemanticCandidates(tx: Raw, q: CrossEntitySemanticQuery): Promise<CrossEntityCandidateRow[]> {
  const { sql, params } = crossEntitySemanticStatement(q);
  const rows = await tx.executeRaw<CrossEntityCandidateRow>(sql, params, { jitOff: true });
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}
