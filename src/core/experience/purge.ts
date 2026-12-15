/**
 * Dedicated experience vault deletion ledger + live purge +
 * composable restore-time purge replay (Monday backup -> Tuesday forget -> Wednesday restore).
 *
 * CRITICAL: Tombstones live strictly in <vaultRoot>/purge-events.jsonl,
 * completely separate from <gbrain_home>/purge-events.jsonl (the DB/fact purge mirror),
 * so older PGLite replayOne/replayDraft and Rust restoreCensus are never affected.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { protectNewBackupPath } from '../backup/private-path.ts';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';
import { opError } from '../ops/contract.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { StorageNotPrivateError } from '../storage.ts';
import { rebuildMonthlyMeta } from './meta-index.ts';
import {
  EXPERIENCE_PURGE_LEDGER_VERSION,
  parseExperienceTimestampMs,
  parseStrictIsoTimestamp,
  type ObservableExperienceEventV1,
} from './schema.ts';
import {
  ensurePrivateExperienceDir,
  experienceVaultRoot,
  listExperienceShards,
  openExperienceVaultStorage,
  openExperienceVaultStorageAsync,
  readExperienceShard,
  readRegularFileNoFollow,
  splitEventsForShardCap,
  tryLstatExperience,
  withExperienceLock,
  writeAllSync,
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
  | { state: 'ok'; lines: ExperiencePurgeLedgerLine[]; rawLines?: string[]; watermark: ExperienceDeletionWatermark }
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

function isValidPurgeMatch(val: unknown): val is ExperiencePurgeMatch {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const m = val as Record<string, unknown>;
  if (typeof m.source_id !== 'string' || !m.source_id) return false;
  try { validateSourceId(m.source_id); } catch { return false; }
  if (m.session_id_hash !== undefined && (typeof m.session_id_hash !== 'string' || !m.session_id_hash.trim())) return false;
  if (m.event_ids !== undefined) {
    if (!Array.isArray(m.event_ids) || !m.event_ids.every((id) => typeof id === 'string' && id.length > 0)) return false;
  }
  if (m.before_ts !== undefined) {
    if (typeof m.before_ts !== 'string' || parseStrictIsoTimestamp(m.before_ts) === null) return false;
  }
  if (m.citation_slug !== undefined && (typeof m.citation_slug !== 'string' || !m.citation_slug.trim())) return false;
  if (m.citation_content_hashes !== undefined) {
    if (!Array.isArray(m.citation_content_hashes) || !m.citation_content_hashes.every((h) => typeof h === 'string' && h.length > 0)) return false;
  }
  const hasSelector = Boolean(
    m.session_id_hash ||
    (Array.isArray(m.event_ids) && m.event_ids.length > 0) ||
    m.before_ts ||
    m.citation_slug ||
    (Array.isArray(m.citation_content_hashes) && m.citation_content_hashes.length > 0),
  );
  return hasSelector;
}

function isValidLedgerLine(val: unknown): val is ExperiencePurgeLedgerLine {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const r = val as Record<string, unknown>;
  if (r.schema_version !== EXPERIENCE_PURGE_LEDGER_VERSION) return false;
  if (typeof r.request_id !== 'string' || !r.request_id) return false;
  if (typeof r.recorded_at !== 'string' || parseStrictIsoTimestamp(r.recorded_at) === null) return false;
  if (r.kind === 'intent') {
    if (typeof r.source_id !== 'string' || !r.source_id) return false;
    if (typeof r.purge_epoch !== 'number' || !Number.isInteger(r.purge_epoch) || r.purge_epoch < 1) return false;
    if (!isValidPurgeMatch(r.match)) return false;
    if (r.match.source_id !== r.source_id) return false;
    return true;
  }
  if (r.kind === 'committed') {
    return typeof r.events_removed === 'number' && typeof r.shards_deleted === 'number' && typeof r.shards_rewritten === 'number';
  }
  return false;
}

/** Tri-state purge ledger reader: ok | missing | corrupt (refuses symlinks & non-regular files). */
export function readExperiencePurgeLedger(ledgerPath: string): ExperiencePurgeLedgerRead {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(ledgerPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'corrupt', error: 'Unable to stat purge ledger: ' + (err as Error).message };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { state: 'corrupt', error: 'Refusing symlinked or non-regular experience purge ledger' };
  }
  let raw: string;
  try {
    raw = readRegularFileNoFollow(ledgerPath).toString('utf8');
  } catch (err) {
    return { state: 'corrupt', error: 'Unable to read purge ledger: ' + (err as Error).message };
  }
  const lines: ExperiencePurgeLedgerLine[] = [];
  const keptRawLines: string[] = [];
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
    keptRawLines.push(trimmed);
  }
  const tailSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  return {
    state: 'ok',
    lines,
    rawLines: keptRawLines,
    watermark: { purge_epoch: maxEpoch, line_count: lines.length, tail_sha256: tailSha, latest_purge_at: latestAt },
  };
}

