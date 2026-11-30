/**
 * The durable progress of a piece-mode shadow seed (src/shadow/seed-pieces.ts): `<shadow dir>/seed-progress.json`.
 *
 * The file is the seed's only memory between runs. It is written owner-only (0600) through a private temp file, an fsync
 * of that file, a rename and an fsync of the directory, so a crash leaves either the old or the new contents. It binds the
 * progress to one seed id, one store directory (device and inode), one primary (its identity) and one compatibility
 * descriptor (relations, key and column types, the addon build and this format), and a resume refuses on any mismatch.
 *
 * The crash receipt: before each `importRelation` call the seed writes an intent (relation, call number, cursor before,
 * the first row's sort key, the row count); after the call returns it writes a checkpoint with the call's exact counters.
 * One import call commits in one store write transaction together with a digest entry for every row it got, so on resume
 * an intent newer than the checkpoint is settled by asking the store whether the first row's digest entry exists.
 *
 * The decoder is bounded (1 MiB) and strict: cursor values and counters are type-checked, unknown relations are
 * refused, and a file that fails any check is kept as evidence (renamed `.corrupt-<time>`), never deleted.
 */
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { flushDirectory } from '../core/fs-durable.ts';
import type { ManagedStorageRecord } from './managed-gate.ts';

export const SEED_PROGRESS_VERSION = 1;
export const SEED_PROGRESS_FILE = 'seed-progress.json';
/** The largest progress file the decoder reads. */
export const SEED_PROGRESS_MAX_BYTES = 1024 * 1024;

export type SeedRelationState = 'pending' | 'copying' | 'done' | 'absent';

export interface SeedProgressRelation {
  state: SeedRelationState;
  /** The inclusive finish line: the highest key when the seed first touched the relation; null when it was empty then. */
  upper: string[] | null;
  /** The key of the last row whose import committed (or was deferred); null before the first. */
  cursor: string[] | null;
  rows_read: number;
  imported: number;
  skipped: number;
  dropped: number;
  calls: number;
  unmapped_columns: string[];
  /** Digest entries a replay of an interrupted call removed outside its own interval (rows it displaced, and the tags they carried): `rows_read` still counts them. Absent when none. */
  displaced_entries?: number;
  /** Digest entries of rows a replay deferred whole (the store refused their replace): they stay in the store, so the inventory counts them. Absent when none. */
  retained_entries?: number;
}

/** The import call in flight when the file was written; settled on resume (see the file comment). */
export interface SeedProgressIntent {
  relation: string;
  call: number;
  cursor_before: string[] | null;
  /** The first row's sort key (hex); null for a relation with no digest entries (then it cannot be settled). */
  first_sort: string | null;
  last_key: string[];
  rows: number;
  at: string;
  /** Written before a replay starts: the digest entries the store held then (per relation the replay can change) and how many were in the interval. A replay that crashes is repeated from this baseline. */
  replay?: { held: Record<string, number>; interval: number; resume?: SeedProgressReplayResume };
}

/**
 * Where a replay that a stop interrupted (the run budget, a refusal) continues, kept inside the intent's `replay` so it
 * goes with the intent when the replay finishes. It names its crash receipt (relation, call, cursor before and last key),
 * and a resume that finds any of them different from the intent ignores it and replays from the call's start. A file an
 * older build wrote has no such field (the replay then starts at the call's start); an older build reading a newer file
 * ignores it.
 */
export interface SeedProgressReplayResume {
  relation: string;
  call: number;
  cursor_before: string[] | null;
  last_key: string[];
  /** The rows one replay read asks for now (a timeout shrinks it). */
  limit: number;
  /** The key of the last row of the last sub-piece that was fully replaced; null when none was yet. The replay continues after it. */
  after: string[] | null;
  /** What the replayed sub-pieces came to, so the counters stay exact when the replay continues in a later run. */
  rows: number;
  retained: number;
  deferred: Record<string, number>;
  result: { upserted: number; deleted: number; skipped_older: number; displaced: number; dropped: number; unmapped_columns: string[]; losses: Record<string, number> };
}

