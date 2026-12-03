/**
 * Shared types and contracts for the bitter-lesson-memory evaluation category.
 *
 * Scientific inquiry source: Arjun Kumar, "The Bitter Lesson for Agent Memory"
 * (Hatchery, 2026-12-02, https://hatchery.build/blog/the-bitter-lesson-for-agent-memory;
 * the referenced repository URL `github.com/hatchery-build/memory` returned HTTP 404 on
 * 2026-12-02 and is cited only as inline code).
 *
 * This category tests a straightforward question in plain terms: does letting a strong
 * model search raw conversation logs directly with simple tools match or beat keeping a
 * pre-built summary and fact index, especially when later questions ask about details
 * the index writer could not have guessed in advance?
 */
import type { ToolSpec } from '../cat40/loop.ts';
import { resolve, sep } from 'node:path';
import type { BlmSubmission, DeliveryEvent } from '../systems/file-agent.ts';

export type { BlmSubmission, DeliveryEvent };

export const BLM_SOURCE_POST_URL = 'https://hatchery.build/blog/the-bitter-lesson-for-agent-memory';
export const BLM_WORLD_T_FINAL = '2026-12-01T00:00:00Z';
export const BLM_DEFAULT_SESSIONS_PER_WORLD = 300;
export const BLM_ASYNC_SEGMENT_GAP_MINUTES = 10_080;
export const BLM_SYNC_MAX_TURN_GAP_MINUTES = 12;
export const BLM_MAX_EVIDENCE_TOKENS = 60_000;
export const BLM_POINTER_MAX_TOKENS = 1_200;
export const BLM_DEFAULT_MAX_TURNS = 40;
export const BLM_BASELINE_MAX_TURNS = 2;

export const BLM_CHANNELS = [
  '#ops-alerts',
  '#product-eng',
  'dm',
  'email',
  'meeting-notes',
  'ticket-thread',
] as const;
export type BlmChannel = (typeof BLM_CHANNELS)[number];

export const BLM_ASYNC_CHANNELS: ReadonlySet<BlmChannel> = new Set(['email', 'ticket-thread']);

export const BLM_STRATA = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8'] as const;
export type BlmStratum = (typeof BLM_STRATA)[number];

export const BLM_STRATUM_COUNTS: Readonly<Record<BlmStratum, number>> = Object.freeze({
  S1: 6,
  S2: 8,
  S3: 4,
  S4: 4,
  S5: 2,
  S6: 4,
  S7: 2,
  S8: 6,
});

export const BLM_QUESTIONS_PER_WORLD = 36;

export const BLM_C5A_STRATA: readonly BlmStratum[] = ['S1', 'S2', 'S3', 'S4', 'S6', 'S8'];

export const BLM_TRACK_A_ARMS = [
  'baseline-none',
  'baseline-full-context',
  'L2-sql',
  'L2-hybrid',
  'L1-no-L2',
  'L1+L2-pointers',
  'L1+L2-full',
] as const;

export const BLM_TRACK_B_ARMS = [
  'gbrain-raw',
  'gbrain-f6',
] as const;

export const BLM_ALL_ARMS = [...BLM_TRACK_A_ARMS, ...BLM_TRACK_B_ARMS] as const;
export type BlmArmId = (typeof BLM_ALL_ARMS)[number];

export type BlmSplit = 'dev' | 'sealed';
export type BlmAnswerKind = 'exact_string' | 'number' | 'date' | 'string_set' | 'abstention' | 'free_text';

export interface BlmCanonicalTurn {
  /** 1-based sequence number within the session. */
  seq: number;
  speaker: string;
  /** ISO-8601 UTC timestamp (minute precision with :00Z for lossless conversation codec round-trip). */
  ts: string;
  /** Single-paragraph admissible turn text with zero inline [ev:...] tags and no triple-backtick fences. */
  text: string;
}

/** Out-of-band positional event identifier derived solely from (session_id, seq). */
export function blmEventId(sessionId: string, seq: number): string {
  return `${sessionId}#${seq}`;
}

export interface BlmCanonicalSession {
  session_id: string;
  channel: BlmChannel;
  title: string;
  /** ISO calendar date YYYY-MM-DD. */
  date: string;
  participants: string[];
  /** True for async channels (email, ticket-thread) whose frontmatter sets conversation_segment_gap_minutes: 10080. */
  is_async: boolean;
  /** 'early' = first 80% of world (<= T_early), 'late' = latest 20% (T_early..T_final, unextracted for S7 stale-view lag). */
  phase: 'early' | 'late';
  turns: BlmCanonicalTurn[];
}

export interface BlmQuestion {
  question_id: string;
  world_id: string;
  stratum: BlmStratum;
  split: BlmSplit;
  prompt: string;
  query_time: string;
  answer_kind: BlmAnswerKind;
  canonical_answer: string | number | string[] | null;
  acceptable_aliases?: string[];
  /** Superseded prior values on S4 changed items; returning any stale value fails deterministically. */
  stale_values?: Array<string | number>;
  /** S4 balance flag: exactly 2 changed and 2 unchanged per world. */
  s4_changed?: boolean;
  /** S2 lexical overlap bucket: 4 zero-overlap and 4 low25 per world. */
  s2_overlap_bucket?: 'zero' | 'low25';
  /** S2 non-entity content tokens verified to yield 0 SQLite FTS5 hits against the target turn on zero-overlap items. */
  s2_query_content_tokens?: string[];
  /** S3 entity word-count diagnostic bucket: 2 one-word and 2 two-word per world. */
  s3_word_count_bucket?: 'one_word' | 'two_word';
  /** S5 matched positive/negative twin id. */
  s5_twin_question_id?: string;
  /** S5 forbidden phrases that must not appear in any session of the world. */
  s5_absent_needles?: string[];
  /** S7 view freshness twin mode. */
  s7_twin_mode?: 'stale' | 'fresh';
  /** Primary entity name (always 2-word outside S3 so unbacked entity resolution is never confounded). */
  primary_entity?: string;
  /** S3 alias list across channels (canonical + 3 aliases). */
  entity_aliases?: string[];
  /** Gold session IDs that carry the deciding facts. */
  gold_sessions: string[];
  /** Gold out-of-band event IDs ("${session_id}#${seq}"). */
  gold_events: string[];
  /** Minimal sufficient session sets: delivering every session in at least one set suffices to answer. */
  sufficient_evidence_sets: string[][];
  /** S2 distractor session count mentioning primary_entity (must be >= 100 in full 300-session worlds). */
  distractor_session_count?: number;
  /** S8 independent 4th-family question author (disjoint from Anthropic, OpenAI, Google, Particle). */
  unanticipated_author_family?: string;
  unit?: string;
  numeric_tolerance?: number;
}

