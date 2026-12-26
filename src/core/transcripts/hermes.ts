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
  type HermesSessionForest,
} from './hermes-snapshot.ts';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { addScanOnlyTurn, scanOnly, setScanOnlyTurns, type ScanOnlyTurns } from './render.ts';
import {
  setFilteredMessages,
  type FileDiagnostics,
  type ParsedSession,
  type ParseSessionsOpts,
  type TranscriptAdapter,
  type TranscriptMessage,
} from './types.ts';
import { hermesSavedOutputReader } from '../../libraries/transcript-side-reads.ts';
import { LIBRARY_QUOTE_HEADER_PREFIX } from '../libraries/envelope-markers.ts';
import { LibraryMarkTracker } from '../libraries/session-mark.ts';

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
/** A cron job's report delivered into a chat session; Hermes stores it as a user row with no display_kind (#11844). */
const HERMES_CRON_DELIVERY_RE = /^\[Cron delivery:\s+[^\]\n]+\]/;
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
      HERMES_HEARTBEAT_RE.test(out) ||
      HERMES_CRON_DELIVERY_RE.test(out))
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
  target: Map<string, TranscriptMessage>,
  role: 'user' | 'assistant',
  timestamp: string,
  ...texts: Array<string | null | undefined>
): void {
  for (const text of texts) {
    if (!text) continue;
    target.set(archiveMessageId({ role, timestamp, text }), { role, timestamp, text });
  }
}

type SessionRow = HermesCachedSessionRow;

interface MessageRow {
  role: string;
  content: unknown;
  timestamp: number | null;
  tool_call_id: string | null;
  tool_name: string | null;
  display_kind: string | null;
  message_uid: string | null;
  _compressed_summary: unknown;
  tool_calls: string | null;
}

function hermesDedupDigest(...parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(String(part.length));
    hash.update(':');
    hash.update(part);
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

function buildHermesSessionForest(rows: SessionRow[]): HermesSessionForest {
  const validRows = rows.filter((r) => typeof r.id === 'string' && r.id.length > 0);
  const byId = new Map(validRows.map((r) => [r.id, r]));
  const done = new Set<string>();
  const ordered: SessionRow[] = [];
  const effectiveParentById = new Map<string, string | null>();

  for (const start of byId.values()) {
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
      const rotated = rotateCycleEarliestFirst(walked.slice(cycleIdx));
      for (let i = 0; i < rotated.length; i++) {
        const row = rotated[i]!;
        if (done.has(row.id)) continue;
        done.add(row.id);
        ordered.push(row);
        effectiveParentById.set(row.id, i === 0 ? null : rotated[i - 1]!.id);
      }
      for (let i = cycleIdx - 1; i >= 0; i--) {
        const row = walked[i]!;
        if (done.has(row.id)) continue;
        done.add(row.id);
        ordered.push(row);
        const pid = normalizeParentSessionId(row.parent_session_id, row.id);
        effectiveParentById.set(row.id, pid && byId.has(pid) ? pid : null);
      }
    } else {
      for (let i = walked.length - 1; i >= 0; i--) {
        const row = walked[i]!;
        if (done.has(row.id)) continue;
        done.add(row.id);
        ordered.push(row);
        const pid = normalizeParentSessionId(row.parent_session_id, row.id);
        effectiveParentById.set(row.id, pid && byId.has(pid) ? pid : null);
      }
    }
  }

  const referencedParentIds = new Set<string>();
  const childrenById = new Map<string, string[]>();
  const roots: string[] = [];
  for (const row of ordered) {
    const ep = effectiveParentById.get(row.id) ?? null;
    if (ep) {
      referencedParentIds.add(ep);
      let kids = childrenById.get(ep);
      if (!kids) {
        kids = [];
        childrenById.set(ep, kids);
      }
      kids.push(row.id);
    } else {
      roots.push(row.id);
    }
  }

  const tinById = new Map<string, number>();
  const toutByTin = new Int32Array(ordered.length);
  let timer = 0;
  const stack: Array<{ id: string; nextChild: number; tin: number }> = [];
  for (const rootId of roots) {
    const rootTin = timer++;
    tinById.set(rootId, rootTin);
    stack.push({ id: rootId, nextChild: 0, tin: rootTin });
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const kids = childrenById.get(top.id);
      if (kids && top.nextChild < kids.length) {
        const childId = kids[top.nextChild++]!;
        const childTin = timer++;
        tinById.set(childId, childTin);
        stack.push({ id: childId, nextChild: 0, tin: childTin });
      } else {
        toutByTin[top.tin] = timer - 1;
        stack.pop();
      }
    }
  }
  return { ordered, byId, effectiveParentById, tinById, toutByTin, referencedParentIds };
}

