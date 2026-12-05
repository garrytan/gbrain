/**
 * Frozen two-pass deterministic L1 derived-index builder for bitter-lesson-memory (Plan v5 Section 4.3).
 *
 * Question-blind by construction: accepts ONLY raw canonical sessions (never questions or gold labels).
 * Exact per-table token budget split:
 *   - 5% of 240,000 raw tokens = 12,000 tokens:
 *       session_cards <= 7,500 tokens (62.5%, <= 25 tokens/session x 300)
 *       entities      <= 1,500 tokens (12.5%)
 *       claims        <= 3,000 tokens (25.0%)
 *   - 2% = 4,800 tokens, 10% = 24,000 tokens (or scaled linearly to rawTokens when rawTokens != 240K).
 *
 * Pass 1: Non-overlapping 3-session windows with read-only access to the running entities table
 *         (entity_id, canonical_name, aliases) via a frozen temperature-0 JSON extractor.
 * Pass 2: Deterministic cross-window alias union-find merge, chronological claim ordering by
 *         (valid_from, session_id, seq), supersession marking (status = 'superseded',
 *         valid_until = next.valid_from), deterministic recency+salience eviction to fit exact
 *         table token caps, and l1-build-receipt.json emission.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fitAnthropicRequest, withThinkingRoom } from '../anthropic-request.ts';
import { BudgetExceededError } from '../budget-ledger.ts';
import { proxiedFetch } from '../systems/file-agent.ts';
import { containedProxiedFetch } from '../systems/gbrain-agent.ts';
import { estimateBlmTokens } from './evidence-meter.ts';
import type { BlmCanonicalSession, BlmQuestion } from './types.ts';

export type L1BudgetPct = 2 | 5 | 10;

export interface L1TableBudgets {
  budget_pct: L1BudgetPct;
  raw_tokens: number;
  total_cap_tokens: number;
  session_cards_cap_tokens: number;
  entities_cap_tokens: number;
  claims_cap_tokens: number;
}

/** Computes exact per-table L1 token budgets (62.5% session_cards, 12.5% entities, 25% claims). */
export function computeL1Budgets(rawTokens: number, budgetPct: L1BudgetPct = 5): L1TableBudgets {
  const total = Math.max(120, Math.round((rawTokens * budgetPct) / 100));
  const cards = Math.floor(total * 0.625);
  const entities = Math.floor(total * 0.125);
  const claims = Math.max(30, total - cards - entities);
  return {
    budget_pct: budgetPct,
    raw_tokens: rawTokens,
    total_cap_tokens: total,
    session_cards_cap_tokens: cards,
    entities_cap_tokens: entities,
    claims_cap_tokens: claims,
  };
}

export interface L1RunningEntity {
  entity_id: string;
  canonical_name: string;
  aliases: string[];
}

export interface L1SessionCardDraft {
  session_id: string;
  date: string;
  channel: string;
  summary: string;
  salience: number;
}

export interface L1EntityDraft {
  entity_id?: string;
  canonical_name: string;
  aliases: string[];
  kind?: string;
  salience: number;
  last_seen: string;
}

export interface L1ClaimDraft {
  entity_ref: string;
  predicate: string;
  value: string;
  valid_from: string;
  session_id: string;
  seq: number;
  salience: number;
}

export interface L1WindowOutput {
  session_cards: L1SessionCardDraft[];
  entities: L1EntityDraft[];
  claims: L1ClaimDraft[];
  /** Sessions the writer model refused to read even alone; each keeps only a title card. */
  declined_session_ids?: string[];
}

/** The writer model declined a window (Anthropic `stop_reason: refusal`); deterministic, so it is never retried as is. */
export class L1WindowRefusal extends Error {
  constructor(readonly window_index: number) {
    super(`L1 extractor window ${window_index} was refused by the writer model (stop_reason refusal)`);
    this.name = 'L1WindowRefusal';
  }
}

export type L1WindowExtractor = (input: {
  window_index: number;
  sessions: readonly BlmCanonicalSession[];
  running_entities: readonly L1RunningEntity[];
}) => Promise<L1WindowOutput> | L1WindowOutput;

export interface L1FinalSessionCard {
  session_id: string;
  date: string;
  channel: string;
  summary: string;
  salience: number;
  tokens: number;
}

export interface L1FinalEntity {
  entity_id: string;
  canonical_name: string;
  aliases: string[];
  kind: string;
  salience: number;
  last_seen: string;
  tokens: number;
}

export interface L1FinalClaim {
  claim_id: string;
  entity_id: string;
  entity_name: string;
  predicate: string;
  value: string;
  valid_from: string;
  valid_until: string | null;
  status: 'active' | 'superseded';
  session_id: string;
  seq: number;
  salience: number;
  tokens: number;
}

export interface L1BuildReceipt {
  schema_version: 'blm-l1-receipt/v5';
  writer_model: string;
  budget_pct: L1BudgetPct;
  budgets: L1TableBudgets;
  realized: {
    session_cards_tokens: number;
    entities_tokens: number;
    claims_tokens: number;
    total_tokens: number;
    realized_rate_pct: number;
    db_bytes: number;
    windows_processed: number;
    sessions_ingested: number;
    session_cards_kept: number;
    entities_kept: number;
    claims_kept: number;
    claims_superseded: number;
  };
  /** Sessions the writer refused even alone (L1WindowRefusal); each has only a title card. */
  declined_sessions?: string[];
  l1_sha256: string;
  /** Strictly post-hoc diagnostic (never consulted during build). */
  post_hoc_gold_survival?: {
    evaluated_questions: number;
    gold_sessions_in_cards: number;
    gold_answers_in_claims: number;
    gold_answer_survival_rate: number;
  };
}

