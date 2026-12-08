/**
 * Deterministic, hardened GHome `resolved.json` reader and reconciler.
 *
 * Aligns with GHome companion v1.0 + additive v1.1 reconciler contract:
 *   - Supports both schema v2 `{ entries: Record<string, ResolvedEntry> }` and
 *     array shapes without ever synthesizing an empty list on missing/corrupt
 *     reads (`state: 'unknown'` retains last-good state).
 *   - Matches server-minted `queue_id === "bobochang:" + op_id` independently
 *     of GHome's own `op_id`.
 *   - Handles additive `decision?: "yes" | "no" | "delegated" | null` and
 *     falls back for legacy entries only via the exact pinned action map
 *     (`approve -> yes`, `pass -> no`, `delegate -> delegated`).
 *   - Respects the 10-minute `undoable_until` undo window and undo/re-open
 *     transitions: holds irreversible decisions in `awaiting_parent` while
 *     undoable, invalidates undone generations, and settles via CAS only once
 *     re-verified past `undoable_until`.
 *   - Never revives `cancelled` or `expired` relay messages.
 */
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, constants as fsConstants } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ChoreCheckinResponse,
  RelayAnyIntentName,
  RelayAwaitingParentCursor,
  RelayReconcilerRecord,
  RelayRespondChoreCheckinInput,
  RelayRespondRewardRedeemInput,
  RelayStarBalance,
  RelayUpstreamRespondInput,
  RelayUpstreamWorkItem,
  RelayVideoPermissionAuditInput,
  RelayVideoPermissionAuditRecord,
  VideoPermissionDecidedBy,
  VideoPermissionDecision,
  VideoPermissionRiskLevel,
} from '../types.ts';
import { relaySanitize, sanitizePlainText } from '../sanitize.ts';
import type { GHomeResolvedEntry, ResolvedReadResult } from './types.ts';

export const DEFAULT_RESOLVED_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_UNDO_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const BOBOCHANG_QUEUE_PREFIX = 'bobochang:';

export interface ReadResolvedFileOpts {
  maxBytes?: number;
  checkUid?: boolean;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asNullableString(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === 'string' ? v : undefined;
}

function asNullableBoolean(v: unknown): boolean | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === 'boolean' ? v : undefined;
}

const VALID_BOBOCHANG_DECISIONS: ReadonlySet<string> = new Set([
  'approved_by_dad',
  'declined_by_dad',
  'approved_by_ai',
  'declined_by_ai',
  'awaiting_parent',
]);

export function parseGHomeResolvedEntry(raw: unknown): GHomeResolvedEntry | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.queue_id !== 'string' || raw.queue_id.length === 0) return null;
  const rawDecision = raw.decision;
  let decision: 'yes' | 'no' | 'delegated' | null | undefined;
  if (rawDecision === undefined) {
    decision = undefined;
  } else if (rawDecision === null || rawDecision === 'yes' || rawDecision === 'no' || rawDecision === 'delegated') {
    decision = rawDecision;
  } else {
    // Unknown explicit decision value — treat as explicitly non-authorizing null
    decision = null;
  }
  const rawV11 = raw.bobochang_decision;
  let bobochang_decision: VideoPermissionDecision | null | undefined;
  if (rawV11 === undefined) {
    bobochang_decision = undefined;
  } else if (rawV11 === null) {
    bobochang_decision = null;
  } else if (typeof rawV11 === 'string' && VALID_BOBOCHANG_DECISIONS.has(rawV11)) {
    bobochang_decision = rawV11 as VideoPermissionDecision;
  } else {
    bobochang_decision = null;
  }
  const rawDecidedBy = raw.decided_by;
  let decided_by: VideoPermissionDecidedBy | null | undefined;
  if (rawDecidedBy === undefined) decided_by = undefined;
  else if (rawDecidedBy === null) decided_by = null;
  else if (rawDecidedBy === 'parent' || rawDecidedBy === 'ai_policy') decided_by = rawDecidedBy;
  else decided_by = null;

  return {
    queue_id: raw.queue_id,
    op_id: asNullableString(raw.op_id),
    action: asNullableString(raw.action),
    decision,
    resolved_at: asNullableString(raw.resolved_at),
    decision_synced: asNullableBoolean(raw.decision_synced),
    undoable_until: asNullableString(raw.undoable_until),
    undone_at: asNullableString(raw.undone_at),
    parent_note: asNullableString(raw.parent_note),
    status: asNullableString(raw.status),
    source: asNullableString(raw.source),
    bobochang_decision,
    decided_by,
    reply_message: asNullableString(raw.reply_message),
    video_id: asNullableString(raw.video_id),
    pin_verified: asNullableBoolean(raw.pin_verified),
  };
}

/**
 * Strict validation for single-entry push payloads (`gbrain relay sync-decision --file`).
 * Refuses missing `queue_id` or unrecognized explicit `decision` / `bobochang_decision` values loudly.
 */
export function parseStrictPushDecisionEntry(raw: unknown): GHomeResolvedEntry {
  if (!isPlainRecord(raw)) {
    throw new Error('sync-decision payload must be a JSON object');
  }
  if (typeof raw.queue_id !== 'string' || raw.queue_id.length === 0) {
    throw new Error('sync-decision payload requires a non-empty string "queue_id"');
  }
  if (
    raw.decision !== undefined &&
    raw.decision !== null &&
    raw.decision !== 'yes' &&
    raw.decision !== 'no' &&
    raw.decision !== 'delegated'
  ) {
    throw new Error('sync-decision payload "decision" must be "yes", "no", "delegated", or null');
  }
  if (
    raw.bobochang_decision !== undefined &&
    raw.bobochang_decision !== null &&
    (typeof raw.bobochang_decision !== 'string' || !VALID_BOBOCHANG_DECISIONS.has(raw.bobochang_decision))
  ) {
    throw new Error(
      'sync-decision payload "bobochang_decision" must be approved_by_dad, declined_by_dad, approved_by_ai, declined_by_ai, awaiting_parent, or null',
    );
  }
  if (
    raw.decided_by !== undefined &&
    raw.decided_by !== null &&
    raw.decided_by !== 'parent' &&
    raw.decided_by !== 'ai_policy'
  ) {
    throw new Error('sync-decision payload "decided_by" must be "parent", "ai_policy", or null');
  }
  if (raw.pin_verified !== undefined && raw.pin_verified !== null && typeof raw.pin_verified !== 'boolean') {
    throw new Error('sync-decision payload "pin_verified" must be a boolean or null');
  }
  const parsed = parseGHomeResolvedEntry(raw);
  if (!parsed) {
    throw new Error('sync-decision payload is malformed');
  }
  return parsed;
}

/**
 * Safely read and parse GHome `resolved.json` from a single open file
 * descriptor with symlink, ownership, permission, and byte-size checks.
 * Missing, unreadable, unsafe, or malformed files always return
 * `{ state: 'unknown' }` so callers retain last-good state and never synthesize
 * an empty resolution set.
 */