function getHermesSessionForest(
  db: Database,
  parentSessionIdExpr: string,
  dedupCache: HermesSessionDedupCache,
): HermesSessionForest {
  if (!dedupCache.forest) {
    const allSessionsSql =
      'SELECT id, title, display_name, started_at, cwd, model, source, ' +
      parentSessionIdExpr +
      ' FROM sessions ORDER BY started_at, id';
    dedupCache.forest = buildHermesSessionForest(db.query<SessionRow, []>(allSessionsSql).all());
  }
  return dedupCache.forest;
}

function buildTargetChainFromForest(
  forest: HermesSessionForest,
  targetSessionId: string,
  parsedParents: ReadonlySet<string>,
): SessionRow[] {
  const target = forest.byId.get(targetSessionId);
  if (!target) return [];
  const reversed: SessionRow[] = [];
  let cur: SessionRow | undefined = target;
  while (cur) {
    if (cur.id !== targetSessionId && parsedParents.has(cur.id)) break;
    reversed.push(cur);
    const parentId: string | null = forest.effectiveParentById.get(cur.id) ?? null;
    cur = parentId ? forest.byId.get(parentId) : undefined;
  }
  return reversed.reverse();
}

function hasAncestorTin(
  index: Map<string, number | number[]>,
  key: string,
  nodeTin: number,
  nodeTout: number,
  toutByTin: Int32Array,
): boolean {
  const entry = index.get(key);
  if (entry === undefined) return false;
  if (typeof entry === 'number') return entry < nodeTin && toutByTin[entry]! >= nodeTout;
  for (let i = 0; i < entry.length; i++) {
    const t = entry[i]!;
    if (t < nodeTin && toutByTin[t]! >= nodeTout) return true;
  }
  return false;
}

function recordKeyTin(index: Map<string, number | number[]>, key: string, tin: number): void {
  const existing = index.get(key);
  if (existing === undefined) {
    index.set(key, tin);
  } else if (typeof existing === 'number') {
    if (existing !== tin) index.set(key, [existing, tin]);
  } else if (existing[existing.length - 1] !== tin) {
    existing.push(tin);
  }
}

interface ParseHermesSessionResult {
  built: ParsedSession | null;
  ownUidKeys: Set<string>;
  ownUndatedUidKeys: Set<string>;
  ownExactKeys: Set<string> | null;
  filteredSyntheticRows: number;
  dedupedCarriedRows: number;
  unexplainedEmptyRows: number;
}

