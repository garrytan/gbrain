/**
 * The shadow ledger (plan PR S1): content-free evidence under `<shadow dir>`.
 *
 *   ledger/YYYY-MM-DD.jsonl   one row per comparison, appended by the child (UTC day)
 *   summaries/<id>.json       running counts of one child process, rewritten by that child
 *   faults.jsonl              child exits, restarts and why mirroring stopped, appended by the serving process, and the
 *                             child's own `rust_internal_error` lines
 *   usage/YYYY-MM-DD.jsonl    per-operation call counts the serving processes append (usage.ts)
 *
 * A ledger row holds time, operation, outcome, reason code, both latencies and row counts: never a slug, title,
 * query, page content or source id. Every file is mode 0600. Each child owns its own summary file, so several
 * serving processes (CLI, serve, workers) never race on one file; `readShadowSummary` adds them up.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ShadowOutcome } from './classify.ts';
import { newMirrorCounters, type MirrorCounters } from './mirror.ts';

export interface ShadowLedgerRow {
  ts: string;
  op: string;
  outcome: ShadowOutcome;
  reason?: string;
  /** The evidence epoch of the child that compared it (evidence-epoch.ts); a row without one counts for no epoch. */
  epoch_id?: string;
  /** For stale, inconclusive and collation_order rows: the mismatch that was found. */
  mismatch?: 'diff' | 'order_diff';
  /** How the stable rerun of an inconclusive sample ended (child.ts): `matched`, `differed`, or `skipped:<why>`. Absent when none was due. */
  rerun?: string;
  /** The opaque sample id (samples.ts): links an unresolved (`rerun: 'pending'`) row to the completion row that settles it. Content-free. */
  sid?: string;
  /** The read asked for the read policy (`excludePrivate`); content-free. The status counts a ranked-search diff only for such a read (exactness.ts). */
  private_read?: true;
  primary_ms: number;
  rust_ms: number | null;
  primary_rows: number | null;
  rust_rows: number | null;
}

export type OutcomeCounts = Partial<Record<ShadowOutcome, number>>;

export interface ShadowSummaryFile {
  version: 1;
  child_id: string;
  started_at: string;
  updated_at: string;
  first_event_at: string | null;
  last_event_at: string | null;
  by_op: Record<string, OutcomeCounts>;
  /** Comparisons the child dropped because its own queue was full. */
  child_shed: number;
  /** The latest cumulative counters the serving process sent. */
  primary: MirrorCounters;
  /** The serving process that sent them: a restarted child gets the same cumulative counters again. */
  primary_pid?: number;
}

export interface ShadowSummary {
  children: number;
  first_event_at: string | null;
  last_event_at: string | null;
  by_op: Record<string, OutcomeCounts>;
  child_shed: number;
  primary: MirrorCounters;
}

export interface ShadowFault {
  ts: string;
  kind: 'child_exit' | 'child_hung' | 'spawn_failed' | 'mirroring_disabled' | 'privacy_pause' | 'writer_observation_failed'
    // The child's own record of a Rust panic or internal error (evidence-epoch.ts); one union member of its own.
    | 'rust_internal_error'
    // The child could not append some comparison rows to the ledger (child.ts), so the epoch's evidence may lack mismatches; `detail` is `rows=<n>`. Counted as a child fault of the epoch: the swap check stays closed until a new epoch starts.
    | 'evidence_write_lost'
    // Only an older writer writes this (the serving process could not write down its sent count, or a client child could not record its verdicts); status still reads it as no evidence for the epoch. A build that keeps the per-session obligation (write-compare.ts) writes none: its proof is the owed record and the settled count, never a fault line.
    | 'write_samples_unrecorded';
  detail: string;
  /** The evidence epoch current when it was recorded; `rust_internal_error` always has it (evidence-epoch.ts). */
  epoch_id?: string;
}

/**
 * Creates a subdirectory of the shadow directory, never the shadow directory itself: `stop --delete` removes it,
 * and a late write from a still-running child must not bring the evidence back. False when the shadow directory is gone.
 */
function ensureDir(dir: string, shadowDir: string): boolean {
  if (!existsSync(shadowDir)) return false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return true;
}

export function ledgerDir(shadowDir: string): string { return join(shadowDir, 'ledger'); }
export function summariesDir(shadowDir: string): string { return join(shadowDir, 'summaries'); }
export function faultsPath(shadowDir: string): string { return join(shadowDir, 'faults.jsonl'); }