export function readGHomeResolvedFile(
  filePath: string,
  opts: ReadResolvedFileOpts = {},
): ResolvedReadResult {
  const maxBytes = opts.maxBytes ?? DEFAULT_RESOLVED_MAX_BYTES;
  const checkUid = opts.checkUid ?? true;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;

  try {
    const parentStat = lstatSync(dirname(filePath));
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return { state: 'unknown', reason: 'untrusted_parent_dir' };
    }
    if ((parentStat.mode & 0o022) !== 0) {
      return { state: 'unknown', reason: 'parent_dir_writable_by_others' };
    }
    if (checkUid && uid !== null && parentStat.uid !== uid) {
      return { state: 'unknown', reason: 'parent_dir_uid_mismatch' };
    }
  } catch {
    // silent-read-ok: explicit typed unknown state returned to reconciler
    return { state: 'unknown', reason: 'parent_dir_unavailable' };
  }

  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { state: 'unknown', reason: 'not_regular_file' };
    }
    if (checkUid && uid !== null && st.uid !== uid) {
      return { state: 'unknown', reason: 'file_uid_mismatch' };
    }
    if ((st.mode & 0o022) !== 0) {
      return { state: 'unknown', reason: 'file_writable_by_others' };
    }
    if (st.size > maxBytes) {
      return { state: 'unknown', reason: 'file_too_large' };
    }
    const rawText = readFileSync(fd, 'utf8');
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      return { state: 'unknown', reason: 'file_too_large' };
    }
    const parsed: unknown = JSON.parse(rawText);
    const extracted = extractEntriesFromParsed(parsed);
    return extracted.state === 'ok' ? { ...extracted, mtime_ms: st.mtimeMs } : extracted;
  } catch (err) {
    // silent-read-ok: explicit typed unknown state prevents false undo/approval
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { state: 'unknown', reason: 'file_missing' };
    if (code === 'ELOOP') return { state: 'unknown', reason: 'symlink_refused' };
    return { state: 'unknown', reason: 'read_or_parse_failed' };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // silent-read-ok: best-effort descriptor close
      }
    }
  }
}

function extractEntriesFromParsed(parsed: unknown): ResolvedReadResult {
  let rawList: unknown[];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (isPlainRecord(parsed)) {
    const version = parsed.schema_version ?? parsed.version;
    if (version !== undefined && version !== 1 && version !== 2) {
      return { state: 'unknown', reason: 'unsupported_schema_version' };
    }
    const entriesField = parsed.entries;
    if (Array.isArray(entriesField)) {
      rawList = entriesField;
    } else if (isPlainRecord(entriesField)) {
      rawList = Object.values(entriesField);
    } else {
      return { state: 'unknown', reason: 'missing_entries_container' };
    }
  } else {
    return { state: 'unknown', reason: 'invalid_root_type' };
  }

  const entries: GHomeResolvedEntry[] = [];
  for (const item of rawList) {
    const parsedEntry = parseGHomeResolvedEntry(item);
    if (parsedEntry) entries.push(parsedEntry);
  }
  return { state: 'ok', entries };
}

/**
 * Resolve the authoritative decision from a `GHomeResolvedEntry`.
 *
 * Exact pinned mapping from `garrytan/ghome@a53ba82e`:
 *   `approve -> 'yes'`, `pass -> 'no'`, `delegate -> 'delegated'`.
 *
 * - If both `decision` and a recognized `action` are present and disagree,
 *   fail closed (`null`).
 * - Explicit `decision: null` or unknown actions NEVER authorize.
 */
/** True when a GHome entry represents an AI-authored decision rather than a human parent decision. */
function isAiAuthoredEntry(entry: GHomeResolvedEntry): boolean {
  return (
    entry.decided_by === 'ai_policy' ||
    entry.bobochang_decision === 'approved_by_ai' ||
    entry.bobochang_decision === 'declined_by_ai'
  );
}

function mapV11ToDecision(v11: VideoPermissionDecision | null | undefined): 'yes' | 'no' | 'delegated' | null {
  if (!v11) return null;
  if (v11 === 'approved_by_dad' || v11 === 'approved_by_ai') return 'yes';
  if (v11 === 'declined_by_dad' || v11 === 'declined_by_ai') return 'no';
  if (v11 === 'awaiting_parent') return 'delegated';
  return null;
}

export function normalizeGHomeDecision(
  entry: GHomeResolvedEntry,
): 'yes' | 'no' | 'delegated' | null {
  const mappedAction = mapActionToDecision(entry.action);
  const mappedV11 = mapV11ToDecision(entry.bobochang_decision);
  if (entry.decision === null) {
    return null;
  }
  if (entry.decision !== undefined) {
    if (mappedAction !== null && mappedAction !== entry.decision) return null;
    if (mappedV11 !== null && mappedV11 !== entry.decision) return null;
    return entry.decision;
  }
  if (mappedAction !== null && mappedV11 !== null && mappedAction !== mappedV11) {
    return null;
  }
  return mappedV11 ?? mappedAction;
}

function mapActionToDecision(action: string | null | undefined): 'yes' | 'no' | 'delegated' | null {
  if (!action) return null;
  if (action === 'approve') return 'yes';
  if (action === 'pass') return 'no';
  if (action === 'delegate') return 'delegated';
  return null;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso || typeof iso !== 'string') return null;
  // Require full ISO-8601 date-time with timezone designator
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(iso)) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Compute the earliest timestamp when a resolved entry is no longer undoable.
 * Null or unparseable `undoable_until` NEVER proves immediate finality — it
 * falls back conservatively to `resolved_at + 10m`.
 */
export function resolveUndoDeadlineMs(
  entry: GHomeResolvedEntry,
  defaultUndoWindowMs = DEFAULT_UNDO_WINDOW_MS,
): number | null {
  const resolvedMs = parseIsoMs(entry.resolved_at);
  const undoUntilMs = parseIsoMs(entry.undoable_until);
  if (undoUntilMs !== null) {
    if (resolvedMs !== null && undoUntilMs < resolvedMs) {
      return resolvedMs + defaultUndoWindowMs;
    }
    return undoUntilMs;
  }
  if (resolvedMs !== null) {
    return resolvedMs + defaultUndoWindowMs;
  }
  return null;
}

export interface ChoreStarAwardResult {
  stars_awarded: number;
  balance_version: number;
  total_stars: number;
  streak_days?: number;
}

/**
 * Map a finalized parent decision (`'yes' | 'no'`) into a schema-strict
 * upstream response payload for the relay work item's intent.
 * For `bobochang.chore.checkin.v1`, requires an authoritative ledger result
 * instead of fabricating a balance that could overwrite the child's stars.
 */