export interface BlmLedgerEntry {
  entity_id: string;
  canonical_name: string;
  aliases: string[];
  predicate: string;
  value: string | number | string[];
  valid_from: string;
  valid_until: string | null;
  status: 'active' | 'superseded';
  session_id: string;
  seq: number;
}

export interface BlmRendererReceipt {
  schema_version: 'blm-renderer-receipt/v1';
  renderer_model: 'xai:grok-4.7';
  world_id: string;
  template_stream_sha256: string;
  rendered_stream_sha256: string;
  rendered_at: string;
  sessions_rendered: number;
  turns_rendered: number;
}

export interface BlmWorld {
  schema_version: 'blm-world/v5';
  world_id: string;
  split: BlmSplit;
  seed: number;
  t_early: string;
  t_final: string;
  renderer_model: string;
  renderer_receipt?: BlmRendererReceipt;
  template_family: string;
  sessions: BlmCanonicalSession[];
  questions: BlmQuestion[];
  ledger: BlmLedgerEntry[];
  total_tokens_est: number;
  world_sha256: string;
}

export const BLM_SUBMIT_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Submit your final structured answer. Call this once when you have gathered enough evidence or confirmed the archive does not contain the answer.',
  input_schema: {
    type: 'object',
    properties: {
      canonical_value: {
        type: 'string',
        description: 'The exact canonical value as a string (for numbers, write the number; for sets/lists, write a comma-separated list or JSON array string; omit or pass empty string when abstained is true).',
      },
      abstained: {
        type: 'boolean',
        description: 'True only when the archive genuinely does not contain the requested information. When true, omit canonical_value or pass empty string.',
      },
      answer_prose: {
        type: 'string',
        description: 'Brief plain-English explanation of the answer citing the supporting evidence.',
      },
      cited_sessions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Session IDs (or page slugs) that support the answer.',
      },
      cited_events: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional event references ("<session_id>#<seq>") when available.',
      },
    },
    required: ['abstained', 'answer_prose', 'cited_sessions'],
  },
};

/** Parses and normalizes a raw submit_answer tool argument object into a BlmSubmission. */
export function parseBlmSubmission(raw: Record<string, unknown> | null | undefined): BlmSubmission | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const hasStructured = 'canonical_value' in raw || 'abstained' in raw || 'answer_prose' in raw || 'cited_sessions' in raw;
  if (!hasStructured) return undefined;
  const cv = raw.canonical_value;
  let canonical_value: BlmSubmission['canonical_value'] = null;
  if (typeof cv === 'string') {
    const trimmed = cv.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        canonical_value = Array.isArray(parsed) ? parsed.map(x => String(x)) : cv;
      } catch {
        canonical_value = cv;
      }
    } else {
      canonical_value = cv;
    }
  } else if (typeof cv === 'number') {
    canonical_value = cv;
  } else if (Array.isArray(cv)) {
    canonical_value = cv.map(x => String(x));
  } else if (cv === null || cv === undefined) {
    canonical_value = null;
  } else {
    canonical_value = String(cv);
  }
  const abstained = raw.abstained === true;
  if (abstained && typeof canonical_value === 'string' && (canonical_value.trim() === '' || canonical_value.trim().toLowerCase() === 'null')) {
    canonical_value = null;
  }
  const answer_prose = typeof raw.answer_prose === 'string'
    ? raw.answer_prose
    : typeof raw.answer === 'string'
      ? raw.answer
      : '';
  const cited_sessions = Array.isArray(raw.cited_sessions)
    ? raw.cited_sessions.map(x => String(x).trim()).filter(Boolean)
    : [];
  const cited_events = Array.isArray(raw.cited_events)
    ? raw.cited_events.map(x => String(x).trim()).filter(Boolean)
    : undefined;
  return {
    canonical_value,
    abstained,
    answer_prose,
    cited_sessions,
    ...(cited_events !== undefined ? { cited_events } : {}),
  };
}

/** Single-component safe world_id pattern (prevents path traversal before any filesystem write/delete). */
export const BLM_WORLD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertSafeWorldId(worldId: string): string {
  if (typeof worldId !== 'string' || !BLM_WORLD_ID_RE.test(worldId) || worldId.includes('..')) {
    throw new Error(`invalid world_id ${JSON.stringify(worldId)}: must be a single safe path component matching ${BLM_WORLD_ID_RE}`);
  }
  return worldId;
}

export function assertPathContained(parentDir: string, childPath: string): string {
  const parentAbs = resolve(parentDir);
  const childAbs = resolve(childPath);
  if (childAbs === parentAbs || !childAbs.startsWith(parentAbs + sep)) {
    throw new Error(`refused filesystem path outside parent directory: ${childAbs} is not contained in ${parentAbs}`);
  }
  return childAbs;
}
