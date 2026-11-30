/**
 * The shadow child's ledger writer: holds finished comparison rows for at most one flush interval, appends them, and keeps
 * the evidence-integrity records of every epoch it writes (evidence-integrity.ts).
 *
 *   - Before the first row of an epoch is held, its writer record is made durable. When that fails, the epoch's loss
 *     record is written instead; when that fails too, the child exits at once.
 *   - An append that fails or stops short writes the loss record of every epoch whose rows it held (they are lost). When
 *     that write fails, the child exits at once and leaves its writer records, so the epoch still reads missing.
 *   - At a clean end, after the final append succeeded, each day file written is synced and the writer records are removed.
 *
 * A private read set aside as relation_dirty is the only row that holds its privacy check open (no rerun says it again),
 * so a failed append keeps such rows for the next flush (at most SHADOW_PRIVATE_DIRTY_HOLD_ROWS). Written twice, a kept row
 * adds one more open check (fail closed); a compared row written twice would count twice, so it is never kept.
 */
import { existsSync } from 'node:fs';
import { flushDirectory, flushFile } from '../core/fs-durable.ts';
import { appendFailure, closeWriter, markEvidenceMissing, openWriter } from './evidence-integrity.ts';
import { appendLedgerRows, ledgerDir, type ShadowLedgerRow } from './ledger.ts';

/** Private relation_dirty rows kept across failed appends, at most. */
export const SHADOW_PRIVATE_DIRTY_HOLD_ROWS = 1_000;

export interface EvidenceWriterOptions {
  dir: string;
  now: () => number;
  /** The interval of the timer that appends held rows when no more reads arrive. */
  flushMs?: number;
  /** Ends the process (the child's `deps.exit`). Absent in-process: the writer then stops closing its records instead. */
  exit?: (code: number) => void;
  /** Runs after each flush (the child writes its summary file there). */
  afterFlush?: () => void;
}

export interface EvidenceWriter {
  /**
   * Makes `epoch`'s writer record durable, or its loss record when the writer record cannot be written. Called before a
   * comparison starts: false when neither could be written (the process is then ended through `exit`), so nothing is compared
   * that could be lost unrecorded. True for no epoch (its rows count nowhere) and for a shadow directory that is gone.
   */
  open(epoch: string | null): boolean;
  /** Holds a row for the next flush. Its epoch's writer record is made durable first. */
  push(row: ShadowLedgerRow): void;
  /** Appends the held rows: always when `force`, else once 50 are held or 2 s passed since the last flush. */
  flush(force: boolean): void;
  /** The final flush of a clean end: on success the day files are synced and every writer record is removed. */
  finish(): void;
}

export function createEvidenceWriter(o: EvidenceWriterOptions): EvidenceWriter {
  const rows: ShadowLedgerRow[] = [];
  let held: ShadowLedgerRow[] = [];
  const writers = new Map<string, string>(); // epoch id -> writer record path
  const written = new Set<string>(); // day files appended since the start
  let lost = false; // an epoch's rows were lost, and its loss record could not be written: no record may be closed
  let lastFlush = o.now();

  /** Records that rows of `epochs` were lost. A record that cannot be written ends the process at once. */
  const lose = (epochs: Iterable<string>, reason: string): void => {
    for (const epoch of epochs) {
      try { markEvidenceMissing(o.dir, epoch, reason, o.now()); } catch {
        lost = true;
        o.exit?.(1);
        return;
      }
    }
  };

  const flush = (force: boolean): void => {
    if (!force && rows.length < 50 && o.now() - lastFlush < 2_000) return;
    lastFlush = o.now();
    const batch = [...held.splice(0), ...rows.splice(0)];
    if (batch.length > 0 && !existsSync(o.dir)) return; // `stop --delete` removed the shadow and every epoch with it: nothing is left to protect
    for (const day of new Set(batch.map((r) => r.ts.slice(0, 10)))) { // one day file at a time: a day that takes no write never costs another day its rows
      const dayRows = batch.filter((r) => r.ts.slice(0, 10) === day);
      try {
        const paths = appendLedgerRows(o.dir, dayRows);
        if (paths === null) return; // removed between the check and the append, as above
        for (const p of paths) written.add(p);
      } catch (error) {
        held.push(...dayRows.filter((r) => r.private_read === true && r.reason === 'relation_dirty'));
        lose(new Set(dayRows.flatMap((r) => (r.epoch_id ? [r.epoch_id] : []))), appendFailure(error));
      }
    }
    held = held.slice(-SHADOW_PRIVATE_DIRTY_HOLD_ROWS);
    try { o.afterFlush?.(); } catch { /* a full disk loses the summary, never the child */ }
  };

  const timer = setInterval(() => { if (rows.length || held.length) flush(true); }, o.flushMs ?? 2_000);
  (timer as { unref?: () => void }).unref?.();

  const open = (epoch: string | null | undefined): boolean => {
    if (!epoch || writers.has(epoch) || !existsSync(o.dir)) return !lost;
    try { writers.set(epoch, openWriter(o.dir, epoch)); } catch {
      writers.set(epoch, ''); // tried once: the loss record below stands for the epoch
      lose([epoch], 'writer_open_failed');
    }
    return !lost;
  };

  return {
    open,
    push(row) {
      open(row.epoch_id);
      rows.push(row);
    },
    flush,
    finish() {
      clearInterval(timer);
      flush(true);
      if (lost || rows.length > 0 || held.length > 0 || !existsSync(o.dir)) return; // an unclean end: the records stay and the epoch reads missing
      try {
        for (const p of written) if (existsSync(p)) flushFile(p);
        // A day file this child created is durable only once its folder is: the folder entries (and the ledger folder's own entry, when this child made it) are synced before any writer record goes.
        if (written.size > 0) { flushDirectory(ledgerDir(o.dir)); flushDirectory(o.dir); }
        for (const p of writers.values()) if (p) closeWriter(o.dir, p);
        writers.clear(); // a row pushed after this end (an in-process caller) opens a new record
      } catch { /* a record that stays reads as an interrupted writer: missing, never whole */ } // silent-read-ok: a failed sync leaves the writer record, which reads as missing evidence, never as whole
    },
  };
}
