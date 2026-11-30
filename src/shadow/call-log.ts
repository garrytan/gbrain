/**
 * Call records of the shadow follower's child: one content-free line per call it serves, so a slow queue can be traced to the call
 * that held it (which rpc method, which relation's apply, a delete or an upsert) without reading any row. Records go to
 * `<shadow dir>/calls/<UTC YYYY-MM-DD>.jsonl` (file 0600, directory 0700), appended by every child process of the brain, so each record
 * carries its start time, the child's pid and the call id. One record per rpc call and per exclusive read; one per apply that waited
 * and ran for `SLOW_APPLY_MS` or more. The day files are a partition, not a retention policy: nothing here deletes them.
 *
 * Content-free by construction: the record type holds no argument, key or value. The rpc method comes from `CALL_RPC_METHODS`, a
 * relation is a plain table name, an outcome is `ok`, `cancelled` or `error:<code>`; anything else is written as `other`. The shadow
 * directory is never recreated (after `stop --delete` a late call must not bring evidence back), and a write failure is ignored.
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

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

/** Appends one record. Never throws and never recreates the shadow directory. */
export function appendCallRecord(shadowDir: string, r: CallRecord): void {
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
    appendFileSync(join(dir, `${r.ts.slice(0, 10)}.jsonl`), JSON.stringify(clean) + '\n', { mode: 0o600 });
  } catch { /* a diagnostic: never fails or delays the call it describes */ } // silent-read-ok: a write of a diagnostic record, not a read; a failure must not change the call
}
