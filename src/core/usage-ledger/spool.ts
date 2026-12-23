/**
 * Crash-safe bounded JSONL spool ($GBRAIN_HOME/.gbrain/usage-spool/<harness>/).
 *
 * Implements the Wave 1B --contract v1 spool layout:
 *   - Active segment: pending.jsonl (rotated at 1 MiB after pruning expired
 *     records into immutable seg-<rotated_ts_ms>-<seq>.jsonl named with
 *     rotation-time currentNow so fresh records retain their full 7-day window).
 *   - Closed segments: seg-<rotated_ts_ms>-<seq>.jsonl drained in ascending
 *     (rotated_ts_ms, seq) order and unlinked only after durable SQLite commit.
 *   - Atomic lock publication (.spool.lock published via temp-file +
 *     publishExclusive with mutex-guarded dead-owner recovery) so the lock file
 *     is never empty on a disk with hard links and two recoverers can never unlink a live writer's lock.
 *   - Line-by-line drain isolation: malformed/contract-invalid lines are
 *     quarantined to *.rejected and counted in dropped_events/dropped_bytes
 *     instead of wedging the harness queue.
 *   - Total 50 MiB (52,428,800 bytes) and 7-day retention enforced across
 *     closed segments, recoverable dead/stale draining segments, and pending.jsonl.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { publishExclusive } from '../fs-durable.ts';
import {
  ensureSecureDir,
  ensureSecureFileMode,
  resolveHarnessSpoolDir,
  validateHarnessName,
} from './paths.ts';
import { ingestRecordsIntoDb, validateRecordEnvelope, withUsageLedger } from './store.ts';
import {
  UsageLedgerError,
  type IngestCounts,
  type SpoolState,
  type UsageLedgerPathOptions,
  type UsageLedgerRecord,
} from './types.ts';

export const SPOOL_DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 52,428,800 bytes (50 MiB)
export const SPOOL_DEFAULT_MAX_AGE_DAYS = 7;
export const SPOOL_SEGMENT_ROTATE_BYTES = 1024 * 1024; // 1 MiB closed segment target

const SPOOL_ACTIVE_FILE = 'pending.jsonl';
const SPOOL_LEGACY_ACTIVE_FILE = 'events.jsonl';
const SPOOL_STATE_FILE = 'spool-state.json';
const SPOOL_LOCK_FILE = '.spool.lock';
const SPOOL_REAP_LOCK_FILE = '.spool.lock.reap';
const LOCK_TIMEOUT_MS = 5000;
const CORRUPT_LOCK_AGE_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SEG_RE = /^seg-(\d+)-(\d+)\.jsonl$/;
const DRAIN_PID_RE = /\.(\d+)\.(\d+)\.[a-f0-9]+\.draining$/;
const REJECTED_SEG_RE = /^seg-(\d+)-(\d+)\.jsonl\.rejected$/;
const REJECTED_DRAIN_RE = /\.(\d+)\.(\d+)\.[a-f0-9]+\.draining\.rejected$/;

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function writeAtomicSecure(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  ensureSecureFileMode(tmpPath);
  renameSync(tmpPath, targetPath);
  ensureSecureFileMode(targetPath);
}

function tryAtomicLinkLock(lockPath: string, token: string): boolean {
  const tmpPath = `${lockPath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    writeFileSync(tmpPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    ensureSecureFileMode(tmpPath);
    publishExclusive(tmpPath, lockPath);
    // Without hard links the lock is empty for an instant, so another process may have taken it for an abandoned one.
    try { return readFileSync(lockPath, 'utf8').trim() === token; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; } // silent-read-ok: only a missing lock isn't ours; giving up one we hold would block everybody
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') return false;
    throw new UsageLedgerError(
      'usage_ledger_unavailable',
      `Failed to acquire spool lock: ${err instanceof Error ? err.message : String(err)}`,
      true,
    );
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch { // silent-read-ok: cleanup temporary hardlink staging file
    }
  }
}

/** The time by the disk's own clock: a network share can set file times minutes away from this computer's clock. */
function diskNow(dir: string): number {
  const probe = join(dir, `.clock.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`);
  writeFileSync(probe, '', { mode: 0o600 });
  try { return statSync(probe).mtimeMs; } finally { unlinkSync(probe); }
}