/** One count of the finalization phase, kept per keyset range so a budget stop keeps what was counted. */
export interface SeedProgressCount {
  done: boolean;
  n: number;
  cursor: string[] | null;
  /** When the count finished: the counts are observations at that time, not live values. */
  observed_at: string | null;
  /** The count could not run inside one bounded transaction (a table with no key timed out). */
  unknown?: true;
}

export interface SeedProgressRun {
  started_at: string;
  ended_at: string | null;
  rows: number;
  /** Count ranges this run finished (finalization progress that `rows` does not show). Absent in a file an older build wrote. */
  counted?: number;
  stop: string | null;
}

/** The primary's identity: what a resume must read again. `system_identifier` and `timeline` need a privilege some roles lack. */
export interface SeedPrimaryIdentity {
  brain: string;
  system_identifier: string | null;
  database_oid: string | null;
  schema?: string | null;
  timeline?: string | null;
}

/**
 * One import call a hard crash interrupted after it committed (its intent was written, its checkpoint was not). On resume
 * the call's interval is read again and replayed through `replaceInterval`, so the store holds the primary's rows and the
 * counters add the replay's own `dropped`, `losses` and `unmapped_columns` (`replayed`). A relation whose rows cannot be
 * removed (`sources`) keeps the store's rows, proven by the relationEntries witness (`witness`): its counters for that
 * call are not known.
 */
export interface SeedUncertainCall {
  relation: string;
  call: number;
  rows: number;
  outcome: 'replayed' | 'witness' | 'unknown';
  upserted?: number;
  deleted?: number;
  dropped?: number;
  displaced?: number;
  /** A `witness` recount: committed rows the primary no longer holds as they were, so their counters could not be recounted. */
  unverified?: number;
}

export interface SeedProgressBinding {
  store: { dev: string; ino: string };
  primary: SeedPrimaryIdentity;
  /** sha256 of the compatibility descriptor (seedCompat). */
  compat: string;
}

export interface SeedProgress {
  version: typeof SEED_PROGRESS_VERSION;
  seed_id: string;
  started_at: string;
  primary_engine: string;
  storage?: ManagedStorageRecord;
  binding: SeedProgressBinding;
  relations: Record<string, SeedProgressRelation>;
  values: Record<string, number>;
  deferred: Record<string, Record<string, number>>;
  uncertain: SeedUncertainCall[];
  intent: SeedProgressIntent | null;
  counts: Record<string, SeedProgressCount>;
  copy: { pieces: number; longest_piece_ms: number; runs: SeedProgressRun[] };
  updated_at: string;
}

export function seedProgressPath(dir: string): string {
  return join(dir, SEED_PROGRESS_FILE);
}

export function newRelationProgress(): SeedProgressRelation {
  return { state: 'pending', upper: null, cursor: null, rows_read: 0, imported: 0, skipped: 0, dropped: 0, calls: 0, unmapped_columns: [] };
}

/** A platform that cannot fsync a directory still renames atomically, so the flush is best effort. */
function fsyncDir(dir: string): void {
  flushDirectory(dir, { bestEffort: true });
}

/** Writes `progress` durably: a private temp file, fsync, rename, fsync of the directory. */
export function writeSeedProgress(dir: string, progress: SeedProgress): void {
  writeDurable(seedProgressPath(dir), JSON.stringify(progress) + '\n');
}

/** Removes the progress file once `seed.json` is published (a leftover file beside a finished seed is ignored). */
export function removeSeedProgress(dir: string): void {
  try { unlinkSync(seedProgressPath(dir)); } catch { /* already gone */ }
  fsyncDir(dir);
}

