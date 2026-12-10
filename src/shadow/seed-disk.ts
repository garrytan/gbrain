/**
 * The disk estimate of the shadow seed (`gbrain engine shadow seed`): how many bytes the new store needs, how many the
 * destination volume has free, and the refusal text when it is not enough. Everything here is pure or takes its
 * file-system call as a dependency, so the CLI wires it and tests drive it without a real disk.
 *
 * The rule: required = ceil(estimate x 1.25) + 1 GiB; free = `bavail x bsize` of the volume that holds the store path (or of
 * its nearest existing ancestor, when the store does not exist yet). A store being replaced counts as freed only after its
 * delete succeeded. A failed `statfs`, a failed or missing row count and a missing sizing input are `unknown`, a result
 * of its own: they are never read as enough space. `--skip-disk-check` skips the admission check and an unknown estimate,
 * never the 1 GiB floor that is rechecked between pieces (`checkRuntimeFloor`).
 *
 * Redaction: nothing here carries a raw absolute path or raw driver text. A path shows as `$GBRAIN_HOME/...` or as an
 * opaque store id (`displayPath`); a failure detail is an errno code or a SQLSTATE and nothing else.
 */
import { createHash } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const GIB = 1024 * 1024 * 1024;

/** Safety margin on the estimate: the store file grows in steps and its free pages are not reused at once. */
export const SEED_DISK_FACTOR = 1.25;
/** Bytes kept free on top of the margin, for the shadow follower, the lock, the progress file and the trace. */
export const SEED_DISK_RESERVE_BYTES = 1 * GIB;
/** The free space below which the copy stops between pieces, even with `--skip-disk-check`. */
export const SEED_DISK_RUNTIME_FLOOR_BYTES = 1 * GIB;
/** The flag that skips the admission check. Never the runtime floor. */
export const SKIP_DISK_CHECK_FLAG = '--skip-disk-check';
/** Stable codes (registered in the error registry by the CLI that wires this module). */
export const SEED_DISK_SHORT = 'seed_disk_short';
export const SEED_DISK_UNKNOWN = 'seed_disk_unknown';

/** A float is 4 bytes in the primary's `vector` column. */
export const BYTES_PER_FLOAT = 4;
/** The relation whose rows carry one embedding each. */
export const EMBEDDED_RELATION = 'content_chunks';
/**
 * The store keeps a vector at about twice its raw size on disk.
 * Measured 2026-11-28 (see BYTES_PER_ROW): live-file bytes with embeddings minus without, per chunk, 8024 against 4096 raw
 * (1.96x) on the 1024-dimension fixture.
 */
export const EMBEDDING_STORE_FACTOR = 2;

/**
 * Bytes the Rust store occupies on disk per copied row of a relation, text and indexes included, embeddings not (those are
 * `embeddingBytesPerChunk`).
 *
 * Measured 2026-11-28 with the addon at rust/target/addon/gbrain_engine.linux-x64-glibc.node (linux-x64-glibc), on a
 * synthetic PGLite brain of 1500 pages seeded through `runSeed` (batch 500): page bodies log-normal and skewed (mean 2.7 KB
 * of text, a tail to 60 KB), about 2.3 chunks of 1500 characters per page, 2 tags, 3 links, 1 timeline entry per page, 1 fact per
 * 2 pages. Method: after each relation the store was copied with `snapshotTo` and the ALLOCATED bytes (`st_blocks x 512`; the file
 * is sparse, so `st_size` overstates it) of the copy were read; the per-row figure is that relation's growth divided by its rows.
 * That copy is compacted, and the live store after the whole seed held 1.41x the copy (no embeddings) or 1.19x (with), so
 * each figure is multiplied by 1.41. A brain with larger bodies than the fixture needs more per page; the 1.25 factor of
 * `requiredBytes` absorbs a moderate skew, not a 3x one.
 *
 * Checked 2026-11-28 against the large profile of `scripts/bench/shadow-seed-synthetic.ts` (PostgreSQL 16, piece seed,
 * default import calls), allocated store bytes after the copy against this estimate:
 *  - pages and tags (740,000 and 1,110,000 rows): 6.49 GB on disk, 6.29 GB estimated (0.97x).
 *  - the same plus 490,326 chunks with 1536-dimension embeddings: 13.49 GB on disk, 14.64 GB estimated (1.09x); a chunk
 *    took 14.3 KB against 17.0 KB estimated (4,743 plus twice its 6,144 raw vector bytes).
 * Not measured, and kept as stated guesses:
 *  - Relations not listed (the many small state tables) use `DEFAULT_BYTES_PER_ROW`.
 *  - `page_versions` and `raw_data` hold page-sized bodies and are given page-like figures; `files`, `takes` and the code
 *    edge tables borrow the figure of the measured relation they most resemble.
 */
