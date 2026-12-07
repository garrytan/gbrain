/**
 * Canonical withdrawal and purge digests for compiled summary files and the
 * always-loaded core memory memo (sb2-01 / GST-5458).
 *
 * Isolates the world-visibility `fact_withdrawals` + `fact_purges` read queries
 * behind one typed module so a post-Part-9 follow-on can promote them 1:1 into
 * typed BrainEngine store members with byte-for-byte PGLite / Postgres / Rust
 * parity.
 *
 * Hashing contract:
 *   - Never re-fingerprints stored `fact_hash` values (preserves #11132 seeded
 *     en_US.utf8 hashes and duplicate native rows verbatim).
 *   - Deduplicates and sorts tuples in UTF-8 byte order (`Buffer.compare`,
 *     matching SQL `COLLATE "C"` and Rust `&[u8]::cmp`, avoiding JS UTF-16
 *     divergence on U+E000 vs U+10000).
 *   - Length-prefixes every field by UTF-8 byte length before SHA-256.
 *   - Never scans the active `facts` table for digest computation.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { normalizeLoweredClaim } from '../facts/withdrawal-schema.ts';

export const COMPILED_WITHDRAWAL_FP_DOMAIN = 'gbrain:compiled-withdrawal-fp:v1\0';
export const CORE_WITHDRAWAL_FP_DOMAIN = 'gbrain:core-withdrawal-fp:v1\0';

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
  source_id: string;
  subject: string;
  fact_hash: string;
}

/** Exact UTF-8 byte-order comparator (matches SQL COLLATE "C" and Rust &[u8]::cmp). */
export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function byteField(s: string): string {
  return `${Buffer.byteLength(s, 'utf8')}:${s}`;
}

/** Deduplicate exact (source_id, slug) pairs in deterministic UTF-8 byte order. */
export function dedupeWithdrawalRefs<T extends CompiledWithdrawalRef>(refs: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const ref of refs) {
    const key = `${byteField(ref.source_id)}|${byteField(ref.slug)}`;
    if (!byKey.has(key)) byKey.set(key, ref);
  }
  return [...byKey.values()].sort(
    (a, b) => compareUtf8Bytes(a.source_id, b.source_id) || compareUtf8Bytes(a.slug, b.slug),
  );
}

/** Pure canonical SHA-256 digest (`sha256:<hex16>`) over world withdrawal + purge tuples. */
export function computeCompiledWithdrawalDigest(rows: readonly CompiledWithdrawalTuple[]): string {
  const seen = new Map<string, CompiledWithdrawalTuple>();
  for (const r of rows) {
    const line = `${r.kind}|${byteField(r.source_id)}|${byteField(r.subject)}|${byteField(r.fact_hash)}\n`;
    if (!seen.has(line)) seen.set(line, r);
  }
  const ordered = [...seen.values()].sort(
    (a, b) =>
      compareUtf8Bytes(a.kind, b.kind) ||
      compareUtf8Bytes(a.source_id, b.source_id) ||
      compareUtf8Bytes(a.subject, b.subject) ||
      compareUtf8Bytes(a.fact_hash, b.fact_hash),
  );
  const h = createHash('sha256');
  h.update(COMPILED_WITHDRAWAL_FP_DOMAIN);
  for (const r of ordered) {
    h.update(`${r.kind}|${byteField(r.source_id)}|${byteField(r.subject)}|${byteField(r.fact_hash)}\n`);
  }
  return `sha256:${h.digest('hex').slice(0, 16)}`;
}