export function buildIntentResponseForDecision(
  work: RelayUpstreamWorkItem,
  decision: 'yes' | 'no',
  parentNote: string | null,
  choreAward?: ChoreStarAwardResult | null,
  extra?: { undoableUntil?: string | null },
): {
  status: 'answered' | 'failed';
  response: Record<string, unknown> | null;
  error_code: string | null;
} {
  const cleanNote = parentNote ? sanitizePlainText(parentNote, 300) || null : null;

  switch (work.intent) {
    case 'bobochang.youtube.video_permission.v1': {
      const videoId = typeof work.payload?.video_id === 'string' ? work.payload.video_id : '';
      return {
        status: 'answered',
        response: {
          decision: decision === 'yes' ? 'approved_by_dad' : 'declined_by_dad',
          decided_by: 'parent',
          reply_message: cleanNote,
          undoable_until: extra?.undoableUntil ?? null,
          video_id: videoId,
        },
        error_code: null,
      };
    }
    case 'bobochang.youtube.channel_request.v1': {
      const channelId = typeof work.payload?.channel_id === 'string' ? work.payload.channel_id : '';
      const resp: Record<string, unknown> = {
        decision: decision === 'yes' ? 'approved' : 'declined',
        channel_id: channelId,
        parent_note: cleanNote,
      };
      if (typeof work.channel_title === 'string' && work.channel_title.length > 0) {
        resp.channel_title = sanitizePlainText(work.channel_title, 80);
      }
      return { status: 'answered', response: resp, error_code: null };
    }
    case 'bobochang.chore.checkin.v1': {
      if (!choreAward) {
        return { status: 'failed', response: null, error_code: 'star_ledger_unavailable' };
      }
      const approved = decision === 'yes';
      const resp: Record<string, unknown> = {
        accepted: approved,
        stars_awarded: choreAward.stars_awarded,
        balance_version: choreAward.balance_version,
        total_stars: choreAward.total_stars,
      };
      if (typeof choreAward.streak_days === 'number') {
        resp.streak_days = choreAward.streak_days;
      }
      return { status: 'answered', response: resp, error_code: null };
    }
    case 'bobochang.reward.redeem.v1':
    case 'bobochang.watch_digest.submit.v1':
    case 'bobochang.crisis.alert.v1':
    case 'bobochang.ask_dad.note.v1':
    case 'bobochang.youtube.steering_action.v1': {
      // Request-shaped flat intents: never invent an uncontracted response DTO.
      if (decision === 'yes') {
        return { status: 'answered', response: null, error_code: null };
      }
      return { status: 'failed', response: null, error_code: 'parent_declined' };
    }
    default: {
      return decision === 'yes'
        ? { status: 'answered', response: null, error_code: null }
        : { status: 'failed', response: null, error_code: 'parent_declined' };
    }
  }
}

export interface ReconcilerBackend {
  listAwaitingParent(limit?: number, after?: RelayAwaitingParentCursor): Promise<RelayUpstreamWorkItem[]> | RelayUpstreamWorkItem[];
  getWorkByOpId(op_id: string): Promise<RelayUpstreamWorkItem | null> | RelayUpstreamWorkItem | null;
  getReconcilerState(queue_id: string): Promise<RelayReconcilerRecord | null> | RelayReconcilerRecord | null;
  upsertReconcilerState(record: RelayReconcilerRecord): Promise<void> | void;
  listPendingReconcilerStates(): Promise<RelayReconcilerRecord[]> | RelayReconcilerRecord[];
  respond(input: RelayUpstreamRespondInput, nowMs?: number): Promise<{ applied: boolean; reason?: string }> | { applied: boolean; reason?: string };
  respondChoreCheckin?(
    input: RelayRespondChoreCheckinInput,
    nowMs?: number,
  ):
    | Promise<{ applied: boolean; reason?: string; response?: ChoreCheckinResponse }>
    | { applied: boolean; reason?: string; response?: ChoreCheckinResponse };
  respondRewardRedeem?(
    input: RelayRespondRewardRedeemInput,
    nowMs?: number,
  ):
    | Promise<{ applied: boolean; reason?: string; insufficient_stars?: boolean; balance?: RelayStarBalance }>
    | { applied: boolean; reason?: string; insufficient_stars?: boolean; balance?: RelayStarBalance };
  applyChoreStarAward?(opts: {
    child_id: string;
    op_id: string;
    stars_delta: number;
    local_date?: string | null;
    nowMs?: number;
  }): Promise<ChoreStarAwardResult> | ChoreStarAwardResult;
  recordVideoPermissionAudit?(record: RelayVideoPermissionAuditInput, nowMs?: number): Promise<RelayVideoPermissionAuditRecord> | RelayVideoPermissionAuditRecord;
  getVideoPermissionAudit?(op_id: string): Promise<RelayVideoPermissionAuditRecord | null> | RelayVideoPermissionAuditRecord | null;
  overrideVideoPermissionAudit?(input: {
    op_id: string;
    decision: 'approved_by_dad' | 'declined_by_dad' | 'undo';
    reply_message: string | null;
    pin_verified?: boolean;
    override_op_id?: string | null;
    override_resolved_at?: string | null;
    nowMs?: number;
  }): Promise<{ applied: boolean; reason?: string; audit?: RelayVideoPermissionAuditRecord }> | { applied: boolean; reason?: string; audit?: RelayVideoPermissionAuditRecord };
}

export interface ReconcilePassSummary {
  status: 'ok' | 'unknown';
  reason?: string;
  observed: number;
  undone: number;
  finalized: number;
  delegated: number;
  expired_mismatch: number;
}

function entryIsExplicitlyUndone(entry: GHomeResolvedEntry): boolean {
  if (entry.undone_at && entry.undone_at.length > 0) return true;
  if (entry.status === 'undone' || entry.status === 'reopened') return true;
  return false;
}

function isSameObservation(
  prev: RelayReconcilerRecord | null,
  ghomeOpId: string | null,
  decision: 'yes' | 'no' | 'delegated' | null,
  resolvedAt: string | null,
): boolean {
  if (!prev) return false;
  return (
    prev.ghome_op_id === ghomeOpId &&
    prev.decision === decision &&
    prev.resolved_at === resolvedAt
  );
}

const AWAITING_PAGE_SIZE = 200;

function normalizeIsoTimestamp(value: string | null | undefined): string | null {
  const ms = parseIsoMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function sanitizeReconcilerNote(note: string | null | undefined, maxLen = 300): string | null {
  if (!note) return null;
  const clean = sanitizePlainText(note, maxLen);
  if (clean.length === 0) return null;
  return relaySanitize(clean, 'outbound').ok ? clean : null;
}

function selectNewestEntriesByQueueId(entries: readonly GHomeResolvedEntry[]): Map<string, GHomeResolvedEntry> {
  const byQueueId = new Map<string, GHomeResolvedEntry>();
  for (const entry of entries) {
    if (!entry.queue_id.startsWith(BOBOCHANG_QUEUE_PREFIX)) continue;
    const existing = byQueueId.get(entry.queue_id);
    if (!existing) {
      byQueueId.set(entry.queue_id, entry);
      continue;
    }
    const existingMs = parseIsoMs(existing.resolved_at) ?? 0;
    const candidateMs = parseIsoMs(entry.resolved_at) ?? 0;
    if (candidateMs >= existingMs) {
      byQueueId.set(entry.queue_id, entry);
    }
  }
  return byQueueId;
}

function maxIsoTimestamp(...values: Array<string | null | undefined>): string | null {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const v of values) {
    const ms = parseIsoMs(v);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      bestIso = new Date(ms).toISOString();
    }
  }
  return bestIso;
}

