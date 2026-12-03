/**
 * Canonical dual-store projection and verified gbrain round-trip codec.
 *
 * Guarantees that Track A (SQLite raw.db) and Track B (gbrain conversation pages)
 * ingest the exact same canonical event stream with zero extra hints leaked to either side:
 *   - Turn text is single-paragraph normalized (no leading/trailing whitespace, no double
 *     blank lines, no triple-backtick code fences, no inline [ev:...] tags).
 *   - Event IDs ("${session_id}#${seq}") are mapped strictly out-of-band by (session_id, seq).
 *   - gbrain frontmatter quotes date as `date: "YYYY-MM-DD"` (preventing js-yaml Date coercion)
 *     and sets `conversation_segment_gap_minutes: 10080` on async channels so gbrain's
 *     conversation-windows.ts never silently drops eligible turns.
 *   - Round-trip verification tests BOTH local engine.getPage -> parseConversation AND
 *     GbrainAgentSystem's remote: true get_page quote-fence unwrapping.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripTrailingGbrainNotice, stripTranscriptQuoteBanner } from './evidence-meter.ts';
import {
  BLM_ASYNC_CHANNELS,
  BLM_ASYNC_SEGMENT_GAP_MINUTES,
  BLM_SYNC_MAX_TURN_GAP_MINUTES,
  blmEventId,
  type BlmCanonicalSession,
  type BlmCanonicalTurn,
} from './types.ts';

const INLINE_EV_TAG_RE = /\[ev:[^\]]+\]/i;

/** Checks Plan v5 single-paragraph text admissibility contract on a turn. */
export function checkTurnTextAdmissibility(text: string): string[] {
  const problems: string[] = [];
  if (!text || text.trim() !== text) problems.push('leading or trailing whitespace');
  if (text.includes('\n\n') || text.includes('\r')) problems.push('multi-paragraph or CR line break');
  if (text.includes('```')) problems.push('triple-backtick fence');
  if (INLINE_EV_TAG_RE.test(text)) problems.push('inline [ev:...] tag forbidden');
  return problems;
}

