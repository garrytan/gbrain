/**
 * #11411: Non-blocking cross-entity duplicate lookup for `remember`.
 *
 * `remember` deduplicates and supersedes only within one entity (by design:
 * "Prefers email" on two people stays two facts). When two sessions file the
 * same standing preference under different entities, surfacing a non-blocking
 * info notice lets the agent keep both if distinct or retire one with `forget`.
 *
 * Design invariants:
 * - Fail-safe: any DB or vector error returns `[]` and never fails `remember`.
 * - Privacy-safe: remote callers inspect only readable `world` facts (enforcing
 *   `privateFactFilterForReader`, `remoteProvenanceFloorSql`, `onOwnedMemoryPageSql`,
 *   and `slugPrefixes`), never leaking private or restricted facts.
 * - Low noise: exact normalized fingerprint matches always run (keyless-safe on
 *   PGLite and Postgres); semantic matches require cosine >= max(calibrated, 0.92)
 *   AND pass `claimsDivergeWithVeto` so differing negations, numbers, dates, or
 *   proper nouns never fire false notices.
 */
import type { BrainEngine } from '../engine.ts';
import { onOwnedMemoryPageSql, withdrawalCoversFactSql } from '../access/member-facts.ts';
import { slugUnderBoundPrefixes } from '../ops/context.ts';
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
}

interface CandidateRow {
  id: number | string;
  entity_slug: string | null;
  source_markdown_slug: string | null;
  fact: string;
  embedding?: unknown;
}

const MAX_MATCHES = 5;

function allowedByPrefixes(row: { entity_slug: string | null; source_markdown_slug: string | null }, prefixes: readonly string[] | null | undefined): boolean {
  if (!prefixes || prefixes.length === 0) return true;
  if (row.entity_slug && !slugUnderBoundPrefixes(prefixes, row.entity_slug)) return false;
  if (row.source_markdown_slug && !slugUnderBoundPrefixes(prefixes, row.source_markdown_slug)) return false;
  return true;
}

function buildVisibilityClause(opts: {
  remote: boolean;
  visibility: 'world' | 'private';
  memberPageSlug: string | null;
  excludePrivate: boolean;
  nextParam: number;
}): { sql: string; params: unknown[] } {
  if (opts.memberPageSlug) {
    return { sql: `AND f.source_markdown_slug = $${opts.nextParam}`, params: [opts.memberPageSlug] };
  }
  const parts: string[] = [`AND NOT ${onOwnedMemoryPageSql('f')}`];
  const params: unknown[] = [];
  if (opts.remote) {
    parts.push("AND f.visibility = 'world'");
    parts.push(`AND ${privateFactFilterForReader('f', true)}`);
    if (opts.excludePrivate) parts.push(`AND ${remoteProvenanceFloorSql('f')}`);
  } else if (opts.visibility === 'world') {
    parts.push("AND f.visibility = 'world'");
  } else {
    parts.push("AND f.visibility IN ('world', 'private')");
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
  try {
    const trimmed = opts.fact.trim();
    if (!trimmed || !Number.isSafeInteger(opts.savedId) || opts.savedId <= 0) return [];
    const memberPageSlug = opts.memberPageSlug ?? null;
    const excludePrivate = opts.remote ? await resolveExcludePrivatePages(engine, true) : false;
    const visExact = buildVisibilityClause({
      remote: opts.remote,
      visibility: opts.visibility,
      memberPageSlug,
      excludePrivate,
      nextParam: 6,
    });

    const exactRows = await engine.executeRaw<CandidateRow>(
      `SELECT f.id, f.entity_slug, f.source_markdown_slug, f.fact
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
      matches.push({ id, entitySlug: row.entity_slug, match: 'exact' });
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