function mergeUndoneOpIds(existing: string[] | undefined, ...extras: Array<string | null | undefined>): string[] {
  const seen = new Set<string>(existing ?? []);
  for (const id of extras) {
    if (id && id.length > 0) seen.add(id);
  }
  return [...seen].slice(-64);
}

function isSupersededByUndo(
  prev: RelayReconcilerRecord | null,
  ghomeOpId: string | null,
  resolvedAt: string | null,
): boolean {
  if (!prev) return false;
  if (ghomeOpId && prev.undone_ghome_op_ids?.includes(ghomeOpId)) return true;
  const incomingMs = parseIsoMs(resolvedAt);
  const watermarkIso =
    prev.state === 'undone'
      ? maxIsoTimestamp(prev.superseded_resolved_at, prev.resolved_at)
      : (prev.superseded_resolved_at ?? null);
  const watermarkMs = parseIsoMs(watermarkIso);
  if (watermarkMs !== null) {
    if (incomingMs === null || incomingMs <= watermarkMs) return true;
  }
  if (prev.state === 'undone' && ghomeOpId && prev.ghome_op_id && ghomeOpId === prev.ghome_op_id) {
    return true;
  }
  const prevMs = parseIsoMs(prev.resolved_at);
  if (incomingMs !== null && prevMs !== null && incomingMs < prevMs) return true;
  return false;
}

async function listAllAwaitingParent(backend: ReconcilerBackend): Promise<RelayUpstreamWorkItem[]> {
  const all: RelayUpstreamWorkItem[] = [];
  const seen = new Set<string>();
  let cursor: RelayAwaitingParentCursor | undefined;
  for (;;) {
    const page = await backend.listAwaitingParent(AWAITING_PAGE_SIZE, cursor);
    if (page.length === 0) break;
    let added = 0;
    for (const item of page) {
      if (seen.has(item.op_id)) continue;
      seen.add(item.op_id);
      all.push(item);
      added++;
    }
    if (page.length < AWAITING_PAGE_SIZE || added === 0) break;
    const last = page[page.length - 1]!;
    cursor = { created_at: last.created_at, op_id: last.op_id };
  }
  return all;
}

function clampChoreStars(stars: number | null | undefined): number {
  if (typeof stars !== 'number' || !Number.isFinite(stars)) return 1;
  return Math.max(1, Math.min(50, Math.floor(stars)));
}

async function commitDecisionForWork(opts: {
  backend: ReconcilerBackend;
  work: RelayUpstreamWorkItem;
  decision: 'yes' | 'no';
  parentNote: string | null;
  ghomeOpId: string | null;
  resolvedAt: string | null;
  deadlineIso: string;
  expectedReconcilerGeneration: number;
  nextGeneration: number;
  supersededResolvedAt: string | null;
  undoneOpIds: string[];
  observationSource: 'file' | 'push';
  persistedChoreStars?: number | null;
  nowMs: number;
  nowIso: string;
  choreStarsResolver?: (work: RelayUpstreamWorkItem) => number;
}): Promise<'finalized' | 'expired_mismatch' | 'ignored'> {
  const { backend, work, decision, parentNote, ghomeOpId, resolvedAt, deadlineIso, expectedReconcilerGeneration, nextGeneration, nowMs, nowIso } = opts;
  const intent = work.intent as RelayAnyIntentName;
  const cleanNote = sanitizeReconcilerNote(parentNote, 300);
  const isVideoPerm = intent === 'bobochang.youtube.video_permission.v1';
  const v11VideoId = isVideoPerm && typeof work.payload?.video_id === 'string' ? work.payload.video_id : null;
  const v11Decision: VideoPermissionDecision | null = isVideoPerm
    ? (decision === 'yes' ? 'approved_by_dad' : 'declined_by_dad')
    : null;
  const finalizedRecord: RelayReconcilerRecord = {
    queue_id: work.queue_id,
    op_id: work.op_id,
    message_id: work.message_id,
    child_id: work.child_id,
    intent,
    ghome_op_id: ghomeOpId,
    decision,
    resolved_at: resolvedAt,
    undoable_until: deadlineIso,
    generation: nextGeneration,
    state: 'finalized',
    delivered_at: nowIso,
    updated_at: nowIso,
    superseded_resolved_at: opts.supersededResolvedAt,
    undone_ghome_op_ids: opts.undoneOpIds,
    observation_source: opts.observationSource,
    parent_note: cleanNote,
    chore_stars: opts.persistedChoreStars ?? null,
    ...(isVideoPerm
      ? {
          bobochang_decision: v11Decision,
          decided_by: 'parent' as const,
          reply_message: cleanNote,
          video_id: v11VideoId,
        }
      : {}),
  };
  let res: { applied: boolean; reason?: string };

  if (work.intent === 'bobochang.chore.checkin.v1') {
    const resolvedStars = clampChoreStars(opts.persistedChoreStars ?? opts.choreStarsResolver?.(work) ?? 1);
    const starsDelta = decision === 'yes' ? resolvedStars : 0;
    const localDate = typeof work.payload?.local_date === 'string' ? work.payload.local_date : null;
    if (backend.respondChoreCheckin) {
      res = await backend.respondChoreCheckin(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          accepted: decision === 'yes',
          stars_delta: starsDelta,
          local_date: localDate,
          expected_reconciler_generation: expectedReconcilerGeneration,
          finalized_reconciler_record: finalizedRecord,
        },
        nowMs,
      );
    } else {
      let choreAward: ChoreStarAwardResult | null = null;
      if (backend.applyChoreStarAward) {
        choreAward = await backend.applyChoreStarAward({
          child_id: work.child_id,
          op_id: work.op_id,
          stars_delta: starsDelta,
          local_date: localDate,
          nowMs,
        });
      }
      const mapped = buildIntentResponseForDecision(work, decision, cleanNote, choreAward);
      res = await backend.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: mapped.status,
          response: mapped.response,
          error_code: mapped.error_code,
          expected_reconciler_generation: expectedReconcilerGeneration,
          finalized_reconciler_record: finalizedRecord,
        },
        nowMs,
      );
    }
  } else if (work.intent === 'bobochang.reward.redeem.v1' && backend.respondRewardRedeem) {
    res = await backend.respondRewardRedeem(
      {
        op_id: work.op_id,
        message_id: work.message_id,
        lease_epoch: work.lease_epoch,
        approved: decision === 'yes',
        expected_reconciler_generation: expectedReconcilerGeneration,
        finalized_reconciler_record: finalizedRecord,
      },
      nowMs,
    );
  } else {
    const mapped = buildIntentResponseForDecision(work, decision, cleanNote, null, { undoableUntil: deadlineIso });
    let vpAuditInput: RelayVideoPermissionAuditInput | undefined;
    if (isVideoPerm && v11VideoId && v11Decision) {
      const reqId = typeof work.payload?.request_id === 'string' ? work.payload.request_id : '';
      const safety =
        work.payload?.safety_scan && typeof work.payload.safety_scan === 'object'
          ? (work.payload.safety_scan as Record<string, unknown>)
          : null;
      const riskRaw = safety?.risk_level;
      const riskLevel: VideoPermissionRiskLevel =
        riskRaw === 'low' || riskRaw === 'medium' || riskRaw === 'high' || riskRaw === 'blocked'
          ? riskRaw
          : 'medium';
      const score = typeof work.payload?.intelligibility_score === 'number' ? work.payload.intelligibility_score : 0;
      if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(reqId)) {
        vpAuditInput = {
          op_id: work.op_id,
          queue_id: work.queue_id,
          request_id: reqId,
          child_id: work.child_id,
          video_id: v11VideoId,
          decision: v11Decision,
          decided_by: 'parent',
          reply_message: cleanNote,
          risk_level: riskLevel,
          intelligibility_score: score,
          requires_parent_pin: false,
          undoable_until: deadlineIso,
        };
      }
    }
    res = await backend.respond(
      {
        op_id: work.op_id,
        message_id: work.message_id,
        lease_epoch: work.lease_epoch,
        status: mapped.status,
        response: mapped.response,
        error_code: mapped.error_code,
        expected_reconciler_generation: expectedReconcilerGeneration,
        finalized_reconciler_record: finalizedRecord,
        video_permission_audit: vpAuditInput,
      },
      nowMs,
    );
    if (!res.applied) {
      if (res.reason === 'terminal_status' || res.reason === 'not_found') {
        await backend.upsertReconcilerState({
          ...finalizedRecord,
          state: 'expired_mismatch',
          delivered_at: null,
        });
        return 'expired_mismatch';
      }
      return 'ignored';
    }
    const persisted = await backend.getReconcilerState(work.queue_id);
    if (persisted?.state !== 'finalized') {
      await backend.upsertReconcilerState(finalizedRecord);
    }
    if (vpAuditInput && backend.recordVideoPermissionAudit) {
      const existingAudit = backend.getVideoPermissionAudit
        ? await backend.getVideoPermissionAudit(work.op_id)
        : null;
      if (!existingAudit) {
        await backend.recordVideoPermissionAudit(vpAuditInput, nowMs);
      }
    }
    return 'finalized';
  }

  if (!res.applied) {
    if (res.reason === 'terminal_status' || res.reason === 'not_found') {
      await backend.upsertReconcilerState({
        ...finalizedRecord,
        state: 'expired_mismatch',
        delivered_at: null,
      });
      return 'expired_mismatch';
    }
    return 'ignored';
  }

  const persisted = await backend.getReconcilerState(work.queue_id);
  if (persisted?.state !== 'finalized') {
    await backend.upsertReconcilerState(finalizedRecord);
  }
  return 'finalized';
}