function slugifyEntity(name: string): string {
  return name.toLowerCase().replace(/^@/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'entity';
}

function normKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function capWords(text: string, maxTokens: number): string {
  if (estimateBlmTokens(text) <= maxTokens) return text;
  const words = text.split(/\s+/);
  const kept: string[] = [];
  for (const w of words) {
    const candidate = kept.length ? `${kept.join(' ')} ${w}` : w;
    if (kept.length > 0 && estimateBlmTokens(candidate) > maxTokens) break;
    kept.push(w);
  }
  return kept.join(' ');
}

/**
 * Deterministic, question-blind scripted L1 extractor for keyless CI & unit tests.
 * Reads ONLY turn text patterns (never questions or gold labels) to extract concise
 * session cards, cross-channel alias links, and structured dated claims.
 */
export const scriptedL1Extractor: L1WindowExtractor = ({ sessions }) => {
  const session_cards: L1SessionCardDraft[] = [];
  const entities: L1EntityDraft[] = [];
  const claims: L1ClaimDraft[] = [];

  for (const s of sessions) {
    // Build compact <= 25-token session summary from channel, date, title, and first clause.
    const lead = s.turns[0]?.text.split('.')[0] ?? s.title;
    const summary = capWords(`${s.date} ${s.channel}: ${lead}`, 22);
    session_cards.push({
      session_id: s.session_id,
      date: s.date,
      channel: s.channel,
      summary,
      salience: 1.0,
    });

    for (const t of s.turns) {
      const txt = t.text;
      // Alias hop 1 (indirect cross-channel co-reference): canonical <-> email + @handle
      const hop1 = /Disputed freight credit memo for\s+([A-Z][A-Za-z0-9 ]+?)\s+arrived from\s+(\S+?);\s+(@[A-Za-z0-9_]+)\s+confirmed/.exec(txt);
      if (hop1) {
        entities.push({
          canonical_name: hop1[1]!.trim(),
          aliases: [hop1[2]!.replace(/[.,;]$/, ''), hop1[3]!.replace(/[.,;]$/, '')],
          kind: 'org',
          salience: 5.0,
          last_seen: t.ts,
        });
      }
      // Alias hop 2 (indirect co-reference): @handle <-> Project X
      const hop2 = /Before logging off,\s+(@[A-Za-z0-9_]+)\s+signed off on the\s+(Project [A-Z][A-Za-z]+)\s+quarterly escalation checklist/.exec(txt);
      if (hop2) {
        entities.push({
          canonical_name: hop2[1]!.trim(),
          aliases: [hop2[2]!.trim()],
          kind: 'org',
          salience: 5.0,
          last_seen: t.ts,
        });
      }
      // S3 claim on codename: "Quarterly contract ledger entry: <Project X> is assigned <attr> <val> for the active term."
      const s3m = /Quarterly contract ledger entry:\s+(Project [A-Z][A-Za-z]+)\s+is assigned\s+([a-z0-9 -]+?)\s+([A-Z][A-Za-z0-9-]+)\s+for the active term\./.exec(txt);
      if (s3m) {
        claims.push({
          entity_ref: s3m[1]!.trim(),
          predicate: s3m[2]!.trim(),
          value: s3m[3]!.trim(),
          valid_from: t.ts,
          session_id: s.session_id,
          seq: t.seq,
          salience: 5.0,
        });
      }
      // S4 bank early + late cue-free supersession
      const bankEarly = /settlement bank for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+is\s+([A-Z][A-Za-z ]+?)\s+for all wire/.exec(txt);
      if (bankEarly) {
        entities.push({ canonical_name: bankEarly[1]!.trim(), aliases: [], kind: 'org', salience: 4.5, last_seen: t.ts });
        claims.push({ entity_ref: bankEarly[1]!.trim(), predicate: 'settlement bank', value: bankEarly[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.5 });
      }
      const bankLate = /From this billing cycle onward,\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+outgoing ACH disbursements clear exclusively via\s+([A-Z][A-Za-z ]+?),\s+retiring/.exec(txt);
      if (bankLate) {
        entities.push({ canonical_name: bankLate[1]!.trim(), aliases: [], kind: 'org', salience: 5.0, last_seen: t.ts });
        claims.push({ entity_ref: bankLate[1]!.trim(), predicate: 'settlement bank', value: bankLate[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 5.0 });
      }
      // S4 datacenter early + late cue-free supersession
      const dcEarly = /backup datacenter city for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+as\s+([A-Z][A-Za-z ]+?)\s+in the failover/.exec(txt);
      if (dcEarly) {
        entities.push({ canonical_name: dcEarly[1]!.trim(), aliases: [], kind: 'org', salience: 4.5, last_seen: t.ts });
        claims.push({ entity_ref: dcEarly[1]!.trim(), predicate: 'backup datacenter city', value: dcEarly[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.5 });
      }
      const dcLate = /From this week onward,\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+cold-standby replication racks reside exclusively inside the\s+([A-Z][A-Za-z ]+?)\s+colocation vault/.exec(txt);
      if (dcLate) {
        entities.push({ canonical_name: dcLate[1]!.trim(), aliases: [], kind: 'org', salience: 5.0, last_seen: t.ts });
        claims.push({ entity_ref: dcLate[1]!.trim(), predicate: 'backup datacenter city', value: dcLate[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 5.0 });
      }
      // S4 unchanged freight cap + escalation lead
      const capM = /quarterly freight cap for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+at\s+(\d+)\s+pallets/.exec(txt);
      if (capM) {
        entities.push({ canonical_name: capM[1]!.trim(), aliases: [], kind: 'org', salience: 4.0, last_seen: t.ts });
        claims.push({ entity_ref: capM[1]!.trim(), predicate: 'quarterly freight cap', value: capM[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.0 });
      }
      const escM = /lists\s+([A-Z][A-Za-z-]+ [A-Z][A-Za-z-]+)\s+as the escalation lead for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+incidents/.exec(txt);
      if (escM) {
        entities.push({ canonical_name: escM[2]!.trim(), aliases: [], kind: 'org', salience: 4.0, last_seen: t.ts });
        claims.push({ entity_ref: escM[2]!.trim(), predicate: 'escalation lead', value: escM[1]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.0 });
      }
      // Sealed-split S4 clearinghouse, failover metro, container quota, and incident commander
      const clrEarly = /Comptroller filings name\s+([A-Z][A-Za-z ]+?)\s+as the treasury clearinghouse for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+vendor/.exec(txt);
      if (clrEarly) {
        entities.push({ canonical_name: clrEarly[2]!.trim(), aliases: [], kind: 'org', salience: 4.5, last_seen: t.ts });
        claims.push({ entity_ref: clrEarly[2]!.trim(), predicate: 'treasury clearinghouse', value: clrEarly[1]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.5 });
      }
      const clrLate = /From Monday onward,\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+vendor disbursement batches clear exclusively via\s+([A-Z][A-Za-z ]+?),\s+closing/.exec(txt);
      if (clrLate) {
        entities.push({ canonical_name: clrLate[1]!.trim(), aliases: [], kind: 'org', salience: 5.0, last_seen: t.ts });
        claims.push({ entity_ref: clrLate[1]!.trim(), predicate: 'treasury clearinghouse', value: clrLate[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 5.0 });
      }
      const metroEarly = /Site reliability assigned\s+([A-Z][A-Za-z ]+?)\s+as the secondary failover metro for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+storage/.exec(txt);
      if (metroEarly) {
        entities.push({ canonical_name: metroEarly[2]!.trim(), aliases: [], kind: 'org', salience: 4.5, last_seen: t.ts });
        claims.push({ entity_ref: metroEarly[2]!.trim(), predicate: 'secondary failover metro', value: metroEarly[1]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.5 });
      }
      const metroLate = /From this week onward,\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+standby storage mirrors reside exclusively inside the\s+([A-Z][A-Za-z ]+?)\s+colocation hub/.exec(txt);
      if (metroLate) {
        entities.push({ canonical_name: metroLate[1]!.trim(), aliases: [], kind: 'org', salience: 5.0, last_seen: t.ts });
        claims.push({ entity_ref: metroLate[1]!.trim(), predicate: 'secondary failover metro', value: metroLate[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 5.0 });
      }
      const quotaM = /monthly container quota for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+at\s+(\d+)\s+containers/.exec(txt);
      if (quotaM) {
        entities.push({ canonical_name: quotaM[1]!.trim(), aliases: [], kind: 'org', salience: 4.0, last_seen: t.ts });
        claims.push({ entity_ref: quotaM[1]!.trim(), predicate: 'monthly container quota', value: quotaM[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.0 });
      }
      const cmdM = /designates\s+([A-Z][A-Za-z-]+ [A-Z][A-Za-z-]+)\s+as the incident commander for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+escalations/.exec(txt);
      if (cmdM) {
        entities.push({ canonical_name: cmdM[2]!.trim(), aliases: [], kind: 'org', salience: 4.0, last_seen: t.ts });
        claims.push({ entity_ref: cmdM[2]!.trim(), predicate: 'incident commander', value: cmdM[1]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.0 });
      }
    }
  }

  return { session_cards, entities, claims };
};

const L1_EXTRACT_SYSTEM_PROMPT = [
  'You are a question-blind L1 memory indexer building a compact, high-signal structured index over multi-channel workplace conversations.',
  'For each 3-session window, call record_l1_window once with:',
  '1) session_cards: exactly one terse <=18-word summary per session.',
  '2) entities: ONLY organizations, projects, accounts, or teams that carry a durable fact, policy, alias, or codename in this window (include @handles, emails, and Project codenames in aliases; reuse existing entity_id from the running table when matching). Skip incidental background chatter entities.',
  '3) claims: at most 6 highest-salience durable factual claims per window (entity_ref, predicate, value, valid_from ISO timestamp, session_id, seq, salience 1..5). Focus ONLY on non-routine durable facts: policy/bank/tier/SLA/port/terminal/budget/cap/owner/threshold/code/date decisions, changes/supersessions, and alias mappings. Omit routine shift/dock/maintenance logs.',
  'Be extremely concise and faithful to exact values in the transcript; never invent facts.',
].join('\n');

const L1_EXTRACT_TOOL = {
  name: 'record_l1_window',
  description: 'Record extracted session cards, entities/aliases, and dated factual claims for this 3-session window.',
  input_schema: {
    type: 'object',
    properties: {
      session_cards: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            session_id: { type: 'string' },
            summary: { type: 'string' },
            salience: { type: 'number' },
          },
          required: ['session_id', 'summary'],
        },
      },
      entities: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            entity_id: { type: 'string' },
            canonical_name: { type: 'string' },
            aliases: { type: 'array', items: { type: 'string' } },
            kind: { type: 'string' },
            salience: { type: 'number' },
            last_seen: { type: 'string' },
          },
          required: ['canonical_name'],
        },
      },
      claims: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            entity_ref: { type: 'string' },
            predicate: { type: 'string' },
            value: { type: 'string' },
            valid_from: { type: 'string' },
            session_id: { type: 'string' },
            seq: { type: 'integer' },
            salience: { type: 'number' },
          },
          required: ['entity_ref', 'predicate', 'value', 'session_id', 'seq'],
        },
      },
    },
    required: ['session_cards', 'entities', 'claims'],
  },
};

