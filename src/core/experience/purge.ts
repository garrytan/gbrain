/**
 * Dedicated experience vault deletion ledger + live purge +
 * composable restore-time purge replay (Monday backup -> Tuesday forget -> Wednesday restore).
 *
 * CRITICAL: Tombstones live strictly in <vaultRoot>/purge-events.jsonl,
 * completely separate from <gbrain_home>/purge-events.jsonl (the DB/fact purge mirror),
 * so older PGLite replayOne/replayDraft and Rust restoreCensus are never affected.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { protectNewBackupPath } from '../backup/private-path.ts';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';
import { opError } from '../ops/contract.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { rebuildMonthlyMeta } from './meta-index.ts';
import {
  EXPERIENCE_PURGE_LEDGER_VERSION,
  parseStrictIsoTimestamp,
  type ObservableExperienceEventV1,
} from './schema.ts';
import {
  ensurePrivateExperienceDir,
  experienceVaultRoot,
  listExperienceShards,
  openExperienceVaultStorage,
  readExperienceShard,
  splitEventsForShardCap,
  withExperienceLock,
  writeExperienceShard,
  writePrivateDurableFile,
} from './vault.ts';

export const EXPERIENCE_PURGE_LEDGER_FILE = 'purge-events.jsonl';

export interface ExperiencePurgeMatch {
  source_id: string;
  session_id_hash?: string;
  event_ids?: string[];
  before_ts?: string;
  citation_slug?: string;
  citation_content_hashes?: string[];
}

export interface ExperiencePurgeIntentLine {
  kind: 'intent';
  schema_version: typeof EXPERIENCE_PURGE_LEDGER_VERSION;
  request_id: string;
  source_id: string;
  recorded_at: string;
  purge_epoch: number;
  match: ExperiencePurgeMatch;
}

export interface ExperiencePurgeCommittedLine {
  kind: 'committed';
  schema_version: typeof EXPERIENCE_PURGE_LEDGER_VERSION;
  request_id: string;
  recorded_at: string;
  shards_rewritten: number;
  shards_deleted: number;
  events_removed: number;
}

export type ExperiencePurgeLedgerLine = ExperiencePurgeIntentLine | ExperiencePurgeCommittedLine;

export interface ExperienceDeletionWatermark {
  purge_epoch: number;
  line_count: number;
  tail_sha256: string;
  latest_purge_at: string | null;
}

export type ExperiencePurgeLedgerRead =
  | { state: 'ok'; lines: ExperiencePurgeLedgerLine[]; watermark: ExperienceDeletionWatermark }
  | { state: 'missing' }
  | { state: 'corrupt'; error: string };

export function experiencePurgeLedgerPath(vaultRoot: string): string {
  return join(vaultRoot, EXPERIENCE_PURGE_LEDGER_FILE);
}

export function experiencePendingPurgesPath(vaultRoot: string): string {
  return join(vaultRoot, 'pending-purges');
}

function legacyPendingPurgesFilePath(vaultRoot: string): string {
  return join(vaultRoot, 'pending-purges.jsonl');
}

export function hasPendingExperiencePurges(vaultRoot: string): boolean {
  if (existsSync(legacyPendingPurgesFilePath(vaultRoot))) return true;
  const dir = experiencePendingPurgesPath(vaultRoot);
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).some((f) => f.endsWith('.json'));
  } catch {
    return true;
  }
}

export function experienceVaultMutationLockPath(vaultRoot: string): string {
  return join(vaultRoot, '.vault-mutation.lock');
}

function isValidLedgerLine(val: unknown): val is ExperiencePurgeLedgerLine {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const r = val as Record<string, unknown>;
  if (r.schema_version !== EXPERIENCE_PURGE_LEDGER_VERSION) return false;
  if (typeof r.request_id !== 'string' || !r.request_id) return false;
  if (typeof r.recorded_at !== 'string' || !r.recorded_at) return false;
  if (r.kind === 'intent') {
    if (typeof r.source_id !== 'string' || !r.source_id) return false;
    if (typeof r.purge_epoch !== 'number' || !Number.isInteger(r.purge_epoch) || r.purge_epoch < 1) return false;
    if (!r.match || typeof r.match !== 'object' || Array.isArray(r.match)) return false;
    return true;
  }
  if (r.kind === 'committed') {
    return typeof r.events_removed === 'number' && typeof r.shards_deleted === 'number' && typeof r.shards_rewritten === 'number';
  }
  return false;
}

/** Tri-state purge ledger reader: ok | missing | corrupt. */
export function readExperiencePurgeLedger(ledgerPath: string): ExperiencePurgeLedgerRead {
  if (!existsSync(ledgerPath)) return { state: 'missing' };
  let raw: string;
  try {
    raw = readFileSync(ledgerPath, 'utf8');
  } catch (err) {
    return { state: 'corrupt', error: 'Unable to read purge ledger: ' + (err as Error).message };
  }
  const lines: ExperiencePurgeLedgerLine[] = [];
  let maxEpoch = 0;
  let latestAt: string | null = null;
  const rawLines = raw.split('\n');
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { state: 'corrupt', error: 'Invalid JSON on experience purge ledger line ' + (i + 1) };
    }
    if (!isValidLedgerLine(parsed)) {
      return { state: 'corrupt', error: 'Invalid schema on experience purge ledger line ' + (i + 1) };
    }
    if (parsed.kind === 'intent' && parsed.purge_epoch > maxEpoch) maxEpoch = parsed.purge_epoch;
    if (!latestAt || parsed.recorded_at > latestAt) latestAt = parsed.recorded_at;
    lines.push(parsed);
  }
  const tailSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  return {
    state: 'ok',
    lines,
    watermark: { purge_epoch: maxEpoch, line_count: lines.length, tail_sha256: tailSha, latest_purge_at: latestAt },
  };
}