/** Pure canonical SHA-256 digest (`<hex16>`) over world core withdrawal tuples. */
export function computeCoreWithdrawalDigest(rows: readonly CoreWithdrawalTuple[]): string {
  const seen = new Map<string, CoreWithdrawalTuple>();
  for (const r of rows) {
    const line = `${byteField(r.source_id)}|${byteField(r.subject)}|${byteField(r.fact_hash)}\n`;
    if (!seen.has(line)) seen.set(line, r);
  }
  const ordered = [...seen.values()].sort(
    (a, b) =>
      compareUtf8Bytes(a.source_id, b.source_id) ||
      compareUtf8Bytes(a.subject, b.subject) ||
      compareUtf8Bytes(a.fact_hash, b.fact_hash),
  );
  const h = createHash('sha256');
  h.update(CORE_WITHDRAWAL_FP_DOMAIN);
  for (const r of ordered) {
    h.update(`${byteField(r.source_id)}|${byteField(r.subject)}|${byteField(r.fact_hash)}\n`);
  }
  return h.digest('hex').slice(0, 16);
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

const CORE_WITHDRAWAL_DIGEST_SQL = `SELECT source_id, subject, fact_hash
FROM fact_withdrawals
WHERE visibility = 'world' AND source_id = ANY($1::text[])
ORDER BY source_id COLLATE "C", subject COLLATE "C", fact_hash COLLATE "C"`;

/**
 * Read the world-visibility withdrawal + purge tuples covering `refs` (exact
 * rendered pages plus `subject = '*'` on their sources). Empty `refs` issues
 * zero DB queries so an empty compiled file never picks up `*` noise.
 */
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

/** Canonical `withdrawal_fp` (`sha256:<hex16>`) for an exact set of rendered page refs. */
export async function readCompiledWithdrawalDigest(
  engine: Pick<BrainEngine, 'executeRaw'>,
  refs: readonly CompiledWithdrawalRef[],
): Promise<string> {
  const rows = await readCompiledWithdrawalTuples(engine, refs);
  return computeCompiledWithdrawalDigest(rows);
}

/** Canonical world withdrawal digest (`<hex16>`) across session core sources for openclaw-core v2 identity. */
export async function readCoreWithdrawalDigest(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceIds: readonly string[],
): Promise<string> {
  const deduped = [...new Set(sourceIds)].sort(compareUtf8Bytes);
  if (deduped.length === 0) return computeCoreWithdrawalDigest([]);
  const rows = await engine.executeRaw<CoreWithdrawalTuple>(CORE_WITHDRAWAL_DIGEST_SQL, [deduped]);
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

/**
 * Stage-2 doctor read: world withdrawal + purge hashes across `sources` (when
 * confirming a fence-on-another-page revision move) and expired world fact
 * claim texts whose fingerprint matches `hashes`.
 */
export async function readWorldLedgerForConfirmation(
  engine: Pick<BrainEngine, 'executeRaw'>,
  refs: readonly CompiledWithdrawalRef[],
  extraSourceIds: readonly string[],
): Promise<{ hashes: Set<string>; claims: string[] }> {
  const tuples = await readCompiledWithdrawalTuples(engine, refs);
  const hashes = new Set<string>(tuples.map(t => t.fact_hash));
  const extraSources = [...new Set(extraSourceIds)].sort(compareUtf8Bytes);
  if (extraSources.length > 0) {
    const extra = await engine.executeRaw<{ fact_hash: string }>(
      `SELECT fact_hash FROM fact_withdrawals WHERE visibility = 'world' AND source_id = ANY($1::text[])
       UNION
       SELECT fact_hash FROM fact_purges WHERE visibility = 'world' AND source_id = ANY($1::text[])`,
      [extraSources],
    );
    for (const row of extra) hashes.add(row.fact_hash);
  }
  const allSources = [...new Set([...refs.map(r => r.source_id), ...extraSources])].sort(compareUtf8Bytes);
  const hashList = [...hashes];
  if (allSources.length === 0 || hashList.length === 0) return { hashes, claims: [] };
  const claimRows = await engine.executeRaw<{ fact: string }>(
    `SELECT DISTINCT fact FROM facts
     WHERE source_id = ANY($1::text[])
       AND visibility = 'world'
       AND expired_at IS NOT NULL
       AND (gbrain_fact_fingerprint(fact) = ANY($2::text[]) OR gbrain_fact_fingerprint_v1(fact) = ANY($2::text[]))`,
    [allSources, hashList],
  );
  return { hashes, claims: claimRows.map(r => r.fact) };
}

/** Check whether a claim string matches any world withdrawal/purge hash (v2 normalized, v1 lowered, or raw). */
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