export const BYTES_PER_ROW: Readonly<Record<string, number>> = Object.freeze({
  // Measured 2026-11-28.
  pages: 8132,
  content_chunks: 4743,
  tags: 247,
  links: 808,
  timeline_entries: 905,
  facts: 1771,
  // Guesses (not measured): see above.
  page_versions: 8132,
  raw_data: 4743,
  files: 1024,
  takes: 1771,
  code_edges_chunk: 808,
  code_edges_symbol: 808,
});
/** A guess (not measured): the figure for every relation not in `BYTES_PER_ROW`. */
export const DEFAULT_BYTES_PER_ROW = 1024;

export type RowCountSource = 'reltuples' | 'capped_count';

/** One relation's sizing input. */
export interface SeedRelationSizing {
  relation: string;
  /** `pg_class.reltuples` on Postgres; -1 (never analyzed), null or absent means the caller has no estimate. */
  reltuples?: number | null;
  /** A bounded `count(*)` the caller ran when `reltuples` is unusable, or on PGLite (which has no `reltuples`). */
  cappedCount?: number | null;
  /** On resume: the share of the relation still to copy, 0 to 1. Default 1. */
  remainingFraction?: number;
  /** On resume: the rows still to copy (wins over `remainingFraction`). */
  remainingRows?: number;
}

/** Why a count the caller tried could not be had (the detail is carried as errno or SQLSTATE only). */
export interface SeedCountFailure {
  cause: 'count_timeout' | 'count_sqlstate';
  relation?: string;
  /** A SQLSTATE (five characters) for `count_sqlstate`; anything else is dropped. */
  detail?: string;
}

export interface SeedEstimateInput {
  relations: SeedRelationSizing[];
  /** The embedding dimensions: a number, 0 for a brain without embeddings, or null when unknown. */
  embeddingDimensions: number | null;
  countFailure?: SeedCountFailure | null;
}

export interface SeedRelationEstimate {
  relation: string;
  rows: number;
  source: RowCountSource;
  /** The rows still to copy (all of them on a first run). */
  remaining_rows: number;
  bytes_per_row: number;
  /** True when `bytes_per_row` is the default guess for an unmeasured relation. */
  provisional: boolean;
  bytes: number;
  embedding_bytes: number;
}