/** Keeps a bad progress file as evidence and returns the name it now has. */
function keepAsEvidence(path: string, now: Date): string {
  const kept = `${path}.corrupt-${now.toISOString().replace(/[-:.]/g, '')}`;
  try { renameSync(path, kept); } catch { return path; }
  return kept;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length <= 4096;
/** A key of `arity` parts, or of any length when `arity` is null (a caller that has no plan). */
const isKey = (v: unknown, arity: number | null): v is string[] => Array.isArray(v) && (arity === null || v.length === arity) && v.every(isText);
const isCounts = (v: unknown): v is Record<string, number> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.entries(v).every(([k, n]) => k.length <= 128 && isCount(n));

function resumeShapeOk(v: unknown, arity: number | null | undefined): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Partial<SeedProgressReplayResume>;
  const res = r.result;
  return isText(r.relation) && isCount(r.call) && (r.cursor_before === null || isKey(r.cursor_before, arity ?? null)) && isKey(r.last_key, arity ?? null)
    && isCount(r.limit) && r.limit >= 1 && (r.after === null || isKey(r.after, arity ?? null)) && isCount(r.rows) && isCount(r.retained) && isCounts(r.deferred)
    && typeof res === 'object' && res !== null && (['upserted', 'deleted', 'skipped_older', 'displaced', 'dropped'] as const).every(k => isCount(res[k]))
    && Array.isArray(res.unmapped_columns) && res.unmapped_columns.every(isText) && isCounts(res.losses);
}

/**
 * Checks the shape of a decoded progress file against the plan's relations and key arities. Returns the reason it fails,
 * or null. Counters must be finite, non-negative whole numbers; keys must have their relation's arity. A read-only
 * caller has no plan (`arity` is null): it checks every field but not the relation names or the key lengths.
 */
export function progressShapeError(p: unknown, arity: ReadonlyMap<string, number> | null): string | null {
  if (typeof p !== 'object' || p === null) return 'not an object';
  const o = p as Partial<SeedProgress>;
  if (o.version !== SEED_PROGRESS_VERSION) return 'unknown version';
  if (!isText(o.seed_id) || !o.seed_id || !isText(o.started_at) || !isText(o.primary_engine)) return 'missing identity';
  const b = o.binding;
  if (!b || !b.store || !isText(b.store.dev) || !isText(b.store.ino) || !b.primary || !isText(b.primary.brain) || !isText(b.compat)) return 'missing binding';
  if (typeof o.relations !== 'object' || o.relations === null) return 'missing relations';
  for (const [name, r] of Object.entries(o.relations)) {
    const n = arity ? arity.get(name) : null;
    if (n === undefined) return `unknown relation ${name.slice(0, 64)}`;
    if (!r || !['pending', 'copying', 'done', 'absent'].includes(r.state)) return `bad state for ${name}`;
    if (r.upper !== null && !isKey(r.upper, n)) return `bad finish line for ${name}`;
    if (r.cursor !== null && !isKey(r.cursor, n)) return `bad cursor for ${name}`;
    for (const k of ['rows_read', 'imported', 'skipped', 'dropped', 'calls'] as const) if (!isCount(r[k])) return `bad counter ${k} for ${name}`;
    if (r.displaced_entries !== undefined && !isCount(r.displaced_entries)) return `bad counter displaced_entries for ${name}`;
    if (r.retained_entries !== undefined && !isCount(r.retained_entries)) return `bad counter retained_entries for ${name}`;
    if (!Array.isArray(r.unmapped_columns) || !r.unmapped_columns.every(isText)) return `bad unmapped columns for ${name}`;
  }
  if (!isCounts(o.values)) return 'bad value losses';
  if (typeof o.deferred !== 'object' || o.deferred === null || !Object.values(o.deferred).every(isCounts)) return 'bad deferred counts';
  if (!Array.isArray(o.uncertain) || o.uncertain.length > 10_000
    || !o.uncertain.every(u => u && (arity ? arity.has(u.relation) : isText(u.relation)) && isCount(u.call) && isCount(u.rows) && ['replayed', 'witness', 'unknown'].includes(u.outcome))) return 'bad uncertain list';
  if (o.intent !== null) {
    const i = o.intent;
    const n = i ? (arity ? arity.get(i.relation) : null) : undefined;
    if (!i || n === undefined || !isCount(i.call) || !isCount(i.rows) || !isKey(i.last_key, n)
      || (i.cursor_before !== null && !isKey(i.cursor_before, n)) || (i.first_sort !== null && !/^[0-9a-f]{0,16384}$/.test(String(i.first_sort)))
      || (i.replay !== undefined && !(typeof i.replay === 'object' && i.replay !== null && isCount(i.replay.interval) && isCounts(i.replay.held)
        && (i.replay.resume === undefined || resumeShapeOk(i.replay.resume, n))))) return 'bad intent';
  }
  if (typeof o.counts !== 'object' || o.counts === null) return 'bad counts';
  for (const c of Object.values(o.counts)) {
    if (!c || typeof c.done !== 'boolean' || !isCount(c.n) || (c.cursor !== null && !(Array.isArray(c.cursor) && c.cursor.every(isText)))) return 'bad count';
  }
  const copy = o.copy;
  if (!copy || !isCount(copy.pieces) || !isCount(copy.longest_piece_ms) || !Array.isArray(copy.runs)) return 'bad copy record';
  return null;
}