/**
 * Run one idempotent reconciliation pass comparing fresh GHome `resolved.json`
 * entries against all `awaiting_parent` relay messages (paginated) and pending
 * reconciler watermarks.
 */
export async function reconcileResolvedEntries(opts: {
  backend: ReconcilerBackend;
  readResult: ResolvedReadResult;
  nowMs?: number;
  defaultUndoWindowMs?: number;
  choreStarsResolver?: (work: RelayUpstreamWorkItem) => number;
  onError?: (queueId: string, err: unknown) => void;
}): Promise<ReconcilePassSummary> {
  const { backend, readResult } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const defaultUndoWindowMs = opts.defaultUndoWindowMs ?? DEFAULT_UNDO_WINDOW_MS;

  if (readResult.state === 'unknown') {
    return {
      status: 'unknown',
      reason: readResult.reason,
      observed: 0,
      undone: 0,
      finalized: 0,
      delegated: 0,
      expired_mismatch: 0,
    };
  }

  const byQueueId = selectNewestEntriesByQueueId(readResult.entries);
  const awaitingItems = await listAllAwaitingParent(backend);
  const pendingRecords = await backend.listPendingReconcilerStates();
  const awaitingByQueueId = new Map<string, RelayUpstreamWorkItem>();
  for (const item of awaitingItems) {
    awaitingByQueueId.set(item.queue_id, item);
  }

  const summary: ReconcilePassSummary = {
    status: 'ok',
    observed: 0,
    undone: 0,
    finalized: 0,
    delegated: 0,
    expired_mismatch: 0,
  };

  // Detect disappeared entries (ONLY when resolved.json previously contained them),
  // expired/cancelled relay work items, and push-only entries ready to settle.
  for (const prev of pendingRecords) {
    if (prev.state === 'finalized' || prev.state === 'expired_mismatch') continue;
    try {
      const liveWork = awaitingByQueueId.get(prev.queue_id) ?? (await backend.getWorkByOpId(prev.op_id));
      if (!liveWork || liveWork.status === 'cancelled' || liveWork.status === 'expired') {
        await backend.upsertReconcilerState({
          ...prev,
          state: 'expired_mismatch',
          updated_at: nowIso,
        });
        summary.expired_mismatch++;
        continue;
      }
      if (prev.state === 'observed' && !byQueueId.has(prev.queue_id)) {
        // Only infer disappearance-based Undo when resolved.json actually contained this
        // entry earlier (observation_source === 'file'). Unrelated writes to resolved.json
        // must never wipe or fence out a pushed decision before it lands in the file.
        if (prev.observation_source !== 'push') {
          const superseded = maxIsoTimestamp(prev.superseded_resolved_at, prev.resolved_at);
          const undoneIds = mergeUndoneOpIds(prev.undone_ghome_op_ids, prev.ghome_op_id);
          await backend.upsertReconcilerState({
            ...prev,
            decision: null,
            undoable_until: null,
            generation: prev.generation + 1,
            superseded_resolved_at: superseded,
            undone_ghome_op_ids: undoneIds,
            state: 'undone',
            parent_note: null,
            updated_at: nowIso,
          });
          summary.undone++;
          continue;
        }

        // Push-only decision that has not yet been seen in resolved.json:
        // settle once its undo deadline elapses (an explicit Undo push or file
        // observation takes over immediately if either arrives first).
        const deadlineMs = parseIsoMs(prev.undoable_until);
        if (
          liveWork.status === 'awaiting_parent' &&
          (prev.decision === 'yes' || prev.decision === 'no') &&
          deadlineMs !== null &&
          nowMs >= deadlineMs
        ) {
          const outcome = await commitDecisionForWork({
            backend,
            work: liveWork,
            decision: prev.decision,
            parentNote: prev.reply_message ?? prev.parent_note ?? null,
            ghomeOpId: prev.ghome_op_id,
            resolvedAt: prev.resolved_at,
            deadlineIso: new Date(deadlineMs).toISOString(),
            expectedReconcilerGeneration: prev.generation,
            nextGeneration: prev.generation,
            supersededResolvedAt: prev.superseded_resolved_at ?? null,
            undoneOpIds: prev.undone_ghome_op_ids ?? [],
            observationSource: 'push',
            persistedChoreStars: prev.chore_stars ?? null,
            nowMs,
            nowIso,
            choreStarsResolver: opts.choreStarsResolver,
          });
          if (outcome === 'finalized') summary.finalized++;
          else if (outcome === 'expired_mismatch') summary.expired_mismatch++;
        }
      }
    } catch (err) {
      opts.onError?.(prev.queue_id, err);
    }
  }

  // Process every currently awaiting_parent work item against matched resolved entries,
  // isolating per-entry errors so one malformed record never stalls other children.
  for (const work of awaitingItems) {
    const entry = byQueueId.get(work.queue_id);
    if (!entry) continue;
    if (entry.source === 'external' || isAiAuthoredEntry(entry)) continue;

    try {
      const prev = await backend.getReconcilerState(work.queue_id);
      if (prev?.state === 'finalized') continue;

      const outcome = await processSingleEntry({
        backend,
        work,
        entry,
        prev,
        nowMs,
        nowIso,
        defaultUndoWindowMs,
        observationSource: 'file',
        choreStarsResolver: opts.choreStarsResolver,
      });
      if (outcome === 'observed') summary.observed++;
      else if (outcome === 'undone') summary.undone++;
      else if (outcome === 'finalized') summary.finalized++;
      else if (outcome === 'delegated') summary.delegated++;
      else if (outcome === 'expired_mismatch') summary.expired_mismatch++;
    } catch (err) {
      opts.onError?.(work.queue_id, err);
    }
  }

  // Handle parent overrides (and undo of parent overrides) on active AI video permission audits
  // within their 10-min undo window. Skip entries without a recent timestamp or future undoable_until
  // so periodic 5s ticks stay O(recent entries) instead of O(full resolved.json history).
  if (backend.getVideoPermissionAudit && backend.overrideVideoPermissionAudit) {
    const recencyCutoffMs = nowMs - (defaultUndoWindowMs + 60_000);
    for (const [queueId, entry] of byQueueId.entries()) {
      if (awaitingByQueueId.has(queueId) || entry.source === 'external' || isAiAuthoredEntry(entry)) continue;
      const entryTs = parseIsoMs(entry.undone_at) ?? parseIsoMs(entry.resolved_at);
      const entryUndoUntil = parseIsoMs(entry.undoable_until);
      const isRecentTs = entryTs !== null && entryTs >= recencyCutoffMs;
      const hasFutureUndo = entryUndoUntil !== null && entryUndoUntil >= nowMs;
      if (!isRecentTs && !hasFutureUndo) continue;
      const opId = queueId.slice(BOBOCHANG_QUEUE_PREFIX.length);
      if (!/^[0-9a-f]{32}$/.test(opId)) continue;
      const isUndone = entryIsExplicitlyUndone(entry);
      const decision = isUndone ? null : normalizeGHomeDecision(entry);
      if (!isUndone && decision !== 'yes' && decision !== 'no') continue;
      try {
        const audit = await backend.getVideoPermissionAudit(opId);
        if (!audit || audit.decided_by !== 'ai_policy') continue;
        if (isUndone) {
          const undoTs = maxIsoTimestamp(entry.undone_at, entry.resolved_at);
          const undoMs = parseIsoMs(undoTs);
          const existingMs = parseIsoMs(audit.override_resolved_at);
          const alreadyFenced =
            audit.override_decision === null &&
            (!entry.op_id || audit.undone_override_op_ids.includes(entry.op_id)) &&
            (undoMs === null || (existingMs !== null && undoMs <= existingMs));
          if (alreadyFenced) continue;
          const undone = await backend.overrideVideoPermissionAudit({
            op_id: opId,
            decision: 'undo',
            reply_message: null,
            override_op_id: entry.op_id ?? null,
            override_resolved_at: undoTs,
            nowMs,
          });
          if (undone.applied) summary.undone++;
          continue;
        }
        const overrideDecision: 'approved_by_dad' | 'declined_by_dad' =
          decision === 'yes' ? 'approved_by_dad' : 'declined_by_dad';
        const replyMsg = sanitizeReconcilerNote(entry.reply_message ?? entry.parent_note, 300);
        const applied = await backend.overrideVideoPermissionAudit({
          op_id: opId,
          decision: overrideDecision,
          reply_message: replyMsg,
          pin_verified: entry.pin_verified === true,
          override_op_id: entry.op_id ?? null,
          override_resolved_at: normalizeIsoTimestamp(entry.resolved_at),
          nowMs,
        });
        if (applied.applied) summary.finalized++;
      } catch (err) {
        opts.onError?.(queueId, err);
      }
    }
  }

  return summary;
}

