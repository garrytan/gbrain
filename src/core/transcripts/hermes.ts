/**
 * hermes.ts — Hermes state.db (SQLite) adapter (cathedral-4).
 *
 * ONE store file holds MANY sessions (hermes-agent DEFAULT_DB_PATH =
 * <hermes home>/state.db). Reads are SNAPSHOT-THEN-READ: the adapter opens
 * the live store read-only just long enough for `VACUUM INTO` to write a
 * transactionally coherent copy (main file + un-checkpointed WAL frames) to
 * a temp dir, then reads the copy and removes it in finally. Copying the
 * main file and its -wal/-shm sidecars as separate files tears when a live
 * writer checkpoints between the copies (#7067).
 *
 * Schema verified against the INSTALLED hermes-agent v0.20.0 source
 * (hermes_state_common.py SCHEMA_SQL) — sessions(id, source, display_name,
 * title, started_at REAL epoch-seconds, cwd, model) and messages(session_id,
 * role, content, timestamp REAL). No populated sample DB existed on the dev
 * machine, so the SPEC_TARGET stays PROVISIONAL and the fixture is built
 * from the same schema by test code; the bytes>0/sessions==0 drift signal is
 * the runtime backstop.
 */

import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { classifyItemFailure } from '../item-failure.ts';
import {
  openHermesSnapshot,
  type HermesCachedSessionRow,
  type HermesSessionDedupCache,
  type HermesSessionSeenSets,
} from './hermes-snapshot.ts';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { addScanOnlyTurn, setScanOnlyTurns, type ScanOnlyTurns } from './render.ts';
import type {
  FileDiagnostics,
  ParsedSession,
  ParseSessionsOpts,
  TranscriptAdapter,
  TranscriptMessage,
} from './types.ts';

export const HERMES_SPEC_TARGET: HostSpecTarget = {
  id: 'hermes-state-db-2026-08',
  status: 'provisional',
  verifiedAt: '2026-08-14',
  references: [
    'installed hermes-agent v0.20.0 hermes_state_common.py SCHEMA_SQL (schema source of truth)',
    'hermes-agent hermes_state.py DEFAULT_DB_PATH = <hermes home>/state.db',
    'test/fixtures/transcripts/hermes-fixture-builder.ts (synthetic, schema-matched)',
    'hermes-agent tools/clarify_tool.py _result (clarify result shape; #7396)',
  ],
  note:
    'SQLite store, WAL mode. sessions: id TEXT PK, source, display_name, ' +
    'title, started_at REAL (epoch seconds), ended_at, cwd, model. messages: ' +
    'session_id, role, content TEXT, timestamp REAL, tool_call_id, tool_name. ' +
    'The import keeps role user/assistant rows with non-empty content, and ' +
    'the answered responses of a submitted clarify form (role tool, tool_name ' +
    'clarify) as user rows; other tool rows are dropped. Content that looks like a ' +
    'JSON block array (bare or json:-prefixed) is unwrapped to its text ' +
    'blocks, image blocks as an [image] placeholder. active/compacted ' +
    'flags are IGNORED (the archive wants full history, not the live ' +
    'context window). PROVISIONAL: no populated production sample verified.',
};

/** Hard cap for the store copy (FTS indexes make legitimate stores large). */
export const HERMES_DB_HARD_CAP = 512 * 1024 * 1024;

const SQLITE_MAGIC = 'SQLite format 3\u0000';

function epochToIso(v: unknown): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '';
  return new Date(Math.round(v * 1000)).toISOString();
}

/** Hermes stores list-shaped message content as this prefix plus the JSON array. */
const CONTENT_JSON_PREFIX = 'json:';
const IMAGE_PLACEHOLDER = '[image]';
const IMAGE_BLOCK_TYPES = new Set(['image_url', 'image', 'input_image']);

/** Unwrap content that is a JSON block array (bare or `json:`-prefixed); image blocks become a placeholder; pass plain text through. */
function contentToText(content: unknown): string {
  if (typeof content !== 'string') return '';
  const t = content.trim();
  if (!t) return '';
  const json = t.startsWith(CONTENT_JSON_PREFIX) ? t.slice(CONTENT_JSON_PREFIX.length).trimStart() : t;
  if (json.startsWith('[')) {
    try {
      const blocks = JSON.parse(json) as unknown;
      if (Array.isArray(blocks)) {
        const parts: string[] = [];
        for (const block of blocks) {
          if (typeof block === 'string' && block.trim()) parts.push(block);
          else if (typeof block === 'object' && block !== null) {
            const b = block as Record<string, unknown>;
            if (typeof b.text === 'string' && b.text.trim()) parts.push(b.text);
            else if (typeof b.type === 'string' && IMAGE_BLOCK_TYPES.has(b.type)) parts.push(IMAGE_PLACEHOLDER);
          }
        }
        return parts.join('\n').trim();
      }
    } catch {
      // Not JSON after all — fall through to plain text.
    }
  }
  return t;
}

