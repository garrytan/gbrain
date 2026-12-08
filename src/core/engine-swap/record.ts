/**
 * The persisted run record of `gbrain engine swap --to rust --yes` (internal/docs/designs/RUST_ENGINE.md "Swap and the way
 * back"): one JSON file per brain, 0600, replaced atomically at every state change, under
 * `<gbrain home>/.gbrain/engine-swap/<brain key>/`. `--status` reads it without opening any engine, and `--resume`
 * continues from its state. It holds no secret: paths, hashes, counts and the run's own ids.
 *
 * Writes go through `SwapFs`, whose default is the real filesystem. Tests replace it to inject a full disk; nothing
 * in production can.
 */
import type { PreviousAuthority } from './route.ts';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';

export const SWAP_RECORD_VERSION = 1;

/** The persisted states, in order. `succeeded` is reported only after the route probe passed. */
export const SWAP_STATES = ['planned', 'checkpointed', 'fenced', 'verified', 'switched', 'succeeded'] as const;
export type SwapState = typeof SWAP_STATES[number];

export interface SwapRecord {
  version: typeof SWAP_RECORD_VERSION;
  run_id: string;
  plan_hash: string;
  policy_hash: string;
  brain: { key: string; engine: string; database_path: string };
  rust_store: string;
  shadow_dir: string;
  state: SwapState;
  started_at: string;
  updated_at: string;
  /** The digest of the seed plan the plan's gap count used (seed-gap-recheck.ts seedPlanDigest). The fence step refuses when the store's differs; absent on older records. */
  seed_plan_digest?: string;
  /** Whether the approved plan read the brain as managed (plan.ts `managed_known_losses`). Absent in a record an older build
   * wrote: read as unmanaged, so a brain managed now is refused (plan.ts managedRunGate). */
  managed?: boolean;
  /** The managed plan this run is approved for: its hash and the digest of the losses it named (plan.ts
   * managedLossesDigest). Written when a run starts on a managed plan and when `--resume --expect <hash>` approves one,
   * after the checks the resume runs pass. A resume of a managed brain asks again when the losses differ; absent on a
   * record an older build wrote, which then stands only for a plan with the run's own hash. */
  managed_approval?: { plan_hash: string; losses_digest: string; at: string };
  /** PGLite: a data-directory dump (no `format`). Postgres: `format: 'pg_dump_custom'`. Path, size and hash only. */
  checkpoint?: { format?: 'pg_dump_custom'; path: string; sha256: string; bytes: number; tables: Record<string, number> };
  fence?: { tables: number; drained: number; at: string };
  verify?: {
    passes: Array<{ id: string; repaired_rows: number; error: string | null }>;
    digests: Array<{ relation: string; rows: number; primary: string; rust: string }>;
    allocators: Array<{ relation: string; counter: string; floor: string | null; ok: boolean }>;
    probe: string;
    /** The count behind the fence of rows the Rust store has no home for (seed-gap-recheck.ts); always 0 on a verified run. */
    gaps?: { total: number; observed_at: string };
    at: string;
  };
  /** The managed carry (managed-carry.ts): only a run whose record says `managed` has it, so an unmanaged record keeps the
   * bytes it had before the carry existed. */
  managed_carry?: ManagedCarryRecord;
  switch?: { previous: PreviousAuthority; at: string };
  /** Set when a resume found this run switched with no store fence for it (a build without the fence, or another
   * run's accepted fence): writes may have reached the Rust store before the fence, so a failed probe never restores
   * the old engine (that would strand them); the run stays switched and fenced until a probe passes. */
  unfenced_switch?: { at: string };
  probe?: { effective_engine: string | null; database_path: string | null; ok: boolean; at: string };
  /** The last failure: the state it stopped at, its code and a diagnostic id (never a value). */
  error?: { state: SwapState; code: string; reason: string | null; diagnostic_id: string; at: string } | null;
  /** A failback of this swap (`gbrain engine swap --to <old engine>`); the swap's own state stays `succeeded`. */
  failback?: FailbackRecord;
}

/**
 * The receipt of a managed carry. `plan_digest` names the Rust store's managed carry plan the pre-copy used. `precopy` is
 * the resumable cursor of the copy before the write fence: the relation it is in and the last key it sent (null at the
 * start of that relation); `done` once every relation is copied. `delta` is the carry behind the fence. `verified` is the
 * check behind the fence that a resume at `verified` trusts only for the carry plan it names. `install_id` names the
 * installation of the change tracking the pre-copy ran under: the fenced read trusts the tracked delta only for that
 * installation, and a record with none (an earlier build's) copies every relation again behind the fence. `seed_id` names the
 * seed of the Rust store the copy went into: a store seeded again since holds none of it, so the copy starts over.
 */