function buildL1WindowPrompt(window_index: number, sessions: readonly BlmCanonicalSession[],
  running_entities: readonly L1RunningEntity[], maxRunning: number): string {
  const compactEntities = running_entities.slice(-maxRunning).map(e => ({
    id: e.entity_id,
    name: e.canonical_name,
    aliases: e.aliases.slice(0, 8),
  }));
  const transcriptBlock = sessions.map(s => [
    `### Session ${s.session_id} | date=${s.date} | channel=${s.channel} | title=${s.title}`,
    ...s.turns.map(t => `[${t.seq}] ${t.speaker} (${t.ts}): ${t.text}`),
  ].join('\n')).join('\n\n');
  return [
    `Window ${window_index} (${sessions.length} sessions).`,
    compactEntities.length
      ? `Running entities table (read-only; reuse matching id):\n${JSON.stringify(compactEntities)}`
      : 'Running entities table: []',
    '',
    'Transcripts:',
    transcriptBlock,
  ].join('\n');
}

function normalizeL1WindowOutput(parsed: Record<string, unknown>, sessions: readonly BlmCanonicalSession[]): L1WindowOutput {
  const sessionMap = new Map(sessions.map(s => [s.session_id, s]));
  const rawCards = Array.isArray(parsed.session_cards) ? parsed.session_cards : [];
  const rawEntities = Array.isArray(parsed.entities) ? parsed.entities : [];
  const rawClaims = Array.isArray(parsed.claims) ? parsed.claims : [];

  const cardsBySession = new Map<string, L1SessionCardDraft>();
  for (const c of rawCards as Array<Record<string, unknown>>) {
    const sid = String(c.session_id ?? '').trim();
    const sess = sessionMap.get(sid);
    if (!sess) continue;
    const summary = capWords(String(c.summary ?? '').trim() || sess.title, 25);
    const sal = Number(c.salience ?? 1);
    cardsBySession.set(sid, {
      session_id: sid,
      date: sess.date,
      channel: sess.channel,
      summary,
      salience: Number.isFinite(sal) ? Math.max(0.1, Math.min(10, sal)) : 1.0,
    });
  }
  for (const s of sessions) {
    if (!cardsBySession.has(s.session_id)) {
      cardsBySession.set(s.session_id, {
        session_id: s.session_id,
        date: s.date,
        channel: s.channel,
        summary: capWords(`${s.date} ${s.channel}: ${s.title}`, 22),
        salience: 1.0,
      });
    }
  }

  const defaultLastSeen = sessions[sessions.length - 1]?.turns.at(-1)?.ts ?? `${sessions[sessions.length - 1]?.date ?? '2026-01-01'}T00:00:00Z`;
  const entities: L1EntityDraft[] = [];
  for (const e of rawEntities as Array<Record<string, unknown>>) {
    const name = String(e.canonical_name ?? '').trim();
    if (!name) continue;
    const aliases = Array.isArray(e.aliases) ? e.aliases.map(a => String(a).trim()).filter(Boolean) : [];
    const sal = Number(e.salience ?? 2.5);
    entities.push({
      ...(typeof e.entity_id === 'string' && e.entity_id.trim() ? { entity_id: e.entity_id.trim() } : {}),
      canonical_name: name,
      aliases,
      kind: typeof e.kind === 'string' && e.kind.trim() ? e.kind.trim() : 'org',
      salience: Number.isFinite(sal) ? Math.max(0.1, Math.min(10, sal)) : 2.5,
      last_seen: typeof e.last_seen === 'string' && e.last_seen.trim() ? e.last_seen.trim() : defaultLastSeen,
    });
  }

  const claims: L1ClaimDraft[] = [];
  for (const cl of rawClaims as Array<Record<string, unknown>>) {
    const entityRef = String(cl.entity_ref ?? '').trim();
    const predicate = String(cl.predicate ?? '').trim();
    const value = String(cl.value ?? '').trim();
    const sid = String(cl.session_id ?? '').trim();
    const sess = sessionMap.get(sid);
    if (!entityRef || !predicate || !value || !sess) continue;
    const seqNum = Math.max(1, Math.floor(Number(cl.seq ?? 1)));
    const turn = sess.turns.find(t => t.seq === seqNum) ?? sess.turns[0];
    const validFrom = typeof cl.valid_from === 'string' && /^\d{4}-\d{2}-\d{2}/.test(cl.valid_from.trim())
      ? cl.valid_from.trim()
      : (turn?.ts ?? `${sess.date}T00:00:00Z`);
    const sal = Number(cl.salience ?? 3.0);
    claims.push({
      entity_ref: entityRef,
      predicate,
      value,
      valid_from: validFrom,
      session_id: sid,
      seq: turn?.seq ?? seqNum,
      salience: Number.isFinite(sal) ? Math.max(0.1, Math.min(10, sal)) : 3.0,
    });
  }

  return {
    session_cards: sessions.map(s => cardsBySession.get(s.session_id)!),
    entities,
    claims,
  };
}

