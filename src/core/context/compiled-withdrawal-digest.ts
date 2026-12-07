/**
 * Canonical withdrawal & purge digests for compiled context summaries and
 * always-loaded core profile caches (GST-5458 / sb2-01 A1).
 *
 * Properties:
 * - Zero scans of the active `facts` table for digests: reads ONLY the
 *   withdrawal/purge ledgers (`fact_withdrawals` + `fact_purges`).
 * - Preserves seeded `fact_hash` values verbatim (including `#11132` legacy
 *   seeded hashes) — never re-hashes `fact_hash`.
 * - Deterministic UTF-8 byte ordering (`COLLATE "C"` in SQL, `Buffer.compare`
 *   in JS) with length-prefixed framing so delimiter collisions are impossible
 *   and PGLite + Postgres produce byte-identical digests regardless of locale.
 * - DB-side candidate matching uses `gbrain_fact_fingerprint` and
 *   `gbrain_fact_fingerprint_v1` directly in SQL so locale-sensitive Unicode
 *   folding (e.g. Turkish dotted I, Greek sigma) matches tombstones identically.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { normalizeLoweredClaim } from '../facts/withdrawal-schema.ts';

export const COMPILED_WITHDRAWAL_FP_DOMAIN = 'gbrain:compiled-withdrawal-fp:v1\0';
export const CORE_WITHDRAWAL_FP_DOMAIN = 'gbrain:core-withdrawal-fp:v2\0';

export interface CompiledWithdrawalRef {
  source_id: string;
  slug: string;
}

export interface CompiledWithdrawalTuple {
  kind: 'w' | 'p';
  source_id: string;
  subject: string;
  fact_hash: string;
}

export interface CoreWithdrawalTuple {
  kind: 'w' | 'p';
  source_id: string;
  subject: string;
  fact_hash: string;
}

/** Canonical UTF-8 byte-order comparator (matches SQL `COLLATE "C"`). */
export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** SHA-256 content hash of a compiled block (binds registry record to emitted bytes). */
export function blockContentSha256(block: string): string {
  return `sha256:${createHash('sha256').update(block, 'utf8').digest('hex')}`;
}

/** Deduplicate and canonically sort rendered page refs in UTF-8 byte order. */
export function dedupeWithdrawalRefs<T extends CompiledWithdrawalRef>(refs: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const ref of refs) {
    const key = `${ref.source_id}\0${ref.slug}`;
    if (!seen.has(key)) seen.set(key, ref);
  }
  return [...seen.values()].sort(
    (a, b) => compareUtf8Bytes(a.source_id, b.source_id) || compareUtf8Bytes(a.slug, b.slug),
  );
}

/** Length-prefixed SHA-256 digest over canonical withdrawal/purge tuples. */
export function computeCompiledWithdrawalDigest(rows: readonly CompiledWithdrawalTuple[]): string {
  const sorted = [...rows].sort(
    (a, b) =>
      compareUtf8Bytes(a.kind, b.kind) ||
      compareUtf8Bytes(a.source_id, b.source_id) ||
      compareUtf8Bytes(a.subject, b.subject) ||
      compareUtf8Bytes(a.fact_hash, b.fact_hash),
  );
  const hash = createHash('sha256');
  hash.update(COMPILED_WITHDRAWAL_FP_DOMAIN);
  for (const row of sorted) {
    for (const part of [row.kind, row.source_id, row.subject, row.fact_hash]) {
      const buf = Buffer.from(part, 'utf8');
      hash.update(`${buf.length}:`);
      hash.update(buf);
      hash.update('\n');
    }
  }
  return `sha256:${hash.digest('hex').slice(0, 16)}`;
}

/** Length-prefixed SHA-256 digest over core-page world withdrawals and purges (60s memo key). */
export function computeCoreWithdrawalDigest(rows: readonly CoreWithdrawalTuple[]): string {
  const sorted = [...rows].sort(
    (a, b) =>
      compareUtf8Bytes(a.kind, b.kind) ||
      compareUtf8Bytes(a.source_id, b.source_id) ||
      compareUtf8Bytes(a.subject, b.subject) ||
      compareUtf8Bytes(a.fact_hash, b.fact_hash),
  );
  const hash = createHash('sha256');
  hash.update(CORE_WITHDRAWAL_FP_DOMAIN);
  for (const row of sorted) {
    for (const part of [row.kind, row.source_id, row.subject, row.fact_hash]) {
      const buf = Buffer.from(part, 'utf8');
      hash.update(`${buf.length}:`);
      hash.update(buf);
      hash.update('\n');
    }
  }
  return hash.digest('hex').slice(0, 16);
}