/** Appends ledger rows for one UTC day file. */
export function appendLedgerRows(shadowDir: string, rows: readonly ShadowLedgerRow[]): void {
  if (rows.length === 0) return;
  const dir = ledgerDir(shadowDir);
  if (!ensureDir(dir, shadowDir)) return;
  const byDay = new Map<string, string[]>();
  for (const row of rows) {
    const day = row.ts.slice(0, 10);
    const lines = byDay.get(day) ?? [];
    lines.push(JSON.stringify(row));
    byDay.set(day, lines);
  }
  for (const [day, lines] of byDay) appendFileSync(join(dir, `${day}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });
}

/** What a child writes down BEFORE it risks a ledger append (`evidence/ledger-pending.<child id>.json`): the epochs whose rows are in flight. */
export interface LedgerWriteObligation { v: 1; child_id: string; epoch_ids: string[]; ts: string }
const OBLIGATION_FILE = /^ledger-pending\.[^/]+\.json$/;
function obligationPath(shadowDir: string, childId: string): string { return join(shadowDir, 'evidence', `ledger-pending.${childId}.json`); }

/**
 * Writes the obligation, before a flush's rows are appended or dropped: the swap check reads an outstanding one as lost evidence
 * (evidence.ts), so a flush that fails, or a child that dies mid-append, can never leave the evidence looking cleaner. Throws when the
 * file cannot be written (the caller then neither appends nor drops anything); a deleted shadow directory is not recreated.
 */
export function armLedgerObligation(shadowDir: string, childId: string, epochIds: readonly string[], now: Date): void {
  if (!ensureDir(join(shadowDir, 'evidence'), shadowDir)) return;
  const record: LedgerWriteObligation = { v: 1, child_id: childId, epoch_ids: [...epochIds].sort(), ts: now.toISOString() };
  writeFileSync(obligationPath(shadowDir, childId), JSON.stringify(record) + '\n', { mode: 0o600 });
}

/** Removes the obligation once its rows or the loss marker are durable. Throws when it cannot be removed (it then stays, and the epoch stays closed). */
export function clearLedgerObligation(shadowDir: string, childId: string): void {
  try { unlinkSync(obligationPath(shadowDir, childId)); } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
}

/**
 * The outstanding obligations that count against an epoch: those naming it, and an unparsable one (a torn write) written after the
 * epoch started. Null when the directory cannot be read (missing evidence is never read as none); a missing directory is none.
 */
export function outstandingLedgerObligations(shadowDir: string, epochId: string, epochStartedAtMs: number): number | null {
  const dir = join(shadowDir, 'evidence');
  let names: string[];
  try { names = readdirSync(dir); } catch (error) { return (error as { code?: string }).code === 'ENOENT' ? 0 : null; }
  let n = 0;
  for (const name of names) {
    if (!OBLIGATION_FILE.test(name)) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<LedgerWriteObligation>;
      if (Array.isArray(parsed.epoch_ids) ? parsed.epoch_ids.includes(epochId) : true) n++;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') continue; // cleared between the listing and the read
      try { if (statSync(join(dir, name)).mtimeMs >= epochStartedAtMs) n++; } catch { /* cleared meanwhile */ }
    }
  }
  return n;
}

/**
 * Removes the notes that cannot count against the active epoch: those that name only other epochs (a child that died in an older epoch
 * leaves its note behind for good), and unparsable ones last written before the active epoch started. A note that names the active epoch
 * is never touched, whoever owns it. A live child of an older epoch loses nothing it needs: its rows count for no epoch but its own.
 * Returns how many were removed. Never throws.
 */
export function reclaimObsoleteLedgerObligations(shadowDir: string, epochId: string, epochStartedAtMs: number): number {
  const dir = join(shadowDir, 'evidence');
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!OBLIGATION_FILE.test(name)) continue;
      const path = join(dir, name);
      try {
        let obsolete: boolean;
        try {
          const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LedgerWriteObligation>;
          obsolete = Array.isArray(parsed.epoch_ids) && !parsed.epoch_ids.includes(epochId);
        } catch { obsolete = statSync(path).mtimeMs < epochStartedAtMs; }
        if (obsolete) { unlinkSync(path); removed++; }
      } catch { /* silent-read-ok: cleanup only; a note that is gone or cannot be removed stays counted by outstandingLedgerObligations, never read as none */ }
    }
  } catch { /* silent-read-ok: cleanup only; an unreadable directory is read as unreadable (null) by outstandingLedgerObligations */ }
  return removed;
}

export function writeSummaryFile(shadowDir: string, summary: ShadowSummaryFile): void {
  const dir = summariesDir(shadowDir);
  if (!ensureDir(dir, shadowDir)) return;
  const path = join(dir, `${summary.child_id}.json`);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(summary) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

export function appendFault(shadowDir: string, fault: ShadowFault): void {
  if (!existsSync(shadowDir)) return;
  appendFileSync(faultsPath(shadowDir), JSON.stringify(fault) + '\n', { mode: 0o600 });
}

/**
 * The records of one append-only JSON-lines file. A torn LAST line (a writer is mid-append, or the disk filled) is
 * skipped; an unparsable line anywhere else, or a file that cannot be read, gives null: missing evidence is never read
 * as a smaller number.
 */
export function readJsonlStrict<T>(path: string): T[] | null {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return null; } // silent-read-ok: null is the unreadable marker; callers leave their field absent, never zero
  const lines = text.split('\n');
  const out: T[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    try { out.push(JSON.parse(lines[i]!) as T); } catch { if (i !== lines.length - 1) return null; }
  }
  return out;
}

/**
 * The whole fault history. Null (unreadable evidence) when the file cannot be read, a complete line is not JSON, or a
 * record is not a fault (no string `kind` and `ts`, or a non-string `epoch_id`); only an unfinished final line is
 * tolerated. A missing file is an empty history.
 */
export function readAllFaults(shadowDir: string): ShadowFault[] | null {
  const path = faultsPath(shadowDir);
  if (!existsSync(path)) return [];
  const faults = readJsonlStrict<ShadowFault>(path);
  const ok = (f: unknown): boolean => !!f && typeof f === 'object' && typeof (f as ShadowFault).kind === 'string' && typeof (f as ShadowFault).ts === 'string'
    && ((f as ShadowFault).epoch_id === undefined || typeof (f as ShadowFault).epoch_id === 'string');
  return faults !== null && faults.every(ok) ? faults : null;
}

export function readFaults(shadowDir: string, limit = 20): ShadowFault[] {
  const path = faultsPath(shadowDir);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  const out: ShadowFault[] = [];
  for (const line of lines.slice(-limit)) {
    try { out.push(JSON.parse(line) as ShadowFault); } catch { /* skip a torn line */ }
  }
  return out;
}

function minIso(a: string | null, b: string | null): string | null { return !a ? b : !b ? a : a < b ? a : b; }
function maxIso(a: string | null, b: string | null): string | null { return !a ? b : !b ? a : a > b ? a : b; }

/** Adds up every child's summary file. */
export function readShadowSummary(shadowDir: string): ShadowSummary {
  const total: ShadowSummary = { children: 0, first_event_at: null, last_event_at: null, by_op: {}, child_shed: 0, primary: newMirrorCounters() };
  const dir = summariesDir(shadowDir);
  const byPid = new Map<number | string, MirrorCounters>();
  if (!existsSync(dir)) return total;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    let file: ShadowSummaryFile;
    try { file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as ShadowSummaryFile; } catch { continue; }
    if (file?.version !== 1) continue;
    total.children++;
    total.first_event_at = minIso(total.first_event_at, file.first_event_at);
    total.last_event_at = maxIso(total.last_event_at, file.last_event_at);
    total.child_shed += file.child_shed ?? 0;
    for (const [op, counts] of Object.entries(file.by_op ?? {})) {
      const into = total.by_op[op] ?? (total.by_op[op] = {});
      for (const [outcome, n] of Object.entries(counts) as Array<[ShadowOutcome, number]>) into[outcome] = (into[outcome] ?? 0) + n;
    }
    // Cumulative per serving process: the latest file of one process wins, files of different processes add.
    const mine = byPid.get(file.primary_pid ?? name) ?? newMirrorCounters();
    for (const key of Object.keys(mine) as Array<keyof MirrorCounters>) mine[key] = Math.max(mine[key], file.primary?.[key] ?? 0);
    byPid.set(file.primary_pid ?? name, mine);
  }
  for (const counters of byPid.values()) {
    for (const key of Object.keys(total.primary) as Array<keyof MirrorCounters>) total.primary[key] += counters[key];
  }
  return total;
}