/**
 * Push-sync handler for `triage.bobochangDecisionSyncCommand` /
 * `decisionSyncCommand` delivering one `GHomeResolvedEntry`. Uses the exact
 * same `undoable_until`, undo-generation fencing, and optional authoritative
 * `resolved.json` recheck as the periodic pass.
 */
export async function reconcileSingleSyncEntry(opts: {
  backend: ReconcilerBackend;
  entry: GHomeResolvedEntry;
  nowMs?: number;
  defaultUndoWindowMs?: number;
  resolvedPath?: string;
  checkUid?: boolean;
  choreStarsResolver?: (work: RelayUpstreamWorkItem) => number;
}): Promise<'ignored' | 'observed' | 'undone' | 'finalized' | 'delegated' | 'expired_mismatch'> {
  const { backend, entry } = opts;
  if (!entry.queue_id.startsWith(BOBOCHANG_QUEUE_PREFIX)) return 'ignored';
  if (entry.source === 'external') return 'ignored';
  const opId = entry.queue_id.slice(BOBOCHANG_QUEUE_PREFIX.length);
  if (!/^[0-9a-f]{32}$/.test(opId)) return 'ignored';

  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const work = await backend.getWorkByOpId(opId);
  const prev = await backend.getReconcilerState(entry.queue_id);

  if (!work || work.status === 'cancelled' || work.status === 'expired') {
    if (prev && prev.state !== 'finalized') {
      await backend.upsertReconcilerState({
        ...prev,
        state: 'expired_mismatch',
        updated_at: nowIso,
      });
    }
    return 'expired_mismatch';
  }
  if (isAiAuthoredEntry(entry)) return 'ignored';
  if (
    work.status === 'answered' &&
    work.intent === 'bobochang.youtube.video_permission.v1' &&
    backend.overrideVideoPermissionAudit
  ) {
    const isUndone = entryIsExplicitlyUndone(entry);
    const decision = isUndone ? null : normalizeGHomeDecision(entry);
    if (!isUndone && decision !== 'yes' && decision !== 'no') return 'ignored';

    let authoritativeEntry: GHomeResolvedEntry = entry;
    if (opts.resolvedPath) {
      const auth = readGHomeResolvedFile(opts.resolvedPath, { checkUid: opts.checkUid });
      if (auth.state !== 'ok') return 'ignored';
      let fileEntry: GHomeResolvedEntry | undefined;
      for (const candidate of auth.entries) {
        if (candidate.queue_id !== entry.queue_id) continue;
        if (!fileEntry) {
          fileEntry = candidate;
          continue;
        }
        const candMs = parseIsoMs(candidate.resolved_at) ?? -Infinity;
        const prevMs = parseIsoMs(fileEntry.resolved_at) ?? -Infinity;
        if (candMs >= prevMs) fileEntry = candidate;
      }
      if (!fileEntry || fileEntry.source === 'external' || isAiAuthoredEntry(fileEntry)) {
        return 'ignored';
      }
      if (fileEntry.op_id && entry.op_id && fileEntry.op_id !== entry.op_id) return 'ignored';
      if (isUndone) {
        if (!entryIsExplicitlyUndone(fileEntry)) return 'ignored';
      } else if (entryIsExplicitlyUndone(fileEntry) || normalizeGHomeDecision(fileEntry) !== decision) {
        return 'ignored';
      }
      authoritativeEntry = fileEntry;
    }

    if (isUndone) {
      const undone = await backend.overrideVideoPermissionAudit({
        op_id: work.op_id,
        decision: 'undo',
        reply_message: null,
        override_op_id: authoritativeEntry.op_id ?? null,
        override_resolved_at: maxIsoTimestamp(authoritativeEntry.undone_at, authoritativeEntry.resolved_at),
        nowMs,
      });
      return undone.applied ? 'undone' : 'ignored';
    }
    const overrideDecision: 'approved_by_dad' | 'declined_by_dad' =
      decision === 'yes' ? 'approved_by_dad' : 'declined_by_dad';
    const replyMsg = sanitizeReconcilerNote(
      authoritativeEntry.reply_message ?? authoritativeEntry.parent_note,
      300,
    );
    const applied = await backend.overrideVideoPermissionAudit({
      op_id: work.op_id,
      decision: overrideDecision,
      reply_message: replyMsg,
      pin_verified: authoritativeEntry.pin_verified === true,
      override_op_id: authoritativeEntry.op_id ?? null,
      override_resolved_at: normalizeIsoTimestamp(authoritativeEntry.resolved_at),
      nowMs,
    });
    return applied.applied ? 'finalized' : 'ignored';
  }
  if (work.status !== 'awaiting_parent') return 'ignored';
  if (prev?.state === 'finalized') return 'ignored';

  const authoritativeRead = opts.resolvedPath
    ? readGHomeResolvedFile(opts.resolvedPath, { checkUid: opts.checkUid })
    : undefined;

  return processSingleEntry({
    backend,
    work,
    entry,
    prev,
    nowMs,
    nowIso,
    defaultUndoWindowMs: opts.defaultUndoWindowMs ?? DEFAULT_UNDO_WINDOW_MS,
    observationSource: 'push',
    authoritativeRead,
    choreStarsResolver: opts.choreStarsResolver,
  });
}