const HERMES_SYNTHETIC_USER_DISPLAY_KINDS = new Set([
  'process_complete',
  'model_switch',
  'internal_notification',
  'async_delegation_complete',
  'heartbeat',
]);

function isSyntheticHermesUserDisplayKind(displayKind: unknown): boolean {
  if (typeof displayKind !== 'string') return false;
  return HERMES_SYNTHETIC_USER_DISPLAY_KINDS.has(displayKind.trim().toLowerCase());
}

const HERMES_SKILL_SCAFFOLDING_RE = /^\[IMPORTANT: The user has invoked the "[^"\n]*" skill\b/;
const HERMES_SKILL_INSTRUCTION_MARKER = '\n\nThe user has provided the following instruction alongside the skill invocation:';
const HERMES_ASYNC_DELEGATION_RE = /^\[ASYNC DELEGATION(?:\s+(?:BATCH|TASK))?\s+(?:COMPLETE|COMPLETED|FAILED|TIMED OUT|CANCELLED|CANCELED|RESULT)(?:\s*(?:—|--|-|:|\(|#)\s*[^\n\]]*)?\]/;
const HERMES_BG_PROCESS_RE = /^\[IMPORTANT: Background process\s+\S+\s+(?:exited\b|completed\s+normally\b)/;
const HERMES_MODEL_SWITCH_RE = /^\[System: The active model for this chat has changed\b/;
const HERMES_INTERNAL_REASONING_RE = /^\[System: Your previous response contained only internal reasoning\b/;
const HERMES_SESSION_HANDOFF_RE = /^\[Session was just handed off from\s+\S[^\n]*?\bto\b/;
const HERMES_HEARTBEAT_RE = /^\[Heartbeat\s*(?:—|--|-)\s*recurring instruction(?:,\s*fires\s+every\s+[^\n\]]+)?\]/;
const HERMES_COMPACTION_PREFIX_RE = /^\[(?:CONTEXT COMPACTION(?:\s*(?:—|--|-|:)\s*[^\n\]]*|\s+SUMMARY(?:\s*(?:—|--|-|:)\s*[^\n\]]*)?)?|CONTEXT SUMMARY)\]/;
const HERMES_MERGED_PRIOR_CONTEXT_RE = /^\[PRIOR CONTEXT — for reference only; not a new message\]/;
const HERMES_MERGED_SUMMARY_DELIMITER_RE = /^\[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW\][ \t]*\r?$/m;
const HERMES_COMPACTION_END_MARKER_RE = /^--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---[ \t]*\r?$/m;

function extractHermesSkillUserInstruction(text: string): string {
  const idx = text.lastIndexOf(HERMES_SKILL_INSTRUCTION_MARKER);
  if (idx === -1) return '';
  return text.slice(idx + HERMES_SKILL_INSTRUCTION_MARKER.length).trim();
}

function extractAfterCompactionEndMarker(text: string): string {
  const match = HERMES_COMPACTION_END_MARKER_RE.exec(text);
  if (!match || match.index === undefined) return '';
  return text.slice(match.index + match[0].length).trim();
}

function stripHermesCompactionWrapper(text: string): string | null {
  let out = text;
  if (HERMES_MERGED_PRIOR_CONTEXT_RE.test(out)) {
    const delimMatch = HERMES_MERGED_SUMMARY_DELIMITER_RE.exec(out);
    if (delimMatch && delimMatch.index !== undefined) {
      out = extractAfterCompactionEndMarker(out.slice(delimMatch.index + delimMatch[0].length));
      if (!out) return null;
    }
  }
  if (HERMES_COMPACTION_PREFIX_RE.test(out)) {
    out = extractAfterCompactionEndMarker(out);
    if (!out) return null;
  }
  return out;
}

function isLegacyHermesNotice(out: string, displayKind: unknown): boolean {
  return (
    (typeof displayKind !== 'string' || displayKind.trim().length === 0) &&
    (HERMES_BG_PROCESS_RE.test(out) ||
      HERMES_MODEL_SWITCH_RE.test(out) ||
      HERMES_INTERNAL_REASONING_RE.test(out) ||
      HERMES_SESSION_HANDOFF_RE.test(out) ||
      HERMES_HEARTBEAT_RE.test(out))
  );
}

function normalizeHermesUserBody(out: string, sessionSource: string | null): string | null {
  if (HERMES_ASYNC_DELEGATION_RE.test(out)) return null;
  if (HERMES_SKILL_SCAFFOLDING_RE.test(out)) {
    if (sessionSource === 'cron') return null;
    const instruction = extractHermesSkillUserInstruction(out);
    if (!instruction) return null;
    return instruction;
  }
  return out;
}

function normalizeMessageUid(uid: unknown): string | null {
  if (typeof uid !== 'string') return null;
  const trimmed = uid.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeParentSessionId(parentId: unknown, ownId: string): string | null {
  if (typeof parentId !== 'string') return null;
  const trimmed = parentId.trim();
  if (!trimmed || trimmed === ownId) return null;
  return trimmed;
}

function isCompressedSummaryRow(flag: unknown): boolean {
  if (flag === true) return true;
  if (typeof flag === 'number') return Number.isFinite(flag) && flag !== 0;
  if (typeof flag === 'string') {
    const normalized = flag.trim().toLowerCase();
    return normalized === '1' || normalized === 'true';
  }
  return false;
}

function splitHermesCompressedSummary(text: string): { summaryPrefix: string; trailing: string } {
  let rawTrailing = '';
  if (HERMES_MERGED_PRIOR_CONTEXT_RE.test(text)) {
    const delimMatch = HERMES_MERGED_SUMMARY_DELIMITER_RE.exec(text);
    if (!delimMatch || delimMatch.index === undefined) return { summaryPrefix: text, trailing: '' };
    rawTrailing = extractAfterCompactionEndMarker(text.slice(delimMatch.index + delimMatch[0].length));
  } else {
    rawTrailing = extractAfterCompactionEndMarker(text);
  }
  if (!rawTrailing) return { summaryPrefix: text, trailing: '' };
  const unwrapped = stripHermesCompactionWrapper(rawTrailing);
  if (!unwrapped) return { summaryPrefix: text, trailing: '' };
  const trimmedEnd = text.trimEnd();
  const summaryPrefix = trimmedEnd.endsWith(unwrapped)
    ? trimmedEnd.slice(0, trimmedEnd.length - unwrapped.length).trim()
    : '';
  return { summaryPrefix, trailing: unwrapped };
}

function isolateScanOnlySummary(text: string): string {
  return '---\n' + text + '\n---';
}

function recordFilteredHermesMessage(
  target: Set<string>,
  role: 'user' | 'assistant',
  timestamp: string,
  ...texts: Array<string | null | undefined>
): void {
  if (!timestamp) return;
  for (const text of texts) {
    if (!text) continue;
    target.add(archiveMessageId({ role, timestamp, text }));
  }
}

type SessionRow = HermesCachedSessionRow;

interface MessageRow {
  role: string;
  content: unknown;
  timestamp: number | null;
  tool_call_id: string | null;
  display_kind: string | null;
  message_uid: string | null;
  _compressed_summary: unknown;
}

const HERMES_ANCESTOR_CHECKPOINT_STRIDE = 32;
const HERMES_MAX_ANCESTOR_CHECKPOINTS = 16;

function hermesDedupDigest(...parts: string[]): string {
  const hash = createHash('sha256');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) hash.update('\u0000');
    hash.update(parts[i]!);
  }
  return hash.digest('hex').slice(0, 32);
}

function compareSessionRows(a: SessionRow, b: SessionRow): number {
  const aStart = typeof a.started_at === 'number' && Number.isFinite(a.started_at) ? a.started_at : -Infinity;
  const bStart = typeof b.started_at === 'number' && Number.isFinite(b.started_at) ? b.started_at : -Infinity;
  if (aStart !== bStart) return aStart - bStart;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function rotateCycleEarliestFirst(cycleChildToParent: SessionRow[]): SessionRow[] {
  const reversed = cycleChildToParent.slice().reverse();
  let earliestIdx = 0;
  for (let i = 1; i < reversed.length; i++) {
    if (compareSessionRows(reversed[i]!, reversed[earliestIdx]!) < 0) earliestIdx = i;
  }
  return [...reversed.slice(earliestIdx), ...reversed.slice(0, earliestIdx)];
}

function orderHermesSessionsTopologically(rows: SessionRow[]): {
  ordered: SessionRow[];
  ancestorsById: Map<string, string[]>;
  cycleIds: Set<string>;
  referencedParentIds: Set<string>;
} {
  const validRows = rows.filter((r) => typeof r.id === 'string' && r.id.length > 0);
  const byId = new Map(validRows.map((r) => [r.id, r]));
  const referencedParentIds = new Set<string>();
  for (const r of validRows) {
    const pid = normalizeParentSessionId(r.parent_session_id, r.id);
    if (pid && byId.has(pid)) referencedParentIds.add(pid);
  }
  const done = new Set<string>();
  const cycleIds = new Set<string>();
  const ordered: SessionRow[] = [];

  for (const start of validRows) {
    if (done.has(start.id)) continue;
    const walked: SessionRow[] = [];
    const walkedIdx = new Map<string, number>();
    let cur: SessionRow | undefined = start;
    let cycleIdx = -1;
    while (cur && !done.has(cur.id)) {
      const existing = walkedIdx.get(cur.id);
      if (existing !== undefined) {
        cycleIdx = existing;
        break;
      }
      walkedIdx.set(cur.id, walked.length);
      walked.push(cur);
      const parentId = normalizeParentSessionId(cur.parent_session_id, cur.id);
      cur = parentId ? byId.get(parentId) : undefined;
    }
    if (cycleIdx >= 0) {
      for (const r of walked.slice(cycleIdx)) cycleIds.add(r.id);
    }
    const batch =
      cycleIdx >= 0
        ? [...rotateCycleEarliestFirst(walked.slice(cycleIdx)), ...walked.slice(0, cycleIdx).reverse()]
        : walked.slice().reverse();
    for (const row of batch) {
      if (done.has(row.id)) continue;
      done.add(row.id);
      ordered.push(row);
    }
  }

  const processed = new Set<string>();
  const ancestorsById = new Map<string, string[]>();
  for (const row of ordered) {
    const ancestors: string[] = [];
    const seen = new Set<string>([row.id]);
    let parentId = normalizeParentSessionId(row.parent_session_id, row.id);
    while (parentId && !seen.has(parentId) && processed.has(parentId)) {
      seen.add(parentId);
      ancestors.push(parentId);
      const parentRow = byId.get(parentId);
      parentId = parentRow ? normalizeParentSessionId(parentRow.parent_session_id, parentRow.id) : null;
    }
    ancestorsById.set(row.id, ancestors);
    processed.add(row.id);
  }
  return { ordered, ancestorsById, cycleIds, referencedParentIds };
}

function getHermesReferencedParentIds(
  db: Database,
  hasParentSessionId: boolean,
  dedupCache: HermesSessionDedupCache,
): Set<string> {
  if (dedupCache.referencedParentIds !== null) return dedupCache.referencedParentIds;
  const set = new Set<string>();
  if (hasParentSessionId) {
    const refParentsSql = 'SELECT id, parent_session_id FROM sessions WHERE parent_session_id IS NOT NULL';
    for (const r of db.query<{ id: string; parent_session_id: string | null }, []>(refParentsSql).all()) {
      const pid = normalizeParentSessionId(r.parent_session_id, r.id);
      if (pid) set.add(pid);
    }
  }
  dedupCache.referencedParentIds = set;
  return set;
}

function loadHermesTargetChain(
  db: Database,
  parentSessionIdExpr: string,
  targetSessionId: string,
  dedupCache: HermesSessionDedupCache,
): { chain: SessionRow[]; cycleIds: Set<string> } | null {
  let byIdQuery: ReturnType<Database['query']> | null = null;
  const getSessionRow = (id: string): SessionRow | null => {
    if (dedupCache.sessionsById.has(id)) return dedupCache.sessionsById.get(id) ?? null;
    if (!byIdQuery) {
      const sessionByIdSql =
        'SELECT id, title, display_name, started_at, cwd, model, source, ' + parentSessionIdExpr + ' FROM sessions WHERE id = ?';
      byIdQuery = db.query<SessionRow, [string]>(sessionByIdSql);
    }
    const found = (byIdQuery.get(id) as SessionRow | null | undefined) ?? null;
    dedupCache.sessionsById.set(id, found && typeof found.id === 'string' && found.id ? found : null);
    return dedupCache.sessionsById.get(id) ?? null;
  };
  const target = getSessionRow(targetSessionId);
  if (!target) return null;

  const walked: SessionRow[] = [];
  const walkedIdx = new Map<string, number>();
  let cur: SessionRow | null = target;
  let cycleIdx = -1;
  while (cur) {
    const existing = walkedIdx.get(cur.id);
    if (existing !== undefined) {
      cycleIdx = existing;
      break;
    }
    walkedIdx.set(cur.id, walked.length);
    walked.push(cur);
    const parentId = normalizeParentSessionId(cur.parent_session_id, cur.id);
    cur = parentId ? getSessionRow(parentId) : null;
  }

  const cycleIds = new Set<string>();
  let chain: SessionRow[];
  if (cycleIdx >= 0) {
    const cycleSlice = walked.slice(cycleIdx);
    for (const r of cycleSlice) cycleIds.add(r.id);
    const rotated = rotateCycleEarliestFirst(cycleSlice);
    if (cycleIdx === 0) {
      const targetPos = rotated.findIndex((r) => r.id === target.id);
      chain = rotated.slice(0, targetPos + 1);
    } else {
      chain = [...rotated, ...walked.slice(0, cycleIdx).reverse()];
    }
  } else {
    chain = walked.slice().reverse();
  }
  return { chain, cycleIds };
}

function recordAncestorCheckpoint(
  dedupCache: HermesSessionDedupCache,
  sessionId: string,
  ownSeen: HermesSessionSeenSets,
  ancestorIds: readonly string[],
  cycleIds: ReadonlySet<string>,
): void {
  if (
    ancestorIds.length === 0 ||
    ancestorIds.length % HERMES_ANCESTOR_CHECKPOINT_STRIDE !== 0 ||
    dedupCache.checkpoints.has(sessionId) ||
    cycleIds.has(sessionId) ||
    ancestorIds.some((id) => cycleIds.has(id))
  ) {
    return;
  }
  const uidKeys = new Set<string>(ownSeen.uidKeys);
  const undatedUidKeys = new Set<string>(ownSeen.undatedUidKeys);
  const exactKeys = new Set<string>(ownSeen.exactKeys);
  for (const ancestorId of ancestorIds) {
    const cp = dedupCache.checkpoints.get(ancestorId);
    if (cp) {
      for (const k of cp.uidKeys) uidKeys.add(k);
      for (const k of cp.undatedUidKeys) undatedUidKeys.add(k);
      for (const k of cp.exactKeys) exactKeys.add(k);
      break;
    }
    const own = dedupCache.ownBySession.get(ancestorId);
    if (own) {
      for (const k of own.uidKeys) uidKeys.add(k);
      for (const k of own.undatedUidKeys) undatedUidKeys.add(k);
      for (const k of own.exactKeys) exactKeys.add(k);
    }
  }
  if (dedupCache.checkpoints.size >= HERMES_MAX_ANCESTOR_CHECKPOINTS) {
    const oldestKey = dedupCache.checkpoints.keys().next().value;
    if (oldestKey !== undefined) dedupCache.checkpoints.delete(oldestKey);
  }
  dedupCache.checkpoints.set(sessionId, { uidKeys, undatedUidKeys, exactKeys });
}

interface ParseHermesSessionResult {
  built: ParsedSession | null;
  ownSeen: HermesSessionSeenSets;
  filteredSyntheticRows: number;
  dedupedCarriedRows: number;
  unexplainedEmptyRows: number;
}

function parseHermesSession(
  row: SessionRow,
  path: string,
  rows: MessageRow[],
  ancestorIds: readonly string[],
  dedupCache: HermesSessionDedupCache,
): ParseHermesSessionResult {
  const messages: TranscriptMessage[] = [];
  const filteredMessageIds = new Set<string>();
  const notices: { before: number; text: string }[] = [];
  const isolatedSummaries: string[] = [];
  const ownSeen: HermesSessionSeenSets = {
    uidKeys: new Set<string>(),
    undatedUidKeys: new Set<string>(),
    exactKeys: new Set<string>(),
  };
  const parentSessionId = normalizeParentSessionId(row.parent_session_id, row.id);
  const raw: Record<string, unknown> = {
    session_id: row.id,
    source: row.source ?? null,
    cwd: row.cwd ?? null,
    source_path: path,
    ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
  };

  const hasSeenUidKey = (key: string, dated: boolean): boolean => {
    if (ownSeen.uidKeys.has(key)) return true;
    for (const ancestorId of ancestorIds) {
      const cp = dedupCache.checkpoints.get(ancestorId);
      if (cp) {
        if (cp.uidKeys.has(key)) return true;
        break;
      }
      if (dedupCache.ownBySession.get(ancestorId)?.uidKeys.has(key)) return true;
    }
    if (dated) return false;
    if (ownSeen.undatedUidKeys.has(key)) return true;
    for (const ancestorId of ancestorIds) {
      const cp = dedupCache.checkpoints.get(ancestorId);
      if (cp) return cp.undatedUidKeys.has(key);
      if (dedupCache.ownBySession.get(ancestorId)?.undatedUidKeys.has(key)) return true;
    }
    return false;
  };
  const hasAncestorExactKey = (key: string): boolean => {
    for (const ancestorId of ancestorIds) {
      const cp = dedupCache.checkpoints.get(ancestorId);
      if (cp) return cp.exactKeys.has(key);
      if (dedupCache.ownBySession.get(ancestorId)?.exactKeys.has(key)) return true;
    }
    return false;
  };

  let clarified = 0;
  let filteredSyntheticRows = 0;
  let dedupedCarriedRows = 0;
  let unexplainedEmptyRows = 0;

  for (const m of rows) {
    const ts = epochToIso(m.timestamp);
    const uid = normalizeMessageUid(m.message_uid);
    if (m.role === 'tool') {
      if (typeof m.content !== 'string') continue;
      const answers = clarifyAnswers(m.content);
      if (answers.length === 0) continue;
      const serialized = JSON.stringify(answers);
      const clarifyUidKey = uid ? hermesDedupDigest('clarify', uid, serialized) : null;
      const clarifyExactKey = ts ? hermesDedupDigest('clarify-exact', ts, serialized) : null;
      const isDuplicateClarify =
        (clarifyUidKey !== null && hasSeenUidKey(clarifyUidKey, Boolean(ts))) ||
        (clarifyExactKey !== null && hasAncestorExactKey(clarifyExactKey));
      if (isDuplicateClarify) {
        dedupedCarriedRows++;
        for (const answer of answers) {
          if (answer.question.trim()) {
            notices.push({ before: messages.length, text: answer.question });
            if (ts) filteredMessageIds.add(archiveMessageId({ role: 'assistant', timestamp: ts, text: answer.question }));
          }
          if (answer.text) {
            notices.push({ before: messages.length, text: answer.text });
            if (ts) filteredMessageIds.add(archiveMessageId({ role: 'user', timestamp: ts, text: answer.text }));
          }
        }
        continue;
      }
      if (clarifyUidKey !== null) (ts ? ownSeen.uidKeys : ownSeen.undatedUidKeys).add(clarifyUidKey);
      if (clarifyExactKey !== null) ownSeen.exactKeys.add(clarifyExactKey);
      for (const answer of answers) {
        // The question the assistant asked comes first, so the answer reads in context; it is never user speech.
        if (answer.question.trim()) messages.push({ role: 'assistant', timestamp: ts, text: answer.question });
        raw['clarify_' + clarified + '_tool_call_id'] = m.tool_call_id;
        raw['clarify_' + clarified + '_question'] = answer.question;
        raw['clarify_' + clarified++ + '_message_index'] = messages.length;
        messages.push({ role: 'user', timestamp: ts, text: answer.text });
      }
      continue;
    }

    const role = m.role === 'user' || m.role === 'assistant' ? m.role : null;
    if (!role) continue;
    const text = contentToText(m.content);
    const synthetic = role === 'user' && isSyntheticHermesUserDisplayKind(m.display_kind);
    const compressedSummary = isCompressedSummaryRow(m._compressed_summary);
    if (!text) {
      if (synthetic || compressedSummary) { filteredSyntheticRows++; continue; }
      if (m.content == null) continue;
      if (typeof m.content === 'string' && !m.content.trim()) continue;
      if (m.content instanceof Uint8Array && m.content.byteLength === 0) continue;
      unexplainedEmptyRows++;
      continue;
    }

    let afterCompaction: string;
    if (compressedSummary) {
      const split = role === 'user' ? splitHermesCompressedSummary(text) : { summaryPrefix: text, trailing: '' };
      afterCompaction = split.trailing;
      if (!afterCompaction) {
        filteredSyntheticRows++;
        recordFilteredHermesMessage(filteredMessageIds, role, ts, text);
        isolatedSummaries.push(isolateScanOnlySummary(text));
        continue;
      }
      if (split.summaryPrefix) {
        isolatedSummaries.push(isolateScanOnlySummary(split.summaryPrefix));
      }
    } else if (role === 'user') {
      afterCompaction = stripHermesCompactionWrapper(text) ?? '';
    } else {
      afterCompaction = text;
    }

    let outText = afterCompaction;
    if (role === 'user') {
      const normalized = normalizeHermesUserBody(afterCompaction, row.source);
      if (!normalized || synthetic || isLegacyHermesNotice(afterCompaction, m.display_kind)) {
        filteredSyntheticRows++;
        recordFilteredHermesMessage(filteredMessageIds, 'user', ts, text, afterCompaction);
        if (normalized) notices.push({ before: messages.length, text: normalized });
        continue;
      }
      outText = normalized;
    }

    const uidKey = uid ? hermesDedupDigest(role, uid, outText) : null;
    const exactKey = ts ? archiveMessageId({ role, timestamp: ts, text: outText }) : null;
    const isCarriedCopy =
      (uidKey !== null && hasSeenUidKey(uidKey, Boolean(ts))) ||
      (exactKey !== null && hasAncestorExactKey(exactKey));
    if (isCarriedCopy) {
      dedupedCarriedRows++;
      recordFilteredHermesMessage(filteredMessageIds, role, ts, text, afterCompaction, outText);
      notices.push({ before: messages.length, text: outText });
      continue;
    }

    if (outText !== text && ts) {
      filteredMessageIds.add(archiveMessageId({ role, timestamp: ts, text }));
      if (afterCompaction && afterCompaction !== text && afterCompaction !== outText) {
        filteredMessageIds.add(archiveMessageId({ role, timestamp: ts, text: afterCompaction }));
      }
    }
    if (uidKey !== null) (ts ? ownSeen.uidKeys : ownSeen.undatedUidKeys).add(uidKey);
    if (exactKey !== null) ownSeen.exactKeys.add(exactKey);
    messages.push({ role, timestamp: ts, text: outText });
  }

  for (const kept of messages) {
    if (kept.timestamp) filteredMessageIds.delete(archiveMessageId(kept));
  }

  let built: ParsedSession | null = null;
  if (messages.length) {
    built = {
      meta: {
        harness: 'hermes',
        sessionId: row.id,
        title: row.title ?? row.display_name ?? undefined,
        cwd: row.cwd ?? undefined,
        model: row.model ?? undefined,
        startedAt: epochToIso(row.started_at) || messages[0].timestamp || undefined,
        raw,
      },
      messages,
      ...(filteredMessageIds.size ? { filteredMessageIds: [...filteredMessageIds] } : {}),
    };
    if (notices.length || isolatedSummaries.length) {
      const turns: ScanOnlyTurns = new Map();
      for (const { before, text } of notices) addScanOnlyTurn(turns, messages[before], text);
      for (const text of isolatedSummaries) addScanOnlyTurn(turns, undefined, text);
      setScanOnlyTurns(built, turns);
    }
  }

  return { built, ownSeen, filteredSyntheticRows, dedupedCarriedRows, unexplainedEmptyRows };
}

/**
 * #7396: the user's answers in a clarify tool result (hermes-agent
 * tools/clarify_tool.py `_result`), in question order. A `status: 'answered'`
 * response counts when the form was submitted or timed out part-way (Hermes
 * keeps the answers the user already locked under `outcome: 'timed_out'`), or,
 * in the earlier batch shape (no `outcome`, no `status`, unanswered as ""), a
 * non-empty response of a form without `timed_out`. Cancelled and undelivered
 * forms count for nothing. The legacy single-question shape is never read: it
 * serializes a timeout into `user_response` as text. Offered choices are never
 * returned.
 */
function clarifyAnswers(content: string | null): Array<{ question: string; text: string }> {
  let result: unknown;
  try { result = JSON.parse(content ?? ''); } catch { return []; }
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return [];
  const { outcome, responses, timed_out: timedOut } = result as Record<string, unknown>;
  if (!Array.isArray(responses)) return [];
  const statusShape = outcome !== undefined;
  if (statusShape ? outcome !== 'submitted' && outcome !== 'timed_out' : timedOut === true) return [];
  const answers: Array<{ question: string; text: string }> = [];
  for (const response of responses) {
    if (typeof response !== 'object' || response === null) continue;
    const { question, status, user_response: answer } = response as Record<string, unknown>;
    if (statusShape ? status !== 'answered' : status !== undefined) continue;
    const values = Array.isArray(answer) ? answer : [answer];
    if (!values.length || !values.every(v => typeof v === 'string' && v.trim())) continue;
    answers.push({ question: typeof question === 'string' ? question : '', text: values.join('\n') });
  }
  return answers;
}

export const hermesAdapter: TranscriptAdapter = {
  format: 'hermes',
  specTarget: HERMES_SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    if (!path.endsWith('.db')) return false;
    return sample.toString('latin1', 0, 16) === SQLITE_MAGIC;
  },

  async *parse(path: string, opts: ParseSessionsOpts = {}): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const cap = opts.maxBytes ?? HERMES_DB_HARD_CAP;
    const snapOpts = { cap, statfs: opts.statfs, tmpRoot: opts.tmpRoot };
    const { handle, owned } = opts.snapshotPool
      ? opts.snapshotPool.acquire(path, snapOpts)
      : { handle: openHermesSnapshot(path, snapOpts), owned: true };
    const { db, mainSize: size } = handle;
    let sessions = 0;
    let skippedLines = 0;
    let filteredSyntheticRows = 0;
    let dedupedCarriedRows = 0;
    let unexplainedEmptyRows = 0;
    let partialError: string | undefined;
    try {
      const dedupCache = handle.getSessionDedupCache();
      let orderedSessions: SessionRow[];
      let ancestorsById: Map<string, string[]> | null = null;
      let cycleIds: Set<string>;
      let referencedParentIds: Set<string>;
      const targetedMode = opts.sessionId !== undefined;
      try {
        const { hasParentSessionId, parentSessionIdExpr } = handle.getSessionsSchema();
        if (targetedMode) {
          const loaded = loadHermesTargetChain(db, parentSessionIdExpr, opts.sessionId!, dedupCache);
          orderedSessions = loaded ? loaded.chain : [];
          cycleIds = loaded ? loaded.cycleIds : new Set();
          referencedParentIds = orderedSessions.length > 0
            ? getHermesReferencedParentIds(db, hasParentSessionId, dedupCache)
            : new Set<string>();
        } else {
          const allSessionsSql =
            'SELECT id, title, display_name, started_at, cwd, model, source, ' +
            parentSessionIdExpr +
            ' FROM sessions ORDER BY started_at, id';
          const rawSessions = db.query<SessionRow, []>(allSessionsSql).all();
          const topo = orderHermesSessionsTopologically(rawSessions);
          orderedSessions = topo.ordered;
          ancestorsById = topo.ancestorsById;
          cycleIds = topo.cycleIds;
          referencedParentIds = topo.referencedParentIds;
          dedupCache.referencedParentIds = topo.referencedParentIds;
          for (const s of orderedSessions) dedupCache.sessionsById.set(s.id, s);
        }
      } catch (err) {
        // Missing/renamed tables = host schema drift, not a crash.
        return {
          bytesRead: size,
          skippedLines: 0,
          truncated: false,
          sessions: 0,
          zeroSessionsReason: 'schema mismatch reading sessions table: ' + String(err),
        };
      }

      if (orderedSessions.length > 0) {
        // Older stores may lack tool columns, display_kind, message_uid, or _compressed_summary; select them only when present.
        const { toolColumns, displayKindExpr, messageUidExpr, compressedSummaryExpr } = handle.getMessagesSchema();
        const orderByTs =
          "ORDER BY CASE WHEN typeof(timestamp) IN ('integer', 'real') AND timestamp > 0 THEN 0 ELSE 1 END, timestamp, id";
        const msgSql = toolColumns
          ? 'SELECT role, content, timestamp, tool_call_id, ' + displayKindExpr + ', ' + messageUidExpr + ', ' + compressedSummaryExpr + ' FROM messages WHERE session_id = ? ' +
            "AND (role IN ('user','assistant') OR (role = 'tool' AND tool_name = 'clarify')) " + orderByTs
          : 'SELECT role, content, timestamp, NULL AS tool_call_id, ' + displayKindExpr + ', ' + messageUidExpr + ', ' + compressedSummaryExpr + ' FROM messages WHERE session_id = ? ' +
            "AND role IN ('user','assistant') " + orderByTs;
        const msgQuery = db.query<MessageRow, [string]>(msgSql);
        let chainFailedReason: string | undefined;
        for (let idx = 0; idx < orderedSessions.length; idx++) {
          const row = orderedSessions[idx]!;
          const isTarget = !targetedMode || row.id === opts.sessionId;
          const cachedFailure = dedupCache.failedSessions.get(row.id);
          if (cachedFailure !== undefined) {
            if (targetedMode && !chainFailedReason) chainFailedReason = cachedFailure;
            skippedLines++;
            if (!partialError) partialError = cachedFailure;
            continue;
          }
          if (targetedMode && chainFailedReason !== undefined) {
            dedupCache.failedSessions.set(row.id, chainFailedReason);
            skippedLines++;
            if (!partialError) partialError = chainFailedReason;
            continue;
          }
          if (!isTarget) {
            const cachedOwn = dedupCache.ownBySession.get(row.id);
            if (cachedOwn) {
              const needsCheckpoint =
                idx > 0 &&
                idx % HERMES_ANCESTOR_CHECKPOINT_STRIDE === 0 &&
                !dedupCache.checkpoints.has(row.id);
              if (needsCheckpoint) {
                const cpAncestors = orderedSessions.slice(0, idx).map((s) => s.id).reverse();
                recordAncestorCheckpoint(dedupCache, row.id, cachedOwn, cpAncestors, cycleIds);
              }
              continue;
            }
          }
          const ancestorIds = targetedMode
            ? orderedSessions.slice(0, idx).map((s) => s.id).reverse()
            : (ancestorsById!.get(row.id) ?? []);
          if (!targetedMode) {
            const failedAncestor = ancestorIds.find((id) => dedupCache.failedSessions.has(id));
            if (failedAncestor !== undefined) {
              const reason = dedupCache.failedSessions.get(failedAncestor)!;
              dedupCache.failedSessions.set(row.id, reason);
              skippedLines++;
              if (!partialError) partialError = reason;
              continue;
            }
          }
          let built: ParsedSession | null = null;
          try {
            const parsed = parseHermesSession(row, path, msgQuery.all(row.id), ancestorIds, dedupCache);
            if (referencedParentIds.has(row.id)) {
              dedupCache.ownBySession.set(row.id, parsed.ownSeen);
              recordAncestorCheckpoint(dedupCache, row.id, parsed.ownSeen, ancestorIds, cycleIds);
            }
            if (isTarget) {
              filteredSyntheticRows += parsed.filteredSyntheticRows;
              dedupedCarriedRows += parsed.dedupedCarriedRows;
              unexplainedEmptyRows += parsed.unexplainedEmptyRows;
              built = parsed.built;
            }
          } catch (err) {
            if (classifyItemFailure(err).scope === 'run') throw err;
            const errMsg = 'malformed hermes session ' + row.id + ': ' + (err instanceof Error ? err.message : String(err));
            dedupCache.failedSessions.set(row.id, errMsg);
            if (targetedMode && !chainFailedReason) chainFailedReason = errMsg;
            skippedLines++;
            if (!partialError) partialError = errMsg;
          }
          if (built) {
            sessions++;
            yield built;
          }
        }
      }
    } finally {
      if (owned) handle.close();
    }

    const expectedEmpty =
      sessions === 0 &&
      skippedLines === 0 &&
      !partialError &&
      (filteredSyntheticRows > 0 || dedupedCarriedRows > 0) &&
      unexplainedEmptyRows === 0;
    return {
      bytesRead: size,
      skippedLines,
      truncated: false,
      sessions,
      ...(partialError ? { partialError } : {}),
      ...(expectedEmpty ? { expectedEmpty: true } : {}),
      zeroSessionsReason:
        sessions === 0
          ? expectedEmpty
            ? dedupedCarriedRows > 0 && filteredSyntheticRows === 0
              ? 'all turns in store were deduplicated carried copies'
              : dedupedCarriedRows > 0
                ? 'all turns in store were filtered synthetic notices or deduplicated carried copies'
                : 'all user turns in store were filtered synthetic notices'
            : 'no sessions with user/assistant text messages in store'
          : undefined,
    };
  },
};