async function appendLedgerLine(vaultRoot: string, line: ExperiencePurgeLedgerLine): Promise<void> {
  openExperienceVaultStorage(vaultRoot);
  const ledgerPath = experiencePurgeLedgerPath(vaultRoot);
  await ensurePrivateExperienceDir(dirname(ledgerPath));
  const creating = !existsSync(ledgerPath);
  if (creating && process.platform === 'win32') {
    const emptyFd = openSync(ledgerPath, 'wx', 0o600);
    closeSync(emptyFd);
    await protectNewBackupPath(ledgerPath, 'file');
  }
  const fd = openSync(ledgerPath, 'a', 0o600);
  try {
    writeSync(fd, JSON.stringify(line) + '\n', undefined, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== 'win32') chmodSync(ledgerPath, 0o600);
  flushDirectory(dirname(ledgerPath));
}

export function normalizePurgeMatch(match: ExperiencePurgeMatch): ExperiencePurgeMatch {
  validateSourceId(match.source_id);
  if (match.before_ts !== undefined) {
    const parsed = parseStrictIsoTimestamp(match.before_ts);
    if (!parsed) {
      throw opError(
        'invalid_params',
        'Invalid before_ts timestamp for experience purge: ' + match.before_ts,
        'Pass an ISO-8601 UTC date or timestamp such as 2026-12-12T00:00:00Z.',
      );
    }
    return { ...match, before_ts: parsed };
  }
  return match;
}

export function isCitationOnlyPurgeMatch(match: ExperiencePurgeMatch): boolean {
  const hasCitation = Boolean(match.citation_slug || (match.citation_content_hashes && match.citation_content_hashes.length > 0));
  const hasSessionOrEventScope = Boolean(match.session_id_hash || (match.event_ids && match.event_ids.length > 0));
  return hasCitation && !hasSessionOrEventScope;
}

function shardMayMatchPurge(shard: { sess16: string; day: string }, match: ExperiencePurgeMatch): boolean {
  if (match.session_id_hash) {
    const prefix = match.session_id_hash.slice(0, 16);
    if (!shard.sess16.startsWith(prefix) && !prefix.startsWith(shard.sess16)) return false;
  }
  if (match.before_ts) {
    const beforeDay = match.before_ts.slice(0, 10);
    if (shard.day > beforeDay) return false;
  }
  return true;
}

export function eventMatchesPurge(ev: ObservableExperienceEventV1, match: ExperiencePurgeMatch): boolean {
  // Citation-only purges target pages owned by match.source_id across EVERY capture source
  // (a session in source A reading a page from source B holds a citation_stub with source_id B).
  // Session/event/retention purges stay strictly scoped to the capture source ev.source_id.
  if (!isCitationOnlyPurgeMatch(match) && ev.source_id !== match.source_id) return false;
  if (match.session_id_hash) {
    if (ev.session_id_hash !== match.session_id_hash && !ev.session_id_hash.startsWith(match.session_id_hash)) {
      return false;
    }
  }
  if (match.event_ids && match.event_ids.length > 0) {
    if (!match.event_ids.includes(ev.event_id)) return false;
  }
  if (match.before_ts) {
    if (!(ev.timestamp < match.before_ts)) return false;
  }
  if (match.citation_slug || (match.citation_content_hashes && match.citation_content_hashes.length > 0)) {
    const stubs = [
      ...(ev.citation_stub ? [ev.citation_stub] : []),
      ...(ev.citation_stubs ?? []),
    ];
    if (stubs.length === 0) return false;
    const hit = stubs.some((s) => {
      if (s.source_id !== match.source_id) return false;
      if (match.citation_slug && s.slug === match.citation_slug) return true;
      if (match.citation_content_hashes?.length && s.content_hash && match.citation_content_hashes.includes(s.content_hash)) return true;
      return false;
    });
    if (!hit) return false;
  }
  // Guard against an empty selector matching everything unless at least one selector field was provided.
  const hasSelector = Boolean(
    match.session_id_hash ||
    (match.event_ids && match.event_ids.length > 0) ||
    match.before_ts ||
    match.citation_slug ||
    (match.citation_content_hashes && match.citation_content_hashes.length > 0),
  );
  return hasSelector;
}

export interface ExperiencePurgePlan {
  source_id: string;
  matched_shards: number;
  matched_events: number;
  affected_months: string[];
  plan_hash: string;
  match: ExperiencePurgeMatch;
}

export async function planExperiencePurge(vaultRoot: string, rawMatch: ExperiencePurgeMatch): Promise<ExperiencePurgePlan & { corrupt_shards?: string[] }> {
  const match = normalizePurgeMatch(rawMatch);
  const allShards = isCitationOnlyPurgeMatch(match)
    ? await listExperienceShards(vaultRoot)
    : await listExperienceShards(vaultRoot, { sourceId: match.source_id });
  const shards = allShards.filter((s) => shardMayMatchPurge(s, match));
  let matchedShards = 0;
  let matchedEvents = 0;
  const months = new Set<string>();
  const matchedKeys: string[] = [];
  const corruptShards: string[] = [];
  for (const shard of shards) {
    let events: ObservableExperienceEventV1[];
    try {
      events = await readExperienceShard(vaultRoot, shard.key);
    } catch {
      corruptShards.push(shard.key);
      continue;
    }
    const hits = events.filter((ev) => eventMatchesPurge(ev, match)).length;
    if (hits > 0) {
      matchedShards++;
      matchedEvents += hits;
      months.add(shard.month);
      matchedKeys.push(shard.key + ':' + hits);
    }
  }
  const affectedMonths = [...months].sort();
  const planHash = createHash('sha256')
    .update(JSON.stringify({ match, matchedKeys }))
    .digest('hex')
    .slice(0, 12);
  return {
    source_id: match.source_id,
    matched_shards: matchedShards,
    matched_events: matchedEvents,
    affected_months: affectedMonths,
    plan_hash: planHash,
    match,
    ...(corruptShards.length > 0 ? { corrupt_shards: corruptShards } : {}),
  };
}

export interface ExperiencePurgeReceipt {
  request_id: string;
  source_id: string;
  purge_epoch: number;
  events_removed: number;
  shards_deleted: number;
  shards_rewritten: number;
  rebuilt_months: string[];
  corrupt_shards?: string[];
  note: string;
}

async function executeShardPurgePass(
  vaultRoot: string,
  rawMatch: ExperiencePurgeMatch,
): Promise<{ eventsRemoved: number; shardsDeleted: number; shardsRewritten: number; rebuiltMonths: string[]; corruptShards: string[] }> {
  const match = normalizePurgeMatch(rawMatch);
  const storage = openExperienceVaultStorage(vaultRoot);
  const allShards = isCitationOnlyPurgeMatch(match)
    ? await listExperienceShards(vaultRoot)
    : await listExperienceShards(vaultRoot, { sourceId: match.source_id });
  const shards = allShards.filter((s) => shardMayMatchPurge(s, match));
  let eventsRemoved = 0;
  let shardsDeleted = 0;
  let shardsRewritten = 0;
  const corruptShards: string[] = [];
  const affectedMonthsBySource = new Map<string, Set<string>>();

  for (const shard of shards) {
    let events: ObservableExperienceEventV1[];
    try {
      events = await readExperienceShard(vaultRoot, shard.key);
    } catch {
      corruptShards.push(shard.key);
      continue;
    }
    const kept = events.filter((ev) => !eventMatchesPurge(ev, match));
    const removed = events.length - kept.length;
    if (removed === 0) continue;
    eventsRemoved += removed;
    const months = affectedMonthsBySource.get(shard.sourceId) ?? new Set<string>();
    months.add(shard.month);
    affectedMonthsBySource.set(shard.sourceId, months);
    if (kept.length === 0) {
      await storage.delete(shard.key);
      flushDirectory(dirname(join(vaultRoot, shard.key)), { bestEffort: true });
      shardsDeleted++;
    } else {
      for (const chunk of splitEventsForShardCap(kept)) {
        await writeExperienceShard(vaultRoot, {
          sourceId: shard.sourceId,
          harness: shard.harness,
          day: shard.day,
          sessionIdHash: chunk[0]!.session_id_hash,
          events: chunk,
        });
      }
      await storage.delete(shard.key);
      flushDirectory(dirname(join(vaultRoot, shard.key)), { bestEffort: true });
      shardsRewritten++;
    }
  }
  const rebuiltMonths: string[] = [];
  for (const [srcId, months] of affectedMonthsBySource) {
    const rebuilt = await rebuildMonthlyMeta(vaultRoot, srcId, months);
    rebuiltMonths.push(...rebuilt.rebuiltMonths);
  }
  return { eventsRemoved, shardsDeleted, shardsRewritten, rebuiltMonths: [...new Set(rebuiltMonths)].sort(), corruptShards };
}

interface PendingExperiencePurgeRow {
  request_id: string;
  recorded_at: string;
  reason: string;
  match: ExperiencePurgeMatch;
  filePath?: string;
}

function readPendingExperiencePurges(vaultRoot: string): PendingExperiencePurgeRow[] {
  const rows: PendingExperiencePurgeRow[] = [];
  const legacyPath = legacyPendingPurgesFilePath(vaultRoot);
  if (existsSync(legacyPath)) {
    let raw: string;
    try {
      raw = readFileSync(legacyPath, 'utf8');
    } catch (err) {
      throw opError(
        'experience_purge_mirror_corrupt',
        'Unable to read legacy experience pending-purges.jsonl: ' + (err as Error).message,
        'Inspect experience-vault/v1/pending-purges.jsonl permissions before reading.',
      );
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<PendingExperiencePurgeRow>;
        if (!parsed || typeof parsed !== 'object' || !parsed.match || typeof parsed.match.source_id !== 'string') {
          throw new Error('malformed pending purge row');
        }
        rows.push({
          request_id: typeof parsed.request_id === 'string' && parsed.request_id ? parsed.request_id : createHash('sha256').update(trimmed).digest('hex').slice(0, 24),
          recorded_at: typeof parsed.recorded_at === 'string' ? parsed.recorded_at : new Date(0).toISOString(),
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'legacy_pending',
          match: parsed.match,
        });
      } catch (err) {
        throw opError(
          'experience_purge_mirror_corrupt',
          'Experience pending-purges.jsonl is corrupt: ' + (err as Error).message,
          'Repair or inspect experience-vault/v1/pending-purges.jsonl before reading or capturing.',
        );
      }
    }
  }
  const spoolDir = experiencePendingPurgesPath(vaultRoot);
  if (!existsSync(spoolDir)) return rows;
  let files: string[];
  try {
    files = readdirSync(spoolDir).filter((f) => !f.startsWith('.') && f.endsWith('.json')).sort();
  } catch (err) {
    throw opError(
      'experience_purge_mirror_corrupt',
      'Unable to read experience pending-purges spool directory: ' + (err as Error).message,
      'Inspect experience-vault/v1/pending-purges permissions before reading.',
    );
  }
  for (const name of files) {
    const filePath = join(spoolDir, name);
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PendingExperiencePurgeRow>;
      if (!parsed || typeof parsed !== 'object' || !parsed.match || typeof parsed.match.source_id !== 'string') {
        throw new Error('malformed spool entry ' + name);
      }
      rows.push({
        request_id: typeof parsed.request_id === 'string' && parsed.request_id ? parsed.request_id : name.replace(/\.json$/, ''),
        recorded_at: typeof parsed.recorded_at === 'string' ? parsed.recorded_at : new Date(0).toISOString(),
        reason: typeof parsed.reason === 'string' ? parsed.reason : 'pending',
        match: parsed.match,
        filePath,
      });
    } catch (err) {
      throw opError(
        'experience_purge_mirror_corrupt',
        'Experience pending purge spool entry is corrupt (' + name + '): ' + (err as Error).message,
        'Repair or inspect experience-vault/v1/pending-purges before reading or capturing.',
      );
    }
  }
  return rows;
}