function isLockTokenReapable(lockPath: string): string | null {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) {
      const st = statSync(lockPath);
      return diskNow(dirname(lockPath)) - st.mtimeMs > CORRUPT_LOCK_AGE_MS ? '' : null;
    }
    const ownerPid = Number(raw.split(':')[0]);
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      return isPidAlive(ownerPid) ? null : raw;
    }
    const st = statSync(lockPath);
    return diskNow(dirname(lockPath)) - st.mtimeMs > CORRUPT_LOCK_AGE_MS ? raw : null;
  } catch { // silent-read-ok: lock file disappeared or raced with owner release
    return null;
  }
}

function tryReapDeadLock(spoolDir: string, lockPath: string): boolean {
  const reapPath = join(spoolDir, SPOOL_REAP_LOCK_FILE);
  const reapToken = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
  // Only one recoverer may inspect and unlink a dead lock at a time so two
  // recoverers cannot unlink a third live writer's newly acquired lock.
  if (!tryAtomicLinkLock(reapPath, reapToken)) {
    // Reap stale reap-lock if its owner died
    const deadReap = isLockTokenReapable(reapPath);
    if (deadReap !== null) {
      try {
        if (readFileSync(reapPath, 'utf8').trim() === deadReap) unlinkSync(reapPath);
      } catch { // silent-read-ok: raced reap-lock cleanup
      }
    }
    return false;
  }
  try {
    const expected = isLockTokenReapable(lockPath);
    if (expected === null) return false;
    try {
      if (readFileSync(lockPath, 'utf8').trim() === expected) {
        unlinkSync(lockPath);
        return true;
      }
    } catch { // silent-read-ok: lock already released by another process
    }
    return false;
  } finally {
    try {
      if (readFileSync(reapPath, 'utf8').trim() === reapToken) unlinkSync(reapPath);
    } catch { // silent-read-ok: cleanup reap-lock in finally
    }
  }
}

function withSpoolLock<T>(spoolDir: string, fn: () => T): T {
  const lockPath = join(spoolDir, SPOOL_LOCK_FILE);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (!tryAtomicLinkLock(lockPath, token)) {
    if (tryReapDeadLock(spoolDir, lockPath)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new UsageLedgerError(
        'usage_ledger_timeout',
        'Timed out waiting for local usage spool lock.',
        true,
      );
    }
    sleepSyncMs(10);
  }

  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lockPath, 'utf8').trim() === token) {
        unlinkSync(lockPath);
      }
    } catch { // silent-read-ok: best-effort ownership-verified lock cleanup in finally
    }
  }
}

export function readSpoolState(spoolDir: string, harness: string): SpoolState {
  const statePath = join(spoolDir, SPOOL_STATE_FILE);
  if (!existsSync(statePath)) {
    return { harness, dropped_events: 0, dropped_bytes: 0, updated_at_ms: 0 };
  }
  const raw = readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<SpoolState>;
  return {
    harness: typeof parsed.harness === 'string' && parsed.harness ? parsed.harness : harness,
    dropped_events: Number.isFinite(parsed.dropped_events) ? Math.max(0, Math.trunc(parsed.dropped_events!)) : 0,
    dropped_bytes: Number.isFinite(parsed.dropped_bytes) ? Math.max(0, Math.trunc(parsed.dropped_bytes!)) : 0,
    updated_at_ms: Number.isFinite(parsed.updated_at_ms) ? Math.trunc(parsed.updated_at_ms!) : 0,
  };
}