/** Why a progress file could not be used: each names a different owner action. */
export type ProgressProblem = 'access_denied' | 'damaged' | 'oversized' | 'symlink';

export type ReadProgress =
  | { kind: 'none' }
  | { kind: 'ok'; progress: SeedProgress }
  | { kind: 'corrupt'; problem: ProgressProblem; reason: string; kept: string };

/**
 * Reads the progress file. A symbolic link, an oversized or unreadable file, bad JSON or a bad shape is `corrupt`: the
 * file is renamed aside as evidence (unless `keep` is false, for a read-only caller such as `status`).
 */
export function readSeedProgress(dir: string, arity: ReadonlyMap<string, number> | null, opts: { now?: Date; keep?: boolean } = {}): ReadProgress {
  const path = seedProgressPath(dir);
  let st;
  try { st = lstatSync(path); } catch { return { kind: 'none' }; }
  const keep = opts.keep !== false;
  const corrupt = (problem: ProgressProblem, reason: string, move = true): ReadProgress =>
    ({ kind: 'corrupt', problem, reason, kept: keep && move ? keepAsEvidence(path, opts.now ?? new Date()) : path });
  if (st.isSymbolicLink()) return corrupt('symlink', 'a symbolic link');
  if (!st.isFile()) return corrupt('damaged', 'not a regular file');
  if (st.size > SEED_PROGRESS_MAX_BYTES) return corrupt('oversized', 'larger than 1 MiB');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    // Unreadable is an access problem, not damage: the file stays where it is.
    return corrupt('access_denied', `unreadable (${String((e as NodeJS.ErrnoException)?.code ?? 'read_failed').slice(0, 16)})`, false);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return corrupt('damaged', 'not valid JSON');
  }
  const why = progressShapeError(parsed, arity);
  if (why) return corrupt('damaged', why);
  return { kind: 'ok', progress: parsed as SeedProgress };
}