export interface ManagedCarryRecord {
  plan_digest: string;
  install_id?: string;
  seed_id?: string;
  precopy: { relation: string | null; after: string[] | null; rows: number; done: boolean; at: string };
  delta?: { changes: number; carried: number; deleted: number; recopied: string[]; at: string };
  verified?: {
    plan_digest: string;
    relations: Array<{ relation: string; rows: number; digest: string; checked_keys: number }>;
    at: string;
  };
}

export const FAILBACK_STATES = ['planned', 'copied', 'verified', 'switched', 'succeeded'] as const;
export type FailbackState = typeof FAILBACK_STATES[number];

export interface FailbackRecord {
  state: FailbackState;
  plan_hash: string;
  target: string;
  started_at: string;
  updated_at: string;
  copy?: { pages: number; facts: number; open_loops: number; config: number; sources: number; at: string };
  verify?: { ok: boolean; mismatches: number; fingerprint: string; at: string };
  /** Present from `planned` on a managed brain (absent otherwise): the managed relations copied, the mode record write and the request page ids cleared. */
  managed?: { relations: Array<{ relation: string; rows: number; digest: string }>; mode: { enabled: boolean; mode_epoch: string; at: string } | null; page_ids_cleared: number; at: string };
  probe?: { effective_engine: string | null; database_path: string | null; ok: boolean; brain_ref?: string | null; at: string };
  error?: { state: FailbackState; code: string; reason: string | null; diagnostic_id: string; at: string } | null;
}

/** The filesystem calls the record makes; tests replace them, production never does. */
export interface SwapFs {
  open(path: string): number;
  write(fd: number, data: string | Uint8Array): void;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
}

export const REAL_FS: SwapFs = {
  open: path => openSync(path, 'w', 0o600),
  write: (fd, data) => { if (typeof data === 'string') writeSync(fd, data); else writeSync(fd, data); },
  fsync: fd => fsyncSync(fd),
  close: fd => closeSync(fd),
  rename: (from, to) => renameSync(from, to),
};

export function swapRunDir(brainKey: string): string {
  return join(configDir(), 'engine-swap', brainKey);
}

export function swapRecordPath(brainKey: string): string {
  return join(swapRunDir(brainKey), 'run.json');
}

/**
 * The run record of this brain: under its own key, or, once the config names the Rust store (after a swap, whose key
 * is the store's), the record whose `rust_store` is that store.
 */
export function findSwapRecordPath(brainKey: string | null, rustStore?: string | null): string | null {
  if (brainKey && existsSync(swapRecordPath(brainKey))) return swapRecordPath(brainKey);
  if (!rustStore) return brainKey ? swapRecordPath(brainKey) : null;
  const root = join(configDir(), 'engine-swap');
  let keys: string[] = [];
  // silent-read-ok: no engine-swap directory means no swap was ever recorded here; the brain's own path is the answer.
  try { keys = readdirSync(root).sort(); } catch { return brainKey ? swapRecordPath(brainKey) : null; }
  for (const key of keys) {
    const path = swapRecordPath(key);
    try {
      const record = readSwapRecord(path);
      if (record && resolve(record.rust_store) === resolve(rustStore)) return path;
    // silent-read-ok: a record another build wrote (or a partial file) is not this store's record; the scan goes on.
    } catch { /* not a record this build reads: skip it */ }
  }
  return brainKey ? swapRecordPath(brainKey) : null;
}

export function readSwapRecord(path: string): SwapRecord | null {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = JSON.parse(text) as SwapRecord;
  if (record.version !== SWAP_RECORD_VERSION || !SWAP_STATES.includes(record.state)) {
    throw new Error(`${path} is not a swap run record this gbrain reads`);
  }
  return record;
}

/** Atomic replace: write a temp file, fsync it, rename over the record, fsync the directory. */
export function writeSwapRecord(path: string, record: SwapRecord, fs: SwapFs = REAL_FS): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = fs.open(tmp);
  try {
    fs.write(fd, `${JSON.stringify(record, null, 2)}\n`);
    fs.fsync(fd);
  } finally {
    fs.close(fd);
  }
  fs.rename(tmp, path);
  flushDirectory(dirname(path), { bestEffort: true });
}

/** The state after `state` in the run's order. */
export function nextState(state: SwapState): SwapState | null {
  const i = SWAP_STATES.indexOf(state);
  return i >= 0 && i < SWAP_STATES.length - 1 ? SWAP_STATES[i + 1]! : null;
}
