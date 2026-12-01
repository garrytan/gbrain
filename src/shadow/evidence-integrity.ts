/**
 * Whether the ledger of one evidence epoch is whole (the writer record and the loss record).
 *
 *   evidence/writer.<epoch>.<pid>.<rand>.json   written and synced by a shadow child before its first counted ledger row in
 *                                               the epoch; removed only at a clean end, after its final write succeeded
 *   evidence/evidence-missing.<epoch>.json      written and synced when a ledger append of the epoch failed
 *
 * A row waits up to 2 s in the child's memory before it is appended, so a child that dies (a crash, a kill, a power cut)
 * can lose rows nobody wrote down. Its writer record stays, and a reader whose writer process is gone reads the epoch as
 * missing. A failed append writes the loss record; when that write fails too, the child exits at once and leaves its
 * writer record. Status then leaves every read, search and privacy count of the epoch out (evidence.ts), so criteria 2
 * to 6 read missing until a reseed opens a new epoch. Neither record is ever removed by a reader.
 *
 * A writer record also carries the boot id and the process start time where the system shows them (Linux /proc). A
 * process id the system gives again to an unrelated process, after a restart or a reboot, then reads as a dead writer.
 * Known limit: where the system shows neither, the process id alone decides, the same limit the write comparisons'
 * liveness check has (write-compare.ts `running`).
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { flushDirectory, flushFile } from '../core/fs-durable.ts';

export type EvidenceIntegrity = { intact: true } | { intact: false; reason: string };

const coded = (code: string): Error => Object.assign(new Error(code), { code });
const SAFE = /^[A-Za-z0-9_-]{1,64}$/;
/** A reason the records carry: a plain token, never text that could hold content. */
export const integrityCode = (v: unknown): string => (typeof v === 'string' && /^[a-z][a-z0-9_:]{0,79}$/.test(v) ? v : 'unknown');
/** The reason a failed append is recorded with: its error code, else `append_failed`. */
export const appendFailure = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(code) ? `append_failed:${code.toLowerCase()}` : 'append_failed';
};

const evidenceDir = (dir: string): string => join(dir, 'evidence');
export const lossRecordPath = (dir: string, epoch: string): string => join(evidenceDir(dir), `evidence-missing.${epoch}.json`);

/** Process liveness, as the write comparisons read it: EPERM is a live process of another user. */
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/**
 * The identity of a process beyond its id: this boot, the process's start time in clock ticks since boot, and its state
 * (`Z` is a process that exited and was not yet reaped). Fields the system does not show are absent. The state is read,
 * never written into a record.
 */
export interface ProcessIdentity { boot_id?: string; start?: string; state?: string }

const readProc = (path: string): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } }; // silent-read-ok: no /proc (macOS, Windows) leaves the field absent; the process id alone then decides

/** Reads `pid`'s identity (Linux /proc). Field 3 of /proc/<pid>/stat is the state and field 22 the start time; the command name before them can hold spaces and brackets. */
export function processIdentity(pid: number, read: (path: string) => string | null = readProc): ProcessIdentity {
  const out: ProcessIdentity = {};
  const boot = read('/proc/sys/kernel/random/boot_id')?.trim();
  if (boot && /^[0-9a-f-]{8,64}$/i.test(boot)) out.boot_id = boot;
  const stat = read(`/proc/${pid}/stat`);
  const fields = stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ') : [];
  if (fields.length > 0 && /^[A-Za-z]$/.test(fields[0]!)) out.state = fields[0];
  if (fields.length > 19 && /^\d+$/.test(fields[19]!)) out.start = fields[19];
  return out;
}

/**
 * Whether the writer of a record is alive: its process id is in use, and the record's boot id and start time, where it
 * has them and the system shows them now, are the running process's. Another boot, or another start time, is another process.
 * A process that exited and was not yet reaped (state `Z` or `X`) keeps its id and start time, and is dead.
 */
export const writerAlive = (pid: number, rec: Record<string, unknown> = {}, identity: (pid: number) => ProcessIdentity = processIdentity): boolean => {
  if (!pidAlive(pid)) return false;
  const now = identity(pid);
  if (now.state === 'Z' || now.state === 'X') return false;
  if (typeof rec.boot_id === 'string' && now.boot_id !== undefined && rec.boot_id !== now.boot_id) return false;
  if (typeof rec.start === 'string' && now.start !== undefined && rec.start !== now.start) return false;
  return true;
};