export interface AnthropicL1ExtractorOptions {
  model?: string;
  env?: Record<string, string | undefined>;
  providerProxy?: string | null;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  maxRunningEntities?: number;
  onWindowComplete?: (info: { window_index: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }) => void;
}

/**
 * Live Anthropic Messages API temperature-0 JSON extractor for frozen Pass-1 L1 builds.
 * Routes every request through MeteringProxy (via containedProxiedFetch when providerProxy
 * is set, else proxiedFetch) and stops immediately without retrying on HTTP 402 refusals.
 */
export function createAnthropicL1Extractor(opts: AnthropicL1ExtractorOptions = {}): L1WindowExtractor {
  const model = (opts.model ?? 'claude-opus-5-5').replace(/^anthropic:/, '');
  const srcEnv = opts.env ?? process.env;
  const maxRetries = opts.maxRetries ?? 3;
  const maxRunning = opts.maxRunningEntities ?? 150;
  if (!opts.providerProxy && !opts.fetchImpl) {
    throw new Error('createAnthropicL1Extractor requires providerProxy (MeteringProxy) for live extraction; pass fetchImpl only for keyless unit tests');
  }
  const fetcher = opts.providerProxy
    ? containedProxiedFetch(opts.providerProxy, srcEnv, opts.fetchImpl)
    : opts.fetchImpl!;

  return async ({ window_index, sessions, running_entities }) => {
    const apiKey = srcEnv.ANTHROPIC_API_KEY ?? srcEnv.SHOOTOUT_CELL_TOKEN ?? '';
    if (!apiKey) {
      throw new Error('createAnthropicL1Extractor requires ANTHROPIC_API_KEY (or proxy token) in env');
    }

    const userPrompt = buildL1WindowPrompt(window_index, sessions, running_entities, maxRunning);

    const fitted = fitAnthropicRequest({
      model,
      temperature: 0,
      max_tokens: withThinkingRoom(model, 4096),
      system: [{ type: 'text', text: L1_EXTRACT_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      tools: [L1_EXTRACT_TOOL] as any,
      tool_choice: { type: 'tool', name: 'record_l1_window' },
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
    });
    const body = {
      ...fitted,
      ...(model.includes('-5-') ? { output_config: { effort: 'low' } } : {}),
    };

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetcher('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
      });
      const rawText = await res.text();
      if (res.status === 402 || rawText.includes('mpw_budget_refused')) {
        throw new BudgetExceededError(`budget: L1 extractor window ${window_index} refused (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`L1 extractor window ${window_index} transient HTTP ${res.status}: ${rawText.slice(0, 300)}`);
        if (attempt < maxRetries) {
          await Bun.sleep(Math.min(10_000, 500 * 2 ** attempt));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) {
        throw new Error(`L1 extractor window ${window_index} failed (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
      }

      const data = JSON.parse(rawText) as {
        stop_reason?: string;
        content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }>;
        usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      };
      if ((window_index + 1) % 20 === 0) {
        console.error(`[blm-l1] window ${window_index + 1} done (in=${data.usage?.input_tokens ?? 0}, out=${data.usage?.output_tokens ?? 0}, cache_read=${data.usage?.cache_read_input_tokens ?? 0})`);
      }
      opts.onWindowComplete?.({
        window_index,
        input_tokens: Number(data.usage?.input_tokens ?? 0),
        output_tokens: Number(data.usage?.output_tokens ?? 0),
        cache_read_tokens: Number(data.usage?.cache_read_input_tokens ?? 0),
        cache_write_tokens: Number(data.usage?.cache_creation_input_tokens ?? 0),
      });

      if (data.stop_reason === 'refusal') throw new L1WindowRefusal(window_index);
      const toolBlock = (data.content ?? []).find(c => c.type === 'tool_use' && c.name === 'record_l1_window');
      if (!toolBlock || !toolBlock.input || typeof toolBlock.input !== 'object') {
        lastErr = new Error(`L1 extractor window ${window_index} returned no record_l1_window tool call`);
        if (attempt < maxRetries) continue;
        throw lastErr;
      }
      return normalizeL1WindowOutput(toolBlock.input, sessions);
    }
    throw lastErr ?? new Error(`L1 extractor window ${window_index} exhausted retries`);
  };
}

/**
 * Live OpenAI Responses API extractor for L1-self builds by OpenAI C4 readers. It sends the same system prompt, window
 * prompt and record_l1_window schema as the Anthropic extractor, at low reasoning effort, through the MeteringProxy.
 */
export function createOpenAIL1Extractor(opts: AnthropicL1ExtractorOptions = {}): L1WindowExtractor {
  const model = (opts.model ?? 'gpt-6-luna').replace(/^openai:/, '');
  const srcEnv = opts.env ?? process.env;
  const maxRetries = opts.maxRetries ?? 3;
  const maxRunning = opts.maxRunningEntities ?? 150;
  if (!opts.providerProxy && !opts.fetchImpl) {
    throw new Error('createOpenAIL1Extractor requires providerProxy (MeteringProxy) for live extraction; pass fetchImpl only for keyless unit tests');
  }
  const fetcher = opts.providerProxy
    ? containedProxiedFetch(opts.providerProxy, srcEnv, opts.fetchImpl)
    : opts.fetchImpl!;

  return async ({ window_index, sessions, running_entities }) => {
    const apiKey = srcEnv.OPENAI_API_KEY ?? srcEnv.SHOOTOUT_CELL_TOKEN ?? '';
    if (!apiKey) throw new Error('createOpenAIL1Extractor requires OPENAI_API_KEY (or proxy token) in env');
    const body = {
      model,
      instructions: L1_EXTRACT_SYSTEM_PROMPT,
      input: buildL1WindowPrompt(window_index, sessions, running_entities, maxRunning),
      tools: [{ type: 'function', name: L1_EXTRACT_TOOL.name, description: L1_EXTRACT_TOOL.description, parameters: L1_EXTRACT_TOOL.input_schema, strict: false }],
      tool_choice: { type: 'function', name: L1_EXTRACT_TOOL.name },
      reasoning: { effort: 'low' },
      max_output_tokens: 16_384,
      store: false,
    };

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetcher('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
      const rawText = await res.text();
      if (res.status === 402 || rawText.includes('mpw_budget_refused')) {
        throw new BudgetExceededError(`budget: L1 extractor window ${window_index} refused (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`L1 extractor window ${window_index} transient HTTP ${res.status}: ${rawText.slice(0, 300)}`);
        if (attempt < maxRetries) {
          await Bun.sleep(Math.min(10_000, 500 * 2 ** attempt));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) throw new Error(`L1 extractor window ${window_index} failed (HTTP ${res.status}): ${rawText.slice(0, 400)}`);

      const data = JSON.parse(rawText) as {
        status?: string;
        incomplete_details?: { reason?: string };
        output?: Array<{ type?: string; name?: string; arguments?: string; content?: Array<{ type?: string }> }>;
        usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
      };
      opts.onWindowComplete?.({
        window_index,
        input_tokens: Number(data.usage?.input_tokens ?? 0),
        output_tokens: Number(data.usage?.output_tokens ?? 0),
        cache_read_tokens: Number(data.usage?.input_tokens_details?.cached_tokens ?? 0),
        cache_write_tokens: 0,
      });
      const output = data.output ?? [];
      if (data.status === 'incomplete' && data.incomplete_details?.reason === 'content_filter') throw new L1WindowRefusal(window_index);
      if (output.some(o => o.type === 'message' && (o.content ?? []).some(c => c.type === 'refusal'))) throw new L1WindowRefusal(window_index);
      const call = output.find(o => o.type === 'function_call' && o.name === L1_EXTRACT_TOOL.name);
      let parsed: unknown = null;
      try { parsed = call?.arguments ? JSON.parse(call.arguments) : null; } catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object') {
        lastErr = new Error(`L1 extractor window ${window_index} returned no parseable record_l1_window function call`);
        if (attempt < maxRetries) continue;
        throw lastErr;
      }
      return normalizeL1WindowOutput(parsed as Record<string, unknown>, sessions);
    }
    throw lastErr ?? new Error(`L1 extractor window ${window_index} exhausted retries`);
  };
}

/** Picks the L1 extractor for a writer model by provider: openai:* writes through Responses, everything else through Anthropic. */
export function createL1Extractor(opts: AnthropicL1ExtractorOptions & { model: string }): L1WindowExtractor {
  return opts.model.startsWith('openai:') ? createOpenAIL1Extractor(opts) : createAnthropicL1Extractor(opts);
}

/**
 * One pass-1 window. A window the writer refuses is retried once per session; a session refused even alone keeps the
 * same title card the extractor gives a session it omits, no entities or claims, and is listed in declined_session_ids.
 */
async function extractWindowOrSessions(extractor: L1WindowExtractor, window_index: number,
  sessions: readonly BlmCanonicalSession[], running_entities: readonly L1RunningEntity[]): Promise<L1WindowOutput> {
  try {
    return await extractor({ window_index, sessions, running_entities });
  } catch (e) {
    if (!(e instanceof L1WindowRefusal)) throw e;
  }
  const merged: L1WindowOutput = { session_cards: [], entities: [], claims: [], declined_session_ids: [] };
  for (const s of sessions) {
    let part: L1WindowOutput | null = null;
    if (sessions.length > 1) {
      try {
        part = await extractor({ window_index, sessions: [s], running_entities });
      } catch (e) {
        if (!(e instanceof L1WindowRefusal)) throw e;
      }
    }
    if (part) {
      merged.session_cards.push(...part.session_cards);
      merged.entities.push(...part.entities);
      merged.claims.push(...part.claims);
      continue;
    }
    merged.declined_session_ids!.push(s.session_id);
    merged.session_cards.push({ session_id: s.session_id, date: s.date, channel: s.channel, summary: capWords(`${s.date} ${s.channel}: ${s.title}`, 22), salience: 1.0 });
  }
  return merged;
}

export interface BuildL1Options {
  dbPath: string;
  receiptPath?: string;
  sessions: readonly BlmCanonicalSession[];
  budgetPct?: L1BudgetPct;
  /** Override raw token denominator (for example full world tokens when building early-only S7 snapshot). */
  rawTokensOverride?: number;
  writerModel?: string;
  extractor?: L1WindowExtractor;
  /** When true, fails closed if extractor is omitted or points at scriptedL1Extractor. */
  paidMode?: boolean;
  /** Optional post-hoc ONLY gold diagnostic (computed strictly AFTER l1.db is written). */
  postHocQuestions?: readonly BlmQuestion[];
}

/**
 * Runs the frozen two-pass deterministic L1 build and persists l1.db + l1-build-receipt.json.
 */
export async function buildL1Database(opts: BuildL1Options): Promise<{
  dbPath: string;
  receipt: L1BuildReceipt;
  entities: L1FinalEntity[];
  claims: L1FinalClaim[];
  sessionCards: L1FinalSessionCard[];
}> {
  const budgetPct: L1BudgetPct = opts.budgetPct ?? 5;
  const writerModel = opts.writerModel ?? 'scripted:deterministic-l1';
  if (opts.paidMode) {
    if (!opts.extractor || opts.extractor === scriptedL1Extractor) {
      throw new Error('buildL1Database(paidMode=true) refuses scriptedL1Extractor fallback; pass a live model extractor (e.g. createAnthropicL1Extractor)');
    }
    if (writerModel.startsWith('scripted:') || writerModel.startsWith('fake:')) {
      throw new Error(`buildL1Database(paidMode=true) refuses scripted writerModel ${JSON.stringify(writerModel)}`);
    }
  }
  const extractor = opts.extractor ?? scriptedL1Extractor;

  const rawTokens = opts.rawTokensOverride ?? opts.sessions.reduce(
    (sum, s) => sum + s.turns.reduce((acc, t) => acc + estimateBlmTokens(t.text), 0),
    0,
  );
  const budgets = computeL1Budgets(rawTokens, budgetPct);

  // ── Pass 1: Non-overlapping 3-session windows with read-only running entity view + crash checkpoint ──
  const draftCards: L1SessionCardDraft[] = [];
  const draftEntities: L1EntityDraft[] = [];
  const draftClaims: L1ClaimDraft[] = [];
  const runningByKey = new Map<string, L1RunningEntity>();
  const declinedSessions: string[] = [];
  let windowsProcessed = 0;

  const checkpointPath = opts.paidMode ? join(dirname(opts.dbPath), 'l1-pass1-windows.jsonl') : null;
  const cachedWindows = new Map<string, L1WindowOutput>();
  if (checkpointPath && existsSync(checkpointPath)) {
    for (const line of readFileSync(checkpointPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { key: string; out: L1WindowOutput };
        if (row?.key && row?.out) cachedWindows.set(row.key, row.out);
      } catch {}
    }
  }
  if (checkpointPath) mkdirSync(dirname(checkpointPath), { recursive: true });

  for (let i = 0; i < opts.sessions.length; i += 3) {
    const windowSessions = opts.sessions.slice(i, i + 3);
    const snapshot: L1RunningEntity[] = [...new Set(runningByKey.values())].map(e => ({
      entity_id: e.entity_id,
      canonical_name: e.canonical_name,
      aliases: [...e.aliases],
    }));
    const winKey = createHash('sha256')
      .update(JSON.stringify({
        writerModel,
        window_index: windowsProcessed,
        running_entities: snapshot.map(e => [e.entity_id, e.canonical_name, ...e.aliases]),
        sessions: windowSessions.map(s => ({
          id: s.session_id,
          date: s.date,
          channel: s.channel,
          turns: s.turns.map(t => [t.seq, t.speaker, t.ts, t.text]),
        })),
      }))
      .digest('hex')
      .slice(0, 32);
    let out = cachedWindows.get(winKey);
    if (!out) {
      out = await extractWindowOrSessions(extractor, windowsProcessed, windowSessions, snapshot);
      if (checkpointPath) {
        appendFileSync(checkpointPath, JSON.stringify({ key: winKey, window_index: windowsProcessed, out }) + '\n');
      }
    }
    windowsProcessed++;
    declinedSessions.push(...(out.declined_session_ids ?? []));
    draftCards.push(...out.session_cards);
    draftEntities.push(...out.entities);
    draftClaims.push(...out.claims);

    // Update running entity table for subsequent windows.
    for (const e of out.entities) {
      const names = [e.canonical_name, ...e.aliases].map(normKey).filter(Boolean);
      let target: L1RunningEntity | undefined;
      for (const n of names) {
        target = runningByKey.get(n);
        if (target) break;
      }
      if (!target) {
        target = {
          entity_id: e.entity_id ?? slugifyEntity(e.canonical_name),
          canonical_name: e.canonical_name,
          aliases: [...new Set(e.aliases.filter(a => normKey(a) !== normKey(e.canonical_name)))],
        };
      } else {
        // Prefer non-@ non-email canonical name if current canonical was a handle.
        if (target.canonical_name.startsWith('@') && !e.canonical_name.startsWith('@')) {
          target.aliases = [...new Set([target.canonical_name, ...target.aliases])];
          target.canonical_name = e.canonical_name;
          target.entity_id = e.entity_id ?? slugifyEntity(e.canonical_name);
        }
        const mergedAliases = new Set([...target.aliases, e.canonical_name, ...e.aliases]);
        mergedAliases.delete(target.canonical_name);
        target.aliases = [...mergedAliases].sort();
      }
      for (const n of [target.canonical_name, ...target.aliases].map(normKey)) {
        runningByKey.set(n, target);
      }
    }
  }

  // ── Pass 2: Deterministic alias union-find merge, chronological supersession, and budget caps ──
  // Union-find across all draft entities so multi-hop alias merges across windows unify cleanly.
  interface MergedEntityAcc {
    entity_id: string;
    canonical_name: string;
    aliases: Set<string>;
    kind: string;
    salience: number;
    last_seen: string;
  }
  const mergedList: MergedEntityAcc[] = [];
  const nameToAcc = new Map<string, MergedEntityAcc>();
  const idToAcc = new Map<string, MergedEntityAcc>();

  const registerEntityAcc = (draft: L1EntityDraft): MergedEntityAcc => {
    const allNames = [draft.canonical_name, ...draft.aliases].filter(Boolean);
    const draftSlug = slugifyEntity(draft.canonical_name);
    const candidateIds = [draft.entity_id, draftSlug].filter((x): x is string => Boolean(x && x.trim()));
    const matching = new Set<MergedEntityAcc>();
    for (const n of allNames) {
      const hit = nameToAcc.get(normKey(n));
      if (hit) matching.add(hit);
    }
    for (const cid of candidateIds) {
      const hit = idToAcc.get(normKey(cid));
      if (hit) matching.add(hit);
    }

    const rankName = (s: string) => (s.startsWith('@') || s.includes('@') ? 2 : s.startsWith('Project ') ? 1 : 0);
    let primary: MergedEntityAcc;
    if (matching.size === 0) {
      const chosenId = (draft.entity_id && draft.entity_id.trim()) ? slugifyEntity(draft.entity_id) : draftSlug;
      primary = {
        entity_id: chosenId,
        canonical_name: draft.canonical_name,
        aliases: new Set(draft.aliases.filter(a => normKey(a) !== normKey(draft.canonical_name))),
        kind: draft.kind ?? 'org',
        salience: draft.salience,
        last_seen: draft.last_seen,
      };
      mergedList.push(primary);
    } else {
      const candidates = [...matching];
      // Deterministic representative: prefer proper canonical name (not @handle, not email, not Project), then earliest entity_id.
      candidates.sort((a, b) => rankName(a.canonical_name) - rankName(b.canonical_name) || (a.entity_id < b.entity_id ? -1 : 1));
      primary = candidates[0]!;
      const prevIds = new Set<string>([primary.entity_id, ...candidateIds]);
      if (rankName(draft.canonical_name) < rankName(primary.canonical_name)) {
        primary.aliases.add(primary.canonical_name);
        primary.canonical_name = draft.canonical_name;
        const promotedId = (draft.entity_id && draft.entity_id.trim()) ? slugifyEntity(draft.entity_id) : draftSlug;
        const colliding = idToAcc.get(normKey(promotedId));
        if (colliding && colliding !== primary && !candidates.includes(colliding)) {
          candidates.push(colliding);
        }
        primary.entity_id = promotedId;
        prevIds.add(promotedId);
      } else if (normKey(draft.canonical_name) !== normKey(primary.canonical_name)) {
        primary.aliases.add(draft.canonical_name);
      }
      for (const a of draft.aliases) {
        if (normKey(a) !== normKey(primary.canonical_name)) primary.aliases.add(a);
      }
      primary.salience = Math.max(primary.salience, draft.salience);
      if (draft.last_seen > primary.last_seen) primary.last_seen = draft.last_seen;

      // Merge any secondary clusters into primary and redirect all their name/id indices.
      for (let k = 1; k < candidates.length; k++) {
        const sec = candidates[k]!;
        prevIds.add(sec.entity_id);
        if (normKey(sec.canonical_name) !== normKey(primary.canonical_name)) primary.aliases.add(sec.canonical_name);
        for (const a of sec.aliases) {
          if (normKey(a) !== normKey(primary.canonical_name)) primary.aliases.add(a);
        }
        primary.salience = Math.max(primary.salience, sec.salience);
        if (sec.last_seen > primary.last_seen) primary.last_seen = sec.last_seen;
        const idx = mergedList.indexOf(sec);
        if (idx >= 0) mergedList.splice(idx, 1);
        for (const [key, val] of idToAcc) {
          if (val === sec) idToAcc.set(key, primary);
        }
        for (const [key, val] of nameToAcc) {
          if (val === sec) nameToAcc.set(key, primary);
        }
      }
      for (const pid of prevIds) idToAcc.set(normKey(pid), primary);
    }
    primary.aliases.delete(primary.canonical_name);
    for (const n of [primary.canonical_name, ...primary.aliases]) {
      nameToAcc.set(normKey(n), primary);
    }
    idToAcc.set(normKey(primary.entity_id), primary);
    idToAcc.set(normKey(slugifyEntity(primary.canonical_name)), primary);
    return primary;
  };

  for (const d of draftEntities) registerEntityAcc(d);

  // Resolve claims onto merged entity accumulators first so any claim-only entity is registered before final ID uniqueness.
  interface ClaimSortable {
    acc: MergedEntityAcc;
    predicate: string;
    value: string;
    valid_from: string;
    session_id: string;
    seq: number;
    salience: number;
  }
  const resolvedClaims: ClaimSortable[] = draftClaims.map(c => {
    let acc = nameToAcc.get(normKey(c.entity_ref)) ?? idToAcc.get(normKey(slugifyEntity(c.entity_ref)));
    if (!acc) {
      acc = registerEntityAcc({
        canonical_name: c.entity_ref,
        aliases: [],
        kind: 'org',
        salience: c.salience,
        last_seen: c.valid_from,
      });
    }
    return {
      acc,
      predicate: c.predicate.trim().toLowerCase(),
      value: c.value.trim(),
      valid_from: c.valid_from,
      session_id: c.session_id,
      seq: c.seq,
      salience: c.salience,
    };
  });

  // Final deterministic entity_id uniqueness guarantee across mergedList (prevents any SQLite PK collision).
  const seenEntityIds = new Set<string>();
  for (const acc of mergedList) {
    const baseId = slugifyEntity(acc.entity_id || acc.canonical_name);
    let candidate = baseId;
    let suffix = 2;
    while (seenEntityIds.has(candidate)) {
      candidate = `${baseId}-${suffix++}`;
    }
    acc.entity_id = candidate;
    seenEntityIds.add(candidate);
  }

  resolvedClaims.sort((a, b) =>
    (a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0)
    || (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0)
    || (a.seq - b.seq),
  );

  // Group by (entity_id, predicate) and mark superseded claims deterministically.
  const claimGroups = new Map<string, ClaimSortable[]>();
  for (const c of resolvedClaims) {
    const key = `${c.acc.entity_id}\u0000${c.predicate}`;
    const list = claimGroups.get(key) ?? [];
    list.push(c);
    claimGroups.set(key, list);
  }

  const allFinalClaims: L1FinalClaim[] = [];
  let claimSeq = 0;
  for (const list of claimGroups.values()) {
    for (let i = 0; i < list.length; i++) {
      const cur = list[i]!;
      const curNorm = normKey(cur.value);
      let superseding: ClaimSortable | undefined;
      for (let j = i + 1; j < list.length; j++) {
        if (normKey(list[j]!.value) !== curNorm) {
          superseding = list[j]!;
          break;
        }
      }
      const superseded = superseding !== undefined;
      claimSeq++;
      const claimId = `clm-${String(claimSeq).padStart(4, '0')}`;
      const tokens = estimateBlmTokens(`${cur.acc.canonical_name} ${cur.predicate} ${cur.value} ${cur.valid_from} ${cur.session_id}`);
      allFinalClaims.push({
        claim_id: claimId,
        entity_id: cur.acc.entity_id,
        entity_name: cur.acc.canonical_name,
        predicate: cur.predicate,
        value: cur.value,
        valid_from: cur.valid_from,
        valid_until: superseded ? superseding!.valid_from : null,
        status: superseded ? 'superseded' : 'active',
        session_id: cur.session_id,
        seq: cur.seq,
        salience: cur.salience,
        tokens,
      });
    }
  }

  // Deterministic recency + salience eviction to enforce exact per-table token caps.
  // 1) session_cards (deduplicate by session_id deterministically before budget eviction)
  const dedupCardsMap = new Map<string, L1SessionCardDraft>();
  for (const c of draftCards) {
    const prev = dedupCardsMap.get(c.session_id);
    if (!prev || c.salience > prev.salience) dedupCardsMap.set(c.session_id, c);
  }
  const dedupCards = [...dedupCardsMap.values()];
  const maxTokensPerCard = Math.max(8, Math.floor(budgets.session_cards_cap_tokens / Math.max(1, dedupCards.length)));
  const scoredCards: L1FinalSessionCard[] = dedupCards
    .map(c => {
      const trimmedSummary = capWords(c.summary, Math.min(25, maxTokensPerCard));
      const tokens = estimateBlmTokens(`${c.session_id} ${c.date} ${c.channel} ${trimmedSummary}`);
      return { ...c, summary: trimmedSummary, tokens };
    })
    .sort((a, b) => b.salience - a.salience || (b.date < a.date ? -1 : b.date > a.date ? 1 : 0) || (a.session_id < b.session_id ? -1 : 1));
  const keptCards: L1FinalSessionCard[] = [];
  let cardsUsed = 0;
  for (const c of scoredCards) {
    if (cardsUsed + c.tokens > budgets.session_cards_cap_tokens) continue;
    keptCards.push(c);
    cardsUsed += c.tokens;
  }
  keptCards.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.session_id < b.session_id ? -1 : 1));

  // 2) entities
  const scoredEntities: L1FinalEntity[] = mergedList
    .map(e => {
      const aliases = [...e.aliases].sort();
      const tokens = estimateBlmTokens(`${e.entity_id} ${e.canonical_name} ${aliases.join(' ')}`);
      return { entity_id: e.entity_id, canonical_name: e.canonical_name, aliases, kind: e.kind, salience: e.salience, last_seen: e.last_seen, tokens };
    })
    .sort((a, b) => b.salience - a.salience || (b.last_seen < a.last_seen ? -1 : b.last_seen > a.last_seen ? 1 : 0) || (a.entity_id < b.entity_id ? -1 : 1));
  const keptEntities: L1FinalEntity[] = [];
  let entitiesUsed = 0;
  for (const e of scoredEntities) {
    if (entitiesUsed + e.tokens > budgets.entities_cap_tokens) continue;
    keptEntities.push(e);
    entitiesUsed += e.tokens;
  }

  // 3) claims (prioritize active + high salience + recent valid_from, keeping superseded history when budget allows)
  const scoredClaims = [...allFinalClaims].sort(
    (a, b) =>
      (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)
      || b.salience - a.salience
      || (b.valid_from < a.valid_from ? -1 : b.valid_from > a.valid_from ? 1 : 0)
      || (a.claim_id < b.claim_id ? -1 : 1),
  );
  const keptClaims: L1FinalClaim[] = [];
  let claimsUsed = 0;
  for (const c of scoredClaims) {
    if (claimsUsed + c.tokens > budgets.claims_cap_tokens) continue;
    keptClaims.push(c);
    claimsUsed += c.tokens;
  }
  keptClaims.sort((a, b) => (a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0) || (a.claim_id < b.claim_id ? -1 : 1));

  // Persist physically isolated l1.db (ZERO raw turns table!).
  mkdirSync(dirname(opts.dbPath), { recursive: true });
  if (existsSync(opts.dbPath)) rmSync(opts.dbPath, { force: true });
  const db = new Database(opts.dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE session_cards (
        session_id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        channel TEXT NOT NULL,
        summary TEXT NOT NULL,
        salience REAL NOT NULL
      );
      CREATE TABLE entities (
        entity_id TEXT PRIMARY KEY,
        canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        kind TEXT NOT NULL,
        salience REAL NOT NULL,
        last_seen TEXT NOT NULL
      );
      CREATE TABLE entity_aliases (
        alias TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        PRIMARY KEY (alias, entity_id)
      );
      CREATE TABLE claims (
        claim_id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL,
        entity_name TEXT NOT NULL,
        predicate TEXT NOT NULL,
        value TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_until TEXT,
        status TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        salience REAL NOT NULL
      );
      CREATE VIRTUAL TABLE l1_cards_fts USING fts5(summary, session_id UNINDEXED, date UNINDEXED, channel UNINDEXED, tokenize = 'porter unicode61');
      CREATE VIRTUAL TABLE l1_claims_fts USING fts5(entity_name, predicate, value, claim_id UNINDEXED, entity_id UNINDEXED, status UNINDEXED, valid_from UNINDEXED, session_id UNINDEXED, seq UNINDEXED, tokenize = 'porter unicode61');
    `);
    const insCard = db.prepare('INSERT INTO session_cards (session_id, date, channel, summary, salience) VALUES (?, ?, ?, ?, ?)');
    const insCardFts = db.prepare('INSERT INTO l1_cards_fts (summary, session_id, date, channel) VALUES (?, ?, ?, ?)');
    const insEnt = db.prepare('INSERT INTO entities (entity_id, canonical_name, aliases_json, kind, salience, last_seen) VALUES (?, ?, ?, ?, ?, ?)');
    const insAlias = db.prepare('INSERT OR IGNORE INTO entity_aliases (alias, entity_id) VALUES (?, ?)');
    const insClaim = db.prepare('INSERT INTO claims (claim_id, entity_id, entity_name, predicate, value, valid_from, valid_until, status, session_id, seq, salience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insClaimFts = db.prepare('INSERT INTO l1_claims_fts (entity_name, predicate, value, claim_id, entity_id, status, valid_from, session_id, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');

    db.transaction(() => {
      for (const c of keptCards) {
        insCard.run(c.session_id, c.date, c.channel, c.summary, c.salience);
        insCardFts.run(c.summary, c.session_id, c.date, c.channel);
      }
      for (const e of keptEntities) {
        insEnt.run(e.entity_id, e.canonical_name, JSON.stringify(e.aliases), e.kind ?? 'other', e.salience ?? 1, e.last_seen ?? '');
        insAlias.run(e.canonical_name.toLowerCase(), e.entity_id);
        for (const a of e.aliases) insAlias.run(a.toLowerCase(), e.entity_id);
      }
      for (const cl of keptClaims) {
        insClaim.run(cl.claim_id, cl.entity_id, cl.entity_name, cl.predicate, cl.value, cl.valid_from ?? '', cl.valid_until ?? null, cl.status, cl.session_id, cl.seq, cl.salience ?? 1);
        insClaimFts.run(cl.entity_name, cl.predicate, cl.value, cl.claim_id, cl.entity_id, cl.status, cl.valid_from, cl.session_id, cl.seq);
      }
    })();
  } finally {
    db.close();
  }

  const dbBytes = statSync(opts.dbPath).size;
  const totalUsed = cardsUsed + entitiesUsed + claimsUsed;
  const l1Sha = createHash('sha256')
    .update(JSON.stringify({ keptCards, keptEntities, keptClaims }))
    .digest('hex');

  // Optional strictly post-hoc diagnostic (never affects build).
  // Matches active claims by entity relevance + exact normalized value (never arbitrary short substrings).
  let postHoc: L1BuildReceipt['post_hoc_gold_survival'];
  if (opts.postHocQuestions?.length) {
    const cardSet = new Set(keptCards.map(c => c.session_id));
    const activeClaims = keptClaims.filter(c => c.status === 'active');
    const entityAliasMap = new Map<string, Set<string>>();
    for (const e of keptEntities) {
      entityAliasMap.set(e.entity_id, new Set([e.canonical_name, ...e.aliases].map(normKey).filter(Boolean)));
    }
    let goldInCards = 0;
    let goldInClaims = 0;
    const positive = opts.postHocQuestions.filter(q => q.canonical_answer !== null);
    for (const q of positive) {
      if (q.gold_sessions.some(sid => cardSet.has(sid))) goldInCards++;
      const primaryKey = q.primary_entity ? normKey(q.primary_entity) : '';
      const acceptedTargets = (Array.isArray(q.canonical_answer)
        ? q.canonical_answer
        : [q.canonical_answer, ...(q.acceptable_aliases ?? [])]
      ).map(v => normKey(String(v))).filter(Boolean);
      const relevantClaims = primaryKey
        ? activeClaims.filter(cl => {
          const eKey = normKey(cl.entity_name);
          const aliases = entityAliasMap.get(cl.entity_id);
          return eKey === primaryKey || Boolean(aliases?.has(primaryKey)) || q.gold_sessions.includes(cl.session_id);
        })
        : activeClaims;
      const matched = Array.isArray(q.canonical_answer)
        ? acceptedTargets.every(t => relevantClaims.some(cl => normKey(cl.value) === t))
        : relevantClaims.some(cl => acceptedTargets.includes(normKey(cl.value)));
      if (matched) goldInClaims++;
    }
    postHoc = {
      evaluated_questions: positive.length,
      gold_sessions_in_cards: goldInCards,
      gold_answers_in_claims: goldInClaims,
      gold_answer_survival_rate: positive.length ? goldInClaims / positive.length : 0,
    };
  }

  const receipt: L1BuildReceipt = {
    schema_version: 'blm-l1-receipt/v5',
    writer_model: writerModel,
    budget_pct: budgetPct,
    budgets,
    realized: {
      session_cards_tokens: cardsUsed,
      entities_tokens: entitiesUsed,
      claims_tokens: claimsUsed,
      total_tokens: totalUsed,
      realized_rate_pct: rawTokens > 0 ? Number(((totalUsed / rawTokens) * 100).toFixed(3)) : 0,
      db_bytes: dbBytes,
      windows_processed: windowsProcessed,
      sessions_ingested: opts.sessions.length,
      session_cards_kept: keptCards.length,
      entities_kept: keptEntities.length,
      claims_kept: keptClaims.length,
      claims_superseded: keptClaims.filter(c => c.status === 'superseded').length,
    },
    declined_sessions: declinedSessions,
    l1_sha256: l1Sha,
    ...(postHoc ? { post_hoc_gold_survival: postHoc } : {}),
  };

  if (opts.receiptPath) {
    mkdirSync(dirname(opts.receiptPath), { recursive: true });
    writeFileSync(opts.receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  }

  return { dbPath: opts.dbPath, receipt, entities: keptEntities, claims: keptClaims, sessionCards: keptCards };
}