async function verifyPushAgainstAuthoritativeFile(opts: {
  backend: ReconcilerBackend;
  work: RelayUpstreamWorkItem;
  intent: RelayAnyIntentName;
  prev: RelayReconcilerRecord | null;
  authoritativeRead: ResolvedReadResult;
  decision: 'yes' | 'no';
  ghomeOpId: string | null;
  resolvedAt: string | null;
  deadlineIso: string;
  nextGeneration: number;
  supersededResolvedAt: string | null;
  undoneOpIds: string[];
  effectiveSource: 'file' | 'push';
  parentNote: string | null;
  persistedChoreStars: number | null;
  defaultUndoWindowMs: number;
  nowMs: number;
  nowIso: string;
}): Promise<'commit' | 'observed' | 'undone'> {
  const {
    backend,
    work,
    intent,
    prev,
    authoritativeRead,
    decision,
    ghomeOpId,
    resolvedAt,
    deadlineIso,
    nextGeneration,
    supersededResolvedAt,
    undoneOpIds,
    effectiveSource,
    parentNote,
    persistedChoreStars,
    defaultUndoWindowMs,
    nowMs,
    nowIso,
  } = opts;

  const deferObserved = async (overrideDeadlineIso: string, src: 'file' | 'push'): Promise<'observed'> => {
    await backend.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent,
      ghome_op_id: ghomeOpId,
      decision,
      resolved_at: resolvedAt,
      undoable_until: overrideDeadlineIso,
      generation: nextGeneration,
      state: 'observed',
      delivered_at: null,
      updated_at: nowIso,
      superseded_resolved_at: supersededResolvedAt,
      undone_ghome_op_ids: undoneOpIds,
      observation_source: src,
      parent_note: parentNote,
      chore_stars: persistedChoreStars,
    });
    return 'observed';
  };

  const markUndone = async (): Promise<'undone'> => {
    const matchesPrev = !ghomeOpId || !prev?.ghome_op_id || ghomeOpId === prev.ghome_op_id;
    const nextSuperseded = maxIsoTimestamp(supersededResolvedAt, matchesPrev ? prev?.resolved_at : null, resolvedAt);
    const nextUndoneIds = mergeUndoneOpIds(undoneOpIds, matchesPrev ? prev?.ghome_op_id : null, ghomeOpId);
    await backend.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent,
      ghome_op_id: ghomeOpId,
      decision: null,
      resolved_at: resolvedAt,
      undoable_until: null,
      generation: nextGeneration + 1,
      state: 'undone',
      delivered_at: null,
      updated_at: nowIso,
      superseded_resolved_at: nextSuperseded,
      undone_ghome_op_ids: nextUndoneIds,
      observation_source: 'file',
      parent_note: null,
      chore_stars: persistedChoreStars,
    });
    return 'undone';
  };

  if (authoritativeRead.state === 'unknown') {
    return deferObserved(deadlineIso, effectiveSource);
  }
  const authMatch = selectNewestEntriesByQueueId(authoritativeRead.entries).get(work.queue_id);
  if (!authMatch) {
    return effectiveSource === 'file' ? markUndone() : deferObserved(deadlineIso, effectiveSource);
  }
  const authDecision = normalizeGHomeDecision(authMatch);
  const authResolvedAt = normalizeIsoTimestamp(authMatch.resolved_at);
  const authMismatch =
    authMatch.source === 'external' ||
    isAiAuthoredEntry(authMatch) ||
    entryIsExplicitlyUndone(authMatch) ||
    authDecision !== decision ||
    (resolvedAt !== null && authResolvedAt !== resolvedAt) ||
    (ghomeOpId !== null && authMatch.op_id != null && authMatch.op_id !== ghomeOpId);
  if (authMismatch) {
    return markUndone();
  }
  const authDeadlineMs = resolveUndoDeadlineMs(authMatch, defaultUndoWindowMs);
  if (authDeadlineMs !== null && nowMs < authDeadlineMs) {
    return deferObserved(new Date(authDeadlineMs).toISOString(), 'file');
  }
  return 'commit';
}