const COMPILED_WITHDRAWAL_DIGEST_SQL = `WITH target_refs(source_id, slug) AS (
  SELECT * FROM unnest($1::text[], $2::text[])
),
target_sources AS (
  SELECT DISTINCT source_id FROM target_refs
),
combined AS (
  SELECT 'w'::text AS kind, w.source_id, w.subject, w.fact_hash
  FROM fact_withdrawals w
  WHERE w.visibility = 'world'
    AND (
      (w.subject = '*' AND w.source_id IN (SELECT source_id FROM target_sources))
      OR EXISTS (SELECT 1 FROM target_refs r WHERE r.source_id = w.source_id AND r.slug = w.subject)
    )
  UNION ALL
  SELECT 'p'::text AS kind, p.source_id, p.subject, p.fact_hash
  FROM fact_purges p
  WHERE p.visibility = 'world'
    AND (
      (p.subject = '*' AND p.source_id IN (SELECT source_id FROM target_sources))
      OR EXISTS (SELECT 1 FROM target_refs r WHERE r.source_id = p.source_id AND r.slug = p.subject)
    )
)
SELECT kind, source_id, subject, fact_hash
FROM combined
ORDER BY kind COLLATE "C", source_id COLLATE "C", subject COLLATE "C", fact_hash COLLATE "C"`;

const CORE_WITHDRAWAL_DIGEST_SQL = `WITH core_pages AS (
  SELECT source_id, slug
  FROM pages
  WHERE deleted_at IS NULL
    AND frontmatter @> '{"always_load": true}'::jsonb
    AND source_id = ANY($1::text[])
),
core_sources AS (
  SELECT DISTINCT source_id FROM core_pages
),
combined AS (
  SELECT 'w'::text AS kind, w.source_id, w.subject, w.fact_hash
  FROM fact_withdrawals w
  WHERE w.visibility = 'world'
    AND (
      (w.subject = '*' AND w.source_id IN (SELECT source_id FROM core_sources))
      OR EXISTS (SELECT 1 FROM core_pages cp WHERE cp.source_id = w.source_id AND cp.slug = w.subject)
    )
  UNION ALL
  SELECT 'p'::text AS kind, p.source_id, p.subject, p.fact_hash
  FROM fact_purges p
  WHERE p.visibility = 'world'
    AND (
      (p.subject = '*' AND p.source_id IN (SELECT source_id FROM core_sources))
      OR EXISTS (SELECT 1 FROM core_pages cp WHERE cp.source_id = p.source_id AND cp.slug = p.subject)
    )
)
SELECT kind, source_id, subject, fact_hash
FROM combined
ORDER BY kind COLLATE "C", source_id COLLATE "C", subject COLLATE "C", fact_hash COLLATE "C"`;

/** Read raw canonical world withdrawal/purge tuples scoped to `refs`. */
export async function readCompiledWithdrawalTuples(
  engine: Pick<BrainEngine, 'executeRaw'>,
  refs: readonly CompiledWithdrawalRef[],
): Promise<CompiledWithdrawalTuple[]> {
  const deduped = dedupeWithdrawalRefs(refs);
  if (deduped.length === 0) return [];
  return engine.executeRaw<CompiledWithdrawalTuple>(COMPILED_WITHDRAWAL_DIGEST_SQL, [
    deduped.map(r => r.source_id),
    deduped.map(r => r.slug),
  ]);
}

/** Compute the canonical world withdrawal/purge digest for a compiled view's rendered pages. */
export async function readCompiledWithdrawalDigest(
  engine: Pick<BrainEngine, 'executeRaw'>,
  refs: readonly CompiledWithdrawalRef[],
): Promise<string> {
  const rows = await readCompiledWithdrawalTuples(engine, refs);
  return computeCompiledWithdrawalDigest(rows);
}

/** Compute the canonical world withdrawal/purge digest for always-loaded core pages in `sourceIds`. */
export async function readCoreWithdrawalDigest(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceIds: readonly string[],
): Promise<string> {
  const sortedSources = [...new Set(sourceIds)].sort(compareUtf8Bytes);
  if (sortedSources.length === 0) return computeCoreWithdrawalDigest([]);
  const rows = await engine.executeRaw<CoreWithdrawalTuple>(CORE_WITHDRAWAL_DIGEST_SQL, [sortedSources]);
  return computeCoreWithdrawalDigest(rows);
}