async function appendLedgerLine(vaultRoot: string, line: ExperiencePurgeLedgerLine): Promise<void> {
  await openExperienceVaultStorageAsync(vaultRoot);
  const ledgerPath = experiencePurgeLedgerPath(vaultRoot);
  await ensurePrivateExperienceDir(dirname(ledgerPath), vaultRoot);
  const existing = tryLstatExperience(ledgerPath);
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new StorageNotPrivateError(ledgerPath, 'refusing symlinked or non-regular purge ledger', 'symlink');
  }
  if (existing === null && process.platform === 'win32') {
    const emptyFd = openSync(ledgerPath, 'wx', 0o600);
    closeSync(emptyFd);
    await protectNewBackupPath(ledgerPath, 'file');
  }
  const fd = openSync(
    ledgerPath,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new StorageNotPrivateError(ledgerPath, 'refusing non-regular purge ledger', 'symlink');
    }
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    writeAllSync(fd, Buffer.from(JSON.stringify(line) + '\n', 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
    // Include +1 UTC day slack so pre-existing shards bucketed from offset timestamps near midnight are never skipped.
    const beforeMs = parseExperienceTimestampMs(match.before_ts);
    const beforeDaySlack = beforeMs !== null
      ? new Date(beforeMs + 86_400_000).toISOString().slice(0, 10)
      : match.before_ts.slice(0, 10);
    if (shard.day > beforeDaySlack) return false;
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
    const beforeMs = parseExperienceTimestampMs(match.before_ts);
    const evMs = parseExperienceTimestampMs(ev.timestamp);
    if (beforeMs === null) return false;
    if (evMs !== null) {
      if (!(evMs < beforeMs)) return false;
    } else if (!(ev.timestamp < match.before_ts)) {
      return false;
    }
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

function loadMetaCitationIndexForMonth(
  vaultRoot: string,
  sourceId: string,
  month: string,
): Map<string, { truncated: boolean; refs: Array<{ slug: string; source_id: string; content_hash: string | null }> }> | null {
  const metaPath = join(vaultRoot, sourceId, '_meta', month + '.meta.json');
  const st = tryLstatExperience(metaPath);
  if (st === null || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const parsed = JSON.parse(readRegularFileNoFollow(metaPath, 16 * 1024 * 1024).toString('utf8')) as {
      entries?: Array<{
        vault_ref?: string;
        vault_refs?: string[];
        citation_refs?: Array<{ slug: string; source_id: string; content_hash: string | null }>;
        citation_refs_truncated?: boolean;
      }>;
    };
    if (!parsed || !Array.isArray(parsed.entries)) return null;
    const byShard = new Map<string, { truncated: boolean; refs: Array<{ slug: string; source_id: string; content_hash: string | null }> }>();
    for (const entry of parsed.entries) {
      const keys = entry.vault_refs?.length ? entry.vault_refs : (entry.vault_ref ? [entry.vault_ref] : []);
      const refs = Array.isArray(entry.citation_refs) ? entry.citation_refs : [];
      const truncated = entry.citation_refs_truncated === true;
      for (const k of keys) {
        const prev = byShard.get(k);
        if (prev) {
          prev.truncated = prev.truncated || truncated;
          prev.refs.push(...refs);
        } else {
          byShard.set(k, { truncated, refs: [...refs] });
        }
      }
    }
    return byShard;
  // silent-read-ok: returning null disables the meta-index skip optimization and forces a full shard scan
  } catch {
    return null;
  }
}

function metaRulesOutCitationShard(
  metaCache: Map<string, Map<string, { truncated: boolean; refs: Array<{ slug: string; source_id: string; content_hash: string | null }> }> | null>,
  vaultRoot: string,
  shard: { key: string; sourceId: string; month: string },
  match: ExperiencePurgeMatch,
): boolean {
  const cacheKey = shard.sourceId + '/' + shard.month;
  let monthMap = metaCache.get(cacheKey);
  if (monthMap === undefined) {
    monthMap = loadMetaCitationIndexForMonth(vaultRoot, shard.sourceId, shard.month);
    metaCache.set(cacheKey, monthMap);
  }
  if (!monthMap) return false;
  const info = monthMap.get(shard.key);
  if (!info || info.truncated) return false;
  return !info.refs.some((ref) => {
    if (ref.source_id !== match.source_id) return false;
    if (match.citation_slug && ref.slug === match.citation_slug) return true;
    if (match.citation_content_hashes?.length && ref.content_hash && match.citation_content_hashes.includes(ref.content_hash)) return true;
    return false;
  });
}

async function executeShardPurgePass(
  vaultRoot: string,
  rawMatch: ExperiencePurgeMatch,
): Promise<{ eventsRemoved: number; shardsDeleted: number; shardsRewritten: number; rebuiltMonths: string[]; corruptShards: string[] }> {
  const match = normalizePurgeMatch(rawMatch);
  const storage = openExperienceVaultStorage(vaultRoot);
  const citationOnly = isCitationOnlyPurgeMatch(match);
  const allShards = citationOnly
    ? await listExperienceShards(vaultRoot)
    : await listExperienceShards(vaultRoot, { sourceId: match.source_id });
  const metaCache = new Map<string, Map<string, { truncated: boolean; refs: Array<{ slug: string; source_id: string; content_hash: string | null }> }> | null>();
  const shards = allShards.filter((s) => shardMayMatchPurge(s, match) && (!citationOnly || !metaRulesOutCitationShard(metaCache, vaultRoot, s, match)));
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
  let legacyStat: ReturnType<typeof lstatSync> | null = null;
  try { legacyStat = lstatSync(legacyPath); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw opError('experience_purge_mirror_corrupt', 'Unable to stat legacy experience pending-purges.jsonl: ' + (err as Error).message, 'Inspect experience-vault/v1/pending-purges.jsonl permissions before reading.');
    }
  }
  if (legacyStat !== null) {
    if (legacyStat.isSymbolicLink() || !legacyStat.isFile()) {
      throw opError('experience_purge_mirror_corrupt', 'Refusing symlinked or non-regular legacy pending-purges.jsonl.', 'Replace experience-vault/v1/pending-purges.jsonl with a regular private file.');
    }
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
        if (!parsed || typeof parsed !== 'object' || !isValidPurgeMatch(parsed.match)) {
          throw new Error('malformed pending purge row');
        }
        rows.push({
          request_id: typeof parsed.request_id === 'string' && parsed.request_id ? parsed.request_id : createHash('sha256').update(trimmed).digest('hex').slice(0, 24),
          recorded_at: typeof parsed.recorded_at === 'string' ? parsed.recorded_at : new Date(0).toISOString(),
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'legacy_pending',
          match: normalizePurgeMatch(parsed.match),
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
  let spoolStat: ReturnType<typeof lstatSync> | null = null;
  try { spoolStat = lstatSync(spoolDir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw opError('experience_purge_mirror_corrupt', 'Unable to stat experience pending-purges spool directory: ' + (err as Error).message, 'Inspect experience-vault/v1/pending-purges permissions before reading.');
    }
  }
  if (spoolStat === null) return rows;
  if (spoolStat.isSymbolicLink() || !spoolStat.isDirectory()) {
    throw opError('experience_purge_mirror_corrupt', 'Refusing symlinked or non-directory experience pending-purges spool.', 'Replace experience-vault/v1/pending-purges with a private directory.');
  }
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
      const fStat = lstatSync(filePath);
      if (fStat.isSymbolicLink() || !fStat.isFile()) {
        throw new Error('refusing symlinked or non-regular spool entry ' + name);
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PendingExperiencePurgeRow>;
      if (!parsed || typeof parsed !== 'object' || !isValidPurgeMatch(parsed.match)) {
        throw new Error('malformed spool entry ' + name);
      }
      rows.push({
        request_id: typeof parsed.request_id === 'string' && parsed.request_id ? parsed.request_id : name.replace(/\.json$/, ''),
        recorded_at: typeof parsed.recorded_at === 'string' ? parsed.recorded_at : new Date(0).toISOString(),
        reason: typeof parsed.reason === 'string' ? parsed.reason : 'pending',
        match: normalizePurgeMatch(parsed.match),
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
  await ensurePrivateExperienceDir(spoolDir, vaultRoot);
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
        writeAllSync(fd, payload);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } else {
      const fd = openSync(tmpPath, 'wx', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeAllSync(fd, payload);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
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
  await openExperienceVaultStorageAsync(vaultRoot);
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
  if (pass.corruptShards.length > 0) {
    // Fail closed: keep the recorded intent active (so tombstones remain enforced) and NEVER claim committed
    // while candidate shards could not be read or scrubbed.
    throw opError(
      'experience_shard_corrupt',
      'Cannot commit experience purge while ' + pass.corruptShards.length + ' candidate shard(s) are corrupt or unreadable: ' + pass.corruptShards.join(', '),
      'Inspect or remove the corrupt shard(s) and re-run the purge; the purge intent stays active in experience-vault/v1/purge-events.jsonl.',
      { reason: 'invalid_schema', detail: 'corrupt_shards=' + pass.corruptShards.join(',') + '; request_id=' + requestId },
    );
  }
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
  await openExperienceVaultStorageAsync(vaultRoot);
  return withExperienceLock(experienceVaultMutationLockPath(vaultRoot), () => drainPendingExperiencePurgesUnlocked(vaultRoot), 15_000);
}

/**
 * Load all active purge tombstones (committed/intent ledger rows plus any pending DB purges).
 * Fails closed with `experience_purge_mirror_corrupt` if either ledger file is corrupt.
 */
export interface ActiveExperienceTombstone {
  match: ExperiencePurgeMatch;
  committed: boolean;
}

export function loadActiveExperienceTombstonesSync(vaultRoot: string): {
  tombstones: ExperiencePurgeMatch[];
  metaTombstones: ActiveExperienceTombstone[];
  pendingCount: number;
} {
  if (!existsSync(vaultRoot)) return { tombstones: [], metaTombstones: [], pendingCount: 0 };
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
  const committedIds = new Set<string>();
  if (ledger.state === 'ok') {
    for (const line of ledger.lines) {
      if (line.kind === 'committed') committedIds.add(line.request_id);
    }
  }
  const tombstones: ExperiencePurgeMatch[] = [];
  const metaTombstones: ActiveExperienceTombstone[] = [];
  if (ledger.state === 'ok') {
    for (const line of ledger.lines) {
      if (line.kind === 'intent') {
        tombstones.push(line.match);
        metaTombstones.push({ match: line.match, committed: committedIds.has(line.request_id) });
      }
    }
  }
  for (const pending of pendingRows) {
    tombstones.push(pending.match);
    metaTombstones.push({ match: pending.match, committed: false });
  }
  return { tombstones, metaTombstones, pendingCount: pendingRows.length };
}

export async function applyExperiencePurge(
  vaultRoot: string,
  rawMatch: ExperiencePurgeMatch,
  opts: { requestId?: string; now?: Date } = {},
): Promise<ExperiencePurgeReceipt> {
  const match = normalizePurgeMatch(rawMatch);
  await openExperienceVaultStorageAsync(vaultRoot);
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
  const beforeTs = new Date(Date.now() + 1).toISOString();
  for (const t of targets) {
    await purgeExperienceCitationsForDbMutation({ ...t, beforeTs }, home).catch(() => undefined);
  }
}

export async function purgeExperienceCitationsForDbMutation(
  match: { sourceId: string; slug?: string; contentHashes?: string[]; beforeTs?: string },
  home = configDir(),
): Promise<ExperiencePurgeReceipt | null> {
  const vaultRoot = experienceVaultRoot(home);
  try {
    lstatSync(vaultRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write('[gbrain] experience_purge_incomplete: cannot stat experience vault root (' + msg + '); skipping purge without writing retry spool.\n');
    return null;
  }
  if (!match.slug && (!match.contentHashes || match.contentHashes.length === 0)) return null;
  const purgeMatch: ExperiencePurgeMatch = {
    source_id: match.sourceId,
    before_ts: match.beforeTs ?? new Date(Date.now() + 1).toISOString(),
    ...(match.slug ? { citation_slug: match.slug } : {}),
    ...(match.contentHashes?.length ? { citation_content_hashes: match.contentHashes } : {}),
  };
  // Validate sourceId, timestamp, and private vault storage BEFORE the retry-spool try/catch:
  // a symlinked or non-private vault path must NEVER receive a pending-purges/ write!
  let normalizedMatch: ExperiencePurgeMatch;
  try {
    normalizedMatch = normalizePurgeMatch(purgeMatch);
    await openExperienceVaultStorageAsync(vaultRoot);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      '[gbrain] experience_purge_incomplete: refusing citation purge on invalid or non-private vault root for '
        + match.sourceId + '/' + (match.slug ?? 'content_hash') + ' (' + msg + '); nothing written.\n',
    );
    return null;
  }
  try {
    return await withExperienceLock(experienceVaultMutationLockPath(vaultRoot), async () => {
      await drainPendingExperiencePurgesUnlocked(vaultRoot);
      // Always record a before_ts-bounded citation tombstone whenever the vault exists so uncaptured
      // transcripts or restored older backups cannot later resurrect citations to the purged page/fact.
      return applyExperiencePurgeUnlocked(vaultRoot, normalizedMatch);
    }, 15_000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      const pendingPath = await enqueuePendingExperiencePurge(vaultRoot, normalizedMatch, msg);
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
  code?: 'experience_purge_mirror_corrupt' | 'experience_purge_mirror_unavailable' | 'experience_shard_corrupt';
  deletions_after: 'verified' | 'unverified';
  post_snapshot_deletions_applied: boolean;
  replayed_requests: number;
  unverified_intents: number;
  events_removed: number;
  shards_deleted: number;
  shards_rewritten: number;
  corrupt_shards?: string[];
  in_snapshot_watermark: ExperienceDeletionWatermark | null;
  applied_watermark: ExperienceDeletionWatermark | null;
  warning?: string;
}

function stablePurgeMatchJson(match: ExperiencePurgeMatch): string {
  const norm = normalizePurgeMatch(match);
  return JSON.stringify({
    source_id: norm.source_id,
    session_id_hash: norm.session_id_hash ?? null,
    event_ids: norm.event_ids ? [...norm.event_ids].sort() : null,
    before_ts: norm.before_ts ?? null,
    citation_slug: norm.citation_slug ?? null,
    citation_content_hashes: norm.citation_content_hashes ? [...norm.citation_content_hashes].sort() : null,
  });
}

function findDivergedInSnapshotIntent(
  snapLines: readonly ExperiencePurgeLedgerLine[],
  mirrorLines: readonly ExperiencePurgeLedgerLine[],
): string | null {
  const mirrorIntentsById = new Map<string, ExperiencePurgeIntentLine>();
  for (const line of mirrorLines) {
    if (line.kind === 'intent') mirrorIntentsById.set(line.request_id, line);
  }
  for (const line of snapLines) {
    if (line.kind !== 'intent') continue;
    const matched = mirrorIntentsById.get(line.request_id);
    if (!matched) return 'missing in-snapshot purge intent ' + line.request_id;
    if (stablePurgeMatchJson(matched.match) !== stablePurgeMatchJson(line.match)) {
      return 'modified in-snapshot purge intent ' + line.request_id;
    }
  }
  return null;
}

function isSelfMirrorPath(restoredVaultRoot: string, snapLedgerPath: string, mirrorPath: string): boolean {
  const absSnap = resolve(snapLedgerPath);
  const absMirror = resolve(mirrorPath);
  if (absMirror === absSnap) return true;
  try {
    const realRoot = realpathSync(restoredVaultRoot);
    const realMirror = realpathSync(absMirror);
    const rel = relative(realRoot, realMirror);
    if (rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))) return true;
    const snapSt = tryLstatExperience(absSnap) ? statSync(absSnap) : null;
    const mirrorSt = statSync(absMirror);
    if (snapSt && snapSt.dev === mirrorSt.dev && snapSt.ino === mirrorSt.ino && snapSt.ino !== 0) return true;
  } catch { /* fall through to path checks */ }
  return false;
}

function isIntentSupersededByCommitted(
  orphan: ExperiencePurgeIntentLine,
  laterCommitted: readonly ExperiencePurgeIntentLine[],
): boolean {
  const normOrphan = normalizePurgeMatch(orphan.match);
  const orphanKey = stablePurgeMatchJson({ ...normOrphan, before_ts: undefined });
  const orphanBeforeMs = normOrphan.before_ts ? parseExperienceTimestampMs(normOrphan.before_ts) : null;
  return laterCommitted.some((c) => {
    if (c.purge_epoch <= orphan.purge_epoch) return false;
    const normC = normalizePurgeMatch(c.match);
    if (stablePurgeMatchJson({ ...normC, before_ts: undefined }) !== orphanKey) return false;
    if (normOrphan.before_ts === undefined) return normC.before_ts === undefined;
    if (normC.before_ts === undefined) return true;
    const cBeforeMs = parseExperienceTimestampMs(normC.before_ts);
    return orphanBeforeMs !== null && cBeforeMs !== null && cBeforeMs >= orphanBeforeMs;
  });
}

function verifyInSnapshotPrefixSha(
  inSnap: ExperienceDeletionWatermark,
  mirrorRead: Extract<ExperiencePurgeLedgerRead, { state: 'ok' }>,
): boolean {
  if (inSnap.line_count <= 0 || !inSnap.tail_sha256) return true;
  if (mirrorRead.watermark.line_count === inSnap.line_count) {
    return mirrorRead.watermark.tail_sha256 === inSnap.tail_sha256;
  }
  const raw = mirrorRead.rawLines;
  if (!raw || raw.length < inSnap.line_count) return false;
  const prefixText = raw.slice(0, inSnap.line_count).join('\n') + '\n';
  const prefixSha = createHash('sha256').update(prefixText, 'utf8').digest('hex');
  return prefixSha === inSnap.tail_sha256;
}

/**
 * Composable restore-time vault purge replay (PR 1 + PR 2):
 *   - Corrupt/truncated mirror or corrupt pending-purges spool: ALWAYS fails closed (even with acknowledgeMissingMirror).
 *   - Divergent mirror missing any in-snapshot purge intent: ALWAYS fails closed.
 *   - Corrupt/unreadable candidate shard during replay: ALWAYS fails closed (experience_shard_corrupt).
 *   - Missing mirror: verify mode fails closed (ok: false); restore mode requires explicit
 *     acknowledgeMissingMirror and warns deletions_after: 'unverified' (never claims
 *     post-snapshot deletions were applied).
 *   - Valid mirror: replays all tombstones and drains restored pending-purges BEFORE exposing reads.
 */
function replayFailResult(
  code: ReplayExperiencePurgeResult['code'],
  inSnap: ExperienceDeletionWatermark | null,
  warning: string,
  extra?: Partial<ReplayExperiencePurgeResult>,
): ReplayExperiencePurgeResult {
  return {
    ok: false,
    code,
    deletions_after: 'unverified',
    post_snapshot_deletions_applied: false,
    replayed_requests: 0,
    unverified_intents: 0,
    events_removed: 0,
    shards_deleted: 0,
    shards_rewritten: 0,
    in_snapshot_watermark: inSnap,
    applied_watermark: null,
    warning,
    ...extra,
  };
}

interface ReplayPassAccum {
  replayedRequests: number;
  unverifiedIntents: number;
  eventsRemoved: number;
  shardsDeleted: number;
  shardsRewritten: number;
  corruptShards: Set<string>;
}

async function applyPurgeMatchesToRestoredVault(
  restoredVaultRoot: string,
  matches: ExperiencePurgeMatch[],
  acc: ReplayPassAccum,
): Promise<void> {
  for (const match of matches) {
    const pass = await executeShardPurgePass(restoredVaultRoot, match);
    for (const cs of pass.corruptShards) acc.corruptShards.add(cs);
    acc.replayedRequests++;
    acc.eventsRemoved += pass.eventsRemoved;
    acc.shardsDeleted += pass.shardsDeleted;
    acc.shardsRewritten += pass.shardsRewritten;
  }
}

async function replayMissingMirrorLocked(
  opts: ReplayExperiencePurgeOpts,
  snapRead: ExperiencePurgeLedgerRead,
  snapLedgerPath: string,
  inSnap: ExperienceDeletionWatermark | null,
  pendingRows: PendingExperiencePurgeRow[],
): Promise<ReplayExperiencePurgeResult> {
  if (opts.mode === 'verify' || !opts.acknowledgeMissingMirror) {
    return replayFailResult(
      'experience_purge_mirror_unavailable',
      inSnap,
      'Current experience purge ledger is unavailable; deletions made after the backup snapshot cannot be verified.',
    );
  }
  const acc: ReplayPassAccum = { replayedRequests: 0, unverifiedIntents: 0, eventsRemoved: 0, shardsDeleted: 0, shardsRewritten: 0, corruptShards: new Set() };
  if (snapRead.state === 'ok') {
    const snapCommitted = new Set<string>();
    const snapIntents: ExperiencePurgeIntentLine[] = [];
    for (const line of snapRead.lines) {
      if (line.kind === 'committed') snapCommitted.add(line.request_id);
      else snapIntents.push(line);
    }
    for (const intent of snapIntents) {
      if (!snapCommitted.has(intent.request_id)) acc.unverifiedIntents++;
    }
    await applyPurgeMatchesToRestoredVault(opts.restoredVaultRoot, snapIntents.map((i) => i.match), acc);
  }
  await applyPurgeMatchesToRestoredVault(opts.restoredVaultRoot, pendingRows.map((r) => r.match), acc);
  if (acc.corruptShards.size > 0) {
    const list = [...acc.corruptShards].sort();
    return replayFailResult(
      'experience_shard_corrupt',
      inSnap,
      'Restore refused fail-closed: ' + list.length + ' candidate shard(s) were corrupt during in-snapshot purge replay (' + list.join(', ') + ').',
      {
        replayed_requests: acc.replayedRequests,
        unverified_intents: acc.unverifiedIntents,
        events_removed: acc.eventsRemoved,
        shards_deleted: acc.shardsDeleted,
        shards_rewritten: acc.shardsRewritten,
        corrupt_shards: list,
        applied_watermark: snapRead.state === 'ok' ? snapRead.watermark : null,
      },
    );
  }
  if (pendingRows.length > 0) await drainPendingExperiencePurgesUnlocked(opts.restoredVaultRoot);
  const afterSnap = readExperiencePurgeLedger(snapLedgerPath);
  return {
    ok: true,
    deletions_after: 'unverified',
    post_snapshot_deletions_applied: false,
    replayed_requests: acc.replayedRequests,
    unverified_intents: acc.unverifiedIntents,
    events_removed: acc.eventsRemoved,
    shards_deleted: acc.shardsDeleted,
    shards_rewritten: acc.shardsRewritten,
    in_snapshot_watermark: inSnap,
    applied_watermark: afterSnap.state === 'ok' ? afterSnap.watermark : (snapRead.state === 'ok' ? snapRead.watermark : null),
    warning: 'Restored with missing current purge ledger (acknowledged); in-snapshot deletions up to snapshot watermark were replayed, while any deletions made after the backup snapshot are unverified and were NOT replayed.',
  };
}

function validateMirrorAgainstSnapshot(
  inSnap: ExperienceDeletionWatermark | null,
  snapRead: ExperiencePurgeLedgerRead,
  ledgerRead: Extract<ExperiencePurgeLedgerRead, { state: 'ok' }>,
): string | null {
  if (inSnap && (
    ledgerRead.watermark.purge_epoch < inSnap.purge_epoch
    || (ledgerRead.watermark.purge_epoch === inSnap.purge_epoch && ledgerRead.watermark.line_count < inSnap.line_count)
  )) {
    return 'External experience purge ledger epoch/lines (' + ledgerRead.watermark.purge_epoch + '/' + ledgerRead.watermark.line_count + ') are behind snapshot watermark (' + inSnap.purge_epoch + '/' + inSnap.line_count + '); restore refused fail-closed.';
  }
  if (snapRead.state === 'ok') {
    const divergence = findDivergedInSnapshotIntent(snapRead.lines, ledgerRead.lines);
    if (divergence) {
      return 'External experience purge ledger diverges from in-snapshot ledger (' + divergence + '); restore refused fail-closed.';
    }
  }
  if (inSnap && !verifyInSnapshotPrefixSha(inSnap, ledgerRead)) {
    return 'External experience purge ledger prefix digest does not match in-snapshot watermark tail_sha256; restore refused fail-closed.';
  }
  return null;
}

export async function replayExperiencePurgeLedger(
  opts: ReplayExperiencePurgeOpts,
): Promise<ReplayExperiencePurgeResult> {
  await openExperienceVaultStorageAsync(opts.restoredVaultRoot);
  return withExperienceLock(experienceVaultMutationLockPath(opts.restoredVaultRoot), async () => {
    const snapLedgerPath = experiencePurgeLedgerPath(opts.restoredVaultRoot);
    const snapRead = readExperiencePurgeLedger(snapLedgerPath);
    if (snapRead.state === 'corrupt') {
      return replayFailResult('experience_purge_mirror_corrupt', opts.inSnapshotWatermark ?? null, 'In-snapshot experience purge ledger is corrupt (' + snapRead.error + '); restore refused fail-closed.');
    }

    const inSnap = opts.inSnapshotWatermark ?? (snapRead.state === 'ok' ? snapRead.watermark : null);
    let pendingRows: PendingExperiencePurgeRow[] = [];
    try {
      pendingRows = readPendingExperiencePurges(opts.restoredVaultRoot);
    } catch (err) {
      return replayFailResult('experience_purge_mirror_corrupt', inSnap, 'In-snapshot experience pending-purges spool is corrupt (' + (err instanceof Error ? err.message : String(err)) + '); restore refused fail-closed.');
    }

    if (opts.mirrorPath && isSelfMirrorPath(opts.restoredVaultRoot, snapLedgerPath, opts.mirrorPath)) {
      return replayFailResult('experience_purge_mirror_unavailable', inSnap, 'Refusing restored snapshot own purge ledger as external mirror; supply an external current purge-events.jsonl.');
    }

    const ledgerRead: ExperiencePurgeLedgerRead = opts.mirrorPath
      ? readExperiencePurgeLedger(opts.mirrorPath)
      : { state: 'missing' };

    if (ledgerRead.state === 'corrupt') {
      return replayFailResult('experience_purge_mirror_corrupt', inSnap, 'Corrupt experience purge ledger (' + ledgerRead.error + '); restore refused fail-closed.');
    }
    if (ledgerRead.state === 'missing') {
      return replayMissingMirrorLocked(opts, snapRead, snapLedgerPath, inSnap, pendingRows);
    }

    const mirrorErr = validateMirrorAgainstSnapshot(inSnap, snapRead, ledgerRead);
    if (mirrorErr) return replayFailResult('experience_purge_mirror_corrupt', inSnap, mirrorErr);

    const committedIds = new Set<string>();
    const intents: ExperiencePurgeIntentLine[] = [];
    for (const line of ledgerRead.lines) {
      if (line.kind === 'committed') committedIds.add(line.request_id);
      else intents.push(line);
    }
    const committedIntents = intents.filter((it) => committedIds.has(it.request_id));
    const acc: ReplayPassAccum = { replayedRequests: 0, unverifiedIntents: 0, eventsRemoved: 0, shardsDeleted: 0, shardsRewritten: 0, corruptShards: new Set() };
    for (const intent of intents) {
      if (!committedIds.has(intent.request_id) && !isIntentSupersededByCommitted(intent, committedIntents)) {
        acc.unverifiedIntents++;
      }
    }
    await applyPurgeMatchesToRestoredVault(opts.restoredVaultRoot, intents.map((i) => i.match), acc);
    await applyPurgeMatchesToRestoredVault(opts.restoredVaultRoot, pendingRows.map((r) => r.match), acc);

    if (opts.mirrorPath && opts.mirrorPath !== snapLedgerPath) {
      const persistedContent = ledgerRead.lines.map((l) => JSON.stringify(l)).join('\n') + (ledgerRead.lines.length > 0 ? '\n' : '');
      await writePrivateDurableFile(snapLedgerPath, Buffer.from(persistedContent, 'utf8'));
    }

    if (acc.corruptShards.size > 0) {
      const list = [...acc.corruptShards].sort();
      return replayFailResult(
        'experience_shard_corrupt',
        inSnap,
        'Restore refused fail-closed: ' + list.length + ' candidate shard(s) were corrupt during purge replay (' + list.join(', ') + ').',
        {
          replayed_requests: acc.replayedRequests,
          unverified_intents: acc.unverifiedIntents,
          events_removed: acc.eventsRemoved,
          shards_deleted: acc.shardsDeleted,
          shards_rewritten: acc.shardsRewritten,
          corrupt_shards: list,
          applied_watermark: ledgerRead.watermark,
        },
      );
    }

    if (pendingRows.length > 0) await drainPendingExperiencePurgesUnlocked(opts.restoredVaultRoot);
    const finalLedger = readExperiencePurgeLedger(snapLedgerPath);
    const appliedWatermark = finalLedger.state === 'ok' ? finalLedger.watermark : ledgerRead.watermark;

    if (acc.unverifiedIntents > 0) {
      return replayFailResult(
        'experience_purge_mirror_corrupt',
        inSnap,
        acc.unverifiedIntents + ' uncommitted purge intent(s) were scrubbed fail-closed from restored shards; ledger verification failed because those intents were never committed on the source host.',
        {
          replayed_requests: acc.replayedRequests,
          unverified_intents: acc.unverifiedIntents,
          events_removed: acc.eventsRemoved,
          shards_deleted: acc.shardsDeleted,
          shards_rewritten: acc.shardsRewritten,
          applied_watermark: appliedWatermark,
        },
      );
    }

    return {
      ok: true,
      deletions_after: 'verified',
      post_snapshot_deletions_applied: true,
      replayed_requests: acc.replayedRequests,
      unverified_intents: 0,
      events_removed: acc.eventsRemoved,
      shards_deleted: acc.shardsDeleted,
      shards_rewritten: acc.shardsRewritten,
      in_snapshot_watermark: inSnap,
      applied_watermark: appliedWatermark,
    };
  }, 15_000);
}