/** The device and inode of the store directory, as text (bigint-safe). */
export function storeIdentity(storePath: string): { dev: string; ino: string } | null {
  try {
    const st = statSync(storePath, { bigint: true });
    return { dev: st.dev.toString(), ino: st.ino.toString() };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The generation marker

export const SEED_INCOMPLETE_FILE = 'seed-incomplete.json';

/**
 * `<shadow dir>/seed-incomplete.json`: written before the store is first claimed, removed only after `seed.json` is durably
 * published. While it exists the generation is partial, whatever else happened to the progress file (a quarantined
 * progress file is recorded here), so `status` and `start` refuse it.
 */
export interface SeedIncompleteMarker {
  version: 1;
  seed_id: string;
  started_at: string;
  quarantined?: string;
  /** Set by `--reseed --yes` before it moves seed.json: the name of the `retired/` directory it is filling. A marker with this and no seed.json is an interrupted retirement. */
  retiring?: string;
}

export const RETIRING_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function seedIncompletePath(dir: string): string {
  return join(dir, SEED_INCOMPLETE_FILE);
}

/** Writes a small owner-only file durably: exclusive temp file, full write, fsync, rename, directory fsync. */
export function writeDurable(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  if (existsSync(tmp)) unlinkSync(tmp);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, text); // writeSync can write only part of the text; this writes all of it
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

export function writeSeedIncomplete(dir: string, marker: SeedIncompleteMarker): void {
  writeDurable(seedIncompletePath(dir), JSON.stringify(marker) + '\n');
}

/** The marker, `null` when there is none, or `'damaged'` when it exists but cannot be read (still a partial generation). */
export function readSeedIncomplete(dir: string): SeedIncompleteMarker | null | 'damaged' {
  const path = seedIncompletePath(dir);
  let st;
  try { st = lstatSync(path); } catch { return null; }
  if (!st.isFile() || st.size > 64 * 1024) return 'damaged';
  try {
    const m = JSON.parse(readFileSync(path, 'utf8')) as SeedIncompleteMarker;
    const ok = m && m.version === 1 && typeof m.seed_id === 'string' && (m.retiring === undefined || (typeof m.retiring === 'string' && RETIRING_NAME.test(m.retiring) && m.retiring !== '.' && m.retiring !== '..'));
    return ok ? m : 'damaged';
  } catch {
    return 'damaged';
  }
}

export function removeSeedIncomplete(dir: string): void {
  try { unlinkSync(seedIncompletePath(dir)); } catch { /* already gone */ }
  fsyncDir(dir);
}

/** A short, safe summary of a partial seed for `status` and the stop messages. */
export interface SeedProgressSummary {
  seed_id: string;
  tables_done: number;
  tables: number;
  rows_copied: number;
  last_progress: string;
  counting: boolean;
}

export function summarizeProgress(p: SeedProgress): SeedProgressSummary {
  const rels = Object.values(p.relations);
  return {
    seed_id: p.seed_id,
    tables_done: rels.filter(r => r.state === 'done' || r.state === 'absent').length,
    tables: rels.length,
    rows_copied: rels.reduce((a, r) => a + r.rows_read, 0),
    last_progress: p.updated_at,
    counting: rels.length > 0 && rels.every(r => r.state === 'done' || r.state === 'absent'),
  };
}

/**
 * What `status` and `start` see of a seed that did not finish, read-only (no file is renamed). `finished` says whether
 * `seed.json` exists and can be read. Null means no partial seed: a finished seed, or nothing at all.
 * - `partial`: a progress file this build can read (its summary is set).
 * - `quarantined`: the generation marker names a progress file set aside as damaged.
 * - `orphaned`: a generation marker with no progress file, or a progress file this build cannot read.
 * - `legacy_partial`: a Rust store with no seed.json, no progress file and no state.json (an older seed that stopped before
 *   shadow mode ever ran). A started shadow's child creates an empty store too, so a store beside state.json reads as today.
 * - `damaged_final`: seed.json exists and cannot be read.
 */
export type SeedPartialState = 'partial' | 'quarantined' | 'orphaned' | 'legacy_partial' | 'damaged_final';
export interface SeedPartialView { state: SeedPartialState; summary: SeedProgressSummary | null; reason: string | null }

export function seedPartialView(dir: string, finished: 'readable' | 'unreadable' | 'absent'): SeedPartialView | null {
  if (finished === 'readable') return null;
  if (finished === 'unreadable') return { state: 'damaged_final', summary: null, reason: 'seed.json cannot be read' };
  const read = readSeedProgress(dir, null, { keep: false });
  const marker = readSeedIncomplete(dir);
  if (read.kind === 'ok') return { state: 'partial', summary: summarizeProgress(read.progress), reason: null };
  if (read.kind === 'corrupt') return { state: 'orphaned', summary: null, reason: `seed-progress.json is ${read.reason}` };
  if (marker && marker !== 'damaged' && marker.quarantined) return { state: 'quarantined', summary: null, reason: 'its progress file was set aside as damaged' };
  if (marker && marker !== 'damaged' && marker.retiring) return { state: 'orphaned', summary: null, reason: 'a --reseed stopped after it moved seed.json and before it moved the store' };
  if (marker) return { state: 'orphaned', summary: null, reason: 'the generation marker has no progress file' };
  if (existsSync(join(dir, 'store')) && !existsSync(join(dir, 'state.json'))) return { state: 'legacy_partial', summary: null, reason: 'a Rust store with no seed.json and no progress file' };
  return null;
}
