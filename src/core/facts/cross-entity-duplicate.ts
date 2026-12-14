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
import { factWithdrawalSubjectSql } from '../access/member-facts.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import {
  buildVisibilityClause,
  type CrossEntityCandidateRow as CandidateRow,
  NOT_WITHDRAWN_SQL,
  SAVED_ROW_ACTIVE_SQL,
} from '../engine-sql/cross-entity-duplicate.ts';
import { slugUnderBoundPrefixes } from '../ops/context.ts';
import { resolveExcludePrivatePages, worldOnlyFacts } from '../search/private-visibility.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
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

const MAX_MATCHES = 5;
const SEMANTIC_CANDIDATE_LIMIT = 20;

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

export async function findCrossEntityDuplicates(
  engine: BrainEngine,
  opts: CrossEntityDuplicateLookupOpts,
): Promise<CrossEntityDuplicateMatch[]> {
  const trimmed = opts.fact.trim();
  if (!trimmed) return [];

  try {
    const excludePrivate = opts.remote ? await resolveExcludePrivatePages(engine, true) : false;
    const memberPageSlug = opts.memberPageSlug ?? null;
    const slotScope = {
      sourceId: opts.sourceId,
      worldOnly: opts.remote ? worldOnlyFacts(true) : opts.visibility === 'world',
      excludePrivate,
      minTrust: opts.eligibility?.floor,
      suppressFlagged: opts.eligibility?.suppressFlagged,
    };

    // The exact candidates: a typed member (engine-sql/cross-entity-duplicate.ts), so a Rust brain answers too.
    const exactRows = await engine.findCrossEntityExactCandidates({
      sourceId: opts.sourceId,
      savedId: opts.savedId,
      fact: trimmed,
      entitySlug: opts.entitySlug,
      visibility: opts.visibility,
      remote: opts.remote,
      excludePrivate,
      memberPageSlug,
      slugPrefixes: opts.slugPrefixes,
      eligibility: opts.eligibility,
    });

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
      ? await applySlotEnds(engine, slotScope, exactFiltered.map(r => ({ ...r, id: Number(r.id), source_id: opts.sourceId })), { activeOnly: true })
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
    const [savedRow] = await engine.executeRaw<{ embedding: unknown; embedding_model: string | null }>(
      `SELECT embedding, embedding_model FROM facts
       WHERE id = $1 AND source_id = $2
         AND expired_at IS NULL AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until > now())`,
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
      nextParam: 9,
    });

    const semanticRows = await engine.executeRaw<CandidateRow>(
      `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact, f.dimension, f.valid_until, f.embedding,
              (gbrain_fact_fingerprint(f.fact) = gbrain_fact_fingerprint($8) AND ((${factWithdrawalSubjectSql('f')} = '*') OR EXISTS (
                SELECT 1 FROM facts sf
                WHERE sf.id = $2 AND sf.source_id = $1
                  AND (${factWithdrawalSubjectSql('sf')} = '*' OR ${factWithdrawalSubjectSql('sf')} = ${factWithdrawalSubjectSql('f')})
              ))) AS withdrawal_covers_survivor
       FROM facts f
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
         AND f.source != ALL($6::text[])
         AND ${NOT_WITHDRAWN_SQL}
         ${visSemantic.sql}
       ORDER BY f.embedding <=> $7::vector
       LIMIT ${SEMANTIC_CANDIDATE_LIMIT}`,
      [
        opts.sourceId,
        opts.savedId,
        opts.entitySlug,
        embeddingModel,
        savedEmbedding.length,
        [...AUDIT_ROW_SOURCES],
        vecLiteral,
        trimmed,
        ...visSemantic.params,
      ],
    );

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
      ? await applySlotEnds(engine, slotScope, semanticFiltered.map(r => ({ ...r, id: Number(r.id), source_id: opts.sourceId })), { activeOnly: true })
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