export interface SeedEstimate {
  /** Sum of every relation's bytes and embedding bytes. */
  bytes: number;
  relations: SeedRelationEstimate[];
  /** The source of the row counts: one label, or `mixed`; `none` when no relation had a count. */
  source: RowCountSource | 'mixed' | 'none';
  embedding_dimensions: number | null;
  embedding_bytes: number;
  /** Relations with neither a usable `reltuples` nor a capped count. */
  unresolved: string[];
  count_failure: SeedCountFailure | null;
  resumed: boolean;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** The embedding bytes of one chunk: dimensions x 4 bytes, at the store's measured on-disk factor. */
export function embeddingBytesPerChunk(dimensions: number): number {
  return Math.ceil(Math.max(0, dimensions) * BYTES_PER_FLOAT * EMBEDDING_STORE_FACTOR);
}

/**
 * The store size the seed will write: per relation, the rows still to copy times the committed bytes per row, plus the
 * embedding bytes of every remaining chunk. A relation without a usable count is listed in `unresolved` and adds nothing;
 * the caller (or `checkSeedDisk`) treats an estimate with an unresolved relation as unknown, never as small.
 */
export function estimateSeedBytes(input: SeedEstimateInput): SeedEstimate {
  const relations: SeedRelationEstimate[] = [];
  const unresolved: string[] = [];
  let resumed = false;
  const dims = input.embeddingDimensions;
  for (const r of input.relations) {
    let rows: number;
    let source: RowCountSource;
    if (finite(r.reltuples) && r.reltuples >= 0) { rows = Math.ceil(r.reltuples); source = 'reltuples'; }
    else if (finite(r.cappedCount) && r.cappedCount >= 0) { rows = Math.ceil(r.cappedCount); source = 'capped_count'; }
    else { unresolved.push(r.relation); continue; }
    let remaining = rows;
    if (finite(r.remainingRows)) { remaining = Math.min(rows, Math.max(0, Math.ceil(r.remainingRows))); resumed = true; }
    else if (finite(r.remainingFraction)) { remaining = Math.ceil(rows * Math.min(1, Math.max(0, r.remainingFraction))); resumed = true; }
    const measured = BYTES_PER_ROW[r.relation];
    const perRow = measured ?? DEFAULT_BYTES_PER_ROW;
    const embedding = r.relation === EMBEDDED_RELATION && finite(dims) ? remaining * embeddingBytesPerChunk(dims) : 0;
    if (r.relation === EMBEDDED_RELATION && !finite(dims) && remaining > 0 && !unresolved.includes('embedding_dimensions')) unresolved.push('embedding_dimensions');
    relations.push({
      relation: r.relation, rows, source, remaining_rows: remaining, bytes_per_row: perRow, provisional: measured === undefined,
      bytes: remaining * perRow + embedding, embedding_bytes: embedding,
    });
  }
  const sources = new Set(relations.map(r => r.source));
  return {
    bytes: relations.reduce((a, r) => a + r.bytes, 0),
    relations,
    source: sources.size === 0 ? 'none' : sources.size === 1 ? [...sources][0]! : 'mixed',
    embedding_dimensions: finite(dims) ? dims : null,
    embedding_bytes: relations.reduce((a, r) => a + r.embedding_bytes, 0),
    unresolved,
    count_failure: input.countFailure ?? null,
    resumed,
  };
}

/** Required free bytes: the estimate with the safety factor, plus the reserve. */
export function requiredBytes(estimate: number): number {
  return Math.ceil(estimate * SEED_DISK_FACTOR) + SEED_DISK_RESERVE_BYTES;
}

/** The readiness restore drill needs about twice the records file plus 2 GiB at swap time. Printed apart, never part of a refusal. */
export function drillNoteBytes(recordsFileBytes: number): number {
  return 2 * recordsFileBytes + 2 * GIB;
}

// ---- Free space ----

export interface StatfsResult { bavail: number | bigint; bsize: number | bigint }
export interface FreeBytesDeps {
  /** Reads the file-system numbers of `path` (default: `fs.statfsSync`). Throws an error with a `code` on failure. */
  statfs?: (path: string) => StatfsResult;
}

export type FreeBytesFailure = { ok: false; cause: 'statfs_failed' | 'permission_denied'; /** errno code only */ code: string };
export type FreeBytesResult =
  | { ok: true; bytes: number; /** The probe went to an ancestor because the path did not exist yet. */ usedAncestor: boolean }
  | FreeBytesFailure;

const ERRNO = /^E[A-Z0-9_]{1,24}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
/** A relation name is shown only when it is a plain identifier (the plan's names are); anything else shows as the fallback. */
const safeName = (name: string | undefined, fallback: string): string => (name !== undefined && IDENTIFIER.test(name) ? name : fallback);
/** An errno code from a thrown value, or `UNKNOWN`: never the error's message. */
function errnoOf(e: unknown): string {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && ERRNO.test(code) ? code : 'UNKNOWN';
}
/** A SQLSTATE or nothing: never the driver's message. */
export function sqlstateOf(e: unknown): string | null {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : typeof e === 'string' ? e : undefined;
  return typeof code === 'string' && SQLSTATE.test(code) ? code : null;
}

/**
 * Free bytes (`bavail x bsize`, what an unprivileged writer can use) of the volume that holds `path`. A path that does not
 * exist yet is probed at its nearest existing ancestor. Failure is typed and never a number: `permission_denied` for EACCES
 * or EPERM, `statfs_failed` for everything else, each with the errno code and nothing more.
 */
export function freeBytesFor(path: string, deps: FreeBytesDeps = {}): FreeBytesResult {
  const statfs = deps.statfs ?? ((p: string) => statfsSync(p));
  let probe = resolve(path);
  for (;;) {
    try {
      const s = statfs(probe);
      const bytes = Number(s.bavail) * Number(s.bsize);
      if (!Number.isFinite(bytes) || bytes < 0) return { ok: false, cause: 'statfs_failed', code: 'EINVAL' };
      return { ok: true, bytes, usedAncestor: probe !== resolve(path) };
    } catch (e) {
      const code = errnoOf(e);
      if (code === 'EACCES' || code === 'EPERM') return { ok: false, cause: 'permission_denied', code };
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return { ok: false, cause: 'statfs_failed', code };
      const parent = dirname(probe);
      if (parent === probe) return { ok: false, cause: 'statfs_failed', code };
      probe = parent;
    }
  }
}

// ---- Checks ----

export type DiskUnknownCause = 'statfs' | 'permissions' | 'count_timeout' | 'count_sqlstate' | 'missing_sizing_inputs';
export type DiskPhase = 'admission' | 'runtime';

export interface DiskOk {
  status: 'ok';
  phase: DiskPhase;
  /** `--skip-disk-check` skipped the admission check; the numbers are those that were known. */
  skipped: boolean;
  required: number | null;
  free: number | null;
}
export interface DiskShort {
  status: 'short';
  phase: DiskPhase;
  required: number;
  free: number;
  shortfall: number;
  required_gb: string;
  free_gb: string;
  shortfall_gb: string;
  estimate_bytes: number | null;
}
export interface DiskUnknown {
  status: 'unknown';
  phase: DiskPhase;
  cause: DiskUnknownCause;
  /** An errno code or a SQLSTATE, or null. Never driver text. */
  detail: string | null;
  /** The prerequisite that is missing: `destination_free_space`, `row_counts`, `embedding_dimensions`, or a relation name. */
  missing: string;
  required: number | null;
  free: number | null;
}
export type DiskCheck = DiskOk | DiskShort | DiskUnknown;

/**
 * The seed's estimate of a fresh copy (the one its admission check reads), made before anything is moved, or why it could not
 * be made: the brain did not open, the addon did not load, the primary's fingerprint semantics are not ones a store reads
 * (`fingerprint`, with the refusal as `code`), or the sizing itself failed (a code, never driver text).
 */
export type SeedSizing = { ok: true; estimate: SeedEstimate } | { ok: false; kind: 'brain' | 'addon' | 'sizing' | 'fingerprint'; code: string };

/** Decimal gigabytes, two places, rounded up for a need and down for a supply, so neither is ever overstated in the operator's favor. */
export function gbString(bytes: number, round: 'up' | 'down' = 'up'): string {
  const hundredths = (round === 'up' ? Math.ceil : Math.floor)(bytes / 1e7);
  return `${(hundredths / 100).toFixed(2)} GB`;
}

export interface CheckSeedDiskInput {
  estimate: SeedEstimate;
  free: FreeBytesResult;
  skipDiskCheck?: boolean;
  /**
   * The bytes of a store being replaced (`--restart`), counted as free. Pass it only AFTER its delete succeeded: before that
   * the bytes are still taken, so the caller passes nothing.
   */
  replacingBytesFreedAfterDelete?: number;
}

/** The admission check: ok, short, or unknown (never ok on a failure). `--skip-disk-check` skips this, not the runtime floor. */
export function checkSeedDisk(input: CheckSeedDiskInput): DiskCheck {
  const { estimate, free } = input;
  const known = estimate.unresolved.length === 0 && estimate.count_failure === null;
  const required = known ? requiredBytes(estimate.bytes) : null;
  const freeNow = free.ok ? free.bytes + Math.max(0, input.replacingBytesFreedAfterDelete ?? 0) : null;
  if (input.skipDiskCheck) return { status: 'ok', phase: 'admission', skipped: true, required, free: freeNow };
  if (!free.ok) {
    return {
      status: 'unknown', phase: 'admission', cause: free.cause === 'permission_denied' ? 'permissions' : 'statfs', detail: free.code,
      missing: 'destination_free_space', required, free: null,
    };
  }
  if (estimate.count_failure) {
    const f = estimate.count_failure;
    return {
      status: 'unknown', phase: 'admission', cause: f.cause, detail: f.cause === 'count_sqlstate' && f.detail && SQLSTATE.test(f.detail) ? f.detail : null,
      missing: safeName(f.relation, 'row_counts'), required: null, free: freeNow,
    };
  }
  if (estimate.unresolved.length > 0) {
    return { status: 'unknown', phase: 'admission', cause: 'missing_sizing_inputs', detail: null, missing: safeName(estimate.unresolved[0], 'row_counts'), required: null, free: freeNow };
  }
  return shortOrOk('admission', required!, freeNow!, estimate.bytes);
}

function shortOrOk(phase: DiskPhase, required: number, free: number, estimateBytes: number | null): DiskCheck {
  if (free >= required) return { status: 'ok', phase, skipped: false, required, free };
  const shortfall = required - free;
  return {
    status: 'short', phase, required, free, shortfall, required_gb: gbString(required, 'up'), free_gb: gbString(free, 'down'),
    shortfall_gb: gbString(shortfall, 'up'), estimate_bytes: estimateBytes,
  };
}

/**
 * The in-copy floor, rechecked between pieces: 1 GiB free. No flag skips it; a failed `statfs` is `unknown` (stop at the
 * last checkpoint), never ok.
 */
export function checkRuntimeFloor(free: FreeBytesResult): DiskCheck {
  if (!free.ok) {
    return {
      status: 'unknown', phase: 'runtime', cause: free.cause === 'permission_denied' ? 'permissions' : 'statfs', detail: free.code,
      missing: 'destination_free_space', required: SEED_DISK_RUNTIME_FLOOR_BYTES, free: null,
    };
  }
  return shortOrOk('runtime', SEED_DISK_RUNTIME_FLOOR_BYTES, free.bytes, null);
}

// ---- Display ----

/**
 * A path as the operator may see it: `$GBRAIN_HOME/...` when it is under the home, otherwise an opaque store id (a short
 * sha256 of the resolved path), never the raw absolute path.
 */
export function displayPath(path: string, gbrainHome: string): string {
  const abs = resolve(path);
  const rel = relative(resolve(gbrainHome), abs);
  if (rel === '') return '$GBRAIN_HOME';
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return `$GBRAIN_HOME/${rel.split(sep).join('/')}`;
  return `store-${createHash('sha256').update(abs).digest('hex').slice(0, 12)}`;
}

export interface DiskDisplayContext {
  /** The store path the check was about (raw; shown only through `displayPath`). */
  path: string;
  gbrainHome: string;
  estimate?: SeedEstimate;
}

const bytesWord = (n: number): string => `${n} bytes`;

/** One line naming the estimate: size, source, embedding dimensions, reserve. Printed before the check, ok or not. */
export function estimateLine(estimate: SeedEstimate): string {
  const dims = estimate.embedding_dimensions === null ? 'unknown' : String(estimate.embedding_dimensions);
  const provisional = estimate.relations.some(r => r.provisional) ? ', some relations at a default size' : '';
  const resumed = estimate.resumed ? ', remaining share only' : '';
  return `Estimated store size: ${gbString(estimate.bytes)} (row counts: ${estimate.source}, embedding dimensions: ${dims}${resumed}${provisional}); `
    + `needs ${SEED_DISK_FACTOR}x that plus a ${SEED_DISK_RESERVE_BYTES / GIB} GiB reserve free.`;
}

/** The restore drill's separate line (never part of a refusal). */
export function drillNoteLine(recordsFileBytes: number): string {
  return `At swap time the readiness restore drill needs about ${gbString(drillNoteBytes(recordsFileBytes))} free (twice the records file plus 2 GiB).`;
}

/** The lines of a refusal, fix first: free or add the shortfall; then the informed override; then the facts. Empty for ok. */
export function diskRefusalLines(check: DiskCheck, ctx: DiskDisplayContext): string[] {
  if (check.status === 'ok') return [];
  const shown = displayPath(ctx.path, ctx.gbrainHome);
  const skip = check.phase === 'runtime'
    ? 'No flag skips this 1 GiB floor between pieces; the seed stopped at its last checkpoint and resumes with the same command.'
    : `To go ahead without the check, rerun with ${SKIP_DISK_CHECK_FLAG} (an informed override; the 1 GiB floor between pieces still applies).`;
  if (check.status === 'short') {
    return [
      `Free or add ${check.shortfall_gb} (${bytesWord(check.shortfall)}) on the volume that holds ${shown}, then run the same command again.`,
      skip,
      `Disk: needs ${check.required_gb} (${bytesWord(check.required)}), has ${check.free_gb} (${bytesWord(check.free)}), short ${check.shortfall_gb} (${bytesWord(check.shortfall)}); path ${shown}.`,
      ...(ctx.estimate ? [estimateLine(ctx.estimate)] : []),
    ];
  }
  const detail = check.detail ? ` (${check.detail})` : '';
  const fixes: Record<DiskUnknownCause, string> = {
    statfs: `Check that ${shown} and its parent directories exist on a mounted volume${detail}, then run the same command again.`,
    permissions: `Give this user read access to ${shown} and its parent directories${detail}, then run the same command again.`,
    count_timeout: `Ask the database owner to check the query plan of the row count${check.missing !== 'row_counts' ? ` for ${check.missing}` : ''}; the count ran out of time. Do not raise a transaction limit.`,
    count_sqlstate: `Fix the row-count error${detail}${check.missing !== 'row_counts' ? ` on ${check.missing}` : ''} or ask the database owner to; the size could not be estimated.`,
    missing_sizing_inputs: `Supply the missing sizing input: ${check.missing}.`,
  };
  return [
    fixes[check.cause],
    skip,
    `Disk: unknown (${check.cause}); missing prerequisite: ${check.missing}; path ${shown}.`,
    ...(ctx.estimate ? [estimateLine(ctx.estimate)] : []),
  ];
}

/** The failure value `--json` carries, with the same fields as the text. No raw path and no driver text. Null for ok. */
export function diskFailureObject(check: DiskCheck, ctx: DiskDisplayContext): Record<string, unknown> | null {
  if (check.status === 'ok') return null;
  const e = ctx.estimate;
  const common = {
    phase: check.phase,
    path: displayPath(ctx.path, ctx.gbrainHome),
    estimate_bytes: e ? e.bytes : null,
    estimate_source: e ? e.source : null,
    embedding_dimensions: e ? e.embedding_dimensions : null,
    factor: SEED_DISK_FACTOR,
    reserve_bytes: check.phase === 'runtime' ? 0 : SEED_DISK_RESERVE_BYTES,
    skip_flag: check.phase === 'runtime' ? null : SKIP_DISK_CHECK_FLAG,
  };
  if (check.status === 'short') {
    return {
      code: SEED_DISK_SHORT, reason: check.phase === 'runtime' ? 'runtime_floor' : 'insufficient_free_space',
      required_bytes: check.required, free_bytes: check.free, shortfall_bytes: check.shortfall,
      required_gb: check.required_gb, free_gb: check.free_gb, shortfall_gb: check.shortfall_gb, ...common,
    };
  }
  return {
    code: SEED_DISK_UNKNOWN, reason: check.cause, required_bytes: check.required, free_bytes: check.free, shortfall_bytes: null,
    detail: check.detail, missing: check.missing, ...common,
  };
}
