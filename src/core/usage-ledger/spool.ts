/**
 * Crash-safe bounded JSONL spool ($GBRAIN_HOME/.gbrain/usage-spool/<harness>/).
 *
 * Implements the Wave 1B --contract v1 spool layout:
 *   - Active segment: pending.jsonl (rotated at 1 MiB after pruning expired
 *     records into immutable seg-<rotated_ts_ms>-<seq>.jsonl named with
 *     rotation-time currentNow so fresh records retain their full 7-day window).
 *   - Closed segments: seg-<rotated_ts_ms>-<seq>.jsonl drained in ascending
 *     (rotated_ts_ms, seq) order and unlinked only after durable SQLite commit.
 *   - Ownership-safe per-harness lock (.spool.lock storing pid:nonce) that
 *     never breaks a live process's lock and verifies ownership before unlink.
 *   - Total 50 MiB (52,428,800 bytes) and 7-day retention enforced across
 *     closed segments, recoverable dead/stale draining segments, and pending.jsonl.
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  ensureSecureDir,
  ensureSecureFileMode,
  resolveHarnessSpoolDir,
  validateHarnessName,
} from './paths.ts';
import { ingestRecordsIntoDb, parseNdjsonRecords, withUsageLedger } from './store.ts';
import {
  USAGE_CONTRACT_VERSION,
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
const LOCK_TIMEOUT_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SEG_RE = /^seg-(\d+)-(\d+)\.jsonl$/;
const DRAIN_PID_RE = /\.(\d+)\.(\d+)\.[a-f0-9]+\.draining$/;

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

function withSpoolLock<T>(spoolDir: string, fn: () => T): T {
  const lockPath = join(spoolDir, SPOOL_LOCK_FILE);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = openSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      writeFileSync(fd, `${token}\n`, 'utf8');
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw new UsageLedgerError(
          'usage_ledger_unavailable',
          `Failed to acquire spool lock: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
      // Recover ONLY when the owning process is confirmed dead (ESRCH), never
      // on elapsed time while a live writer may still be running.
      try {
        const raw = readFileSync(lockPath, 'utf8').trim();
        const ownerPid = Number(raw.split(':')[0]);
        if (Number.isInteger(ownerPid) && ownerPid > 0 && !isPidAlive(ownerPid)) {
          try {
            // Re-verify lock content hasn't changed before removing dead-owner lock
            if (readFileSync(lockPath, 'utf8').trim() === raw) {
              unlinkSync(lockPath);
              continue;
            }
          } catch {
            continue;
          }
        }
      } catch {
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
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch { // silent-read-ok: best-effort lock fd close in finally
    }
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

function listImmutableSegments(spoolDir: string): SpoolSegmentMeta[] {
  const out: SpoolSegmentMeta[] = [];
  for (const name of readdirSync(spoolDir)) {
    const fullPath = join(spoolDir, name);
    const closed = parseClosedSegment(name);
    if (closed) {
      try {
        const st = statSync(fullPath);
        out.push({ name, fullPath, tsMs: closed.tsMs, seq: closed.seq, bytes: st.size, kind: 'closed' });
      } catch { /* raced unlink */ }
    } else if (isRecoverableDraining(name, process.pid)) {
      try {
        const st = statSync(fullPath);
        const m = DRAIN_PID_RE.exec(name);
        const tsMs = m ? Number(m[1]) : Math.trunc(st.mtimeMs);
        out.push({ name, fullPath, tsMs, seq: 0, bytes: st.size, kind: 'recoverable-draining' });
      } catch { /* raced unlink */ }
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
  if (record.contract_version !== USAGE_CONTRACT_VERSION) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `Spool record contract_version must be "${USAGE_CONTRACT_VERSION}".`,
      false,
    );
  }
  const harness = validateHarnessName(record.harness);
  const spoolDir = opts.spoolDir ?? resolveHarnessSpoolDir(harness, opts);
  ensureSecureDir(spoolDir);

  const maxBytes = Math.max(256, opts.maxBytes ?? SPOOL_DEFAULT_MAX_BYTES);
  const maxAgeDays = Math.max(1, opts.maxAgeDays ?? SPOOL_DEFAULT_MAX_AGE_DAYS);
  const rotateBytes = Math.max(256, Math.min(maxBytes, opts.rotateBytes ?? SPOOL_SEGMENT_ROTATE_BYTES));
  const nowMs = opts.nowMs ?? Date.now();
  const minTsMs = nowMs - maxAgeDays * DAY_MS;

  return withSpoolLock(spoolDir, () => {
    const state = readSpoolState(spoolDir, harness);

    // 1. Prune expired closed/recoverable-draining segments using rotation-time
    //    timestamp (currentNow when rotated, so fresh day-6 records keep their window).
    const segments = listImmutableSegments(spoolDir);
    const liveSegments: SpoolSegmentMeta[] = [];
    for (const seg of segments) {
      if (seg.tsMs < minTsMs) {
        const lineCount = countNonEmptyLines(seg.fullPath);
        try {
          unlinkSync(seg.fullPath);
          state.dropped_events += lineCount;
          state.dropped_bytes += seg.bytes;
        } catch { /* already removed */ }
      } else {
        liveSegments.push(seg);
      }
    }

    // 2. Read active pending.jsonl (plus any legacy events.jsonl lines) and prune expired lines
    const activePath = join(spoolDir, SPOOL_ACTIVE_FILE);
    const legacyPath = join(spoolDir, SPOOL_LEGACY_ACTIVE_FILE);
    const existingLines: string[] = [];
    for (const p of [legacyPath, activePath]) {
      if (!existsSync(p)) continue;
      for (const l of readFileSync(p, 'utf8').split(/\r?\n/)) {
        if (l.trim().length > 0) existingLines.push(l);
      }
    }
    const newLine = JSON.stringify(record);
    const allLines = [...existingLines, newLine];

    const kept: Array<{ line: string; bytes: number }> = [];
    for (const line of allLines) {
      const bytes = Buffer.byteLength(`${line}\n`, 'utf8');
      let expired = false;
      try {
        const parsed = JSON.parse(line) as UsageLedgerRecord;
        if (recordTimestampMs(parsed) < minTsMs) expired = true;
      } catch {
        expired = true;
      }
      if (expired) {
        state.dropped_events += 1;
        state.dropped_bytes += bytes;
      } else {
        kept.push({ line, bytes });
      }
    }

    // 3. Enforce total maxBytes across closed segments, recoverable draining segments, and pending.jsonl
    let activeBytes = kept.reduce((acc, item) => acc + item.bytes, 0);
    let immutableBytes = liveSegments.reduce((acc, seg) => acc + seg.bytes, 0);

    while (liveSegments.length > 0 && immutableBytes + activeBytes > maxBytes) {
      const oldest = liveSegments.shift()!;
      const lineCount = countNonEmptyLines(oldest.fullPath);
      try {
        unlinkSync(oldest.fullPath);
        immutableBytes -= oldest.bytes;
        state.dropped_events += lineCount;
        state.dropped_bytes += oldest.bytes;
      } catch {
        immutableBytes -= oldest.bytes;
      }
    }

    while (kept.length > 0 && immutableBytes + activeBytes > maxBytes) {
      const evicted = kept.shift()!;
      activeBytes -= evicted.bytes;
      state.dropped_events += 1;
      state.dropped_bytes += evicted.bytes;
    }

    // 4. Rotate active pending.jsonl into seg-<nowMs>-<seq>.jsonl at rotateBytes
    //    (using rotation-time currentNow so fresh records retain full 7-day window)
    if (existsSync(legacyPath)) {
      try { unlinkSync(legacyPath); } catch { /* ignore */ }
    }
    const serialized = kept.length > 0 ? `${kept.map((k) => k.line).join('\n')}\n` : '';
    if (kept.length > 0 && activeBytes >= rotateBytes && activeBytes <= maxBytes) {
      const seq = nextRotationSeq(spoolDir, nowMs);
      const segName = `seg-${nowMs}-${String(seq).padStart(4, '0')}.jsonl`;
      writeAtomicSecure(join(spoolDir, segName), serialized);
      if (existsSync(activePath)) {
        try { unlinkSync(activePath); } catch { /* ignore */ }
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
  const nowMs = opts.nowMs ?? Date.now();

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
  //  - Atomically claim pending.jsonl (and any legacy events.jsonl / other *.jsonl) by renaming to *.draining
  const { state, filesToDrain } = withSpoolLock(spoolDir, () => {
    const snapState = readSpoolState(spoolDir, harness);
    const immutable = listImmutableSegments(spoolDir).map((s) => s.fullPath);
    const entries = readdirSync(spoolDir).sort();
    const claimSuffix = `${nowMs}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.draining`;
    const claimedActive: string[] = [];

    for (const file of entries) {
      if (!file.endsWith('.jsonl')) continue;
      if (parseClosedSegment(file)) continue; // already ordered in immutable
      const src = join(spoolDir, file);
      const dst = join(spoolDir, `${file}.${claimSuffix}`);
      if (tryRenameSegment(src, dst)) {
        claimedActive.push(dst);
      }
    }
    return { state: snapState, filesToDrain: [...immutable, ...claimedActive] };
  });

  if (opts.onBeforeIngest) {
    opts.onBeforeIngest();
  }

  // Ingest one segment at a time (bounded memory) and unlink each segment only
  // after its SQLite transaction commits. Tolerate ENOENT from concurrent drainers.
  let anyRecords = false;
  for (const filePath of filesToDrain) {
    const content = tryReadSegment(filePath);
    if (content === null) continue;
    const records = parseNdjsonRecords(content);
    if (records.length > 0) {
      anyRecords = true;
      const batch = withUsageLedger(opts, (db) =>
        ingestRecordsIntoDb(db, records, { defaultHarness: harness, nowMs }),
      );
      totalCounts.usage_events.inserted += batch.usage_events.inserted;
      totalCounts.usage_events.deduplicated += batch.usage_events.deduplicated;
      totalCounts.tool_events.inserted += batch.tool_events.inserted;
      totalCounts.tool_events.deduplicated += batch.tool_events.deduplicated;
      totalCounts.agent_runs.upserted += batch.agent_runs.upserted;
      totalCounts.inserted += batch.inserted;
      totalCounts.deduplicated += batch.deduplicated;
    }
    tryUnlinkSegment(filePath);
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
      $dropped_events: state.dropped_events,
      $dropped_bytes: state.dropped_bytes,
      $last_ingest_ms: anyRecords ? nowMs : null,
      $updated_at_ms: nowMs,
    });
  });

  totalCounts.dropped_events = state.dropped_events;
  totalCounts.dropped_bytes = state.dropped_bytes;
  return totalCounts;
}