/** Normalizes arbitrary text into a single-paragraph admissible canonical turn string. */
export function normalizeTurnText(text: string): string {
  return text
    .replace(INLINE_EV_TAG_RE, '')
    .replace(/```/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Formats an ISO-8601 UTC timestamp in gbrain's native imessage-slack anchor format (minute precision). */
export function formatGbrainAnchorUtc(isoTs: string): string {
  const d = new Date(isoTs);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid ISO timestamp: ${isoTs}`);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const h24 = d.getUTCHours();
  const h12 = h24 % 12 || 12;
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${mo}-${da} ${h12}:${mi} ${h24 >= 12 ? 'PM' : 'AM'}`;
}

/** Canonical slug for a BLM session inside gbrain. */
export function blmSessionSlug(sessionId: string): string {
  return `chat/${sessionId}`;
}

/** Computes the maximum adjacent turn gap in minutes within a session. */
export function maxInterTurnGapMinutes(turns: readonly BlmCanonicalTurn[]): number {
  let maxGap = 0;
  for (let i = 1; i < turns.length; i++) {
    const prev = Date.parse(turns[i - 1]!.ts);
    const cur = Date.parse(turns[i]!.ts);
    if (Number.isFinite(prev) && Number.isFinite(cur)) {
      maxGap = Math.max(maxGap, (cur - prev) / 60_000);
    }
  }
  return maxGap;
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Projects a canonical BLM session into a gbrain conversation Markdown page.
 * Quotes date as `date: "YYYY-MM-DD"` and sets `conversation_segment_gap_minutes: 10080`
 * on async channels or whenever inter-turn gaps exceed BLM_SYNC_MAX_TURN_GAP_MINUTES.
 */
export function renderBlmGbrainPage(session: BlmCanonicalSession): string {
  for (const t of session.turns) {
    const problems = checkTurnTextAdmissibility(t.text);
    if (problems.length) {
      throw new Error(`session ${session.session_id} turn ${t.seq} violates text admissibility: ${problems.join(', ')}`);
    }
  }
  const needsAsyncGap = session.is_async
    || BLM_ASYNC_CHANNELS.has(session.channel)
    || maxInterTurnGapMinutes(session.turns) > BLM_SYNC_MAX_TURN_GAP_MINUTES;
  const fmLines = [
    '---',
    'type: conversation',
    `title: ${yamlQuote(session.title)}`,
    `date: ${yamlQuote(session.date)}`,
    `session_id: ${yamlQuote(session.session_id)}`,
    `channel: ${yamlQuote(session.channel)}`,
    `participants: [${session.participants.map(yamlQuote).join(', ')}]`,
    ...(needsAsyncGap ? [`conversation_segment_gap_minutes: ${BLM_ASYNC_SEGMENT_GAP_MINUTES}`] : []),
    '---',
  ];
  const bodyLines = session.turns.map(t => {
    const cleanSpeaker = t.speaker.replace(/[*():\n]/g, ' ').replace(/\s+/g, ' ').trim() || 'Participant';
    return `**${cleanSpeaker}** (${formatGbrainAnchorUtc(t.ts)}): ${t.text}`;
  });
  return `${fmLines.join('\n')}\n\n${bodyLines.join('\n\n')}\n`;
}

/**
 * Unwraps a remote: true gbrain get_page MCP JSON payload, stripping the
 * transcript-quote.ts marker banner and dynamic outer backtick fence from
 * compiled_truth, timeline, and content fields.
 */
export { stripTrailingGbrainNotice };

export function unwrapRemoteGetPage(rawToolText: string): {
  slug: string;
  title: string;
  quoted: string | null;
  compiled_truth: string;
  timeline: string;
  content: string | null;
} {
  const parsed = JSON.parse(stripTrailingGbrainNotice(rawToolText)) as Record<string, unknown>;
  const compiled = typeof parsed.compiled_truth === 'string'
    ? stripTranscriptQuoteBanner(parsed.compiled_truth)
    : '';
  const timeline = typeof parsed.timeline === 'string'
    ? stripTranscriptQuoteBanner(parsed.timeline)
    : '';
  const content = typeof parsed.content === 'string'
    ? stripTranscriptQuoteBanner(parsed.content)
    : null;
  return {
    slug: String(parsed.slug ?? ''),
    title: String(parsed.title ?? ''),
    quoted: typeof parsed.quoted === 'string' ? parsed.quoted : null,
    compiled_truth: compiled,
    timeline,
    content,
  };
}

/**
 * Compact canonical full-context archive rendering shared by baseline-full-context and
 * generator token-cliff audits (keeps rendered 300-session prompt well below the 272K cliff).
 */
export function renderFullContextArchive(sessions: readonly BlmCanonicalSession[]): string {
  return sessions
    .map(s => {
      const header = `## ${s.session_id} (${s.date} ${s.channel})`;
      const body = s.turns
        .map(t => {
          const hhmm = t.ts.slice(11, 16);
          return `${hhmm} ${t.speaker}: ${t.text}`;
        })
        .join('\n');
      return `${header}\n${body}`;
    })
    .join('\n\n');
}

