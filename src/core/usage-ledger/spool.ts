/**
 * Crash-safe bounded JSONL spool ($GBRAIN_HOME/.gbrain/usage-spool/<harness>/).
 *
 * Enforces 0700 dir / 0600 files, 50 MiB (52,428,800 bytes) cap, and 7-day
 * retention per harness. Deterministic oldest-record eviction increments
 * dropped_events and dropped_bytes in spool-state.json and syncs them into
 * SQLite spool_stats on drain/status.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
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
const DAY_MS = 24 * 60 * 60 * 1000;

function writeAtomicSecure(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  ensureSecureFileMode(tmpPath);
  renameSync(tmpPath, targetPath);
  ensureSecureFileMode(targetPath);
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
}

export interface DrainSpoolOptions extends UsageLedgerPathOptions {
  spoolDir?: string;
  nowMs?: number;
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

  const state = readSpoolState(spoolDir, harness);
  const files = readdirSync(spoolDir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort();

  const records: UsageLedgerRecord[] = [];
  for (const file of files) {
    const content = readFileSync(join(spoolDir, file), 'utf8');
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

  // Remove drained segments only after SQLite transaction committed cleanly.
  for (const file of files) {
    unlinkSync(join(spoolDir, file));
  }
  return counts;
}
