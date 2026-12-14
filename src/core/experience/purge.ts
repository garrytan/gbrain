/**
 * Dedicated experience vault deletion ledger + live purge +
 * composable restore-time purge replay (Monday backup -> Tuesday forget -> Wednesday restore).
 *
 * CRITICAL: Tombstones live strictly in <vaultRoot>/purge-events.jsonl,
 * completely separate from <gbrain_home>/purge-events.jsonl (the DB/fact purge mirror),
 * so older PGLite replayOne/replayDraft and Rust restoreCensus are never affected.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';
import { opError } from '../ops/contract.ts';
import { withExperienceLock } from './vault.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { rebuildMonthlyMeta } from './meta-index.ts';
import {
  EXPERIENCE_PURGE_LEDGER_VERSION,
  type ObservableExperienceEventV1,
} from './schema.ts';
import {
  experienceVaultRoot,
  listExperienceShards,
  openExperienceVaultStorage,
  readExperienceShard,
  splitEventsForShardCap,
  writeExperienceShard,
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
  return join(vaultRoot, 'pending-purges.jsonl');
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

function appendLedgerLine(vaultRoot: string, line: ExperiencePurgeLedgerLine): void {
  openExperienceVaultStorage(vaultRoot);
  const ledgerPath = experiencePurgeLedgerPath(vaultRoot);
  mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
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

export function isCitationOnlyPurgeMatch(match: ExperiencePurgeMatch): boolean {
  const hasCitation = Boolean(match.citation_slug || (match.citation_content_hashes && match.citation_content_hashes.length > 0));
  const hasCaptureScoped = Boolean(match.session_id_hash || match.before_ts || (match.event_ids && match.event_ids.length > 0));
  return hasCitation && !hasCaptureScoped;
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

export async function planExperiencePurge(vaultRoot: string, match: ExperiencePurgeMatch): Promise<ExperiencePurgePlan> {
  validateSourceId(match.source_id);
  const shards = isCitationOnlyPurgeMatch(match)
    ? await listExperienceShards(vaultRoot)
    : await listExperienceShards(vaultRoot, { sourceId: match.source_id });
  let matchedShards = 0;
  let matchedEvents = 0;
  const months = new Set<string>();
  const matchedKeys: string[] = [];
  for (const shard of shards) {
    const events = await readExperienceShard(vaultRoot, shard.key);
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
  note: string;
}

async function executeShardPurgePass(
  vaultRoot: string,
  match: ExperiencePurgeMatch,
): Promise<{ eventsRemoved: number; shardsDeleted: number; shardsRewritten: number; rebuiltMonths: string[] }> {
  const storage = openExperienceVaultStorage(vaultRoot);
  const shards = isCitationOnlyPurgeMatch(match)
    ? await listExperienceShards(vaultRoot)
    : await listExperienceShards(vaultRoot, { sourceId: match.source_id });
  let eventsRemoved = 0;
  let shardsDeleted = 0;
  let shardsRewritten = 0;
  const affectedMonthsBySource = new Map<string, Set<string>>();

  for (const shard of shards) {
    const events = await readExperienceShard(vaultRoot, shard.key);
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
  return { eventsRemoved, shardsDeleted, shardsRewritten, rebuiltMonths: [...new Set(rebuiltMonths)].sort() };
}

interface PendingExperiencePurgeRow {
  recorded_at: string;
  reason: string;
  match: ExperiencePurgeMatch;
}

function readPendingExperiencePurges(vaultRoot: string): PendingExperiencePurgeRow[] {
  const pendingPath = experiencePendingPurgesPath(vaultRoot);
  if (!existsSync(pendingPath)) return [];
  const raw = readFileSync(pendingPath, 'utf8');
  const rows: PendingExperiencePurgeRow[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as PendingExperiencePurgeRow;
      if (!parsed || typeof parsed !== 'object' || !parsed.match || typeof parsed.match.source_id !== 'string') {
        throw new Error('malformed pending purge row');
      }
      rows.push(parsed);
    } catch (err) {
      throw opError(
        'experience_purge_mirror_corrupt',
        'Experience pending-purges.jsonl is corrupt: ' + (err as Error).message,
        'Repair or inspect experience-vault/v1/pending-purges.jsonl before reading or capturing.',
      );
    }
  }
  return rows;
}

function appendPendingExperiencePurge(vaultRoot: string, match: ExperiencePurgeMatch, reason: string): string {
  const pendingPath = experiencePendingPurgesPath(vaultRoot);
  mkdirSync(dirname(pendingPath), { recursive: true, mode: 0o700 });
  const row: PendingExperiencePurgeRow = { recorded_at: new Date().toISOString(), reason, match };
  const fd = openSync(pendingPath, 'a', 0o600);
  try {
    writeSync(fd, JSON.stringify(row) + '\n', undefined, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== 'win32') chmodSync(pendingPath, 0o600);
  flushDirectory(dirname(pendingPath));
  return pendingPath;
}

async function applyExperiencePurgeUnlocked(
  vaultRoot: string,
  match: ExperiencePurgeMatch,
  opts: { requestId?: string; now?: Date } = {},
): Promise<ExperiencePurgeReceipt> {
  validateSourceId(match.source_id);
  openExperienceVaultStorage(vaultRoot);
  const ledgerPath = experiencePurgeLedgerPath(vaultRoot);
  const current = readExperiencePurgeLedger(ledgerPath);
  if (current.state === 'corrupt') {
    throw opError('experience_purge_mirror_corrupt', 'Cannot append purge: ' + current.error, 'Repair or replace experience-vault/v1/purge-events.jsonl before purging.');
  }
  const nextEpoch = (current.state === 'ok' ? current.watermark.purge_epoch : 0) + 1;
  const requestId = opts.requestId ?? randomUUID();
  const nowIso = (opts.now ?? new Date()).toISOString();
  try {
    appendLedgerLine(vaultRoot, {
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
  const pass = await executeShardPurgePass(vaultRoot, match);
  appendLedgerLine(vaultRoot, {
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
    note: 'Removed matching local shards and appended text-free tombstone to experience-vault/v1/purge-events.jsonl. Older encrypted backup snapshots retain historical encrypted bytes until pruned; physical erasure is not promised.',
  };
}

/** Drain any durable pending DB citation purges under the caller's held mutation lock. */
export async function drainPendingExperiencePurgesUnlocked(vaultRoot: string): Promise<number> {
  const pendingPath = experiencePendingPurgesPath(vaultRoot);
  if (!existsSync(pendingPath)) return 0;
  const rows = readPendingExperiencePurges(vaultRoot);
  for (const row of rows) {
    await applyExperiencePurgeUnlocked(vaultRoot, row.match);
  }
  rmSync(pendingPath, { force: true });
  flushDirectory(dirname(pendingPath), { bestEffort: true });
  return rows.length;
}