/** Projects canonical BLM sessions into an immutable Track A SQLite raw.db with FTS5. */
export function buildRawSqliteDb(
  dbPath: string,
  sessions: readonly BlmCanonicalSession[],
): { dbPath: string; sessionCount: number; turnCount: number; streamSha256: string } {
  mkdirSync(dirname(dbPath), { recursive: true });
  if (existsSync(dbPath)) rmSync(dbPath, { force: true });
  const db = new Database(dbPath);
  const hash = createHash('sha256');
  let turnCount = 0;
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        title TEXT NOT NULL,
        date TEXT NOT NULL,
        participants_json TEXT NOT NULL,
        is_async INTEGER NOT NULL,
        turn_count INTEGER NOT NULL,
        first_ts TEXT NOT NULL,
        last_ts TEXT NOT NULL
      );
      CREATE TABLE turns (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        ts TEXT NOT NULL,
        text TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(session_id)
      );
      CREATE INDEX idx_turns_session_seq ON turns(session_id, seq);
      CREATE INDEX idx_sessions_date ON sessions(date);
      CREATE INDEX idx_sessions_channel ON sessions(channel);
      CREATE VIRTUAL TABLE turns_fts USING fts5(
        text,
        speaker,
        session_id UNINDEXED,
        seq UNINDEXED,
        date UNINDEXED,
        channel UNINDEXED,
        tokenize = 'porter unicode61'
      );
    `);

    const insertSession = db.prepare(
      'INSERT INTO sessions (session_id, channel, title, date, participants_json, is_async, turn_count, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertTurn = db.prepare(
      'INSERT INTO turns (event_id, session_id, seq, speaker, ts, text) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertFts = db.prepare(
      'INSERT INTO turns_fts (text, speaker, session_id, seq, date, channel) VALUES (?, ?, ?, ?, ?, ?)',
    );

    const tx = db.transaction((list: readonly BlmCanonicalSession[]) => {
      for (const s of list) {
        const firstTs = s.turns[0]?.ts ?? `${s.date}T00:00:00Z`;
        const lastTs = s.turns[s.turns.length - 1]?.ts ?? firstTs;
        insertSession.run(
          s.session_id,
          s.channel,
          s.title,
          s.date,
          JSON.stringify(s.participants),
          s.is_async ? 1 : 0,
          s.turns.length,
          firstTs,
          lastTs,
        );
        for (const t of s.turns) {
          const problems = checkTurnTextAdmissibility(t.text);
          if (problems.length) {
            throw new Error(`session ${s.session_id} turn ${t.seq} violates text admissibility: ${problems.join(', ')}`);
          }
          const evId = blmEventId(s.session_id, t.seq);
          insertTurn.run(evId, s.session_id, t.seq, t.speaker, t.ts, t.text);
          insertFts.run(t.text, t.speaker, s.session_id, t.seq, s.date, s.channel);
          hash.update(`${s.session_id}|\u0000|${t.seq}|\u0000|${t.speaker}|\u0000|${t.ts}|\u0000|${t.text}\n`);
          turnCount++;
        }
      }
    });
    tx(sessions);
  } finally {
    db.close();
  }
  return { dbPath, sessionCount: sessions.length, turnCount, streamSha256: hash.digest('hex') };
}

/** Computes the canonical event-stream SHA-256 over a list of sessions (identical across Track A and Track B). */
export function canonicalStreamSha256(sessions: readonly BlmCanonicalSession[]): string {
  const hash = createHash('sha256');
  for (const s of sessions) {
    for (const t of s.turns) {
      hash.update(`${s.session_id}|\u0000|${t.seq}|\u0000|${t.speaker}|\u0000|${t.ts}|\u0000|${t.text}\n`);
    }
  }
  return hash.digest('hex');
}

export interface RoundTripSessionResult {
  session_id: string;
  slug: string;
  expected_turns: number;
  local_parsed_turns: number;
  remote_parsed_turns: number;
  remote_quoted: string | null;
  eligible_segment_turns: number;
  dropped_turns: number;
  date_string_preserved: boolean;
  ok: boolean;
  errors: string[];
}

export interface RoundTripVerification {
  ok: boolean;
  sessions_checked: number;
  total_turns: number;
  eligible_turns: number;
  dropped_turns: number;
  dropped_turn_share: number;
  per_session: RoundTripSessionResult[];
}

function minuteIso(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toISOString().slice(0, 16) + ':00.000Z';
}

/**
 * Verifies lossless gbrain round-trip fidelity on BOTH:
 *   1. Local engine.getPage(slug) -> parseConversation -> splitIntoSegments
 *   2. Remote dispatchToolCall(engine, 'get_page', ..., { remote: true }) -> unwrapRemoteGetPage -> parseConversation
 */
export async function verifyGbrainRoundTrip(input: {
  engine: any;
  parseConversation: (text: string, opts?: Record<string, unknown>) => { messages: Array<{ speaker: string; timestamp: string; text: string }> };
  splitIntoSegments: (messages: Array<{ speaker: string; timestamp: string; text: string }>, opts?: Record<string, unknown>) => Array<{ messages: Array<{ speaker: string; timestamp: string; text: string }> }>;
  dispatchToolCall: (engine: any, name: string, params: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
  dispatchOpts: Record<string, unknown>;
  sessions: readonly BlmCanonicalSession[];
}): Promise<RoundTripVerification> {
  const per_session: RoundTripSessionResult[] = [];
  let totalTurns = 0;
  let eligibleTurns = 0;
  let droppedTurns = 0;

  for (const s of input.sessions) {
    const slug = blmSessionSlug(s.session_id);
    const errors: string[] = [];
    const page = await input.engine.getPage(slug);
    if (!page) {
      per_session.push({
        session_id: s.session_id,
        slug,
        expected_turns: s.turns.length,
        local_parsed_turns: 0,
        remote_parsed_turns: 0,
        remote_quoted: null,
        eligible_segment_turns: 0,
        dropped_turns: s.turns.length,
        date_string_preserved: false,
        ok: false,
        errors: ['page missing from engine.getPage'],
      });
      totalTurns += s.turns.length;
      droppedTurns += s.turns.length;
      continue;
    }

    const fmDate = page.frontmatter?.date;
    const dateStringPreserved = typeof fmDate === 'string' && fmDate === s.date;
    if (!dateStringPreserved) {
      errors.push(`frontmatter date coerced or mismatched: expected string ${JSON.stringify(s.date)}, got ${typeof fmDate} ${JSON.stringify(fmDate)}`);
    }

    const localParsed = input.parseConversation(String(page.compiled_truth ?? ''), { fallbackDate: s.date });
    if (localParsed.messages.length !== s.turns.length) {
      errors.push(`local parseConversation turn count ${localParsed.messages.length} != expected ${s.turns.length}`);
    } else {
      for (let i = 0; i < s.turns.length; i++) {
        const exp = s.turns[i]!;
        const got = localParsed.messages[i]!;
        if (got.speaker !== exp.speaker) errors.push(`local turn ${exp.seq} speaker ${JSON.stringify(got.speaker)} != ${JSON.stringify(exp.speaker)}`);
        if (minuteIso(got.timestamp) !== minuteIso(exp.ts)) errors.push(`local turn ${exp.seq} ts ${got.timestamp} != ${exp.ts}`);
        if (got.text !== exp.text) errors.push(`local turn ${exp.seq} text mismatch`);
      }
    }

    // Check segment eligibility using page's own conversation_segment_gap_minutes when present.
    const gapRaw = page.frontmatter?.conversation_segment_gap_minutes;
    const gapMinutes = typeof gapRaw === 'number' && Number.isFinite(gapRaw) ? gapRaw : undefined;
    const segments = input.splitIntoSegments(localParsed.messages, {
      pageTitle: s.title,
      ...(gapMinutes !== undefined ? { gapMinutes } : {}),
    });
    const segTurns = segments.reduce((sum, seg) => sum + seg.messages.length, 0);
    const dropped = Math.max(0, s.turns.length - segTurns);
    if (dropped > 0) {
      errors.push(`splitIntoSegments dropped ${dropped} of ${s.turns.length} turns (gapMinutes=${gapMinutes ?? 'default'})`);
    }

    // Verify remote: true get_page quote-fence projection + unwrap!
    const remoteRes = await input.dispatchToolCall(
      input.engine,
      'get_page',
      { slug, include_content: true },
      input.dispatchOpts,
    );
    let remoteTurns = 0;
    let remoteQuoted: string | null = null;
    if (remoteRes.isError) {
      errors.push(`remote get_page returned error: ${remoteRes.content.map(c => c.text ?? '').join(' ')}`);
    } else {
      const textBlocks = remoteRes.content.filter(c => c.type === 'text').map(c => c.text ?? '');
      const rawText = textBlocks.find(t => t.trim().startsWith('{')) ?? textBlocks.join('\n');
      const unwrapped = unwrapRemoteGetPage(rawText);
      remoteQuoted = unwrapped.quoted;
      if (remoteQuoted !== 'transcript') {
        errors.push(`remote get_page expected quoted='transcript', got ${JSON.stringify(remoteQuoted)}`);
      }
      const remoteParsed = input.parseConversation(unwrapped.compiled_truth, { fallbackDate: s.date });
      remoteTurns = remoteParsed.messages.length;
      if (remoteTurns !== s.turns.length) {
        errors.push(`remote unwrapped parseConversation turn count ${remoteTurns} != expected ${s.turns.length}`);
      } else {
        for (let i = 0; i < s.turns.length; i++) {
          const exp = s.turns[i]!;
          const got = remoteParsed.messages[i]!;
          if (got.speaker !== exp.speaker) errors.push(`remote turn ${exp.seq} speaker mismatch`);
          if (minuteIso(got.timestamp) !== minuteIso(exp.ts)) errors.push(`remote turn ${exp.seq} ts mismatch`);
          if (got.text !== exp.text) errors.push(`remote turn ${exp.seq} text mismatch`);
        }
      }
    }

    totalTurns += s.turns.length;
    eligibleTurns += segTurns;
    droppedTurns += dropped;
    per_session.push({
      session_id: s.session_id,
      slug,
      expected_turns: s.turns.length,
      local_parsed_turns: localParsed.messages.length,
      remote_parsed_turns: remoteTurns,
      remote_quoted: remoteQuoted,
      eligible_segment_turns: segTurns,
      dropped_turns: dropped,
      date_string_preserved: dateStringPreserved,
      ok: errors.length === 0,
      errors,
    });
  }

  return {
    ok: per_session.every(r => r.ok),
    sessions_checked: per_session.length,
    total_turns: totalTurns,
    eligible_turns: eligibleTurns,
    dropped_turns: droppedTurns,
    dropped_turn_share: totalTurns > 0 ? droppedTurns / totalTurns : 0,
    per_session,
  };
}