async function processSingleEntry(opts: {
  backend: ReconcilerBackend;
  work: RelayUpstreamWorkItem;
  entry: GHomeResolvedEntry;
  prev: RelayReconcilerRecord | null;
  nowMs: number;
  nowIso: string;
  defaultUndoWindowMs: number;
  observationSource: 'file' | 'push';
  authoritativeRead?: ResolvedReadResult;
  choreStarsResolver?: (work: RelayUpstreamWorkItem) => number;
}): Promise<'ignored' | 'observed' | 'undone' | 'finalized' | 'delegated' | 'expired_mismatch'> {
  const { backend, work, entry, prev, nowMs, nowIso, defaultUndoWindowMs, observationSource } = opts;
  if (isAiAuthoredEntry(entry)) return 'ignored';
  const intent = work.intent as RelayAnyIntentName;
  const ghomeOpId = entry.op_id ?? null;
  const resolvedAt = normalizeIsoTimestamp(entry.resolved_at);
  const undoableUntil = normalizeIsoTimestamp(entry.undoable_until);
  const parentNote = sanitizeReconcilerNote(entry.reply_message ?? entry.parent_note, 300);
  const persistedChoreStars =
    prev?.chore_stars ??
    (work.intent === 'bobochang.chore.checkin.v1' && opts.choreStarsResolver
      ? clampChoreStars(opts.choreStarsResolver(work))
      : null);

  if (entryIsExplicitlyUndone(entry)) {
    // Fence out a delayed/replayed Undo belonging to an earlier generation so it
    // can never erase or fence a newer parent decision — while accepting an Undo
    // for a genuinely NEWER generation (undoMs > prevMs).
    const prevMs = parseIsoMs(prev?.resolved_at);
    const undoMs = parseIsoMs(resolvedAt);
    const isNewerThanPrev = prevMs !== null && undoMs !== null && undoMs > prevMs;
    if (prev && prev.decision !== null && prev.state !== 'undone') {
      const targetsDifferentOp = Boolean(ghomeOpId && prev.ghome_op_id && ghomeOpId !== prev.ghome_op_id);
      const olderThanCurrent = prevMs !== null && undoMs !== null && undoMs < prevMs;
      if (!isNewerThanPrev && (targetsDifferentOp || olderThanCurrent || isSupersededByUndo(prev, ghomeOpId, resolvedAt))) {
        return 'ignored';
      }
    } else if (isSupersededByUndo(prev, ghomeOpId, resolvedAt)) {
      return 'ignored';
    }

    const matchesPrevOp = !ghomeOpId || !prev?.ghome_op_id || ghomeOpId === prev.ghome_op_id || isNewerThanPrev;
    const superseded = maxIsoTimestamp(
      prev?.superseded_resolved_at,
      matchesPrevOp ? prev?.resolved_at : null,
      resolvedAt,
    );
    const undoneIds = mergeUndoneOpIds(
      prev?.undone_ghome_op_ids,
      matchesPrevOp ? prev?.ghome_op_id : null,
      ghomeOpId,
    );
    await backend.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent,
      ghome_op_id: ghomeOpId,
      decision: null,
      resolved_at: resolvedAt,
      undoable_until: null,
      generation: (prev?.generation ?? 0) + 1,
      state: 'undone',
      delivered_at: null,
      updated_at: nowIso,
      superseded_resolved_at: superseded,
      undone_ghome_op_ids: undoneIds,
      observation_source: observationSource,
      parent_note: null,
      chore_stars: persistedChoreStars,
    });
    return 'undone';
  }

  // Fence out delayed/replayed approvals from a generation the parent already undid.
  if (isSupersededByUndo(prev, ghomeOpId, resolvedAt)) {
    return 'ignored';
  }

  const supersededResolvedAt = prev?.superseded_resolved_at ?? null;
  const undoneOpIds = prev?.undone_ghome_op_ids ?? [];
  const decision = normalizeGHomeDecision(entry);
  if (decision === null || decision === 'delegated') {
    await backend.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent,
      ghome_op_id: ghomeOpId,
      decision,
      resolved_at: resolvedAt,
      undoable_until: undoableUntil,
      generation: isSameObservation(prev, ghomeOpId, decision, resolvedAt)
        ? (prev?.generation ?? 1)
        : (prev?.generation ?? 0) + 1,
      state: 'awaiting_parent',
      delivered_at: null,
      updated_at: nowIso,
      superseded_resolved_at: supersededResolvedAt,
      undone_ghome_op_ids: undoneOpIds,
      observation_source: observationSource,
      parent_note: parentNote,
      chore_stars: persistedChoreStars,
    });
    return decision === 'delegated' ? 'delegated' : 'ignored';
  }

  const deadlineMs = resolveUndoDeadlineMs(entry, defaultUndoWindowMs);
  if (deadlineMs === null) {
    // Missing/invalid timestamps cannot prove finality — stay awaiting_parent.
    await backend.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent,
      ghome_op_id: ghomeOpId,
      decision,
      resolved_at: resolvedAt,
      undoable_until: undoableUntil,
      generation: (prev?.generation ?? 0) + 1,
      state: 'observed',
      delivered_at: null,
      updated_at: nowIso,
      superseded_resolved_at: supersededResolvedAt,
      undone_ghome_op_ids: undoneOpIds,
      observation_source: observationSource,
      parent_note: parentNote,
      chore_stars: persistedChoreStars,
    });
    return 'observed';
  }

  const sameObs = isSameObservation(prev, ghomeOpId, decision, resolvedAt);
  const nextGeneration = sameObs ? (prev?.generation ?? 1) : (prev?.generation ?? 0) + 1;
  // Never downgrade a file-confirmed observation back to 'push' on a duplicate push.
  const effectiveSource: 'file' | 'push' =
    sameObs && prev?.observation_source === 'file' ? 'file' : observationSource;
  const deadlineIso = new Date(deadlineMs).toISOString();

  // Hold while inside the 10-minute undo window so parent Undo always wins.
  if (nowMs < deadlineMs) {
    await backend.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent,
      ghome_op_id: ghomeOpId,
      decision,
      resolved_at: resolvedAt,
      undoable_until: deadlineIso,
      generation: nextGeneration,
      state: 'observed',
      delivered_at: null,
      updated_at: nowIso,
      superseded_resolved_at: supersededResolvedAt,
      undone_ghome_op_ids: undoneOpIds,
      observation_source: effectiveSource,
      parent_note: parentNote,
      chore_stars: persistedChoreStars,
    });
    return 'observed';
  }

  if (observationSource === 'push' && opts.authoritativeRead !== undefined) {
    const authOutcome = await verifyPushAgainstAuthoritativeFile({
      backend,
      work,
      intent,
      prev,
      authoritativeRead: opts.authoritativeRead,
      decision,
      ghomeOpId,
      resolvedAt,
      deadlineIso,
      nextGeneration,
      supersededResolvedAt,
      undoneOpIds,
      effectiveSource,
      parentNote,
      persistedChoreStars,
      defaultUndoWindowMs,
      nowMs,
      nowIso,
    });
    if (authOutcome !== 'commit') return authOutcome;
  }

  return commitDecisionForWork({
    backend,
    work,
    decision,
    parentNote,
    ghomeOpId,
    resolvedAt,
    deadlineIso,
    expectedReconcilerGeneration: prev ? prev.generation : -1,
    nextGeneration,
    supersededResolvedAt,
    undoneOpIds,
    observationSource: effectiveSource,
    persistedChoreStars,
    nowMs,
    nowIso,
    choreStarsResolver: opts.choreStarsResolver,
  });
}
