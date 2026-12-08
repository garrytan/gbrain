/**
 * Crash-safe bounded JSONL spool ($GBRAIN_HOME/.gbrain/usage-spool/<harness>/).
 *
 * Enforces 0700 dir / 0600 files, 50 MiB (52,428,800 bytes) cap, and 7-day
 * retention per harness. Serializes append and drain segment-claiming through a
 * per-harness atomic lockfile and claims *.jsonl segments by renaming them to
 * *.draining before SQLite ingestion so concurrent appends are never lost.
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

const SPOOL_SEGMENT_FILE = 'events.jsonl';
const SPOOL_STATE_FILE = 'spool-state.json';
const SPOOL_LOCK_FILE = '.spool.lock';
const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_AGE_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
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
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = openSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      writeFileSync(fd, `${process.pid}\n`, 'utf8');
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
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > STALE_LOCK_AGE_MS) {
          unlinkSync(lockPath);
          continue;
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
    } catch { /* ignore */ }
    try {
      unlinkSync(lockPath);
    } catch { /* ignore */ }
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

export interface AppendSpoolOptions extends UsageLedgerPathOptions {
  spoolDir?: string;
  maxBytes?: number;
  maxAgeDays?: number;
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
  const nowMs = opts.nowMs ?? Date.now();
  const minTsMs = nowMs - maxAgeDays * DAY_MS;

  return withSpoolLock(spoolDir, () => {
    const state = readSpoolState(spoolDir, harness);
    const segPath = join(spoolDir, SPOOL_SEGMENT_FILE);
    const existingLines = existsSync(segPath)
      ? readFileSync(segPath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0)
      : [];

    const newLine = JSON.stringify(record);
    const allLines = [...existingLines, newLine];

    // 1. Age-based deterministic eviction (oldest / expired first)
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

    // 2. Byte-cap deterministic eviction (evict oldest first while over maxBytes)
    let totalBytes = kept.reduce((acc, item) => acc + item.bytes, 0);
    while (kept.length > 0 && totalBytes > maxBytes) {
      const evicted = kept.shift()!;
      totalBytes -= evicted.bytes;
      state.dropped_events += 1;
      state.dropped_bytes += evicted.bytes;
    }

    state.updated_at_ms = nowMs;
    const serialized = kept.length > 0 ? `${kept.map((k) => k.line).join('\n')}\n` : '';
    writeAtomicSecure(segPath, serialized);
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

  if (!existsSync(spoolDir)) {
    return {
      usage_events: { inserted: 0, deduplicated: 0 },
      tool_events: { inserted: 0, deduplicated: 0 },
      agent_runs: { upserted: 0 },
      inserted: 0,
      deduplicated: 0,
      dropped_events: 0,
      dropped_bytes: 0,
    };
  }

  // Atomically claim all *.jsonl segments by renaming them to *.draining under
  // the per-harness lock so concurrent writers write to a fresh events.jsonl
  // and are never unlinked by this drain. Also recover any prior *.draining
  // files left by a crashed drainer.
  const { state, claimedFiles } = withSpoolLock(spoolDir, () => {
    const snapState = readSpoolState(spoolDir, harness);
    const entries = readdirSync(spoolDir).sort();
    const claimed: string[] = [];
    const claimSuffix = `${nowMs}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.draining`;

    for (const file of entries) {
      if (file.endsWith('.draining')) {
        claimed.push(join(spoolDir, file));
      } else if (file.endsWith('.jsonl')) {
        const src = join(spoolDir, file);
        const dst = join(spoolDir, `${file}.${claimSuffix}`);
        renameSync(src, dst);
        claimed.push(dst);
      }
    }
    return { state: snapState, claimedFiles: claimed };
  });

  if (opts.onBeforeIngest) {
    opts.onBeforeIngest();
  }

  const records: UsageLedgerRecord[] = [];
  for (const claimedPath of claimedFiles) {
    const content = readFileSync(claimedPath, 'utf8');
    records.push(...parseNdjsonRecords(content));
  }

  const counts = withUsageLedger(opts, (db) => {
    const result = ingestRecordsIntoDb(db, records, { defaultHarness: harness, nowMs });
    db.prepare(`
      INSERT INTO spool_stats (harness, dropped_events, dropped_bytes, last_ingest_ms, updated_at_ms)
      VALUES ($harness, $dropped_events, $dropped_bytes, $last_ingest_ms, $updated_at_ms)
      ON CONFLICT(harness) DO UPDATE SET
        dropped_events = MAX(spool_stats.dropped_events, excluded.dropped_events),
        dropped_bytes = MAX(spool_stats.dropped_bytes, excluded.dropped_bytes),
        updated_at_ms = excluded.updated_at_ms
    `).run({
      $harness: harness,
      $dropped_events: state.dropped_events,
      $dropped_bytes: state.dropped_bytes,
      $last_ingest_ms: records.length > 0 ? nowMs : null,
      $updated_at_ms: nowMs,
    });
    result.dropped_events = state.dropped_events;
    result.dropped_bytes = state.dropped_bytes;
    return result;
  });

  // Remove only the claimed *.draining segments after SQLite commit.
  for (const claimedPath of claimedFiles) {
    if (existsSync(claimedPath)) {
      unlinkSync(claimedPath);
    }
  }
  return counts;
}