type WriteSome = (fd: number, buf: Buffer, offset: number, length: number) => number;
const writeSome: WriteSome = (fd, buf, offset, length) => writeSync(fd, buf, offset, length);

/** Appends `text` whole, or throws: a write that stops short (zero bytes, or part of the text) is `short_write`. `write` is one write call (tests shorten it). */
export function appendWhole(path: string, text: string, write: WriteSome = writeSome): void {
  const buf = Buffer.from(text);
  const fd = openSync(path, 'a', 0o600);
  try {
    let off = 0;
    while (off < buf.length) {
      const n = write(fd, buf, off, buf.length - off);
      if (!(n > 0)) break;
      off += n;
    }
    if (off !== buf.length) throw coded('short_write');
  } finally { closeSync(fd); }
}

/** Publishes a record durably (temp file, file sync, rename, folder sync). Never creates the shadow directory itself. */
function publish(dir: string, path: string, body: Record<string, unknown>): void {
  if (!existsSync(dir)) throw coded('shadow_dir_missing');
  mkdirSync(evidenceDir(dir), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(body) + '\n', { mode: 0o600 });
    flushFile(tmp);
    renameSync(tmp, path);
  } catch (error) { rmSync(tmp, { force: true }); throw error; }
  flushDirectory(evidenceDir(dir));
}

/** Writes this process's writer record for `epoch` and returns its path. Throws when it cannot be made durable. */
export function openWriter(dir: string, epoch: string, pid: number = process.pid, now: number = Date.now()): string {
  if (!SAFE.test(epoch)) throw coded('epoch_id_invalid');
  const path = join(evidenceDir(dir), `writer.${epoch}.${pid}.${randomBytes(4).toString('hex')}.json`);
  const { boot_id, start } = processIdentity(pid);
  publish(dir, path, { version: 1, epoch_id: epoch, pid, opened_at: new Date(now).toISOString(), ...(boot_id ? { boot_id } : {}), ...(start ? { start } : {}) });
  return path;
}

/** Removes a writer record at a clean end and syncs the folder. Throws when the removal is not durable. */
export function closeWriter(dir: string, path: string): void {
  rmSync(path, { force: true });
  flushDirectory(evidenceDir(dir));
}

/** Records, durably, that rows of `epoch` were lost. The first reason is kept. Throws when it cannot be written. */
export function markEvidenceMissing(dir: string, epoch: string, reason: string, now: number = Date.now()): void {
  if (!SAFE.test(epoch)) throw coded('epoch_id_invalid');
  const path = lossRecordPath(dir, epoch);
  if (existsSync(path)) return;
  publish(dir, path, { version: 1, epoch_id: epoch, reason: integrityCode(reason), at: new Date(now).toISOString(), pid: process.pid });
}

function readRecord(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; } // silent-read-ok: null is the unreadable marker; the epoch then reads missing, never whole
}

/**
 * Whether the epoch's ledger is whole: no loss record, no record that cannot be read, and no writer record whose
 * process is gone. A live writer is normal (its rows in memory are in flight). No evidence folder is whole.
 */
export function readEvidenceIntegrity(dir: string, epoch: string, alive: (pid: number, rec: Record<string, unknown>) => boolean = writerAlive): EvidenceIntegrity {
  const root = evidenceDir(dir);
  if (!existsSync(root)) return { intact: true };
  let names: string[];
  try { names = readdirSync(root); } catch { return { intact: false, reason: 'integrity_unreadable' }; } // silent-read-ok: an unreadable folder reads missing
  if (names.includes(`evidence-missing.${epoch}.json`)) {
    const loss = readRecord(lossRecordPath(dir, epoch));
    return { intact: false, reason: loss && loss.epoch_id === epoch ? integrityCode(loss.reason) : 'integrity_record_unreadable' };
  }
  const prefix = `writer.${epoch}.`;
  for (const name of names) {
    if (!name.startsWith(prefix) || name.endsWith('.tmp')) continue; // a temp file is a writer record that was never published: no row followed it
    const m = /^(\d+)\.[0-9a-f]+\.json$/.exec(name.slice(prefix.length));
    const rec = m ? readRecord(join(root, name)) : null;
    if (m && !rec && !existsSync(join(root, name))) continue; // removed after the listing: its writer signed out at a clean end
    if (!m || !rec || rec.epoch_id !== epoch || rec.pid !== Number(m[1])) return { intact: false, reason: 'integrity_record_unreadable' };
    if (!alive(Number(m[1]), rec)) return { intact: false, reason: 'writer_interrupted' };
  }
  return { intact: true };
}