export interface CompiledRefLiveState {
  /** Live `knowledge_revision` keyed by `${source_id}\0${slug}` for live pages; absent when page vanished/deleted. */
  revisions: Map<string, string | null>;
  /** Sources among `refs` that hold at least one world withdrawal or world purge tombstone. */
  sourcesWithWorldLedger: Set<string>;
}

/** Stage-1 doctor read: current revisions of rendered pages + whether their sources have any world withdrawal/purge. */
export async function readCompiledRefLiveState(
  engine: Pick<BrainEngine, 'executeRaw'>,
  refs: readonly CompiledWithdrawalRef[],
): Promise<CompiledRefLiveState> {
  const deduped = dedupeWithdrawalRefs(refs);
  if (deduped.length === 0) return { revisions: new Map(), sourcesWithWorldLedger: new Set() };
  const sources = [...new Set(deduped.map(r => r.source_id))].sort(compareUtf8Bytes);
  const [pageRows, ledgerSources] = await Promise.all([
    engine.executeRaw<{ source_id: string; slug: string; revision: string | null }>(
      `SELECT p.source_id, p.slug, p.knowledge_revision::text AS revision
       FROM pages p
       JOIN unnest($1::text[], $2::text[]) AS r(source_id, slug)
         ON p.source_id = r.source_id AND p.slug = r.slug
       WHERE p.deleted_at IS NULL`,
      [deduped.map(r => r.source_id), deduped.map(r => r.slug)],
    ),
    engine.executeRaw<{ source_id: string }>(
      `SELECT DISTINCT s.source_id FROM (
         SELECT source_id FROM fact_withdrawals WHERE visibility = 'world' AND source_id = ANY($1::text[])
         UNION ALL
         SELECT source_id FROM fact_purges WHERE visibility = 'world' AND source_id = ANY($1::text[])
       ) s`,
      [sources],
    ),
  ]);
  const revisions = new Map<string, string | null>();
  for (const row of pageRows) revisions.set(`${row.source_id}\0${row.slug}`, row.revision ?? null);
  return {
    revisions,
    sourcesWithWorldLedger: new Set(ledgerSources.map(r => r.source_id)),
  };
}

export interface ScopedConfirmationLedger {
  /** Hashes strictly scoped to rendered_refs (subject='*' or subject IN rendered_refs) OR proven carried on a rendered page via facts.source_markdown_slug. */
  confirmedHashes: Set<string>;
  /** Known expired world fact claims strictly scoped to rendered_refs / '*' or carried on a rendered page. */
  scopedClaims: string[];
  /** Whether any unscoped world tombstone exists in the rendered sources (hygiene-only signal, never P0). */
  hasUnscopedSourceTombstone: boolean;
}

/**
 * Stage-2 doctor read: strictly scoped world withdrawal + purge hashes and
 * expired world claims for `refs`, plus cross-entity claims proven carried on
 * one of `refs` via `facts.source_markdown_slug`. Unrelated entity tombstones
 * in the same source are NEVER mixed into `confirmedHashes`, preventing false
 * P0s when another entity carries the same claim text.
 */
