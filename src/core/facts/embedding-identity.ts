import type { BrainEngine } from '../engine.ts';
import { embedSkippedByOwnerSql } from '../embed-skip.ts';
import { factProvenanceSlugSql } from './provenance-slug-sql.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
export { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import { EMBED_MAX_CHARS } from '../ai/embed-batch-plan.ts';
import { estimateTokens } from '../chunkers/token-estimate.ts';
import { factFingerprintsLateralSql, notWithdrawnFactSql } from './withdrawal-join-sql.ts';
import { ownedMemorySubjectSql, withdrawalCoversRowSplitSql } from './withdrawal-schema.ts';

// The canonical rule for whether a withdrawal covers a fact (access/member-facts.ts withdrawalCoversFactSql), so a claim
// forgotten on the scope page or on an unbacked name key is never sent to the embedding provider again. It is split so
// each anti-join keeps its fact_withdrawals_pkey probe (withdrawalCoversRowSplitSql).
const WITHDRAWAL_COVERS = withdrawalCoversRowSplitSql('w', 'f');

export const retainedFactEmbeddingBase = `f.expired_at IS NULL AND f.superseded_by IS NULL
  AND (f.valid_until IS NULL OR f.valid_until>now())
  AND NOT (f.source = ANY($2::text[]))`;

/**
 * No withdrawal outside an owned memory page has fact `f`'s source, visibility and fingerprint `fpExpr`: the unbacked-
 * entity arm for a fact on a name with no page. It leaves out subjectReachesUnbacked's NOT keyed test: a withdrawal
 * the keyed arms reach is caught by the keyed anti-join first. The sublink is uncorrelated, so the planner reads the
 * ledger once into a hash and probes it per fact, but only while that hash fits in hash memory (work_mem x
 * hash_mem_multiplier). When it does not fit, Postgres re-runs the ledger scan for each gated fact. At the default
 * work_mem (4MB), 60k ledger rows take 2.6 s scoped and 6.0 s whole-brain (1.9 s on master), and 120k rows reach the
 * fail-closed timeout (over 60 s; nothing is sent and nothing is lost). The tracked follow-up is a
 * fact_withdrawals (source_id, visibility, fact_hash) index built with CREATE INDEX CONCURRENTLY.
 * The gate in front keeps facts on a page-qualified or backed name from probing it at all.
 * A scoped caller names its source (sourceIdExpr) or its nullable source parameter (sourceParam), so the hash, or each
 * rescan, holds only that source's withdrawals.
 */
function unbackedLedgerMissSql(fpExpr: string, scope: { sourceIdExpr?: string; sourceParam?: string }): string {
  const sourceFilter = scope.sourceIdExpr ? ` AND wu.source_id = ${scope.sourceIdExpr}`
    : scope.sourceParam ? ` AND (${scope.sourceParam}::text IS NULL OR wu.source_id = ${scope.sourceParam})` : '';
  return `NOT COALESCE((f.source_id, f.visibility, ${fpExpr}) IN (SELECT wu.source_id, wu.visibility, wu.fact_hash
    FROM fact_withdrawals wu WHERE NOT ${ownedMemorySubjectSql('wu.subject')}${sourceFilter}), false)`;
}

// #6960 / #11350: one anti-join per fingerprint. Bulk scans pass fpAlias
// (paired with factFingerprintsLateralSql) and use keyMatch: 'distinct' so
// w.fact_hash is the sole hash-/merge-joinable equality on unanalyzed
// fact_withdrawals tables; point UPDATEs and correlated SubPlans omit fpAlias
// and keep '=' so fact_withdrawals_pkey keeps its (source_id, visibility)
// index prefix. A bulk ('distinct') scan gates the unbacked-entity arm on the
// fact and tests it with an uncorrelated sublink: while the ledger hash fits in
// hash memory it is read once, else it is rescanned per gated fact. Only a fact
// on a name with no page probes it (unbackedLedgerMissSql).
// The bounded '=' probes keep the gate outside too (withdrawalCoversRowSplitSql).
export function notWithdrawnEmbeddingFactSql(
  fpAlias?: string,
  opts: { sourceIdExpr?: string; sourceParam?: string; keyMatch?: 'distinct' | 'equal' } = {},
): string {
  const match = {
    ...(opts.sourceIdExpr ? { sourceIdExpr: opts.sourceIdExpr } : {}),
    ...(fpAlias
      ? { fpExpr: `${fpAlias}.fp`, fpV1Expr: `${fpAlias}.fp_v1`, keyMatch: opts.keyMatch ?? 'distinct' }
      : { keyMatch: opts.keyMatch ?? 'equal' }),
  };
  const unbacked = match.keyMatch === 'distinct' && fpAlias
    ? `(NOT ${WITHDRAWAL_COVERS.rowUnbacked} OR (${unbackedLedgerMissSql(`${fpAlias}.fp`, opts)}
      AND ${unbackedLedgerMissSql(`${fpAlias}.fp_v1`, opts)}))`
    : `(NOT ${WITHDRAWAL_COVERS.rowUnbacked} OR ${notWithdrawnFactSql({ subjectSql: WITHDRAWAL_COVERS.subjectReachesUnbacked, ...match })})`;
  return `(${notWithdrawnFactSql({ subjectSql: WITHDRAWAL_COVERS.keyed, ...match })}
    AND ${unbacked})`;
}

/** #13533: the page a fact records as its origin isn't one the owner marked `embed_skip`; the page that holds it is checked with its deletion. */
const originNotSkippedSql = `NOT EXISTS (SELECT 1 FROM pages o WHERE o.source_id=f.source_id
    AND o.slug=${factProvenanceSlugSql('f')} AND ${embedSkippedByOwnerSql('o')})`;

export const retainedFactEmbedding = `${retainedFactEmbeddingBase}
  AND ${notWithdrawnEmbeddingFactSql()}`;

export const eligibleFactEmbeddingBase = `${retainedFactEmbeddingBase}
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
    AND p.slug=f.source_markdown_slug AND (p.deleted_at IS NOT NULL OR ${embedSkippedByOwnerSql('p')}))
  AND ${originNotSkippedSql}`;

export const eligibleFactEmbedding = `${retainedFactEmbedding}
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
    AND p.slug=f.source_markdown_slug AND (p.deleted_at IS NOT NULL OR ${embedSkippedByOwnerSql('p')}))
  AND ${originNotSkippedSql}`;

export const staleFactEmbedding = `(f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3
  OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int)`;

/**
 * #6975: the fact is longer than the text embed() sends (EMBED_MAX_CHARS UTF-16 code units),
 * so its vector covers only a prefix. md5(fact) stays the freshness key: the vector is current
 * and nothing re-embeds or charges for it; doctor reports it as partially embedded. UTF-16
 * length is code points plus one per astral character; octet_length bounds it from above.
 */
export const partiallyEmbeddedFact = `(octet_length(f.fact) > ${EMBED_MAX_CHARS}
  AND length(f.fact) + length(regexp_replace(f.fact, '[^\\U00010000-\\U0010FFFF]', '', 'g')) > ${EMBED_MAX_CHARS})`;

export async function countStaleFactEmbeddings(engine: Pick<BrainEngine, 'executeRaw'>, model: string, dimensions: number, sourceId?: string) {
  const [row] = await engine.executeRaw<{ count: number; chars: string }>(`SELECT count(*)::int AS count,
    COALESCE(sum(length(f.fact)),0)::text AS chars FROM facts f
    ${factFingerprintsLateralSql('f', 'fp')}
    WHERE ($1::text IS NULL OR f.source_id=$1) AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}
      AND ${notWithdrawnEmbeddingFactSql('fp', { sourceParam: '$1' })}`,
  [sourceId ?? null, [...AUDIT_ROW_SOURCES], model, dimensions]);
  return { count: Number(row.count), chars: Number(row.chars) };
}

/** The page's facts that have no current vector under `model`, newest first; a withdrawn fact is never listed. */
export async function listPageFactsWithoutEmbedding(engine: Pick<BrainEngine, 'executeRaw'>,
  opts: { sourceId: string; slug: string; model: string; dims: number; beforeId: string | null; limit: number }): Promise<Array<{ id: string; fact: string; version: string }>> {
  return engine.executeRaw(`SELECT f.id::text, f.fact, f.xmin::text AS version FROM facts f
    WHERE f.source_id=$1 AND f.source_markdown_slug=$5 AND ($6::bigint IS NULL OR f.id<$6::bigint) AND ${eligibleFactEmbedding} AND ${staleFactEmbedding}
    ORDER BY f.id DESC LIMIT $7`, [opts.sourceId, [...AUDIT_ROW_SOURCES], opts.model, opts.dims, opts.slug, opts.beforeId, opts.limit]);
}

/**
 * Locks the pages of these facts for an install, as every writer of a page's facts does, and returns the facts whose
 * text is still the one embedded, with their current version. Without the lock an install and an extraction that
 * re-anchors the same page's facts lock rows in different orders and deadlock; without the re-read a vector already
 * paid for is dropped because another column of its fact changed. Call it before any fact row is locked.
 */
export async function lockFactsForInstall<R extends { id: string; fact: string }>(tx: Pick<BrainEngine, 'executeRaw' | 'lockPageKeys'>,
  sourceId: string, rows: readonly R[]): Promise<Array<R & { version: string }>> {
  const ids = rows.map(row => row.id);
  const pages = await tx.executeRaw<{ slug: string }>(`SELECT DISTINCT p.slug FROM facts f JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug
    WHERE f.source_id=$1 AND f.id=ANY($2::text[]::bigint[])`, [sourceId, ids]);
  if (pages.length) await tx.lockPageKeys(pages.map(({ slug }) => ({ sourceId, slug })));
  const now = new Map((await tx.executeRaw<{ id: string; fact: string; version: string }>(
    'SELECT f.id::text, f.fact, f.xmin::text AS version FROM facts f WHERE f.source_id=$1 AND f.id=ANY($2::text[]::bigint[])', [sourceId, ids])).map(row => [row.id, row]));
  return rows.flatMap(row => now.get(row.id)?.fact === row.fact ? [{ ...row, version: now.get(row.id)!.version }] : []);
}

/** Of these embedding effects (persistence_effects ids), the ones whose page has a fact without a current vector. */
export async function effectsWithFactsToEmbed(engine: Pick<BrainEngine, 'executeRaw'>,
  opts: { ids: readonly string[]; model: string; dims: number }): Promise<string[]> {
  const rows = await engine.executeRaw<{ id: string }>(`SELECT e.id::text AS id FROM persistence_effects e JOIN pages page ON page.id=(e.data->>'page_id')::int
    WHERE e.id=ANY($1::text[]::bigint[]) AND EXISTS (SELECT 1 FROM facts f
      WHERE f.source_id=page.source_id AND f.source_markdown_slug=page.slug AND ${eligibleFactEmbedding} AND ${staleFactEmbedding})`,
  [[...opts.ids], [...AUDIT_ROW_SOURCES], opts.model, opts.dims]);
  return rows.map(row => row.id);
}

/**
 * Of these facts, the ones the fact backfill leaves alone: the page's own embedding effect is queued or running and
 * embeds them, or (`embedSkip`, for a run nobody asked for) the page is marked `embed_skip`.
 */
export async function factsTheBackfillLeaves(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, ids: readonly string[], embedSkip: boolean): Promise<Set<string>> {
  const rows = await engine.executeRaw<{ id: string }>(`SELECT f.id::text AS id FROM facts f
    JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
    WHERE f.source_id=$1 AND f.id=ANY($2::text[]::bigint[]) AND (($3::boolean AND COALESCE(p.frontmatter,'{}'::jsonb) ? 'embed_skip')
      OR p.id IN (SELECT (page.value->>'page_id')::int FROM persistence_effects e
        CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(e.data) || CASE WHEN jsonb_typeof(e.data->'targets')='array' THEN e.data->'targets' ELSE '[]'::jsonb END) page
        WHERE e.source_id=$1 AND e.kind='embedding' AND e.state IN ('queued','running') AND page.value->>'page_id' IS NOT NULL))`, [sourceId, [...ids], embedSkip]);
  return new Set(rows.map(row => row.id));
}

export interface OversizedFact { id: string; source_id: string; slug: string | null; tokens: number }

export const OVERSIZED_SCAN_CAP = 10_000;
export const OVERSIZED_FACT_FIX = 'A skipped fact stays stale, with its text unchanged, until it fits: shorten or split it (edit its row in the page\'s ## Facts fence, then sync), or withdraw it with gbrain forget <fact-id>.';

/**
 * #7211: stale, embeddable facts whose text is over the embedding input limit,
 * which the backfill skips instead of sending or truncating. Bytes bound
 * tokens from above (a cl100k token, and the len/4 fallback, is at least one
 * byte), so only facts longer than `maxTokens` bytes are read and measured,
 * at most OVERSIZED_SCAN_CAP of them.
 */
export async function readOversizedStaleFacts(engine: Pick<BrainEngine, 'executeRaw'>,
  opts: { sourceId?: string; model: string; dims: number; maxTokens: number }): Promise<OversizedFact[]> {
  const rows = await engine.executeRaw<{ id: string; source_id: string; slug: string | null; fact: string }>(
    `SELECT f.id::text, f.source_id, f.source_markdown_slug AS slug, f.fact FROM facts f
      ${factFingerprintsLateralSql('f', 'fp')}
      WHERE ($1::text IS NULL OR f.source_id = $1) AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}
        AND octet_length(f.fact) > $5::int AND ${notWithdrawnEmbeddingFactSql('fp', { sourceParam: '$1' })} ORDER BY f.id LIMIT ${OVERSIZED_SCAN_CAP}`,
    [opts.sourceId ?? null, [...AUDIT_ROW_SOURCES], opts.model, opts.dims, opts.maxTokens]);
  return rows.map(row => ({ id: row.id, source_id: row.source_id, slug: row.slug, tokens: estimateTokens(row.fact) }))
    .filter(row => row.tokens > opts.maxTokens);
}

export function oversizedFactLine(row: OversizedFact, maxTokens: number): string {
  return `fact ${row.id} (${row.slug ? `page ${row.slug}` : 'database-only'}, source ${row.source_id}): about ${row.tokens} tokens, limit ${maxTokens}`;
}