async function enqueuePendingExperiencePurge(vaultRoot: string, match: ExperiencePurgeMatch, reason: string): Promise<string> {
  const spoolDir = experiencePendingPurgesPath(vaultRoot);
  await ensurePrivateExperienceDir(spoolDir);
  const requestId = randomUUID();
  const row: PendingExperiencePurgeRow = {
    request_id: requestId,
    recorded_at: new Date().toISOString(),
    reason,
    match,
  };
  const stamp = String(Date.now()).padStart(14, '0') + '-' + requestId;
  const tmpPath = join(spoolDir, '.tmp-' + stamp + '.tmp');
  const filePath = join(spoolDir, stamp + '.json');
  const payload = Buffer.from(JSON.stringify(row) + '\n', 'utf8');
  try {
    if (process.platform === 'win32') {
      const emptyFd = openSync(tmpPath, 'wx', 0o600);
      closeSync(emptyFd);
      await protectNewBackupPath(tmpPath, 'file');
      const fd = openSync(tmpPath, 'r+');
      try {
        writeSync(fd, payload);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } else {
      const fd = openSync(tmpPath, 'wx', 0o600);
      try {
        writeSync(fd, payload);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, filePath);
    flushDirectory(spoolDir);
    return filePath;
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

async function applyExperiencePurgeUnlocked(
  vaultRoot: string,
  rawMatch: ExperiencePurgeMatch,
  opts: { requestId?: string; now?: Date; skipIfEmpty?: boolean } = {},
): Promise<ExperiencePurgeReceipt | null> {
  const match = normalizePurgeMatch(rawMatch);
  openExperienceVaultStorage(vaultRoot);
  const ledgerPath = experiencePurgeLedgerPath(vaultRoot);
  const current = readExperiencePurgeLedger(ledgerPath);
  if (current.state === 'corrupt') {
    throw opError('experience_purge_mirror_corrupt', 'Cannot append purge: ' + current.error, 'Repair or replace experience-vault/v1/purge-events.jsonl before purging.');
  }
  if (opts.skipIfEmpty) {
    const plan = await planExperiencePurge(vaultRoot, match);
    if (plan.matched_events === 0 && (!plan.corrupt_shards || plan.corrupt_shards.length === 0)) {
      return null;
    }
  }
  const requestId = opts.requestId ?? randomUUID();
  const existingIntent = current.state === 'ok'
    ? current.lines.find((l): l is ExperiencePurgeIntentLine => l.kind === 'intent' && l.request_id === requestId)
    : undefined;
  const nextEpoch = existingIntent
    ? existingIntent.purge_epoch
    : (current.state === 'ok' ? current.watermark.purge_epoch : 0) + 1;
  const nowIso = (opts.now ?? new Date()).toISOString();
  if (!existingIntent) {
    try {
      await appendLedgerLine(vaultRoot, {
        kind: 'intent',
        schema_version: EXPERIENCE_PURGE_LEDGER_VERSION,
        request_id: requestId,
        source_id: match.source_id,
        recorded_at: nowIso,
        purge_epoch: nextEpoch,
        match,
      });
    } catch (err) {
      throw opError('purge_mirror_unwritable', 'Could not record experience purge intent; nothing was purged.', 'Ensure experience-vault/v1/purge-events.jsonl is writable (mode 0600): ' + (err as Error).message);
    }
  }
  const pass = await executeShardPurgePass(vaultRoot, match);
  await appendLedgerLine(vaultRoot, {
    kind: 'committed',
    schema_version: EXPERIENCE_PURGE_LEDGER_VERSION,
    request_id: requestId,
    recorded_at: (opts.now ?? new Date()).toISOString(),
    shards_rewritten: pass.shardsRewritten,
    shards_deleted: pass.shardsDeleted,
    events_removed: pass.eventsRemoved,
  });
  return {
    request_id: requestId,
    source_id: match.source_id,
    purge_epoch: nextEpoch,
    events_removed: pass.eventsRemoved,
    shards_deleted: pass.shardsDeleted,
    shards_rewritten: pass.shardsRewritten,
    rebuilt_months: pass.rebuiltMonths,
    ...(pass.corruptShards.length > 0 ? { corrupt_shards: pass.corruptShards } : {}),
    note: 'Removed matching local shards and appended text-free tombstone to experience-vault/v1/purge-events.jsonl. Older encrypted backup snapshots retain historical encrypted bytes until pruned; physical erasure is not promised.',
  };
}

/** Drain any durable pending DB citation purges under the caller's held mutation lock. */
export async function drainPendingExperiencePurgesUnlocked(vaultRoot: string): Promise<number> {
  if (!hasPendingExperiencePurges(vaultRoot)) return 0;
  const rows = readPendingExperiencePurges(vaultRoot);
  let drained = 0;
  let hadLegacy = false;
  for (const row of rows) {
    await applyExperiencePurgeUnlocked(vaultRoot, row.match, { requestId: row.request_id });
    if (row.filePath) {
      rmSync(row.filePath, { force: true });
      flushDirectory(dirname(row.filePath), { bestEffort: true });
    } else {
      hadLegacy = true;
    }
    drained++;
  }
  if (hadLegacy) {
    const legacyPath = legacyPendingPurgesFilePath(vaultRoot);
    rmSync(legacyPath, { force: true });
    flushDirectory(dirname(legacyPath), { bestEffort: true });
  }
  return drained;
}

export async function drainPendingExperiencePurges(vaultRoot: string): Promise<number> {
  if (!hasPendingExperiencePurges(vaultRoot)) return 0;
  openExperienceVaultStorage(vaultRoot);
  return withExperienceLock(experienceVaultMutationLockPath(vaultRoot), () => drainPendingExperiencePurgesUnlocked(vaultRoot), 15_000);
}

/**
 * Load all active purge tombstones (committed/intent ledger rows plus any pending DB purges).
 * Fails closed with `experience_purge_mirror_corrupt` if either ledger file is corrupt.
 */
export function loadActiveExperienceTombstonesSync(vaultRoot: string): { tombstones: ExperiencePurgeMatch[]; pendingCount: number } {
  if (!existsSync(vaultRoot)) return { tombstones: [], pendingCount: 0 };
  const pendingRows = readPendingExperiencePurges(vaultRoot);
  const ledgerPath = experiencePurgeLedgerPath(vaultRoot);
  const ledger = readExperiencePurgeLedger(ledgerPath);
  if (ledger.state === 'corrupt') {
    throw opError(
      'experience_purge_mirror_corrupt',
      'Local experience purge ledger is corrupt: ' + ledger.error,
      'Repair or replace experience-vault/v1/purge-events.jsonl before reading or capturing.',
    );
  }
  const tombstones: ExperiencePurgeMatch[] = [];
  if (ledger.state === 'ok') {
    for (const line of ledger.lines) {
      if (line.kind === 'intent') tombstones.push(line.match);
    }
  }
  for (const pending of pendingRows) tombstones.push(pending.match);
  return { tombstones, pendingCount: pendingRows.length };
}

export async function applyExperiencePurge(
  vaultRoot: string,
  rawMatch: ExperiencePurgeMatch,
  opts: { requestId?: string; now?: Date } = {},
): Promise<ExperiencePurgeReceipt> {
  const match = normalizePurgeMatch(rawMatch);
  openExperienceVaultStorage(vaultRoot);
  return withExperienceLock(experienceVaultMutationLockPath(vaultRoot), async () => {
    await drainPendingExperiencePurgesUnlocked(vaultRoot);
    return (await applyExperiencePurgeUnlocked(vaultRoot, match, opts))!;
  }, 15_000);
}

/**
 * Wired into live `gbrain forget` and `gbrain delete --purge`: removes matching
 * citation-stub events from the local experience vault immediately (BEFORE any backup)
 * and appends a tombstone to experience-vault/v1/purge-events.jsonl. No-op when no
 * local experience vault exists. When the vault exists and purge fails (e.g., corrupt
 * ledger or lock timeout), durably queues a pending retry and logs a visible warning
 * rather than silently discarding the failure.
 */
export async function purgeExperienceCitationsForPageTargets(
  targets: ReadonlyArray<{ sourceId: string; slug: string; contentHashes?: string[] }>,
  home = configDir(),
): Promise<void> {
  const beforeTs = new Date().toISOString();
  for (const t of targets) {
    await purgeExperienceCitationsForDbMutation({ ...t, beforeTs }, home).catch(() => undefined);
  }
}

export async function purgeExperienceCitationsForDbMutation(
  match: { sourceId: string; slug?: string; contentHashes?: string[]; beforeTs?: string },
  home = configDir(),
): Promise<ExperiencePurgeReceipt | null> {
  const vaultRoot = experienceVaultRoot(home);
  if (!existsSync(vaultRoot)) return null;
  if (!match.slug && (!match.contentHashes || match.contentHashes.length === 0)) return null;
  const purgeMatch: ExperiencePurgeMatch = {
    source_id: match.sourceId,
    before_ts: match.beforeTs ?? new Date().toISOString(),
    ...(match.slug ? { citation_slug: match.slug } : {}),
    ...(match.contentHashes?.length ? { citation_content_hashes: match.contentHashes } : {}),
  };
  try {
    validateSourceId(purgeMatch.source_id);
    openExperienceVaultStorage(vaultRoot);
    return await withExperienceLock(experienceVaultMutationLockPath(vaultRoot), async () => {
      await drainPendingExperiencePurgesUnlocked(vaultRoot);
      return applyExperiencePurgeUnlocked(vaultRoot, purgeMatch, { skipIfEmpty: true });
    }, 15_000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      const pendingPath = await enqueuePendingExperiencePurge(vaultRoot, purgeMatch, msg);
      process.stderr.write(
        '[gbrain] experience_purge_incomplete: local experience citation purge failed for '
          + match.sourceId + '/' + (match.slug ?? 'content_hash')
          + ' (' + msg + '); queued fail-closed retry in ' + pendingPath + '\n',
      );
    } catch (queueErr) {
      const qMsg = queueErr instanceof Error ? queueErr.message : String(queueErr);
      process.stderr.write(
        '[gbrain] experience_purge_incomplete: local experience citation purge AND pending spool write failed for '
          + match.sourceId + '/' + (match.slug ?? 'content_hash')
          + ' (purge: ' + msg + '; spool: ' + qMsg + ')\n',
      );
    }
    return null;
  }
}

export interface ReplayExperiencePurgeOpts {
  restoredVaultRoot: string;
  /** External current purge ledger path (e.g., synced from second device). */
  mirrorPath?: string;
  /** Watermark recorded inside the restored backup snapshot manifest. */
  inSnapshotWatermark?: ExperienceDeletionWatermark | null;
  mode: 'verify' | 'restore';
  acknowledgeMissingMirror?: boolean;
}

export interface ReplayExperiencePurgeResult {
  ok: boolean;
  code?: 'experience_purge_mirror_corrupt' | 'experience_purge_mirror_unavailable';
  deletions_after: 'verified' | 'unverified';
  post_snapshot_deletions_applied: boolean;
  replayed_requests: number;
  unverified_intents: number;
  events_removed: number;
  shards_deleted: number;
  shards_rewritten: number;
  in_snapshot_watermark: ExperienceDeletionWatermark | null;
  applied_watermark: ExperienceDeletionWatermark | null;
  warning?: string;
}

/**
 * Composable restore-time vault purge replay (PR 1 + PR 2):
 *   - Corrupt/truncated mirror: ALWAYS fails closed (even with acknowledgeMissingMirror).
 *   - Missing mirror: verify mode fails closed (ok: false); restore mode requires explicit
 *     acknowledgeMissingMirror and warns deletions_after: 'unverified' (never claims
 *     post-snapshot deletions were applied).
 *   - Valid mirror: replays all committed tombstones BEFORE exposing reads and rebuilds
 *     affected monthly .meta.json summaries.
 */
export async function replayExperiencePurgeLedger(
  opts: ReplayExperiencePurgeOpts,
): Promise<ReplayExperiencePurgeResult> {
  openExperienceVaultStorage(opts.restoredVaultRoot);
  return withExperienceLock(experienceVaultMutationLockPath(opts.restoredVaultRoot), async () => {
    const snapLedgerPath = experiencePurgeLedgerPath(opts.restoredVaultRoot);
    const snapRead = readExperiencePurgeLedger(snapLedgerPath);
    if (snapRead.state === 'corrupt') {
      return {
        ok: false,
        code: 'experience_purge_mirror_corrupt',
        deletions_after: 'unverified',
        post_snapshot_deletions_applied: false,
        replayed_requests: 0,
        unverified_intents: 0,
        events_removed: 0,
        shards_deleted: 0,
        shards_rewritten: 0,
        in_snapshot_watermark: opts.inSnapshotWatermark ?? null,
        applied_watermark: null,
        warning: 'In-snapshot experience purge ledger is corrupt (' + snapRead.error + '); restore refused fail-closed.',
      };
    }

    const inSnap = opts.inSnapshotWatermark ?? (snapRead.state === 'ok' ? snapRead.watermark : null);
    const ledgerRead: ExperiencePurgeLedgerRead = opts.mirrorPath
      ? readExperiencePurgeLedger(opts.mirrorPath)
      : { state: 'missing' };

    if (ledgerRead.state === 'corrupt') {
      return {
        ok: false,
        code: 'experience_purge_mirror_corrupt',
        deletions_after: 'unverified',
        post_snapshot_deletions_applied: false,
        replayed_requests: 0,
        unverified_intents: 0,
        events_removed: 0,
        shards_deleted: 0,
        shards_rewritten: 0,
        in_snapshot_watermark: inSnap,
        applied_watermark: null,
        warning: 'Corrupt experience purge ledger (' + ledgerRead.error + '); restore refused fail-closed.',
      };
    }

    if (ledgerRead.state === 'missing') {
      if (opts.mode === 'verify' || !opts.acknowledgeMissingMirror) {
        return {
          ok: false,
          code: 'experience_purge_mirror_unavailable',
          deletions_after: 'unverified',
          post_snapshot_deletions_applied: false,
          replayed_requests: 0,
          unverified_intents: 0,
          events_removed: 0,
          shards_deleted: 0,
          shards_rewritten: 0,
          in_snapshot_watermark: inSnap,
          applied_watermark: null,
          warning: 'Current experience purge ledger is unavailable; deletions made after the backup snapshot cannot be verified.',
        };
      }
      // Disaster recovery with explicit consent: replay ALL in-snapshot intents so deletions recorded up to the snapshot hold,
      // while clearly reporting deletions_after: 'unverified' and post_snapshot_deletions_applied: false.
      let replayedRequests = 0;
      let unverifiedIntents = 0;
      let eventsRemoved = 0;
      let shardsDeleted = 0;
      let shardsRewritten = 0;
      if (snapRead.state === 'ok') {
        const snapCommitted = new Set<string>();
        const snapIntents: ExperiencePurgeIntentLine[] = [];
        for (const line of snapRead.lines) {
          if (line.kind === 'committed') snapCommitted.add(line.request_id);
          else snapIntents.push(line);
        }
        for (const intent of snapIntents) {
          if (!snapCommitted.has(intent.request_id)) unverifiedIntents++;
          const pass = await executeShardPurgePass(opts.restoredVaultRoot, intent.match);
          replayedRequests++;
          eventsRemoved += pass.eventsRemoved;
          shardsDeleted += pass.shardsDeleted;
          shardsRewritten += pass.shardsRewritten;
        }
      }
      return {
        ok: true,
        deletions_after: 'unverified',
        post_snapshot_deletions_applied: false,
        replayed_requests: replayedRequests,
        unverified_intents: unverifiedIntents,
        events_removed: eventsRemoved,
        shards_deleted: shardsDeleted,
        shards_rewritten: shardsRewritten,
        in_snapshot_watermark: inSnap,
        applied_watermark: snapRead.state === 'ok' ? snapRead.watermark : null,
        warning: 'Restored with missing current purge ledger (acknowledged); in-snapshot deletions up to snapshot watermark were replayed, while any deletions made after the backup snapshot are unverified and were NOT replayed.',
      };
    }

    // Enforce epoch monotonicity: an external mirror older than the snapshot's own watermark is stale/regressed.
    if (inSnap && ledgerRead.watermark.purge_epoch < inSnap.purge_epoch) {
      return {
        ok: false,
        code: 'experience_purge_mirror_corrupt',
        deletions_after: 'unverified',
        post_snapshot_deletions_applied: false,
        replayed_requests: 0,
        unverified_intents: 0,
        events_removed: 0,
        shards_deleted: 0,
        shards_rewritten: 0,
        in_snapshot_watermark: inSnap,
        applied_watermark: null,
        warning: 'External experience purge ledger epoch (' + ledgerRead.watermark.purge_epoch + ') is behind snapshot watermark (' + inSnap.purge_epoch + '); restore refused fail-closed.',
      };
    }

    const committedIds = new Set<string>();
    const intents: ExperiencePurgeIntentLine[] = [];
    for (const line of ledgerRead.lines) {
      if (line.kind === 'committed') committedIds.add(line.request_id);
      else intents.push(line);
    }

    let replayedRequests = 0;
    let unverifiedIntents = 0;
    let eventsRemoved = 0;
    let shardsDeleted = 0;
    let shardsRewritten = 0;

    // Replay every intent (including crash-interrupted uncommitted intents) so forgotten data never resurrects.
    for (const intent of intents) {
      if (!committedIds.has(intent.request_id)) {
        unverifiedIntents++;
      }
      const pass = await executeShardPurgePass(opts.restoredVaultRoot, intent.match);
      replayedRequests++;
      eventsRemoved += pass.eventsRemoved;
      shardsDeleted += pass.shardsDeleted;
      shardsRewritten += pass.shardsRewritten;
    }

    // Persist the replayed mirror ledger durably into restoredVaultRoot/purge-events.jsonl so future reads and captures enforce all tombstones.
    if (opts.mirrorPath && opts.mirrorPath !== snapLedgerPath) {
      const persistedContent = ledgerRead.lines.map((l) => JSON.stringify(l)).join('\n') + (ledgerRead.lines.length > 0 ? '\n' : '');
      await writePrivateDurableFile(snapLedgerPath, Buffer.from(persistedContent, 'utf8'));
    }

    if (unverifiedIntents > 0) {
      return {
        ok: false,
        code: 'experience_purge_mirror_corrupt',
        deletions_after: 'unverified',
        post_snapshot_deletions_applied: false,
        replayed_requests: replayedRequests,
        unverified_intents: unverifiedIntents,
        events_removed: eventsRemoved,
        shards_deleted: shardsDeleted,
        shards_rewritten: shardsRewritten,
        in_snapshot_watermark: inSnap,
        applied_watermark: ledgerRead.watermark,
        warning: unverifiedIntents + ' uncommitted purge intent(s) were scrubbed fail-closed from restored shards; ledger verification failed because those intents were never committed on the source host.',
      };
    }

    return {
      ok: true,
      deletions_after: 'verified',
      post_snapshot_deletions_applied: true,
      replayed_requests: replayedRequests,
      unverified_intents: 0,
      events_removed: eventsRemoved,
      shards_deleted: shardsDeleted,
      shards_rewritten: shardsRewritten,
      in_snapshot_watermark: inSnap,
      applied_watermark: ledgerRead.watermark,
    };
  }, 15_000);
}