export async function readWorldLedgerForConfirmation(
  engine: Pick<BrainEngine, 'executeRaw'>,
  refs: readonly CompiledWithdrawalRef[],
  includeCrossEntityCarried: boolean,
): Promise<ScopedConfirmationLedger> {
  const deduped = dedupeWithdrawalRefs(refs);
  const tuples = await readCompiledWithdrawalTuples(engine, deduped);
  const confirmedHashes = new Set<string>(tuples.map(t => t.fact_hash));

  // Proven cross-entity facts carried on a rendered page (e.g. entity_slug='people/carol', source_markdown_slug='concepts/team-notes')
  // whose entity has a world withdrawal or purge in the same source.
  const carriedClaims: string[] = [];
  let hasUnscopedSourceTombstone = false;
  if (includeCrossEntityCarried && deduped.length > 0) {
    const carried = await engine.executeRaw<{ fact: string; fact_hash: string }>(
      `WITH target_refs(source_id, slug) AS (
         SELECT * FROM unnest($1::text[], $2::text[])
       ),
       world_ledger AS (
         SELECT source_id, subject, fact_hash FROM fact_withdrawals WHERE visibility = 'world'
         UNION
         SELECT source_id, subject, fact_hash FROM fact_purges WHERE visibility = 'world'
       )
       SELECT DISTINCT f.fact, l.fact_hash
       FROM facts f
       JOIN target_refs r ON r.source_id = f.source_id AND r.slug = f.source_markdown_slug
       JOIN world_ledger l ON l.source_id = f.source_id
         AND (l.subject = '*' OR l.subject = f.entity_slug)
         AND (gbrain_fact_fingerprint(f.fact) = l.fact_hash OR gbrain_fact_fingerprint_v1(f.fact) = l.fact_hash)
       WHERE f.visibility = 'world'
         AND f.expired_at IS NOT NULL`,
      [deduped.map(r => r.source_id), deduped.map(r => r.slug)],
    );
    for (const row of carried) {
      confirmedHashes.add(row.fact_hash);
      carriedClaims.push(row.fact);
    }
    if (carried.length === 0) {
      const sources = [...new Set(deduped.map(r => r.source_id))].sort(compareUtf8Bytes);
      const any = await engine.executeRaw<{ one: number }>(
        `SELECT 1 AS one FROM fact_withdrawals WHERE visibility = 'world' AND source_id = ANY($1::text[])
         UNION ALL
         SELECT 1 AS one FROM fact_purges WHERE visibility = 'world' AND source_id = ANY($1::text[])
         LIMIT 1`,
        [sources],
      );
      hasUnscopedSourceTombstone = any.length > 0;
    }
  }

  const scopedClaimSet = new Set<string>(carriedClaims);
  if (deduped.length > 0 && tuples.length > 0) {
    const directHashes = [...new Set(tuples.map(t => t.fact_hash))];
    const claimRows = await engine.executeRaw<{ fact: string }>(
      `WITH target_refs(source_id, slug) AS (
         SELECT * FROM unnest($1::text[], $2::text[])
       )
       SELECT DISTINCT f.fact
       FROM facts f
       WHERE f.visibility = 'world'
         AND f.expired_at IS NOT NULL
         AND (gbrain_fact_fingerprint(f.fact) = ANY($3::text[]) OR gbrain_fact_fingerprint_v1(f.fact) = ANY($3::text[]))
         AND (
           EXISTS (SELECT 1 FROM target_refs r WHERE r.source_id = f.source_id AND (r.slug = f.entity_slug OR r.slug = f.source_markdown_slug))
           OR (f.entity_slug IS NULL AND f.source_id IN (SELECT source_id FROM target_refs))
         )`,
      [deduped.map(r => r.source_id), deduped.map(r => r.slug), directHashes],
    );
    for (const r of claimRows) scopedClaimSet.add(r.fact);
  }

  return {
    confirmedHashes,
    scopedClaims: [...scopedClaimSet],
    hasUnscopedSourceTombstone,
  };
}

/**
 * Evaluate candidate strings extracted from disk using the database's exact
 * `gbrain_fact_fingerprint` and `gbrain_fact_fingerprint_v1` functions so
 * locale-dependent Unicode folding matches stored tombstones byte for byte.
 */
export async function matchDiskCandidatesInDb(
  engine: Pick<BrainEngine, 'executeRaw'>,
  candidates: readonly string[],
  hashes: ReadonlySet<string>,
): Promise<number> {
  if (candidates.length === 0 || hashes.size === 0) return 0;
  const unique = [...new Set(candidates.filter(c => c.length > 0))];
  if (unique.length === 0) return 0;
  const hashList = [...hashes];
  const [row] = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n
     FROM unnest($1::text[]) AS c(claim)
     WHERE gbrain_fact_fingerprint(c.claim) = ANY($2::text[])
        OR gbrain_fact_fingerprint_v1(c.claim) = ANY($2::text[])
        OR encode(sha256(convert_to(c.claim, 'UTF8')), 'hex') = ANY($2::text[])`,
    [unique, hashList],
  );
  return Number(row?.n ?? 0);
}

/** Pure-JS helper for unit checks: match a claim against hashes (v2 normalized, v1 lowered, or raw). */
export function claimMatchesWithdrawalHashes(claim: string, hashes: ReadonlySet<string>): boolean {
  if (hashes.size === 0 || !claim) return false;
  const v1Text = claim.trim().toLowerCase().replace(/\s+/g, ' ');
  const v2Hash = createHash('sha256').update(normalizeLoweredClaim(v1Text)).digest('hex');
  if (hashes.has(v2Hash)) return true;
  const v1Hash = createHash('sha256').update(v1Text).digest('hex');
  if (hashes.has(v1Hash)) return true;
  const rawHash = createHash('sha256').update(claim).digest('hex');
  return hashes.has(rawHash);
}