export async function drainPendingExperiencePurges(vaultRoot: string): Promise<number> {
  const pendingPath = experiencePendingPurgesPath(vaultRoot);
  if (!existsSync(pendingPath)) return 0;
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
  match: ExperiencePurgeMatch,
  opts: { requestId?: string; now?: Date } = {},
): Promise<ExperiencePurgeReceipt> {
  validateSourceId(match.source_id);
  openExperienceVaultStorage(vaultRoot);
  return withExperienceLock(experienceVaultMutationLockPath(vaultRoot), async () => {
    await drainPendingExperiencePurgesUnlocked(vaultRoot);
    return applyExperiencePurgeUnlocked(vaultRoot, match, opts);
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
export async function purgeExperienceCitationsForDbMutation(
  match: { sourceId: string; slug?: string; contentHashes?: string[] },
  home = configDir(),
): Promise<ExperiencePurgeReceipt | null> {
  const vaultRoot = experienceVaultRoot(home);
  if (!existsSync(vaultRoot)) return null;
  if (!match.slug && (!match.contentHashes || match.contentHashes.length === 0)) return null;
  const purgeMatch: ExperiencePurgeMatch = {
    source_id: match.sourceId,
    ...(match.slug ? { citation_slug: match.slug } : {}),
    ...(match.contentHashes?.length ? { citation_content_hashes: match.contentHashes } : {}),
  };
  try {
    return await applyExperiencePurge(vaultRoot, purgeMatch);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const pendingPath = appendPendingExperiencePurge(vaultRoot, purgeMatch, msg);
    process.stderr.write(
      '[gbrain] experience_purge_incomplete: local experience citation purge failed for '
        + match.sourceId + '/' + (match.slug ?? 'content_hash')
        + ' (' + msg + '); queued fail-closed retry in ' + pendingPath + '\n',
    );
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
  const inSnap = opts.inSnapshotWatermark ?? null;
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
    // Replay in-snapshot ledger if present up to snapshot watermark, but NEVER claim post-snapshot deletions applied.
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
        in_snapshot_watermark: inSnap,
        applied_watermark: null,
        warning: 'In-snapshot experience purge ledger is corrupt (' + snapRead.error + ').',
      };
    }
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
        in_snapshot_watermark: inSnap ?? (snapRead.state === 'ok' ? snapRead.watermark : null),
        applied_watermark: null,
        warning: 'Current experience purge ledger is unavailable; deletions made after the backup snapshot cannot be verified.',
      };
    }
    return {
      ok: true,
      deletions_after: 'unverified',
      post_snapshot_deletions_applied: false,
      replayed_requests: 0,
      unverified_intents: 0,
      events_removed: 0,
      shards_deleted: 0,
      shards_rewritten: 0,
      in_snapshot_watermark: inSnap ?? (snapRead.state === 'ok' ? snapRead.watermark : null),
      applied_watermark: snapRead.state === 'ok' ? snapRead.watermark : null,
      warning: 'Restored with missing current purge ledger (acknowledged); in-snapshot deletions up to snapshot watermark hold, while any deletions made after the backup snapshot are unverified and were NOT replayed.',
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

  for (const intent of intents) {
    if (!committedIds.has(intent.request_id)) {
      unverifiedIntents++;
      continue;
    }
    const pass = await executeShardPurgePass(opts.restoredVaultRoot, intent.match);
    replayedRequests++;
    eventsRemoved += pass.eventsRemoved;
    shardsDeleted += pass.shardsDeleted;
    shardsRewritten += pass.shardsRewritten;
  }

  return {
    ok: true,
    deletions_after: unverifiedIntents === 0 ? 'verified' : 'unverified',
    post_snapshot_deletions_applied: true,
    replayed_requests: replayedRequests,
    unverified_intents: unverifiedIntents,
    events_removed: eventsRemoved,
    shards_deleted: shardsDeleted,
    shards_rewritten: shardsRewritten,
    in_snapshot_watermark: inSnap,
    applied_watermark: ledgerRead.watermark,
    ...(unverifiedIntents > 0 ? { warning: unverifiedIntents + ' uncommitted purge intent(s) were not replayed.' } : {}),
  };
}