function recordTimestampMs(rec: UsageLedgerRecord): number {
  if (rec.record_type === 'agent_run') return rec.started_at_ms;
  return rec.timestamp_ms;
}

interface SpoolSegmentMeta {
  name: string;
  fullPath: string;
  tsMs: number;
  seq: number;
  bytes: number;
  kind: 'closed' | 'recoverable-draining';
}

function parseClosedSegment(name: string): { tsMs: number; seq: number } | null {
  const m = SEG_RE.exec(name);
  if (!m) return null;
  return { tsMs: Number(m[1]), seq: Number(m[2]) };
}

function isRecoverableDraining(name: string, currentPid: number): boolean {
  if (!name.endsWith('.draining')) return false;
  const m = DRAIN_PID_RE.exec(name);
  if (!m) return true;
  const pid = Number(m[2]);
  if (pid === currentPid) return true;
  return !isPidAlive(pid);
}

interface RejectedSegmentMeta {
  name: string;
  fullPath: string;
  tsMs: number;
  seq: number;
  bytes: number;
}

function listRejectedSegments(spoolDir: string): RejectedSegmentMeta[] {
  const out: RejectedSegmentMeta[] = [];
  for (const name of readdirSync(spoolDir)) {
    if (!name.endsWith('.rejected')) continue;
    const fullPath = join(spoolDir, name);
    try {
      const st = statSync(fullPath);
      const segM = REJECTED_SEG_RE.exec(name);
      const drainM = !segM ? REJECTED_DRAIN_RE.exec(name) : null;
      const tsMs = segM ? Number(segM[1]) : drainM ? Number(drainM[1]) : Math.trunc(st.mtimeMs);
      const seq = segM ? Number(segM[2]) : Number.MAX_SAFE_INTEGER;
      out.push({ name, fullPath, tsMs, seq, bytes: st.size });
    } catch { // silent-read-ok: rejected segment unlinked concurrently
    }
  }
  out.sort((a, b) => (a.tsMs - b.tsMs) || (a.seq - b.seq) || a.name.localeCompare(b.name));
  return out;
}

function pruneRejectedSegments(
  spoolDir: string,
  minTsMs: number,
  maxBytes: number,
): RejectedSegmentMeta[] {
  const rejected = listRejectedSegments(spoolDir);
  const live: RejectedSegmentMeta[] = [];
  for (const r of rejected) {
    if (r.tsMs < minTsMs) {
      tryUnlinkSegment(r.fullPath);
    } else {
      live.push(r);
    }
  }
  let totalBytes = live.reduce((acc, r) => acc + r.bytes, 0);
  while (live.length > 0 && totalBytes > maxBytes) {
    const oldest = live.shift()!;
    tryUnlinkSegment(oldest.fullPath);
    totalBytes -= oldest.bytes;
  }
  return live;
}

function listImmutableSegments(spoolDir: string): SpoolSegmentMeta[] {
  const out: SpoolSegmentMeta[] = [];
  for (const name of readdirSync(spoolDir)) {
    const fullPath = join(spoolDir, name);
    const closed = parseClosedSegment(name);
    if (closed) {
      try {
        const st = statSync(fullPath);
        out.push({ name, fullPath, tsMs: closed.tsMs, seq: closed.seq, bytes: st.size, kind: 'closed' });
      } catch { // silent-read-ok: segment unlinked concurrently by peer drainer
      }
    } else if (isRecoverableDraining(name, process.pid)) {
      try {
        const st = statSync(fullPath);
        const m = DRAIN_PID_RE.exec(name);
        const tsMs = m ? Number(m[1]) : Math.trunc(st.mtimeMs);
        out.push({ name, fullPath, tsMs, seq: 0, bytes: st.size, kind: 'recoverable-draining' });
      } catch { // silent-read-ok: draining segment unlinked concurrently by peer drainer
      }
    }
  }
  out.sort((a, b) => (a.tsMs - b.tsMs) || (a.seq - b.seq) || a.name.localeCompare(b.name));
  return out;
}

