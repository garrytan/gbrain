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
 *   deleted-page, quarantined, needs_rederive, and below-min-trust facts) plus
 *   `privateFactFilterForReader` (including `privateEntityFilterForCaller` even
 *   on member-page saves), `remoteProvenanceFloorSql`, `onOwnedMemoryPageSql`,
 *   and SQL-level `slugPrefixes` filtering before LIMIT.
 * - Safe withdrawal guidance: flags exact matches where either copy has a
 *   source-wide withdrawal subject (`*`, entity-less or unbacked bare name) so
 *   the notice never recommends a `forget(id)` that would expire the survivor.
 */
import type { BrainEngine } from '../engine.ts';
import { factWithdrawalSubjectSql, onOwnedMemoryPageSql, withdrawalCoversFactSql } from '../access/member-facts.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { normalizeSlugPrefix, slugUnderBoundPrefixes } from '../ops/context.ts';
import { privateFactFilterForReader, remoteProvenanceFloorSql, resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { parseEmbedding } from '../utils.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import { claimsDivergeWithVeto, NEAR_DUPLICATE_THRESHOLD } from './capture-dedup.ts';
import { cosineSimilarity } from './classify.ts';
import { readDedupVetoMode } from './idf-veto.ts';
import { readSupersessionThreshold } from './supersession-threshold.ts';

export interface CrossEntityDuplicateMatch {
  id: number;
  entitySlug: string | null;
  match: 'exact' | 'near_duplicate';
  /** True when forgetting an exact match (or the saved row) writes subject='*' and would also expire the survivor. */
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
  source_wide_withdrawal?: boolean;
  saved_source_wide?: boolean;
  embedding?: unknown;
}

const MAX_MATCHES = 5;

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
}): { sql: string; params: unknown[] } {
  const parts: string[] = [`AND ${projectionEligibleSql('facts', 'f', opts.eligibility)}`];
  const params: unknown[] = [];
  let paramIdx = opts.nextParam;

  if (opts.memberPageSlug) {
    parts.push(`AND f.source_markdown_slug = $${paramIdx++}`);
    params.push(opts.memberPageSlug);
    if (opts.remote) {
      parts.push(`AND ${privateFactFilterForReader('f', true)}`);
      if (opts.excludePrivate) parts.push(`AND ${remoteProvenanceFloorSql('f')}`);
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

const NOT_WITHDRAWN_SQL = `NOT EXISTS (
  SELECT 1 FROM fact_withdrawals w
  WHERE w.source_id = f.source_id AND w.visibility = f.visibility
    AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact))
    AND ${withdrawalCoversFactSql('w', 'f')}
)`;

export async function findCrossEntityDuplicates(
  engine: BrainEngine,
  opts: CrossEntityDuplicateLookupOpts,
): Promise<CrossEntityDuplicateMatch[]> {
  const trimmed = opts.fact.trim();
  if (!trimmed) return [];

  try {
    const excludePrivate = opts.remote ? await resolveExcludePrivatePages(engine, true) : false;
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

    const exactRows = await engine.executeRaw<CandidateRow>(
      `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact,
              (${factWithdrawalSubjectSql('f')} = '*') AS source_wide_withdrawal,
              EXISTS (SELECT 1 FROM facts sf WHERE sf.id = $2 AND sf.source_id = $1 AND ${factWithdrawalSubjectSql('sf')} = '*') AS saved_source_wide
       FROM facts f
       WHERE f.source_id = $1
         AND f.id != $2
         AND f.entity_slug IS DISTINCT FROM $3
         AND f.expired_at IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
         AND gbrain_fact_fingerprint(f.fact) = gbrain_fact_fingerprint($4)
         AND f.source != ALL($5::text[])
         AND ${NOT_WITHDRAWN_SQL}
         ${visExact.sql}
       ORDER BY f.id DESC
       LIMIT ${MAX_MATCHES}`,
      [opts.sourceId, opts.savedId, opts.entitySlug, trimmed, [...AUDIT_ROW_SOURCES], ...visExact.params],
    );

    const matches: CrossEntityDuplicateMatch[] = [];
    const seen = new Set<number>();
    for (const row of exactRows) {
      if (!allowedByPrefixes(row, opts.slugPrefixes)) continue;
      const id = Number(row.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const withdrawalCoversSurvivor = row.source_wide_withdrawal === true || row.saved_source_wide === true;
      matches.push({ id, entitySlug: row.entity_slug, match: 'exact', ...(withdrawalCoversSurvivor ? { withdrawalCoversSurvivor: true } : {}) });
    }
    if (matches.length >= 3) return matches;

    // Semantic near-identical check (reuses the saved row's stored embedding; zero extra provider calls).
    const [savedRow] = await engine.executeRaw<{ embedding: unknown; embedding_model: string | null }>(
      'SELECT embedding, embedding_model FROM facts WHERE id = $1 AND source_id = $2',
      [opts.savedId, opts.sourceId],
    );
    const savedEmbedding = parseEmbedding(savedRow?.embedding);
    const embeddingModel = savedRow?.embedding_model ?? null;
    if (!savedEmbedding || !embeddingModel) return matches;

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
      nextParam: 8,
    });

    const semanticRows = await engine.executeRaw<CandidateRow>(
      `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.embedding
       FROM facts f
       WHERE f.source_id = $1
         AND f.id != $2
         AND f.entity_slug IS DISTINCT FROM $3
         AND f.expired_at IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.embedding IS NOT NULL
         AND f.embedding_model = $4
         AND f.embedded_text_hash = md5(f.fact)
         AND vector_dims(f.embedding) = $5
         AND f.source != ALL($6::text[])
         AND ${NOT_WITHDRAWN_SQL}
         ${visSemantic.sql}
       ORDER BY f.embedding <=> $7::vector
       LIMIT ${MAX_MATCHES}`,
      [
        opts.sourceId,
        opts.savedId,
        opts.entitySlug,
        embeddingModel,
        savedEmbedding.length,
        [...AUDIT_ROW_SOURCES],
        vecLiteral,
        ...visSemantic.params,
      ],
    );

    if (semanticRows.length === 0) return matches;
    const vetoMode = await readDedupVetoMode(engine);
    for (const row of semanticRows) {
      if (matches.length >= MAX_MATCHES) break;
      const id = Number(row.id);
      if (seen.has(id)) continue;
      if (!allowedByPrefixes(row, opts.slugPrefixes)) continue;
      const candEmbedding = parseEmbedding(row.embedding);
      if (!candEmbedding || candEmbedding.length !== savedEmbedding.length) continue;
      const score = cosineSimilarity(savedEmbedding, candEmbedding);
      if (score < floor) continue;
      if (claimsDivergeWithVeto(trimmed, row.fact, { mode: vetoMode })) continue;
      seen.add(id);
      matches.push({ id, entitySlug: row.entity_slug, match: 'near_duplicate' });
    }
    return matches;
  // silent-read-ok: advisory cross-entity duplicate notice is non-blocking; a lookup failure must never fail an already-committed remember
  } catch { // capability-refusal-ok: advisory notice degrades cleanly to omitted notice on any engine
    return [];
  }
}
