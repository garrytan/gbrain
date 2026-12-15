/**
 * Kernel-locked rebuildable monthly problem-context summaries (.meta.json)
 * and local-only scoped lookup/inspection helpers.
 *
 * Stores non-body structured metadata ONLY — zero raw stdout/stderr/chat text,
 * zero writes to pages/chunks/facts/episode_*. Every returned result is wrapped
 * with untrusted: true and neutralized prompt-injection markers.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix } from 'node:path';
import { relativeEscapesRoot } from '../path-confine.ts';
import { applyRedaction, planRedaction } from '../secret-scan.ts';
import { assertValidSourceId as validateSourceId, isValidSourceId } from '../source-id.ts';
import { StorageNotPrivateError } from '../storage.ts';
import {
  EXPERIENCE_META_VERSION,
  parseExperienceTimestampMs,
  wrapUntrustedExperienceResult,
  type ExperienceHarness,
  type ObservableExperienceEventV1,
  type UntrustedExperienceEnvelope,
} from './schema.ts';
import {
  drainPendingExperiencePurges,
  eventMatchesPurge,
  hasPendingExperiencePurges,
  isCitationOnlyPurgeMatch,
  loadActiveExperienceTombstonesSync,
  type ActiveExperienceTombstone,
  type ExperiencePurgeMatch,
} from './purge.ts';
import {
  ensurePrivateExperienceDir,
  listExperienceShards,
  openExperienceVaultStorage,
  openExperienceVaultStorageAsync,
  parseShardKey,
  readExperienceShard,
  withExperienceLock,
  writePrivateDurableFile,
} from './vault.ts';

export const EXPERIENCE_META_MAX_EVENT_IDS = 256;
export const EXPERIENCE_META_MAX_CITATION_REFS = 128;

function compareIsoTimestamps(a: string, b: string): number {
  const ma = parseExperienceTimestampMs(a);
  const mb = parseExperienceTimestampMs(b);
  if (ma !== null && mb !== null) return ma < mb ? -1 : ma > mb ? 1 : 0;
  return a < b ? -1 : a > b ? 1 : 0;
}

const MONTH_RE = /^\d{4}-\d{2}$/;
const ERROR_SIG_PATTERNS: readonly RegExp[] = [
  /\b(E(?:NOENT|ACCES|PERM|EXIST|CONNREFUSED|TIMEDOUT|ADDRINUSE|PIPE|ISDIR|NOTDIR|LOOP|AGAIN|BUSY))\b/,
  /\b([A-Z][a-zA-Z0-9]{1,30}Error)(?::\s*([^\r\n]{1,64}))?/,
  /\b(FAIL(?:ED)?\s+[a-zA-Z0-9_./:-]{1,64})/,
  /\b(AssertionError|SyntaxError|TypeError|ReferenceError|RangeError)\b/,
  /\b(SQLITE_[A-Z_]+|PG_[A-Z0-9_]+|HTTP\s+[45]\d\d)\b/,
];

export interface ExperienceMetaCitationRef {
  slug: string;
  source_id: string;
  content_hash: string | null;
}

export interface ExperienceMetaEntryV1 {
  schema_version: typeof EXPERIENCE_META_VERSION;
  source_id: string;
  harness: ExperienceHarness;
  session_id_hash: string;
  parent_session_id_hash?: string;
  captain_id_hash?: string;
  subagent_path?: string;
  day: string;
  month: string;
  repo?: string;
  tool_names: string[];
  error_signatures_norm: string[];
  file_paths_rel: string[];
  fail_to_pass_transition: boolean;
  has_truncated_or_incomplete: boolean;
  exit_statuses: number[];
  artifact_sha256s: string[];
  event_ids: string[];
  event_ids_truncated?: boolean;
  citation_refs: ExperienceMetaCitationRef[];
  citation_refs_truncated?: boolean;
  non_citation_event_count?: number;
  event_count: number;
  refused_count: number;
  first_ts: string;
  last_ts: string;
  vault_ref: string;
  vault_refs?: string[];
}

export interface MonthlyMetaDocument {
  schema_version: typeof EXPERIENCE_META_VERSION;
  source_id: string;
  month: string;
  updated_at: string;
  entries: ExperienceMetaEntryV1[];
}

export function monthlyMetaPath(vaultRoot: string, sourceId: string, month: string): string {
  validateSourceId(sourceId);
  if (!MONTH_RE.test(month)) throw new Error('Invalid experience meta month: ' + month);
  return join(vaultRoot, sourceId, '_meta', month + '.meta.json');
}

function sanitizeNormalizedSignature(raw: string): string | null {
  const compact = raw.replace(/\s+/g, ' ').trim().slice(0, 96);
  if (!compact) return null;
  const scrubbed = applyRedaction(planRedaction(compact, { highEntropy: true, labeledCredentials: true }));
  if (scrubbed.includes('<REDACTED:')) return null;
  return scrubbed;
}

function extractErrorSignatures(ev: ObservableExperienceEventV1): string[] {
  const sigs: string[] = [];
  if (typeof ev.exit_status === 'number' && ev.exit_status !== 0) {
    sigs.push('exit_status:' + ev.exit_status);
  }
  const combined = [ev.bounded_stderr ?? '', ev.bounded_stdout ?? ''].join('\n').slice(0, 4096);
  if (combined) {
    for (const re of ERROR_SIG_PATTERNS) {
      const m = re.exec(combined);
      if (m?.[0]) {
        const clean = sanitizeNormalizedSignature(m[0]);
        if (clean) sigs.push(clean);
      }
    }
  }
  return sigs;
}

function normalizeRelPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\n') || trimmed.includes('\0')) return null;
  if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const parts = trimmed.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.slice(-3).join('/') || basename(trimmed);
  }
  const norm = posix.normalize(trimmed.replace(/\\/g, '/'));
  if (norm === '.' || relativeEscapesRoot(norm)) return null;
  return norm;
}

function extractFilePathsFromInput(input: unknown, out: Set<string>): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const rec = input as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'filename', 'file']) {
    const val = rec[key];
    if (typeof val === 'string') {
      const rel = normalizeRelPath(val);
      if (rel) out.add(rel);
    }
  }
}

export function summarizeShardForMeta(
  shardKey: string,
  rawEvents: readonly ObservableExperienceEventV1[],
  repo?: string,
  vaultRefs?: readonly string[],
): ExperienceMetaEntryV1 {
  const parsed = parseShardKey(shardKey);
  if (rawEvents.length === 0) throw new Error('Cannot summarize empty shard: ' + shardKey);
  // Sort chronologically and deduplicate by event_id so multi-shard session-day aggregation computes fail->pass accurately.
  const seenEv = new Set<string>();
  const events: ObservableExperienceEventV1[] = [];
  for (const ev of rawEvents) {
    if (seenEv.has(ev.event_id)) continue;
    seenEv.add(ev.event_id);
    events.push(ev);
  }
  events.sort((a, b) => {
    const cmp = compareIsoTimestamps(a.timestamp, b.timestamp);
    return cmp !== 0 ? cmp : a.seq - b.seq;
  });
  const first = events[0]!;
  const sourceId = parsed?.sourceId ?? first.source_id;
  const harness = parsed?.harness ?? first.harness;
  const day = parsed?.day ?? first.timestamp.slice(0, 10);
  const month = day.slice(0, 7);

  const toolNames = new Set<string>();
  const errorSigs = new Set<string>();
  const filePaths = new Set<string>();
  const exitStatuses = new Set<number>();
  const artifactShas = new Set<string>();
  const eventIds: string[] = [];
  const citationMap = new Map<string, ExperienceMetaCitationRef>();

  let sawFailure = false;
  let failToPass = false;
  let hasTruncatedOrIncomplete = false;
  let refusedCount = 0;
  let nonCitationEventCount = 0;
  let firstTs = first.timestamp;
  let lastTs = first.timestamp;

  for (const ev of events) {
    if (eventIds.length < EXPERIENCE_META_MAX_EVENT_IDS) eventIds.push(ev.event_id);
    if (compareIsoTimestamps(ev.timestamp, firstTs) < 0) firstTs = ev.timestamp;
    if (compareIsoTimestamps(ev.timestamp, lastTs) > 0) lastTs = ev.timestamp;
    if (!ev.citation_stub && !(ev.citation_stubs && ev.citation_stubs.length > 0)) nonCitationEventCount++;
    if (ev.tool_name) toolNames.add(ev.tool_name);
    if (ev.kind === 'tool_call') extractFilePathsFromInput(ev.sanitized_input, filePaths);
    if (ev.artifact_ref) {
      const rel = normalizeRelPath(ev.artifact_ref.path_rel);
      if (rel) filePaths.add(rel);
      if (ev.artifact_ref.sha256) artifactShas.add(ev.artifact_ref.sha256);
    }
    if (ev.truncated || ev.gap_reason === 'crash_incomplete' || ev.gap_reason === 'size_cap') {
      hasTruncatedOrIncomplete = true;
    }
    if (ev.gap_reason === 'redaction_quarantined') refusedCount++;
    if (ev.citation_stub && isValidSourceId(ev.citation_stub.source_id)) {
      const k = ev.citation_stub.source_id + '\0' + ev.citation_stub.slug + '\0' + (ev.citation_stub.content_hash ?? '');
      citationMap.set(k, { slug: ev.citation_stub.slug, source_id: ev.citation_stub.source_id, content_hash: ev.citation_stub.content_hash });
    }
    if (ev.citation_stubs) {
      for (const st of ev.citation_stubs) {
        if (!isValidSourceId(st.source_id)) continue;
        const k = st.source_id + '\0' + st.slug + '\0' + (st.content_hash ?? '');
        citationMap.set(k, { slug: st.slug, source_id: st.source_id, content_hash: st.content_hash });
      }
    }
    if (ev.kind === 'tool_result') {
      if (typeof ev.exit_status === 'number') exitStatuses.add(ev.exit_status);
      const failed = ev.ok === false || (typeof ev.exit_status === 'number' && ev.exit_status !== 0);
      const passed = ev.ok === true && (ev.exit_status === 0 || ev.exit_status === null || ev.exit_status === undefined);
      if (failed) {
        sawFailure = true;
        for (const sig of extractErrorSignatures(ev)) errorSigs.add(sig);
      } else if (passed && sawFailure && !ev.truncated) {
        failToPass = true;
      }
    }
  }

  // An interrupted or truncated run must never be promoted as a verified fix.
  if (hasTruncatedOrIncomplete) failToPass = false;

  return {
    schema_version: EXPERIENCE_META_VERSION,
    source_id: sourceId,
    harness,
    session_id_hash: first.session_id_hash,
    ...(first.parent_session_id_hash ? { parent_session_id_hash: first.parent_session_id_hash } : {}),
    ...(first.captain_id_hash ? { captain_id_hash: first.captain_id_hash } : {}),
    ...(first.subagent_path ? { subagent_path: first.subagent_path } : {}),
    day,
    month,
    ...(repo ? (() => {
      const cleanRepo = sanitizeNormalizedSignature(basename(repo));
      return cleanRepo ? { repo: cleanRepo } : {};
    })() : {}),
    tool_names: [...toolNames].sort().slice(0, 64),
    error_signatures_norm: [...errorSigs].sort().slice(0, 32),
    file_paths_rel: [...filePaths].sort().slice(0, 64),
    fail_to_pass_transition: failToPass,
    has_truncated_or_incomplete: hasTruncatedOrIncomplete,
    exit_statuses: [...exitStatuses].sort((a, b) => a - b),
    artifact_sha256s: [...artifactShas].sort().slice(0, 64),
    event_ids: eventIds,
    ...(events.length > EXPERIENCE_META_MAX_EVENT_IDS ? { event_ids_truncated: true } : {}),
    citation_refs: [...citationMap.values()].slice(0, EXPERIENCE_META_MAX_CITATION_REFS),
    ...(citationMap.size > EXPERIENCE_META_MAX_CITATION_REFS ? { citation_refs_truncated: true } : {}),
    non_citation_event_count: nonCitationEventCount,
    event_count: events.length,
    refused_count: refusedCount,
    first_ts: firstTs,
    last_ts: lastTs,
    vault_ref: shardKey,
    ...(vaultRefs && vaultRefs.length > 0 ? { vault_refs: [...new Set(vaultRefs)].sort() } : { vault_refs: [shardKey] }),
  };
}

function tryLstatSync(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function assertNoSymlinkMetaPath(vaultRoot: string, sourceId: string, metaPath: string): boolean {
  const sourceDir = join(vaultRoot, sourceId);
  const metaDir = dirname(metaPath);
  for (const candidate of [sourceDir, metaDir, metaPath]) {
    const st = tryLstatSync(candidate);
    if (!st) return false;
    if (st.isSymbolicLink()) {
      throw new StorageNotPrivateError(candidate, 'refusing symlinked experience metadata path', 'symlink');
    }
  }
  return true;
}

function readMonthlyMetaRaw(vaultRoot: string, metaPath: string, sourceId: string, month: string): MonthlyMetaDocument {
  if (!assertNoSymlinkMetaPath(vaultRoot, sourceId, metaPath)) {
    return { schema_version: EXPERIENCE_META_VERSION, source_id: sourceId, month, updated_at: new Date(0).toISOString(), entries: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as MonthlyMetaDocument;
    if (parsed && parsed.schema_version === EXPERIENCE_META_VERSION && Array.isArray(parsed.entries)) return parsed;
  } catch (err) {
    if (err instanceof StorageNotPrivateError) throw err;
    // silent-read-ok: corrupt or absent monthly .meta.json defaults empty and is rebuildable from immutable shards
  }
  return { schema_version: EXPERIENCE_META_VERSION, source_id: sourceId, month, updated_at: new Date(0).toISOString(), entries: [] };
}

function sessionDayMetaKey(entry: Pick<ExperienceMetaEntryV1, 'harness' | 'session_id_hash' | 'day'>): string {
  return entry.harness + '\0' + entry.session_id_hash + '\0' + entry.day;
}

/** Kernel-locked O(1) monthly .meta.json session-day upsert (safe under 8+ concurrent writers). */
export async function appendMonthlyMetaEntries(
  vaultRoot: string,
  entries: readonly ExperienceMetaEntryV1[],
): Promise<void> {
  if (entries.length === 0) return;
  await openExperienceVaultStorageAsync(vaultRoot);
  const byBucket = new Map<string, ExperienceMetaEntryV1[]>();
  for (const entry of entries) {
    const bucket = entry.source_id + '\0' + entry.month;
    const list = byBucket.get(bucket) ?? [];
    list.push(entry);
    byBucket.set(bucket, list);
  }
  for (const [bucket, bucketEntries] of byBucket) {
    const [sourceId, month] = bucket.split('\0') as [string, string];
    const metaPath = monthlyMetaPath(vaultRoot, sourceId, month);
    await ensurePrivateExperienceDir(dirname(metaPath));
    await withExperienceLock(metaPath + '.lock', async () => {
      const doc = readMonthlyMetaRaw(vaultRoot, metaPath, sourceId, month);
      const bySessionDay = new Map<string, ExperienceMetaEntryV1>();
      for (const existing of doc.entries) bySessionDay.set(sessionDayMetaKey(existing), existing);
      for (const incoming of bucketEntries) {
        const key = sessionDayMetaKey(incoming);
        const prev = bySessionDay.get(key);
        bySessionDay.set(key, !incoming.repo && prev?.repo ? { ...incoming, repo: prev.repo } : incoming);
      }
      const merged = [...bySessionDay.values()].sort((a, b) => (a.vault_ref < b.vault_ref ? -1 : a.vault_ref > b.vault_ref ? 1 : 0));
      const next: MonthlyMetaDocument = {
        schema_version: EXPERIENCE_META_VERSION,
        source_id: sourceId,
        month,
        updated_at: new Date().toISOString(),
        entries: merged,
      };
      await writePrivateDurableFile(metaPath, Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8'));
    }, 15_000);
  }
}

/** Rebuild monthly .meta.json from immutable shards (aggregated per session-day, preserving prior repo labels). */
export async function rebuildMonthlyMeta(
  vaultRoot: string,
  sourceId: string,
  months?: ReadonlySet<string>,
): Promise<{ rebuiltMonths: string[]; entryCount: number }> {
  validateSourceId(sourceId);
  await openExperienceVaultStorageAsync(vaultRoot);
  const shards = await listExperienceShards(vaultRoot, { sourceId });
  const groupedByMonthSession = new Map<string, Map<string, { shardKeys: string[]; events: ObservableExperienceEventV1[] }>>();
  for (const shard of shards) {
    if (months && !months.has(shard.month)) continue;
    let events: ObservableExperienceEventV1[];
    try {
      events = await readExperienceShard(vaultRoot, shard.key);
    } catch {
      continue;
    }
    if (events.length === 0) continue;
    const bySession = groupedByMonthSession.get(shard.month) ?? new Map();
    for (const ev of events) {
      const sk = shard.harness + '\0' + ev.session_id_hash + '\0' + shard.day;
      const bucket = bySession.get(sk) ?? { shardKeys: [], events: [] };
      if (!bucket.shardKeys.includes(shard.key)) bucket.shardKeys.push(shard.key);
      bucket.events.push(ev);
      bySession.set(sk, bucket);
    }
    groupedByMonthSession.set(shard.month, bySession);
  }

  const targetMonths = new Set<string>(months ?? []);
  for (const m of groupedByMonthSession.keys()) targetMonths.add(m);
  const metaDir = join(vaultRoot, sourceId, '_meta');
  if (!months && existsSync(metaDir)) {
    for (const f of readdirSync(metaDir)) {
      if (f.endsWith('.meta.json')) targetMonths.add(f.slice(0, -'.meta.json'.length));
    }
  }

  let entryCount = 0;
  const rebuiltMonths: string[] = [];
  for (const month of [...targetMonths].sort()) {
    if (!MONTH_RE.test(month)) continue;
    const metaPath = monthlyMetaPath(vaultRoot, sourceId, month);
    await ensurePrivateExperienceDir(dirname(metaPath));
    await withExperienceLock(metaPath + '.lock', async () => {
      const prevDoc = readMonthlyMetaRaw(vaultRoot, metaPath, sourceId, month);
      const prevRepoBySession = new Map<string, string>();
      for (const prev of prevDoc.entries) {
        if (prev.repo) prevRepoBySession.set(sessionDayMetaKey(prev), prev.repo);
      }
      const sessions = groupedByMonthSession.get(month);
      const list: ExperienceMetaEntryV1[] = [];
      if (sessions) {
        for (const [sk, bucket] of sessions) {
          const sortedRefs = [...bucket.shardKeys].sort();
          const primaryRef = sortedRefs[sortedRefs.length - 1]!;
          list.push(summarizeShardForMeta(primaryRef, bucket.events, prevRepoBySession.get(sk), sortedRefs));
        }
      }
      list.sort((a, b) => (a.vault_ref < b.vault_ref ? -1 : a.vault_ref > b.vault_ref ? 1 : 0));
      if (list.length === 0) {
        if (existsSync(metaPath)) rmSync(metaPath, { force: true });
      } else {
        const doc: MonthlyMetaDocument = {
          schema_version: EXPERIENCE_META_VERSION,
          source_id: sourceId,
          month,
          updated_at: new Date().toISOString(),
          entries: list,
        };
        await writePrivateDurableFile(metaPath, Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8'));
        entryCount += list.length;
      }
      rebuiltMonths.push(month);
    }, 15_000);
  }
  return { rebuiltMonths, entryCount };
}

function listVaultSources(vaultRoot: string): string[] {
  if (!existsSync(vaultRoot)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(vaultRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'cursors' || entry.name === 'pending-purges') continue;
    out.push(entry.name);
  }
  return out.sort();
}

export interface FindExperienceQuery {
  sourceId?: string;
  allowedSources?: readonly string[];
  harness?: ExperienceHarness;
  text?: string;
  tool?: string;
  verifiedOnly?: boolean;
  sessionIdHash?: string;
  limit?: number;
}

export interface FindExperiencePayload {
  total: number;
  items: ExperienceMetaEntryV1[];
}

function citationRefMatchesTombstone(ref: ExperienceMetaCitationRef, match: ExperiencePurgeMatch): boolean {
  if (ref.source_id !== match.source_id) return false;
  if (match.citation_slug && ref.slug === match.citation_slug) return true;
  if (match.citation_content_hashes?.length && ref.content_hash && match.citation_content_hashes.includes(ref.content_hash)) return true;
  return false;
}

function applyTombstonesToMetaEntry(entry: ExperienceMetaEntryV1, tombstones: readonly ActiveExperienceTombstone[]): ExperienceMetaEntryV1 | null {
  if (tombstones.length === 0) return entry;
  let remainingCitations = entry.citation_refs;
  for (const { match, committed } of tombstones) {
    const isCitationMatch = Boolean(match.citation_slug || (match.citation_content_hashes && match.citation_content_hashes.length > 0));
    if (isCitationMatch) {
      if (!isCitationOnlyPurgeMatch(match) && entry.source_id !== match.source_id) continue;
      if (match.session_id_hash && entry.session_id_hash !== match.session_id_hash && !entry.session_id_hash.startsWith(match.session_id_hash)) continue;
      if (match.before_ts && !(compareIsoTimestamps(entry.first_ts, match.before_ts) < 0)) continue;
      const filtered = remainingCitations.filter((ref) => !citationRefMatchesTombstone(ref, match));
      const removed = remainingCitations.length - filtered.length;
      if (removed > 0) {
        remainingCitations = filtered;
        const onlyCitationsRemain = entry.non_citation_event_count !== undefined
          ? entry.non_citation_event_count === 0
          : entry.event_count <= removed;
        if (remainingCitations.length === 0 && !entry.citation_refs_truncated && onlyCitationsRemain && (!match.before_ts || compareIsoTimestamps(entry.last_ts, match.before_ts) < 0)) {
          return null;
        }
      }
      continue;
    }
    if (entry.source_id !== match.source_id) continue;
    if (match.session_id_hash && entry.session_id_hash !== match.session_id_hash && !entry.session_id_hash.startsWith(match.session_id_hash)) continue;
    if (match.before_ts && !(compareIsoTimestamps(entry.first_ts, match.before_ts) < 0)) continue;
    if (match.event_ids && match.event_ids.length > 0) {
      const hitsAny = entry.event_ids.some((id) => match.event_ids!.includes(id));
      if (!hitsAny) {
        if (entry.event_ids_truncated !== true) continue;
        const entryPrefix = entry.harness + ':' + entry.session_id_hash.slice(0, 16) + ':';
        const couldBelongToEntry = match.event_ids.some((id) => id.startsWith(entryPrefix) || !id.includes(':'));
        if (committed || !couldBelongToEntry) continue;
      }
    }
    if (match.session_id_hash || match.before_ts || (match.event_ids && match.event_ids.length > 0)) {
      return null;
    }
  }
  return remainingCitations === entry.citation_refs ? entry : { ...entry, citation_refs: remainingCitations };
}

export function findExperienceMeta(
  vaultRoot: string,
  query: FindExperienceQuery = {},
): UntrustedExperienceEnvelope<FindExperiencePayload> {
  if (query.sourceId !== undefined) validateSourceId(query.sourceId);
  try {
    lstatSync(vaultRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return wrapUntrustedExperienceResult({ total: 0, items: [] });
    }
    throw err;
  }
  // Enforce private root permissions, ownership, and symlink refusal on reads too.
  openExperienceVaultStorage(vaultRoot);
  // Fail closed if purge ledger or pending-purges is corrupt, and filter tombstoned entries.
  const { metaTombstones } = loadActiveExperienceTombstonesSync(vaultRoot);
  const limit = Math.max(1, Math.min(200, query.limit ?? 20));
  const allowedSet = query.allowedSources ? new Set(query.allowedSources) : null;
  const sources = query.sourceId
    ? [query.sourceId].filter((s) => !allowedSet || allowedSet.has(s))
    : listVaultSources(vaultRoot).filter((s) => !allowedSet || allowedSet.has(s));

  const needle = query.text?.trim().toLowerCase() || '';
  const toolNeedle = query.tool?.trim().toLowerCase() || '';
  const matched: ExperienceMetaEntryV1[] = [];

  for (const sourceId of sources) {
    const metaDir = join(vaultRoot, sourceId, '_meta');
    const metaDirStat = tryLstatSync(metaDir);
    if (!metaDirStat) continue;
    if (metaDirStat.isSymbolicLink()) {
      throw new StorageNotPrivateError(metaDir, 'refusing symlinked experience _meta directory', 'symlink');
    }
    if (!metaDirStat.isDirectory()) continue;
    const files = readdirSync(metaDir).filter((f) => f.endsWith('.meta.json')).sort().reverse();
    for (const file of files) {
      const month = file.slice(0, -'.meta.json'.length);
      if (!MONTH_RE.test(month)) continue;
      const doc = readMonthlyMetaRaw(vaultRoot, join(metaDir, file), sourceId, month);
      for (const rawEntry of doc.entries) {
        const entry = applyTombstonesToMetaEntry(rawEntry, metaTombstones);
        if (!entry) continue;
        if (query.harness && entry.harness !== query.harness) continue;
        if (query.sessionIdHash && entry.session_id_hash !== query.sessionIdHash && !entry.session_id_hash.startsWith(query.sessionIdHash)) continue;
        if (query.verifiedOnly && (!entry.fail_to_pass_transition || entry.has_truncated_or_incomplete)) continue;
        if (toolNeedle && !entry.tool_names.some((t) => t.toLowerCase().includes(toolNeedle))) continue;
        if (needle) {
          const haystack = [
            entry.repo ?? '',
            ...entry.tool_names,
            ...entry.error_signatures_norm,
            ...entry.file_paths_rel,
            entry.harness,
            entry.day,
          ].join(' ').toLowerCase();
          const terms = needle.split(/\s+/).filter(Boolean);
          if (!terms.every((t) => haystack.includes(t))) continue;
        }
        matched.push(entry);
      }
    }
  }

  matched.sort((a, b) => compareIsoTimestamps(b.last_ts, a.last_ts));
  return wrapUntrustedExperienceResult({
    total: matched.length,
    items: matched.slice(0, limit),
  });
}

export interface InspectExperienceQuery {
  sourceId?: string;
  allowedSources?: readonly string[];
  sessionIdHash?: string;
  vaultRef?: string;
  day?: string;
  refusedOnly?: boolean;
  limit?: number;
}

export interface InspectExperiencePayload {
  total: number;
  shards_read: number;
  events: ObservableExperienceEventV1[];
}

export async function inspectExperienceVault(
  vaultRoot: string,
  query: InspectExperienceQuery = {},
): Promise<UntrustedExperienceEnvelope<InspectExperiencePayload>> {
  if (query.sourceId !== undefined) validateSourceId(query.sourceId);
  try {
    lstatSync(vaultRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return wrapUntrustedExperienceResult({ total: 0, shards_read: 0, events: [] });
    }
    throw err;
  }
  openExperienceVaultStorage(vaultRoot);
  if (hasPendingExperiencePurges(vaultRoot)) {
    await drainPendingExperiencePurges(vaultRoot);
  }
  const { tombstones } = loadActiveExperienceTombstonesSync(vaultRoot);
  const limit = Math.max(1, Math.min(500, query.limit ?? 50));
  const allowedSet = query.allowedSources ? new Set(query.allowedSources) : null;
  if (query.sourceId && allowedSet && !allowedSet.has(query.sourceId)) {
    return wrapUntrustedExperienceResult({ total: 0, shards_read: 0, events: [] });
  }
  const allShards = await listExperienceShards(vaultRoot, { sourceId: query.sourceId });
  const shards = allShards.filter((s) => {
    if (allowedSet && !allowedSet.has(s.sourceId)) return false;
    if (query.vaultRef && s.key !== query.vaultRef) return false;
    if (query.day && s.day !== query.day) return false;
    if (query.sessionIdHash && !s.sess16.startsWith(query.sessionIdHash.slice(0, 16)) && !query.sessionIdHash.startsWith(s.sess16)) return false;
    return true;
  });

  const collected: ObservableExperienceEventV1[] = [];
  const seenEventIds = new Set<string>();
  let shardsRead = 0;
  for (const shard of shards) {
    const events = await readExperienceShard(vaultRoot, shard.key);
    shardsRead++;
    for (const ev of events) {
      if (query.sessionIdHash && ev.session_id_hash !== query.sessionIdHash && !ev.session_id_hash.startsWith(query.sessionIdHash)) continue;
      if (query.refusedOnly && ev.gap_reason !== 'redaction_quarantined') continue;
      if (tombstones.length > 0 && tombstones.some((m) => eventMatchesPurge(ev, m))) continue;
      if (seenEventIds.has(ev.event_id)) continue;
      seenEventIds.add(ev.event_id);
      collected.push(ev);
    }
  }
  collected.sort((a, b) => {
    const cmp = compareIsoTimestamps(a.timestamp, b.timestamp);
    return cmp !== 0 ? cmp : a.seq - b.seq;
  });
  return wrapUntrustedExperienceResult({
    total: collected.length,
    shards_read: shardsRead,
    events: collected.slice(0, limit),
  });
}
