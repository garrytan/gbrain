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

import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { classifyItemFailure } from '../item-failure.ts';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { addScanOnlyTurn, setScanOnlyTurns, type ScanOnlyTurns } from './render.ts';
import type {
  HeldSnapshots,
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

function recordFilteredHermesNotice(target: Set<string>, timestamp: string, rawText: string, afterCompaction?: string | null): void {
  if (!timestamp || !rawText) return;
  target.add(archiveMessageId({ role: 'user', timestamp, text: rawText }));
  if (afterCompaction && afterCompaction !== rawText) {
    target.add(archiveMessageId({ role: 'user', timestamp, text: afterCompaction }));
  }
}

interface SessionRow {
  id: string;
  title: string | null;
  display_name: string | null;
  started_at: number | null;
  cwd: string | null;
  model: string | null;
  source: string | null;
}

interface MessageRow {
  role: string;
  content: unknown;
  timestamp: number | null;
  tool_call_id: string | null;
  display_kind: string | null;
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

/** One snapshot per store for the whole of `run`: a run that reads sessions one by one must not copy the store each time. */
export async function withHermesSnapshots<T>(run: (held: HeldSnapshots) => Promise<T>): Promise<T> {
  const held: HeldSnapshots = new Map();
  try {
    return await run(held);
  } finally {
    for (const dir of held.values()) rmSync(dir, { recursive: true, force: true });
  }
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
    const size = statSync(path).size;
    // The cap bounds the TOTAL store (db + sidecars) — a runaway WAL can
    // dwarf the main file, and only capping the db would let the snapshot
    // blow through temp storage while advertising a 512MB bound.
    let totalBytes = size;
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(path + suffix)) totalBytes += statSync(path + suffix).size;
    }
    if (totalBytes > cap) {
      throw new Error(
        `hermes store too large for import: ${totalBytes} bytes incl. sidecars (cap ${cap})`,
      );
    }

    // A store with both WAL sidecars may have a live writer: VACUUM INTO runs
    // inside one read transaction, so the snapshot holds exactly one committed
    // state (WAL frames included) even while it commits and checkpoints. A
    // store at rest, or one the read-only open cannot use (an unwritable
    // directory), is copied instead, so nothing is ever created beside it.
    // Any other failure, a busy writer included, surfaces: copying a store
    // mid-transaction is the torn read the snapshot exists to prevent.
    const held = opts.snapshots;
    const reused = held?.get(path);
    const tmp = reused ?? mkdtempSync(join(tmpdir(), 'gbrain-hermes-'));
    const copyPath = join(tmp, basename(path));
    let copied = reused !== undefined;
    let sessions = 0;
    let skippedLines = 0;
    let filteredSyntheticRows = 0;
    let unexplainedEmptyRows = 0;
    let partialError: string | undefined;
    try {
      let vacuumed = copied;
      if (!vacuumed && existsSync(path + '-wal') && existsSync(path + '-shm')) {
        try {
          const source = new Database(path, { readonly: true });
          try {
            source.exec('PRAGMA busy_timeout = 5000');
            source.query('VACUUM INTO ?').run(copyPath);
            vacuumed = true;
          } finally {
            source.close();
          }
        } catch (err) {
          rmSync(copyPath, { force: true });
          const code = (err as { code?: unknown }).code;
          if (typeof code !== 'string' || !(code.startsWith('SQLITE_READONLY') || code === 'SQLITE_CANTOPEN')) throw err;
        }
      }
      if (!vacuumed) {
        copyFileSync(path, copyPath);
        for (const suffix of ['-wal', '-shm']) {
          if (existsSync(path + suffix)) copyFileSync(path + suffix, copyPath + suffix);
        }
      }
      copied = true;
      held?.set(path, tmp);

      const db = new Database(copyPath, { readonly: true });
      try {
        let sessionRows: SessionRow[];
        try {
          sessionRows = db
            .query<SessionRow, string[]>(
              'SELECT id, title, display_name, started_at, cwd, model, source ' +
                `FROM sessions ${opts.sessionId === undefined ? '' : 'WHERE id = ? '}ORDER BY started_at`,
            )
            .all(...(opts.sessionId === undefined ? [] : [opts.sessionId]));
        } catch (err) {
          // Missing/renamed tables = host schema drift, not a crash.
          return {
            bytesRead: size,
            skippedLines: 0,
            truncated: false,
            sessions: 0,
            zeroSessionsReason: `schema mismatch reading sessions table: ${String(err)}`,
          };
        }

        // Older stores may lack tool columns or display_kind; select them only when present.
        const columns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(messages)').all().map(c => c.name));
        const toolColumns = columns.has('tool_name') && columns.has('tool_call_id');
        const displayKindExpr = columns.has('display_kind') ? 'display_kind' : 'NULL AS display_kind';
        const msgQuery = db.query<MessageRow, [string]>(
          toolColumns
            ? `SELECT role, content, timestamp, tool_call_id, ${displayKindExpr} FROM messages WHERE session_id = ? ` +
              "AND (role IN ('user','assistant') OR (role = 'tool' AND tool_name = 'clarify')) ORDER BY timestamp, id"
            : `SELECT role, content, timestamp, NULL AS tool_call_id, ${displayKindExpr} FROM messages WHERE session_id = ? ` +
              "AND role IN ('user','assistant') ORDER BY timestamp, id",
        );
        for (const row of sessionRows) {
          if (typeof row.id !== 'string' || !row.id) continue;
          let built: ParsedSession | null = null;
          try {
            const messages: TranscriptMessage[] = [];
            const filteredMessageIds = new Set<string>();
            const notices: { before: number; text: string }[] = [];
            const raw: Record<string, unknown> = {
              session_id: row.id,
              source: row.source ?? null,
              cwd: row.cwd ?? null,
              source_path: path,
            };
            let clarified = 0;
            for (const m of msgQuery.all(row.id)) {
              if (m.role === 'tool') {
                if (typeof m.content !== 'string') continue;
                for (const answer of clarifyAnswers(m.content)) {
                  // The question the assistant asked comes first, so the answer reads in context; it is never user speech.
                  if (answer.question.trim()) messages.push({ role: 'assistant', timestamp: epochToIso(m.timestamp), text: answer.question });
                  raw[`clarify_${clarified}_tool_call_id`] = m.tool_call_id;
                  raw[`clarify_${clarified}_question`] = answer.question;
                  raw[`clarify_${clarified++}_message_index`] = messages.length;
                  messages.push({ role: 'user', timestamp: epochToIso(m.timestamp), text: answer.text });
                }
                continue;
              }
              const role = m.role === 'user' || m.role === 'assistant' ? m.role : null;
              if (!role) continue;
              const text = contentToText(m.content);
              const ts = epochToIso(m.timestamp);
              const synthetic = role === 'user' && isSyntheticHermesUserDisplayKind(m.display_kind);
              if (!text) {
                if (synthetic) { filteredSyntheticRows++; continue; }
                if (m.content == null) continue;
                if (typeof m.content === 'string' && !m.content.trim()) continue;
                if (m.content instanceof Uint8Array && m.content.byteLength === 0) continue;
                unexplainedEmptyRows++;
                continue;
              }
              let outText = text;
              if (role === 'user') {
                const afterCompaction = stripHermesCompactionWrapper(text) ?? '';
                const normalized = normalizeHermesUserBody(afterCompaction, row.source);
                if (!normalized || synthetic || isLegacyHermesNotice(afterCompaction, m.display_kind)) {
                  filteredSyntheticRows++;
                  recordFilteredHermesNotice(filteredMessageIds, ts, text, afterCompaction);
                  if (normalized) notices.push({ before: messages.length, text: normalized });
                  continue;
                }
                outText = normalized;
              }
              messages.push({ role, timestamp: ts, text: outText });
            }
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
              if (notices.length) {
                const turns: ScanOnlyTurns = new Map();
                for (const { before, text } of notices) addScanOnlyTurn(turns, messages[before], text);
                setScanOnlyTurns(built, turns);
              }
            }
          } catch (err) {
            if (classifyItemFailure(err).scope === 'run') throw err;
            skippedLines++;
            if (!partialError) {
              partialError = `malformed hermes session ${row.id}: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
          if (built) {
            sessions++;
            yield built;
          }
        }
      } finally {
        db.close();
      }
    } finally {
      // A snapshot kept for the run is removed by withHermesSnapshots; a failed copy is never kept.
      if (!held || !copied) rmSync(tmp, { recursive: true, force: true });
    }

    const expectedEmpty =
      sessions === 0 &&
      skippedLines === 0 &&
      !partialError &&
      filteredSyntheticRows > 0 &&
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
            ? 'all user turns in store were filtered synthetic notices'
            : 'no sessions with user/assistant text messages in store'
          : undefined,
    };
  },
};
