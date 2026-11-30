/**
 * Call records of the shadow follower's child: one content-free line per call it serves, so a slow queue can be traced to the call
 * that held it (which rpc method, which relation's apply, a delete or an upsert) without reading any row. Records go to
 * `<shadow dir>/calls/<UTC YYYY-MM-DD>.jsonl` (file 0600, directory 0700), appended by every child process of the brain, so each record
 * carries its start time, the child's pid and the call id. One record per rpc call and per exclusive read; one per apply that waited
 * and ran for `SLOW_APPLY_MS` or more. The log is bounded so a long run cannot fill the shadow-store volume that holds follower state and
 * checkpoints. Each day file stops at `CALL_LOG_DAY_BYTES` (one `capped` marker line closes it and the rest of that UTC day is not
 * recorded), and starting a new day file removes the oldest ones beyond `CALL_LOG_KEEP_DAYS`.
 *
 * Content-free by construction: the record type holds no argument, key or value. The rpc method comes from `CALL_RPC_METHODS`, a
 * relation is a plain table name, an outcome is `ok`, `cancelled` or `error:<code>`; anything else is written as `other`. The shadow
 * directory is never recreated (after `stop --delete` a late call must not bring evidence back), and a write failure is ignored.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The most bytes one day file holds (64 MiB, about 300,000 records). The record that crosses it is kept, then one marker line is
 * written and later calls of that day are skipped; the next UTC day starts a new file. Several child processes may append at once,
 * so the file can pass the cap by a few records and carry more than one marker. It never grows past that.
 */
export const CALL_LOG_DAY_BYTES = 64 * 1024 * 1024;
/** The newest day files kept; the file that starts a new day removes the older ones (14 files of at most 64 MiB is under 1 GiB). */
export const CALL_LOG_KEEP_DAYS = 14;
/** An apply that waited and ran this long (ms, together) is recorded; faster ones are not. */
export const SLOW_APPLY_MS = 1_000;
export type CallKind = 'rpc' | 'exclusive' | 'apply';
/** What an apply did to its relation: deletes only, upserts only, or both (counted from its keys and rows, never read). */
export type ApplyShape = 'delete' | 'upsert' | 'mixed';
/** The follower's rpc methods (follow-child.ts `call`); any other name is recorded as `other`. */
export const CALL_RPC_METHODS: ReadonlySet<string> = new Set([
  'state', 'confirmSeal', 'commitSeal', 'revokeSeal', 'barrier', 'seedPlan', 'relationDigest', 'relationEntries', 'replaceInterval',
  'relationDirty', 'holdOwnerOnly', 'allocatorCheck', 'probe', 'probeReset', 'factCheck', 'watermark',
]);

export interface CallRecord {
  /** When the call was queued (ISO, UTC); the file's day is this day. */
  ts: string;
  kind: CallKind;
  method?: string;
  relation?: string;
  op?: ApplyShape;
  /** The keys an apply carried (a count). */
  n?: number;
  id?: number;
  pid: number;
  /** Queued until it started, and started until it ended (monotonic, ms). */
  wait_ms: number;
  run_ms: number;
  outcome: string;
}

/** The kind of an apply from how many keys it names and how many rows it carries (a key with no row is a delete). */
export function applyShape(keys: number, rows: number): ApplyShape {
  const deletes = Math.max(0, keys - rows);
  return deletes > 0 ? (rows > 0 ? 'mixed' : 'delete') : 'upsert';
}

const TOKEN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const token = (v: unknown): string => (typeof v === 'string' && TOKEN.test(v) ? v : 'other');

/** Removes the oldest day files so that at most `keep` remain (names sort by date). A failure leaves them. */
function pruneDayFiles(dir: string, keep: number): void {
  try {
    const days = readdirSync(dir).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort();
    for (const n of days.slice(0, Math.max(0, days.length - Math.max(1, keep)))) rmSync(join(dir, n), { force: true });
  } catch { /* retention is best effort */ } // silent-read-ok: a cleanup of old diagnostics, not a read
}

/** Appends one record. Never throws and never recreates the shadow directory. `maxDayBytes` is the day file cap and `keepDays` the retention (tests lower them). */
export function appendCallRecord(shadowDir: string, r: CallRecord, maxDayBytes: number = CALL_LOG_DAY_BYTES, keepDays: number = CALL_LOG_KEEP_DAYS): void {
  try {
    if (!existsSync(shadowDir)) return;
    const clean: CallRecord = {
      ts: r.ts, kind: r.kind,
      ...(r.method !== undefined ? { method: CALL_RPC_METHODS.has(r.method) ? r.method : 'other' } : {}),
      ...(r.relation !== undefined ? { relation: token(r.relation) } : {}),
      ...(r.op !== undefined ? { op: r.op } : {}),
      ...(r.n !== undefined ? { n: r.n } : {}),
      ...(Number.isSafeInteger(r.id) ? { id: r.id } : {}),
      pid: r.pid, wait_ms: r.wait_ms, run_ms: r.run_ms,
      outcome: r.outcome === 'ok' || r.outcome === 'cancelled' ? r.outcome : `error:${token(r.outcome.replace(/^error:/, ''))}`,
    };
    const dir = join(shadowDir, 'calls');
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return; } // not recursive: a deleted shadow directory stays deleted
    const file = join(dir, `${r.ts.slice(0, 10)}.jsonl`);
    let size = 0;
    let fresh = false;
    try { size = statSync(file).size; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; fresh = true; } // an unreadable size is a full file: skip, never grow it blindly
    if (size >= maxDayBytes) return; // capped: the marker was written by the record that crossed the cap
    const line = JSON.stringify(clean) + '\n';
    appendFileSync(file, line, { mode: 0o600 });
    if (fresh) pruneDayFiles(dir, keepDays);
    if (size + Buffer.byteLength(line) >= maxDayBytes) appendFileSync(file, JSON.stringify({ ts: r.ts, kind: 'capped', pid: r.pid, cap_bytes: maxDayBytes }) + '\n', { mode: 0o600 });
  } catch { /* a diagnostic: never fails or delays the call it describes */ } // silent-read-ok: a write of a diagnostic record, not a read; a failure must not change the call
}