function parseHermesSession(
  row: SessionRow,
  path: string,
  rows: MessageRow[],
  forest: HermesSessionForest,
  dedupCache: HermesSessionDedupCache,
  collectForCache: boolean,
): ParseHermesSessionResult {
  const undatedMessages: TranscriptMessage[] = [];
  const datedMessages: TranscriptMessage[] = [];
  const filteredMessageIds = new Map<string, TranscriptMessage>();
  const undatedNotices: { before: number; text: string }[] = [];
  const datedNotices: { before: number; text: string }[] = [];
  const undatedClarifies: Array<{ toolCallId: string | null; question: string; index: number }> = [];
  const datedClarifies: Array<{ toolCallId: string | null; question: string; index: number }> = [];
  const isolatedSummaries: string[] = [];
  const ownUidKeys = new Set<string>();
  const ownUndatedUidKeys = new Set<string>();
  const ownExactKeys = collectForCache ? new Set<string>() : null;
  const nodeTin = forest.tinById.get(row.id) ?? 0;
  const nodeTout = forest.toutByTin[nodeTin] ?? nodeTin;
  const hasAncestor = forest.effectiveParentById.get(row.id) !== null;
  const needExactKey = hasAncestor || collectForCache;
  const parentSessionId = normalizeParentSessionId(row.parent_session_id, row.id);
  const raw: Record<string, unknown> = {
    session_id: row.id,
    source: row.source ?? null,
    cwd: row.cwd ?? null,
    source_path: path,
    ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
  };

  const hasSeenUidKey = (key: string, dated: boolean): boolean => {
    if (ownUidKeys.has(key)) return true;
    if (hasAncestor && hasAncestorTin(dedupCache.uidKeyTins, key, nodeTin, nodeTout, forest.toutByTin)) {
      return true;
    }
    if (dated) return false;
    return (
      ownUndatedUidKeys.has(key) ||
      (hasAncestor && hasAncestorTin(dedupCache.undatedUidKeyTins, key, nodeTin, nodeTout, forest.toutByTin))
    );
  };
  const hasAncestorExactKey = (key: string): boolean =>
    hasAncestor && hasAncestorTin(dedupCache.exactKeyTins, key, nodeTin, nodeTout, forest.toutByTin);

  let filteredSyntheticRows = 0;
  let dedupedCarriedRows = 0;
  let unexplainedEmptyRows = 0;
  const effectiveParent = forest.effectiveParentById.get(row.id);
  const library = new LibraryMarkTracker(hermesSavedOutputReader(path), { callsMayBeMissing: true });
  if (effectiveParent && dedupCache.libraryMarked.has(effectiveParent)) library.inherit();

  // Undated rows sort last, so an undated library result can't be placed: treat it as the first.
  for (const m of rows) if (m.role === 'tool' && !epochToIso(m.timestamp)) library.observe(m);

  for (const m of rows) {
    const ts = epochToIso(m.timestamp);
    const isDated = ts.length > 0;
    const bucketMessages = isDated ? datedMessages : undatedMessages;
    const bucketNotices = isDated ? datedNotices : undatedNotices;
    const uid = normalizeMessageUid(m.message_uid);
    if (m.tool_calls) library.observe({ tool_calls: parsedToolCalls(m.tool_calls) });
    if (m.role === 'tool') {
      library.observe(m);
      if (m.tool_name !== 'clarify' || typeof m.content !== 'string') continue;
      const answers = clarifyAnswers(m.content);
      if (answers.length === 0) continue;
      const serialized = JSON.stringify(answers);
      const clarifyUidKey = uid ? hermesDedupDigest('clarify', uid, serialized) : null;
      const clarifyExactKey = isDated && needExactKey ? hermesDedupDigest('clarify-exact', ts, serialized) : null;
      const isDuplicateClarify =
        (clarifyUidKey !== null && hasSeenUidKey(clarifyUidKey, isDated)) ||
        (clarifyExactKey !== null && hasAncestorExactKey(clarifyExactKey));
      if (isDuplicateClarify) {
        dedupedCarriedRows++;
        for (const answer of answers) {
          if (answer.question.trim()) {
            bucketNotices.push({ before: bucketMessages.length, text: answer.question });
            recordFilteredHermesMessage(filteredMessageIds, 'assistant', ts, answer.question);
          }
          if (answer.text) {
            bucketNotices.push({ before: bucketMessages.length, text: answer.text });
            recordFilteredHermesMessage(filteredMessageIds, 'user', ts, answer.text);
          }
        }
        continue;
      }
      if (clarifyUidKey !== null) (isDated ? ownUidKeys : ownUndatedUidKeys).add(clarifyUidKey);
      if (clarifyExactKey !== null && ownExactKeys) ownExactKeys.add(clarifyExactKey);
      const bucketClarifies = isDated ? datedClarifies : undatedClarifies;
      for (const { text, question: asked } of answers) {
        const question: TranscriptMessage = { role: 'assistant', timestamp: ts, text: asked };
        const kept = asked.trim() ? library.keep(question) : question;
        // The question the assistant asked comes first, so the answer reads in context; it is never user speech.
        if (asked.trim()) bucketMessages.push(kept);
        bucketClarifies.push({ toolCallId: m.tool_call_id, question: kept.text, index: bucketMessages.length });
        bucketMessages.push({ role: 'user', timestamp: ts, text });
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
    let legacyStripped: string | null = null;
    let legacyNormalized: string | null = null;
    if (compressedSummary) {
      if (role === 'user') {
        legacyStripped = stripHermesCompactionWrapper(text);
        legacyNormalized = legacyStripped ? normalizeHermesUserBody(legacyStripped, row.source) : null;
      }
      const split = role === 'user' ? splitHermesCompressedSummary(text) : { summaryPrefix: text, trailing: '' };
      afterCompaction = split.trailing;
      if (!afterCompaction) {
        filteredSyntheticRows++;
        recordFilteredHermesMessage(filteredMessageIds, role, ts, text, legacyStripped, legacyNormalized);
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
        recordFilteredHermesMessage(filteredMessageIds, 'user', ts, text, afterCompaction, legacyStripped, legacyNormalized);
        if (normalized) bucketNotices.push({ before: bucketMessages.length, text: normalized });
        continue;
      }
      outText = normalized;
    }

    const uidKey = uid ? hermesDedupDigest(role, uid, outText) : null;
    const exactKey = isDated && needExactKey ? archiveMessageId({ role, timestamp: ts, text: outText }) : null;
    const isCarriedCopy =
      (uidKey !== null && hasSeenUidKey(uidKey, isDated)) ||
      (exactKey !== null && hasAncestorExactKey(exactKey));
    if (isCarriedCopy) {
      dedupedCarriedRows++;
      recordFilteredHermesMessage(filteredMessageIds, role, ts, text, afterCompaction, outText, legacyStripped, legacyNormalized);
      bucketNotices.push({ before: bucketMessages.length, text: outText });
      continue;
    }

    if (outText !== text || (legacyNormalized !== null && legacyNormalized !== outText)) {
      recordFilteredHermesMessage(filteredMessageIds, role, ts, text, afterCompaction, legacyStripped, legacyNormalized);
    }
    if (uidKey !== null) (isDated ? ownUidKeys : ownUndatedUidKeys).add(uidKey);
    if (exactKey !== null && ownExactKeys) ownExactKeys.add(exactKey);
    bucketMessages.push(library.keep({ role, timestamp: ts, text: outText }));
  }
  if (library.marked) dedupCache.libraryMarked.add(row.id);

  const messages = undatedMessages.length > 0 ? [...undatedMessages, ...datedMessages] : datedMessages;
  let clarified = 0;
  for (const entry of undatedClarifies) {
    raw['clarify_' + clarified + '_tool_call_id'] = entry.toolCallId;
    raw['clarify_' + clarified + '_question'] = entry.question;
    raw['clarify_' + clarified++ + '_message_index'] = entry.index;
  }
  const datedOffset = undatedMessages.length;
  for (const entry of datedClarifies) {
    raw['clarify_' + clarified + '_tool_call_id'] = entry.toolCallId;
    raw['clarify_' + clarified + '_question'] = entry.question;
    raw['clarify_' + clarified++ + '_message_index'] = datedOffset + entry.index;
  }

  if (filteredMessageIds.size > 0) {
    for (const kept of messages) {
      filteredMessageIds.delete(archiveMessageId(kept));
    }
  }

  let built: ParsedSession | null = null;
  if (messages.length) {
    built = {
      meta: {
        harness: 'hermes',
        sessionId: row.id,
        // Hermes writes the title from the conversation, so it can repeat what an excerpt said.
        title: library.marked ? undefined : row.title ?? row.display_name ?? undefined,
        cwd: row.cwd ?? undefined,
        model: row.model ?? undefined,
        startedAt: epochToIso(row.started_at) || datedMessages[0]?.timestamp || messages[0].timestamp || undefined,
        raw,
      },
      messages,
      ...(filteredMessageIds.size ? { filteredMessageIds: [...filteredMessageIds.keys()] } : {}),
    };
    setFilteredMessages(built, [...filteredMessageIds.values()]);
    if (undatedNotices.length || datedNotices.length || isolatedSummaries.length) {
      const turns: ScanOnlyTurns = new Map();
      for (const { before, text } of undatedNotices) {
        addScanOnlyTurn(turns, undatedMessages[before] ?? datedMessages[0], text);
      }
      for (const { before, text } of datedNotices) {
        addScanOnlyTurn(turns, datedMessages[before], text);
      }
      for (const text of isolatedSummaries) addScanOnlyTurn(turns, undefined, text);
      setScanOnlyTurns(built, turns);
    }
    if (library.marked) scanOnly(built, row.title ?? row.display_name);
  }

  return { built, ownUidKeys, ownUndatedUidKeys, ownExactKeys, filteredSyntheticRows, dedupedCarriedRows, unexplainedEmptyRows };
}

function parsedToolCalls(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch { // silent-read-ok: a call list Hermes cut short names no call; an excerpt in its result still marks the session
    return null;
  }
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
      const targetedMode = opts.sessionId !== undefined;
      let forest: HermesSessionForest;
      let orderedSessions: SessionRow[];
      try {
        const { parentSessionIdExpr } = handle.getSessionsSchema();
        forest = getHermesSessionForest(db, parentSessionIdExpr, dedupCache);
        orderedSessions = targetedMode
          ? buildTargetChainFromForest(forest, opts.sessionId!, dedupCache.parsedParents)
          : forest.ordered;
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
        const { toolColumns, toolCallsExpr, displayKindExpr, messageUidExpr, compressedSummaryExpr } = handle.getMessagesSchema();
        const orderByTs =
          "ORDER BY CASE WHEN typeof(timestamp) IN ('integer', 'real') AND timestamp > 0 THEN 0 ELSE 1 END, timestamp, id";
        // Hermes moves long results to a file and leaves its path; the excerpt can be in that file.
        const libraryRows = ["%" + LIBRARY_QUOTE_HEADER_PREFIX + "%", '%saved to%', '%cache/pruned/%', '%cache\\pruned\\%', '%library_evidence%: null%'].map((p) => "content LIKE '" + p + "'").join(' OR ')
          // A short one can say that a filtered gbrain command printed nothing.
          + ' OR length(content) <= 400';
        const msgSql = toolColumns
          ? 'SELECT role, content, timestamp, tool_call_id, tool_name, ' + toolCallsExpr + ', ' + displayKindExpr + ', ' + messageUidExpr + ', ' + compressedSummaryExpr + ' FROM messages WHERE session_id = ? ' +
            "AND (role IN ('user','assistant') OR (role = 'tool' AND (tool_name = 'clarify' OR " + libraryRows + "))) " + orderByTs
          : 'SELECT role, content, timestamp, NULL AS tool_call_id, NULL AS tool_name, ' + toolCallsExpr + ', ' + displayKindExpr + ', ' + messageUidExpr + ', ' + compressedSummaryExpr + ' FROM messages WHERE session_id = ? ' +
            "AND (role IN ('user','assistant') OR (role = 'tool' AND (" + libraryRows + "))) " + orderByTs;
        const msgQuery = db.query<MessageRow, [string]>(msgSql);
        let chainFailedReason: string | undefined;
        for (const row of orderedSessions) {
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
          if (!targetedMode) {
            const ep = forest.effectiveParentById.get(row.id);
            const parentFail = ep ? dedupCache.failedSessions.get(ep) : undefined;
            if (parentFail !== undefined) {
              dedupCache.failedSessions.set(row.id, parentFail);
              skippedLines++;
              if (!partialError) partialError = parentFail;
              continue;
            }
          }
          if (!isTarget && dedupCache.parsedParents.has(row.id)) continue;
          const shouldRecordInCache =
            forest.referencedParentIds.has(row.id) && !dedupCache.parsedParents.has(row.id);
          let built: ParsedSession | null = null;
          try {
            const parsed = parseHermesSession(row, path, msgQuery.all(row.id), forest, dedupCache, shouldRecordInCache);
            if (shouldRecordInCache) {
              const tin = forest.tinById.get(row.id)!;
              for (const k of parsed.ownUidKeys) recordKeyTin(dedupCache.uidKeyTins, k, tin);
              for (const k of parsed.ownUndatedUidKeys) recordKeyTin(dedupCache.undatedUidKeyTins, k, tin);
              if (parsed.ownExactKeys) {
                for (const k of parsed.ownExactKeys) recordKeyTin(dedupCache.exactKeyTins, k, tin);
              }
              dedupCache.parsedParents.add(row.id);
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