function countNonEmptyLines(filePath: string): number {
  try {
    const text = readFileSync(filePath, 'utf8');
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length > 0) count += 1;
    }
    return count;
  } catch (err) { // silent-read-ok: segment may be concurrently unlinked by a peer drainer
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw err;
  }
}

function tryRenameSegment(src: string, dst: string): boolean {
  try {
    renameSync(src, dst);
    return true;
  } catch (err) { // silent-read-ok: concurrent drainer may have claimed active segment
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

function tryReadSegment(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) { // silent-read-ok: concurrent drainer may have finished and unlinked segment
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function tryUnlinkSegment(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) { // silent-read-ok: concurrent drainer may have already unlinked segment
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function nextRotationSeq(spoolDir: string, nowMs: number): number {
  let maxSeq = 0;
  for (const name of readdirSync(spoolDir)) {
    const seg = parseClosedSegment(name);
    if (seg && seg.tsMs === nowMs && seg.seq >= maxSeq) {
      maxSeq = seg.seq + 1;
    }
  }
  return maxSeq;
}

interface ParsedSpoolEntry {
  record: UsageLedgerRecord;
  line: string;
  bytes: number;
}

interface ParsedSegmentBatch {
  valid: ParsedSpoolEntry[];
  rejectedLines: string[];
  rejectedBytes: number;
}

function parseSingleSpoolLine(line: string): UsageLedgerRecord | null {
  try {
    const parsed = JSON.parse(line);
    return validateRecordEnvelope(parsed);
  } catch { // silent-read-ok: malformed/invalid spool lines are quarantined and counted in dropped_events
    return null;
  }
}

function parseSegmentWithQuarantine(content: string): ParsedSegmentBatch {
  const valid: ParsedSpoolEntry[] = [];
  const rejectedLines: string[] = [];
  let rejectedBytes = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const bytes = Buffer.byteLength(`${trimmed}\n`, 'utf8');
    const rec = parseSingleSpoolLine(trimmed);
    if (rec) {
      valid.push({ record: rec, line: trimmed, bytes });
    } else {
      rejectedLines.push(trimmed);
      rejectedBytes += bytes;
    }
  }

  return { valid, rejectedLines, rejectedBytes };
}

function isRetryableLedgerError(err: unknown): boolean {
  if (err instanceof UsageLedgerError) {
    return err.code === 'usage_schema_too_new' || err.code === 'usage_ledger_timeout' || err.retryable;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg);
}

export interface AppendSpoolOptions extends UsageLedgerPathOptions {
  spoolDir?: string;
  maxBytes?: number;
  maxAgeDays?: number;
  rotateBytes?: number;
  nowMs?: number;
}

export function appendSpoolEvent(
  record: UsageLedgerRecord,
  opts: AppendSpoolOptions = {},
): SpoolState {
  // Validate the full record envelope & required numeric fields so the writer
  // cannot emit a record that drainHarnessSpool would reject.
  const validated = validateRecordEnvelope(record);
  const harness = validateHarnessName(validated.harness);
  const spoolDir = opts.spoolDir ?? resolveHarnessSpoolDir(harness, opts);
  ensureSecureDir(spoolDir);

  const maxBytes = Math.max(256, opts.maxBytes ?? SPOOL_DEFAULT_MAX_BYTES);
  const maxAgeDays = Math.max(1, opts.maxAgeDays ?? SPOOL_DEFAULT_MAX_AGE_DAYS);
  const rotateBytes = Math.max(256, Math.min(maxBytes, opts.rotateBytes ?? SPOOL_SEGMENT_ROTATE_BYTES));
  const nowMs = opts.nowMs ?? Date.now();
  const minTsMs = nowMs - maxAgeDays * DAY_MS;

  return withSpoolLock(spoolDir, () => {
    const state = readSpoolState(spoolDir, harness);

    // 1. Prune expired quarantine (*.rejected) and closed/recoverable-draining segments
    //    using rotation-time timestamp (currentNow when rotated, so fresh day-6 records keep their window).
    const liveRejected = pruneRejectedSegments(spoolDir, minTsMs, maxBytes);
    const segments = listImmutableSegments(spoolDir);
    const liveSegments: SpoolSegmentMeta[] = [];
    for (const seg of segments) {
      if (seg.tsMs < minTsMs) {
        const lineCount = countNonEmptyLines(seg.fullPath);
        try {
          unlinkSync(seg.fullPath);
          state.dropped_events += lineCount;
          state.dropped_bytes += seg.bytes;
        } catch { // silent-read-ok: expired segment already removed concurrently
        }
      } else {
        liveSegments.push(seg);
      }
    }

    // 2. Read active pending.jsonl only (never touch or unlink legacy events.jsonl here, so an
    //    uncoordinated legacy writer with an open descriptor cannot lose writes; drainHarnessSpool
    //    consumes legacy events.jsonl alongside pending.jsonl).
    const activePath = join(spoolDir, SPOOL_ACTIVE_FILE);
    const existingLines: string[] = [];
    if (existsSync(activePath)) {
      for (const l of readFileSync(activePath, 'utf8').split(/\r?\n/)) {
        if (l.trim().length > 0) existingLines.push(l);
      }
    }
    const newLine = JSON.stringify(validated);
    const allLines = [...existingLines, newLine];

    const kept: Array<{ line: string; bytes: number }> = [];
    for (const line of allLines) {
      const bytes = Buffer.byteLength(`${line}\n`, 'utf8');
      const parsed = parseSingleSpoolLine(line);
      if (!parsed || recordTimestampMs(parsed) < minTsMs) {
        state.dropped_events += 1;
        state.dropped_bytes += bytes;
      } else {
        kept.push({ line, bytes });
      }
    }

    // 3. Enforce total maxBytes across quarantined *.rejected files, closed segments,
    //    recoverable draining segments, and pending.jsonl — evicting *.rejected FIRST so
    //    malformed quarantine files never crowd out valid buffered events or exceed maxBytes.
    let activeBytes = kept.reduce((acc, item) => acc + item.bytes, 0);
    let immutableBytes = liveSegments.reduce((acc, seg) => acc + seg.bytes, 0);
    let rejectedBytes = liveRejected.reduce((acc, rej) => acc + rej.bytes, 0);

    while (liveRejected.length > 0 && rejectedBytes + immutableBytes + activeBytes > maxBytes) {
      const oldestRej = liveRejected.shift()!;
      tryUnlinkSegment(oldestRej.fullPath);
      rejectedBytes -= oldestRej.bytes;
    }

    while (liveSegments.length > 0 && rejectedBytes + immutableBytes + activeBytes > maxBytes) {
      const oldest = liveSegments.shift()!;
      const lineCount = countNonEmptyLines(oldest.fullPath);
      try {
        unlinkSync(oldest.fullPath);
        immutableBytes -= oldest.bytes;
        state.dropped_events += lineCount;
        state.dropped_bytes += oldest.bytes;
      } catch { // silent-read-ok: evicted segment already removed concurrently
        immutableBytes -= oldest.bytes;
      }
    }

    while (kept.length > 0 && rejectedBytes + immutableBytes + activeBytes > maxBytes) {
      const evicted = kept.shift()!;
      activeBytes -= evicted.bytes;
      state.dropped_events += 1;
      state.dropped_bytes += evicted.bytes;
    }

    // 4. Publish replacement pending.jsonl or rotated seg-<nowMs>-<seq>.jsonl atomically.
    const serialized = kept.length > 0 ? `${kept.map((k) => k.line).join('\n')}\n` : '';
    if (kept.length > 0 && activeBytes >= rotateBytes && activeBytes <= maxBytes) {
      const seq = nextRotationSeq(spoolDir, nowMs);
      const segName = `seg-${nowMs}-${String(seq).padStart(4, '0')}.jsonl`;
      writeAtomicSecure(join(spoolDir, segName), serialized);
      if (existsSync(activePath)) {
        tryUnlinkSegment(activePath);
      }
    } else {
      writeAtomicSecure(activePath, serialized);
    }

    state.updated_at_ms = nowMs;
    writeAtomicSecure(join(spoolDir, SPOOL_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
    return state;
  });
}

export interface DrainSpoolOptions extends UsageLedgerPathOptions {
  spoolDir?: string;
  maxBytes?: number;
  maxAgeDays?: number;
  nowMs?: number;
  /** Internal test hook invoked after claiming segments and before SQLite commit. */
  onBeforeIngest?: () => void;
}

export function drainHarnessSpool(
  harnessRaw: string,
  opts: DrainSpoolOptions = {},
): IngestCounts {
  const harness = validateHarnessName(harnessRaw);
  const spoolDir = opts.spoolDir ?? resolveHarnessSpoolDir(harness, opts);
  const maxBytes = Math.max(256, opts.maxBytes ?? SPOOL_DEFAULT_MAX_BYTES);
  const maxAgeDays = Math.max(1, opts.maxAgeDays ?? SPOOL_DEFAULT_MAX_AGE_DAYS);
  const nowMs = opts.nowMs ?? Date.now();
  const minTsMs = nowMs - maxAgeDays * DAY_MS;

  const totalCounts: IngestCounts = {
    usage_events: { inserted: 0, deduplicated: 0 },
    tool_events: { inserted: 0, deduplicated: 0 },
    agent_runs: { upserted: 0 },
    inserted: 0,
    deduplicated: 0,
    dropped_events: 0,
    dropped_bytes: 0,
  };

  if (!existsSync(spoolDir)) {
    return totalCounts;
  }

  // Under the ownership-safe harness lock:
  //  - Collect closed seg-<rotated_ts_ms>-<seq>.jsonl in ascending (ts, seq) order
  //  - Recover ONLY dead/self-owned *.draining segments (never steal a live peer drainer's active claim)
  //  - Atomically claim ONLY pending.jsonl and legacy events.jsonl (never arbitrary *.jsonl files!)
  const { state, filesToDrain } = withSpoolLock(spoolDir, () => {
    const snapState = readSpoolState(spoolDir, harness);
    const immutable = listImmutableSegments(spoolDir).map((s) => s.fullPath);
    const claimSuffix = `${nowMs}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.draining`;
    const claimedActive: string[] = [];

    for (const activeName of [SPOOL_LEGACY_ACTIVE_FILE, SPOOL_ACTIVE_FILE]) {
      const src = join(spoolDir, activeName);
      if (!existsSync(src)) continue;
      const dst = join(spoolDir, `${activeName}.${claimSuffix}`);
      if (tryRenameSegment(src, dst)) {
        claimedActive.push(dst);
      }
    }
    return { state: snapState, filesToDrain: [...immutable, ...claimedActive] };
  });

  if (opts.onBeforeIngest) {
    opts.onBeforeIngest();
  }

  // Ingest one segment at a time (bounded memory). Isolate malformed or invalid
  // lines per-line into a *.rejected quarantine file and record them as dropped
  // so one corrupt line never wedges the harness spool.
  let anyRecords = false;
  let newlyDroppedEvents = 0;
  let newlyDroppedBytes = 0;

  const mergeBatchCounts = (batch: IngestCounts): void => {
    totalCounts.usage_events.inserted += batch.usage_events.inserted;
    totalCounts.usage_events.deduplicated += batch.usage_events.deduplicated;
    totalCounts.tool_events.inserted += batch.tool_events.inserted;
    totalCounts.tool_events.deduplicated += batch.tool_events.deduplicated;
    totalCounts.agent_runs.upserted += batch.agent_runs.upserted;
    totalCounts.inserted += batch.inserted;
    totalCounts.deduplicated += batch.deduplicated;
  };

  for (const filePath of filesToDrain) {
    const content = tryReadSegment(filePath);
    if (content === null) continue;
    const { valid, rejectedLines, rejectedBytes } = parseSegmentWithQuarantine(content);
    let segRejectedBytes = rejectedBytes;

    if (valid.length > 0) {
      anyRecords = true;
      try {
        const batch = withUsageLedger(opts, (db) =>
          ingestRecordsIntoDb(db, valid.map((e) => e.record), { defaultHarness: harness, nowMs }),
        );
        mergeBatchCounts(batch);
      } catch (err) {
        if (isRetryableLedgerError(err)) throw err;
        // Isolate any record that fails SQLite binding or constraint checks line-by-line
        // so valid rows in the same segment commit and later segments are never wedged.
        for (const entry of valid) {
          try {
            const single = withUsageLedger(opts, (db) =>
              ingestRecordsIntoDb(db, [entry.record], { defaultHarness: harness, nowMs }),
            );
            mergeBatchCounts(single);
          } catch (rowErr) {
            if (isRetryableLedgerError(rowErr)) throw rowErr;
            rejectedLines.push(entry.line);
            segRejectedBytes += entry.bytes;
          }
        }
      }
    }

    if (rejectedLines.length > 0) {
      const rejectPath = `${filePath}.rejected`;
      writeAtomicSecure(rejectPath, `${rejectedLines.join('\n')}\n`);
      newlyDroppedEvents += rejectedLines.length;
      newlyDroppedBytes += segRejectedBytes;
    }

    tryUnlinkSegment(filePath);
  }

  let effectiveDroppedEvents = state.dropped_events;
  let effectiveDroppedBytes = state.dropped_bytes;
  const updatedState = withSpoolLock(spoolDir, () => {
    // Enforce maxAgeDays and maxBytes retention on *.rejected quarantine files on every drain
    // so repeated malformed inputs can never grow quarantine unbounded on disk.
    pruneRejectedSegments(spoolDir, minTsMs, maxBytes);
    if (newlyDroppedEvents === 0 && newlyDroppedBytes === 0) {
      return null;
    }
    const latest = readSpoolState(spoolDir, harness);
    latest.dropped_events += newlyDroppedEvents;
    latest.dropped_bytes += newlyDroppedBytes;
    latest.updated_at_ms = nowMs;
    writeAtomicSecure(join(spoolDir, SPOOL_STATE_FILE), `${JSON.stringify(latest, null, 2)}\n`);
    return latest;
  });
  if (updatedState) {
    effectiveDroppedEvents = updatedState.dropped_events;
    effectiveDroppedBytes = updatedState.dropped_bytes;
  }

  withUsageLedger(opts, (db) => {
    db.prepare(`
      INSERT INTO spool_stats (harness, dropped_events, dropped_bytes, last_ingest_ms, updated_at_ms)
      VALUES ($harness, $dropped_events, $dropped_bytes, $last_ingest_ms, $updated_at_ms)
      ON CONFLICT(harness) DO UPDATE SET
        dropped_events = MAX(spool_stats.dropped_events, excluded.dropped_events),
        dropped_bytes = MAX(spool_stats.dropped_bytes, excluded.dropped_bytes),
        last_ingest_ms = MAX(COALESCE(spool_stats.last_ingest_ms, 0), COALESCE(excluded.last_ingest_ms, 0)),
        updated_at_ms = excluded.updated_at_ms
    `).run({
      $harness: harness,
      $dropped_events: effectiveDroppedEvents,
      $dropped_bytes: effectiveDroppedBytes,
      $last_ingest_ms: anyRecords ? nowMs : null,
      $updated_at_ms: nowMs,
    });
  });

  totalCounts.dropped_events = effectiveDroppedEvents;
  totalCounts.dropped_bytes = effectiveDroppedBytes;
  return totalCounts;
}
