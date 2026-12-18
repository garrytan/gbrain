/**
 * propose.ts: onboarding job proposals (agent platform lane 5, O2). Five keyless detectors over data already in the
 * brain, each turned into one job the user's agent could take on: a count, the pages it rests on, and a sentence.
 *
 *   - waiting_on_you   open loops where the user promised something or owes a decision (open_loops)
 *   - owe_reply        email threads the user owes a reply on (open_loops, unanswered_inbound)
 *   - meeting_prep     calendar series seen at least twice in the window with no prep page (meeting pages)
 *   - bulk_senders     senders of several threads, or of promotions, social or forum mail, the user never wrote to
 *   - repeat_question  the same question the user asked in two harnesses (the conversation archive)
 *   - repeat_task      the same opening request in three or more archived conversations
 *   - repasted_context the same pasted block of context in two or more archived conversations
 *
 * The three conversation signals share one bounded read of the archive (transcriptSignals) and count conversations,
 * not day pages.
 *
 * Nothing here calls a model or any provider. The sentences carry counts only, never page text, names or subjects.
 * Each job carries an estimate (propose-estimate.ts): units counted here times a stated minutes-per-unit assumption,
 * with dollars only from the owner's own hourly rate; jobs are ranked by it and never summed.
 * The skill that does a job is, first, an installed skill that declares the job in its `gbrain_jobs` front matter and
 * whose requirements (mail, calendar, archived conversations) the brain meets, read from the built skill index; else
 * the skill resolver's existing word match on a fixed label per signal, never the job's own text, with skill vectors
 * and the model picker off whatever the settings say (d14). A declared minutes value is the skill's estimate, shown
 * beside gbrain's own and never ranked on. Every job keeps its core command as the fallback. Accept and decline answers live in the first-session record
 * (onboarding.first_session, first-session.ts), and the top undecided job rides that section (a mail or calendar job
 * once a Google source has synced). Repo-less and git-backed brains behave the same: every read is database rows.
 */
import { createHash, type Hash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { BULK_CATEGORY_LABELS } from '../google/gmail-categories.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { BOUNDED_PREFIX_BYTES } from '../page-window/document.ts';
import { MESSAGE_ANCHOR_RE } from '../outside-content.ts';
import { pasteContinuationEnd, splitPastedContent } from '../transcripts/pasted-content.ts';
import { readSpeakerOwners } from '../identity/speaker-owner.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { estimateFor, nextWeekMinutes, readEstimateSettings, type Estimate, type EstimateSettings } from './propose-estimate.ts';
import { quoteTitle, decideProposal, firstSessionStatus, proposalDecisions, readProposalCache, writeProposalCache, type ProposalDecision, type ProposalState, type StoppedBy } from './first-session.ts';

import { PROPOSE_SIGNALS, type ProposeSignal } from './propose-signals.ts';
import type { SkillJobRequirement } from '../skills/resolver/frontmatter.ts';
import type { DeclaredJob } from '../skills/resolver/declared-jobs.ts';
export { PROPOSE_SIGNALS, type ProposeSignal };
export const PROPOSE_DEFAULT_DAYS = 7;
export const PROPOSE_MAX_DAYS = 90;
export const PROPOSE_MAX_CITES = 5;
/** Jobs presented at once; the rest are listed under `more` with their signal and count. */
export const PROPOSE_MAX_JOBS = 5;
export const PROPOSE_MAX_EXAMPLES = 3;
const ROW_CAP = 2000;
const CONVERSATION_CAP = 400;
/** The most archived body text one proposal run reads, across every conversation page. */
const TRANSCRIPT_BYTES_CAP = 8 * 1024 * 1024;
export const REPEAT_TASK_MIN_CONVERSATIONS = 3;
export const REPASTE_MIN_CONVERSATIONS = 2;
export const REPASTE_MIN_CHARS = 200;
const MEETING_SERIES_CAP = 20;
const BULK_MIN_THREADS = 3;
const BULK_CANDIDATE_CAP = 200;
/** The most page refs an accepted job stores for status to measure. */
export const ACCEPT_ITEMS_MAX = 100;

/** The fixed text each signal sends to the skill resolver (d14): never the job's own text. */
export const SIGNAL_LABEL: Record<ProposeSignal, string> = {
  waiting_on_you: 'follow up on promises and decisions people are waiting on me for',
  owe_reply: 'reply to email threads I owe an answer',
  meeting_prep: 'prepare a brief before a recurring meeting',
  repeat_question: 'save an answer once so every agent can recall it',
  bulk_senders: 'unsubscribe or filter bulk email senders',
  repeat_task: 'turn a task I keep starting the same way into a reusable skill',
  repasted_context: 'save context I keep pasting so every agent can recall it',
};

/** The core command that does each job when no installed skill matches. */
export const CORE_COMMAND: Record<ProposeSignal, string> = {
  waiting_on_you: 'gbrain waiting',
  owe_reply: 'gbrain loops list --type unanswered_inbound',
  meeting_prep: 'gbrain query "what do I need before <meeting title>"',
  repeat_question: 'gbrain remember "<the answer>" --provenance "<where it was answered>"',
  bulk_senders: 'gbrain loops mute sender <email> --dry-run',
  repeat_task: 'gbrain skillify scaffold <name> --description "<what the task does>" --dry-run',
  repasted_context: 'gbrain get <a page from the brief>',
};

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
function sentenceFor(signal: ProposeSignal, n: number, days: number, read = 0): string {
  switch (signal) {
    case 'waiting_on_you': return `${n} ${plural(n, 'person is', 'people are')} waiting on you for something you promised or a decision you owe.`;
    case 'owe_reply': return `You owe a reply on ${n} email ${plural(n, 'thread', 'threads')}.`;
    case 'meeting_prep': return `${n} recurring ${plural(n, 'meeting has', 'meetings have')} no prep page.`;
    case 'repeat_question': return `You asked ${n} ${plural(n, 'question', 'questions')} in more than one agent; saving the answer once lets every agent recall it.`;
    case 'bulk_senders': return `${n} bulk ${plural(n, 'sender', 'senders')} mailed you in the last ${days} ${plural(days, 'day', 'days')}, and you have never written to ${plural(n, 'it', 'them')}.`;
    case 'repeat_task': return `You started ${n} ${plural(n, 'task', 'tasks')} the same way in ${REPEAT_TASK_MIN_CONVERSATIONS} or more of the ${read} conversations read; a saved skill could do ${plural(n, 'it', 'them')} for you.`;
    case 'repasted_context': return `You pasted ${n} ${plural(n, 'block', 'blocks')} of context into more than one of the ${read} conversations read; saving ${plural(n, 'it', 'them')} once lets every agent recall ${plural(n, 'it', 'them')}.`;
  }
}

export interface Cite { source_id: string; slug: string }
/** A page an accepted job stores; for loop jobs, with the ids of its open loops the job counted. */
export interface JobItem extends Cite { loop_ids?: number[] }
/** What an installed skill declared for the job (`gbrain_jobs`): its requirements, its own job line, and its minutes per unit (an estimate). */
export interface DeclaredBy { requires: SkillJobRequirement[]; job: string; est_minutes_per_unit?: number }
export type HandledBy = { kind: 'skill'; id: string; name: string; catalog: string; declared?: DeclaredBy } | { kind: 'command'; command: string };
export interface ProposedJob {
  signal: ProposeSignal;
  count: number;
  sentence: string;
  cites: Cite[];
  handled_by: HandledBy;
  fallback_command: string;
  decision: ProposalDecision | null;
  /** 1-based position in the ranked list (by estimated minutes in the next 7 days). */
  rank: number;
  estimate: Estimate;
  /** Up to three cited pages with their titles as quoted data: local owner calls that asked for examples only. */
  examples?: Array<{ slug: string; title: string }>;
  /** A short hash of the pages (and loop ids) accepting this job would store. */
  items_hash: string;
  /** A short hash of the signal, window, units, minutes, rate and items_hash, under the caller's scope: propose_decide's offer. */
  offer: string;
}
export interface ProposeResult {
  version: 1 | 2;
  days: number;
  as_of: string;
  jobs: ProposedJob[];
  /** Jobs past PROPOSE_MAX_JOBS, ranked, by signal and count only. */
  more: Array<{ signal: ProposeSignal; count: number; rank: number }>;
  /** Signals turned off with propose.signals.off. */
  off: ProposeSignal[];
  /** Estimate settings stored out of range, so their defaults stood. */
  settings_ignored: Array<{ key: string; value: string }>;
  /** Signals that found nothing in the window. */
  quiet: ProposeSignal[];
  /** Quiet signals whose read stopped at a row or byte ceiling, so nothing found there may be incomplete. */
  quiet_capped: ProposeSignal[];
  /** Jobs installed skills declared for signals this gbrain does not know; each was ignored. */
  skill_jobs_ignored: Array<{ skill: string; catalog: string; signal: string }>;
  resolver: { label: 'fixed'; providers: 'off'; error?: string };
  /** Set when no job was found: what to run next, for the owner (local) or to tell the owner (remote). */
  empty?: { code: 'propose_nothing_found'; fix: { next: 'run'; argv: string[] } | { next: 'tell_user_to_run'; command: string; where: string } };
}

interface Found { count: number; cites: Cite[]; units: number; capped: boolean; read?: number; items?: Cite[]; threads?: Set<string>; keyThreads?: Array<string | null>; citeThreads?: Array<{ cite: Cite; thread: string | null }> }
type Scope = string[] | null;
/** The page read filter: everything for the owner's local lanes, the caller's own read policy for a remote call. */
type Vis = ((alias: string) => string) | null;
const visSql = (vis: Vis, alias: string) => (vis ? vis(alias) : 'TRUE');

const srcSql = (alias: string, n: number) => `($${n}::text IS NULL OR ${alias}.source_id = ANY(string_to_array($${n}::text, ',')))
  AND NOT EXISTS (SELECT 1 FROM sources sa WHERE sa.id = ${alias}.source_id AND sa.archived IS TRUE)`;
const srcParam = (s: Scope) => (s && s.length ? s.join(',') : null);

/** A count over a window of `days` as a rate per week (a 7-day window is itself one week). */
const perWeek = (n: number, days: number) => Math.round((n * 7) / Math.max(days, 1));

function addCite(cites: Cite[], c: Cite) {
  if (cites.length < PROPOSE_MAX_CITES && !cites.some(x => x.slug === c.slug && x.source_id === c.source_id)) cites.push(c);
}

async function loopSignal(engine: BrainEngine, scope: Scope, vis: Vis, since: Date, types: string[], key: (r: LoopRow) => string): Promise<Found> {
  const gate = vis ? `EXISTS (SELECT 1 FROM pages vp WHERE vp.source_id = l.source_id AND vp.slug = l.page_slug AND vp.deleted_at IS NULL AND ${vis('vp')})` : 'TRUE';
  const rows = await engine.executeRaw<LoopRow>(
    `SELECT l.source_id, l.loop_type, l.counterparty_email, l.counterparty_slug, l.thread_id, l.page_slug, l.id
       FROM open_loops l
      WHERE l.status = 'open' AND l.loop_type = ANY(string_to_array($2::text, ',')) AND l.last_activity_at >= $3::timestamptz AND ${srcSql('l', 1)} AND ${gate}
      ORDER BY l.last_activity_at DESC, l.id LIMIT ${ROW_CAP}`, [srcParam(scope), types.join(','), since.toISOString()]);
  const keys = new Map<string, string | null>();
  const threads = new Set<string>();
  const cites: Cite[] = [];
  const citeThreads: Array<{ cite: Cite; thread: string | null }> = [];
  for (const r of rows) {
    const thread = r.thread_id ? `${r.source_id}/${r.thread_id}` : null;
    if (!keys.has(key(r))) keys.set(key(r), thread);
    if (thread) threads.add(thread);
    if (r.page_slug) { addCite(cites, { source_id: r.source_id, slug: r.page_slug }); citeThreads.push({ cite: { source_id: r.source_id, slug: r.page_slug }, thread }); }
  }
  return { count: keys.size, cites, units: keys.size, capped: rows.length >= ROW_CAP, threads, keyThreads: [...keys.values()], citeThreads };
}
interface LoopRow { source_id: string; loop_type: string; counterparty_email: string | null; counterparty_slug: string | null; thread_id: string | null; page_slug: string | null; id: number }

const normTitle = (t: string) => t.toLowerCase().replace(/\s+/g, ' ').trim();
const likeEscape = (s: string) => s.replace(/[\\%_]/g, m => '\\' + m);

async function meetingPrep(engine: BrainEngine, scope: Scope, vis: Vis, now: Date, days: number): Promise<Found> {
  const from = new Date(now.getTime() - 4 * days * 86_400_000);
  const to = new Date(now.getTime() + Math.max(days, 7) * 86_400_000);
  const rows = await engine.executeRaw<{ source_id: string; slug: string; title: string; start: string | null }>(
    `SELECT p.source_id, p.slug, p.title, p.frontmatter->>'start' AS start
       FROM pages p
      WHERE p.type = 'meeting' AND p.deleted_at IS NULL AND ${srcSql('p', 1)} AND ${visSql(vis, 'p')}
        AND p.frontmatter->>'start' >= $2 AND p.frontmatter->>'start' <= $3
      ORDER BY p.frontmatter->>'start' DESC, p.slug LIMIT ${ROW_CAP}`,
    [srcParam(scope), new Date(from.getTime() - 86_400_000).toISOString().slice(0, 10), new Date(to.getTime() + 86_400_000).toISOString().slice(0, 10) + 'T~']);
  const series = new Map<string, { title: string; pages: Cite[]; starts: number[] }>();
  for (const r of rows) {
    const at = Date.parse(r.start ?? '');
    const title = normTitle(r.title ?? '');
    if (!Number.isFinite(at) || at < from.getTime() || at > to.getTime() || title.length < 4) continue;
    const s = series.get(title) ?? { title, pages: [], starts: [] };
    s.pages.push({ source_id: r.source_id, slug: r.slug });
    s.starts.push(at);
    series.set(title, s);
  }
  let count = 0;
  const cites: Cite[] = [];
  const upcoming: Array<{ cite: Cite; at: number }> = [];
  const weekAhead = now.getTime() + 7 * 86_400_000;
  const soon = (t: number) => t > now.getTime() && t <= weekAhead;
  // Only occurrences in the next 7 days are prep work, so a series with none is no job.
  for (const s of [...series.values()].filter(s => s.pages.length >= 2 && s.starts.some(soon)).slice(0, MEETING_SERIES_CAP)) {
    // The meetings by (source_id, slug): pages_source_slug_key finds them and idx_links_to their links. A key built as
    // source_id || '/' || slug matches no index, so the planner walked the links of every page instead.
    const prep = await engine.executeRaw<{ one: number }>(
      `SELECT 1 AS one FROM pages q
        WHERE q.deleted_at IS NULL AND q.type NOT IN ('meeting', 'email', 'conversation') AND ${srcSql('q', 1)} AND ${visSql(vis, 'q')}
          AND lower(q.title) LIKE '%' || $2 || '%' ESCAPE '\\'
       UNION ALL
       SELECT 1 AS one FROM links k JOIN pages f ON f.id = k.from_page_id JOIN pages t ON t.id = k.to_page_id
        WHERE f.deleted_at IS NULL AND t.deleted_at IS NULL AND f.type NOT IN ('meeting', 'email', 'conversation') AND ${srcSql('f', 1)} AND ${visSql(vis, 'f')}
          AND (t.source_id, t.slug) IN (SELECT * FROM unnest($3::text[], $4::text[]))
       LIMIT 1`, [srcParam(scope), likeEscape(s.title), s.pages.map(p => p.source_id), s.pages.map(p => p.slug)]);
    if (prep.length) continue;
    count++;
    const next = s.pages.map((cite, i) => ({ cite, at: s.starts[i]! })).filter(o => soon(o.at)).sort((a, b) => a.at - b.at);
    addCite(cites, next[0]!.cite);
    upcoming.push(...next);
  }
  return { count, cites, units: upcoming.length, capped: false, items: upcoming.sort((a, b) => a.at - b.at).map(o => o.cite) };
}

const asList = (v: unknown): string[] => {
  const raw = typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return []; } })() : v; // silent-read-ok: a malformed list reads as empty
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string').map(x => x.toLowerCase().trim()) : [];
};

async function bulkSenders(engine: BrainEngine, scope: Scope, vis: Vis, since: Date, days: number): Promise<Found> {
  const mail = await engine.executeRaw<{ source_id: string; slug: string; senders: unknown; labels: unknown; account: string | null }>(
    `SELECT p.source_id, p.slug, p.frontmatter->'senders' AS senders, p.frontmatter->'labels' AS labels, p.frontmatter->>'account' AS account
       FROM pages p
      WHERE p.type = 'email' AND p.deleted_at IS NULL AND ${srcSql('p', 1)} AND ${visSql(vis, 'p')} AND p.frontmatter->>'date' >= $2
      ORDER BY p.frontmatter->>'date' DESC, p.slug LIMIT ${ROW_CAP}`, [srcParam(scope), since.toISOString()]);
  const bulkLabels = new Set(BULK_CATEGORY_LABELS);
  const senders = new Map<string, { threads: Set<string>; bulk: boolean; cite: Cite }>();
  for (const r of mail) {
    const labels = asList(r.labels).map(l => l.toUpperCase());
    if (labels.includes('SENT')) continue;
    const account = (r.account ?? '').toLowerCase().trim();
    for (const s of asList(r.senders)) {
      if (!s || s === account || s.includes(',')) continue;
      const cur = senders.get(s) ?? { threads: new Set<string>(), bulk: false, cite: { source_id: r.source_id, slug: r.slug } };
      cur.threads.add(`${r.source_id}/${r.slug}`);
      cur.bulk ||= labels.some(l => bulkLabels.has(l));
      senders.set(s, cur);
    }
  }
  const candidates = [...senders.entries()].filter(([, s]) => s.bulk || s.threads.size >= BULK_MIN_THREADS).slice(0, BULK_CANDIDATE_CAP);
  // Never wrote to: no SENT thread at any time lists the sender as a participant, checked per candidate (no capped scan).
  const wrote = candidates.length ? await engine.executeRaw<{ addr: string }>(
    `SELECT c.addr FROM unnest(string_to_array($2::text, ',')) AS c(addr)
      WHERE EXISTS (SELECT 1 FROM pages p, jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.frontmatter->'participants') = 'array' THEN p.frontmatter->'participants' ELSE '[]'::jsonb END) AS e(v)
                     WHERE p.type = 'email' AND p.deleted_at IS NULL AND ${srcSql('p', 1)} AND ${visSql(vis, 'p')} AND (p.frontmatter->'labels') @> '["SENT"]'::jsonb
                       AND lower(trim(e.v)) = c.addr)`, [srcParam(scope), candidates.map(([a]) => a).join(',')]) : [];
  const writtenTo = new Set(wrote.map(r => r.addr));
  const hits = candidates.filter(([a]) => !writtenTo.has(a)).map(([, s]) => s);
  const cites: Cite[] = [];
  for (const h of hits) addCite(cites, h.cite);
  // One thread can list several qualifying senders; it is one thread to handle.
  const threads = new Set(hits.flatMap(h => [...h.threads]));
  return { count: hits.length, cites, units: perWeek(threads.size, days), capped: mail.length >= ROW_CAP };
}

const STOP = new Set(['the', 'and', 'for', 'you', 'can', 'how', 'what', 'where', 'when', 'why', 'who', 'does', 'did', 'this', 'that', 'with', 'are', 'was', 'our', 'your', 'one', 'quick', 'please', 'there', 'have', 'has', 'should', 'would', 'could', 'which', 'any', 'into', 'from', 'about', 'tell']);

/** Harness bookkeeping inside a user turn (slash-command records, hook and reminder blocks): never the owner's words. */
const INJECTED = /<(system-reminder|user-prompt-submit-hook|local-command-stdout|local-command-stderr|command-name|command-message|command-args)>[\s\S]*?<\/\1>/g;
const SLASH_COMMAND = /^\/[a-z][\w:-]*(?:\s|$)/i;

/** `carried`: the key of a paste begun on an earlier page that closed in this message (pasteKey of the whole paste). */
export interface OwnerMessage { text: string; pastes: string[]; carried?: string }
/** A paste key computed as the paste streams in, in constant memory: whitespace folded, case ignored (pasteKey's rule). */
interface PasteDigest { hash: Hash; chars: number; gap: boolean }
/**
 * Where a page's last message stopped: its anchor, whether it stopped inside a paste the renderer split across pages,
 * and, when that paste is the owner's, its key so far.
 */
export interface PasteCarry { anchor: string; inPaste: boolean; digest?: PasteDigest }

const newDigest = (): PasteDigest => ({ hash: createHash('sha256'), chars: 0, gap: false });
/** Feed one piece of a paste; a piece starts on a new line, so pieces are joined by whitespace. */
function feedDigest(d: PasteDigest, piece: string): PasteDigest {
  if (d.chars) d.gap = true;
  piece.split(/\s+/).forEach((w, i) => {
    if (i > 0) d.gap = true;
    if (!w) return;
    if (d.chars && d.gap) { d.hash.update(' '); d.chars++; }
    d.hash.update(w.toLowerCase());
    d.chars += w.length;
    d.gap = false;
  });
  return d;
}
const digestKey = (d: PasteDigest): string | null => (d.chars >= REPASTE_MIN_CHARS ? d.hash.digest('hex').slice(0, 16) : null);

/**
 * The owner's messages in one archived conversation page, in order, read with the archive's own message anchor
 * (MESSAGE_ANCHOR_RE on the line as written, so a quoted or indented anchor-like line is message text). The renderer
 * splits a long message into blocks that repeat its anchor; a block that ends inside a paste and the next block with
 * the same anchor are one message again.
 * Harness bookkeeping is removed, and what the owner typed (`text`) is kept apart from the closed blocks they pasted
 * (`pastes`): a paste cut off at the end of the text is never a whole block, and text that continues a paste begun on
 * an earlier page (`carry`) or before an orphan closing tag is paste, not the owner's words. An owner's paste carried
 * across pages is fingerprinted piece by piece and keyed (`carried`) only once its closing tag is read. A slash
 * command, or a message with nothing left, is skipped.
 */
export function ownerMessagesWithCarry(body: string, ownerLabel: string, carry: PasteCarry | null = null): { messages: OwnerMessage[]; carry: PasteCarry | null } {
  const blocks: Array<{ anchor: string; owner: boolean; lines: string[] }> = [];
  for (const line of body.split('\n')) {
    const m = MESSAGE_ANCHOR_RE.exec(line);
    if (!m) { blocks[blocks.length - 1]?.lines.push(line); continue; }
    const text = m[6] ?? '';
    blocks.push({ anchor: line.slice(0, line.length - text.length).trimEnd(), owner: m[1]!.trim() === ownerLabel, lines: [text] });
  }
  // A block that ends inside a paste and is followed by a block with the same anchor is one message the renderer split.
  const messages: Array<{ anchor: string; owner: boolean; raw: string; first: boolean }> = [];
  blocks.forEach((b, i) => {
    const raw = b.lines.join('\n').replace(/\n+$/, '').replace(INJECTED, ' ');
    const last = messages[messages.length - 1];
    if (last && last.anchor === b.anchor && splitPastedContent(last.raw).tail !== null) last.raw += `\n${raw}`;
    else messages.push({ anchor: b.anchor, owner: b.owner, raw, first: i === 0 });
  });
  const out: OwnerMessage[] = [];
  let inPaste = false;
  let digest: PasteDigest | undefined;
  for (const msg of messages) {
    let raw = msg.raw;
    const continues = msg.first && carry?.inPaste === true && carry.anchor === msg.anchor;
    const carried = continues && msg.owner ? carry!.digest : undefined;
    const end = pasteContinuationEnd(raw);
    if (continues && end < 0) { inPaste = true; digest = carried && feedDigest(carried, raw); continue; }
    const closed = carried && end >= 0 ? digestKey(feedDigest(carried, raw.slice(0, raw.lastIndexOf('</pasted_content', end)))) : null;
    if (end >= 0) raw = raw.slice(end);
    const split = splitPastedContent(raw);
    inPaste = split.tail !== null;
    digest = inPaste && msg.owner ? feedDigest(newDigest(), split.tail!) : undefined;
    if (!msg.owner) continue;
    const text = split.text.trim();
    if ((text || split.blocks.length || closed) && !SLASH_COMMAND.test(text)) out.push({ text, pastes: split.blocks, ...(closed ? { carried: closed } : {}) });
  }
  const last = messages[messages.length - 1];
  return { messages: out, carry: last ? { anchor: last.anchor, inPaste, ...(inPaste && digest ? { digest } : {}) } : carry };
}

/** The owner's messages in one page read on its own (see ownerMessagesWithCarry). */
export function ownerMessages(body: string, ownerLabel: string): OwnerMessage[] {
  return ownerMessagesWithCarry(body, ownerLabel).messages;
}

const wordKey = (s: string) => [...new Set(s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(w => w.length >= 3 && !STOP.has(w)))].sort();
const sentences = (text: string) => text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/);

/** The questions in one owner message, each as a normalized word key (order-free, stop words out). */
function messageQuestionKeys(text: string): string[] {
  const keys: string[] = [];
  for (const sentence of sentences(text)) {
    if (!sentence.endsWith('?') || sentence.length < 12 || sentence.length > 300) continue;
    const words = wordKey(sentence);
    if (words.length >= 3) keys.push(words.join(' '));
  }
  return keys;
}

/** The owner's questions in one archived conversation page, each as a normalized word key. */
export function questionKeys(body: string, ownerLabel: string): string[] {
  return [...new Set(ownerMessages(body, ownerLabel).flatMap(m => messageQuestionKeys(m.text)))];
}

/** An opening request as a normalized word key: the first sentence of the whole message, not a question (that is repeat_question's), 4 to 16 words. */
export function taskKey(text: string): string | null {
  const first = sentences(text)[0] ?? '';
  if (first.endsWith('?') || first.length < 12 || first.length > 300) return null;
  const words = wordKey(first);
  return words.length >= 4 && words.length <= 16 ? words.join(' ') : null;
}

/** A pasted block as a key: whitespace folded and case ignored, REPASTE_MIN_CHARS or longer. */
export function pasteKey(block: string): string | null {
  return digestKey(feedDigest(newDigest(), block));
}

/** `part`: the page's part number within its day (transcript_import.part), null when unknown. */
export interface ConversationRow { source_id: string; slug: string; harness: string | null; conversation: string | null; day: string | null; part?: number | null; owner_label: string | null; body: string | null }
/** One repeated thing: the conversations it appeared in and, per conversation, the first page it was seen on. */
export interface TranscriptHit { conversations: Map<string, Cite>; harnesses: Set<string> }
export interface TranscriptSignals { conversations: number; repeat_question: TranscriptHit[]; repeat_task: TranscriptHit[]; repasted_context: TranscriptHit[] }

/**
 * The three conversation signals in one pass over archived day pages whose owner label the caller verified
 * (`owner_label` null: speaker-unknown, so the page is not read). A conversation is its harness and conversation key
 * across every source (the same history archived into two sources is one conversation; a page without a key is its
 * own); its opening request is the first owner message with text on its earliest page read, so a conversation that
 * began before the window opens with its first message inside it. Pages are read in day and part order (part as a
 * number, so part 10 follows part 9), and a paste carries from one page to the next only between consecutive parts of
 * one day: across a missing part or a new day, what the next page starts with is read as written.
 */
export function transcriptSignals(rows: readonly ConversationRow[]): TranscriptSignals {
  const convs = new Map<string, { harness: string; rows: ConversationRow[] }>();
  for (const r of rows) {
    if (!r.harness || !r.owner_label) continue;
    const key = r.conversation ? `${r.harness}/${r.conversation}` : `${r.source_id}/${r.harness}/${r.slug}`;
    const c = convs.get(key) ?? { harness: r.harness, rows: [] };
    if (!c.rows.some(x => x.slug === r.slug && x.day === r.day)) c.rows.push(r);
    convs.set(key, c);
  }
  const maps = { repeat_question: new Map<string, TranscriptHit>(), repeat_task: new Map<string, TranscriptHit>(), repasted_context: new Map<string, TranscriptHit>() };
  const add = (m: Map<string, TranscriptHit>, k: string, conv: string, harness: string, cite: Cite) => {
    const h = m.get(k) ?? { conversations: new Map<string, Cite>(), harnesses: new Set<string>() };
    if (!h.conversations.has(conv)) h.conversations.set(conv, cite);
    h.harnesses.add(harness);
    m.set(k, h);
  };
  for (const [conv, c] of convs) {
    const ordered = [...c.rows].sort((a, b) => (a.day ?? '').localeCompare(b.day ?? '') || (a.part ?? 0) - (b.part ?? 0) || a.slug.localeCompare(b.slug));
    let opened = false;
    let carry: PasteCarry | null = null;
    let prev: ConversationRow | null = null;
    for (const r of ordered) {
      if (!(prev && prev.day === r.day && prev.part != null && r.part === prev.part + 1)) carry = null;
      prev = r;
      const cite = { source_id: r.source_id, slug: r.slug };
      const read = ownerMessagesWithCarry(r.body ?? '', r.owner_label!, carry);
      carry = read.carry;
      for (const m of read.messages) {
        if (!opened && m.text) {
          opened = true;
          const k = taskKey(m.text);
          if (k) add(maps.repeat_task, k, conv, c.harness, cite);
        }
        for (const k of messageQuestionKeys(m.text)) add(maps.repeat_question, k, conv, c.harness, cite);
        for (const k of [...m.pastes.map(pasteKey), m.carried]) if (k) add(maps.repasted_context, k, conv, c.harness, cite);
      }
    }
  }
  return {
    conversations: convs.size,
    repeat_question: [...maps.repeat_question.values()].filter(h => h.harnesses.size >= 2),
    repeat_task: [...maps.repeat_task.values()].filter(h => h.conversations.size >= REPEAT_TASK_MIN_CONVERSATIONS),
    repasted_context: [...maps.repasted_context.values()].filter(h => h.conversations.size >= REPASTE_MIN_CONVERSATIONS),
  };
}

/**
 * The archived conversation pages in the window, newest day first, within the row ceiling and, in SQL, the byte
 * ceiling (rows past it never leave the database); `capped` when either cut the read or a body was clipped. Only a
 * page whose speaker_owner marker is trusted (written by a trusted importer for the source's member) is read as the
 * owner's; every other page is speaker-unknown and skipped.
 */
async function readTranscripts(engine: BrainEngine, scope: Scope, vis: Vis, since: Date): Promise<{ signals: TranscriptSignals; capped: boolean }> {
  const rows = await engine.executeRaw<Omit<ConversationRow, 'owner_label' | 'part'> & { part: string | number | null; total: number | string; clipped: boolean }>(
    `SELECT source_id, slug, harness, conversation, day, part, body, total, clipped FROM (
       SELECT q.*, sum(octet_length(q.body)) OVER (ORDER BY q.day DESC, q.slug, q.source_id ROWS UNBOUNDED PRECEDING) AS running,
              count(*) OVER () AS total, char_length(q.body) >= ${BOUNDED_PREFIX_BYTES} AS clipped
         FROM (SELECT p.source_id, p.slug, p.frontmatter->'transcript_archive'->>'harness' AS harness,
                      p.frontmatter->'transcript_archive'->>'conversation_key_hash' AS conversation, p.frontmatter->'transcript_archive'->>'day' AS day,
                      p.frontmatter->'transcript_import'->>'part' AS part,
                      coalesce(${boundedBodyPrefixSql('p')}, '') AS body
                 FROM pages p
                WHERE p.type = 'conversation' AND p.deleted_at IS NULL AND ${srcSql('p', 1)} AND ${visSql(vis, 'p')}
                  AND p.frontmatter->'transcript_archive'->>'day' >= $2
                ORDER BY p.frontmatter->'transcript_archive'->>'day' DESC, p.slug, p.source_id LIMIT ${CONVERSATION_CAP}) q) w
      WHERE running <= $3 ORDER BY day DESC, slug, source_id`, [srcParam(scope), since.toISOString().slice(0, 10), TRANSCRIPT_BYTES_CAP]);
  const total = Number(rows[0]?.total ?? 0);
  const capped = total >= CONVERSATION_CAP || rows.length < total || rows.some(r => r.clipped);
  const owners = new Map((await readSpeakerOwners(engine, rows)).filter(o => o.status === 'trusted').map(o => [`${o.source_id}\u0000${o.slug}`, o.marker!.label]));
  const kept = rows.map(r => ({ source_id: r.source_id, slug: r.slug, harness: r.harness, conversation: r.conversation, day: r.day, part: r.part !== null && Number.isInteger(Number(r.part)) ? Number(r.part) : null, body: r.body, owner_label: owners.get(`${r.source_id}\u0000${r.slug}`) ?? null }));
  return { signals: transcriptSignals(kept), capped };
}

function transcriptFound(hits: TranscriptHit[], read: number, capped: boolean, days: number): Found {
  const cites: Cite[] = [];
  for (const h of hits) for (const c of h.conversations.values()) addCite(cites, c);
  const repeats = hits.reduce((n, h) => n + h.conversations.size - 1, 0);
  return { count: hits.length, cites, units: perWeek(repeats, days), capped, read };
}

/** The open-loop types behind each loop signal. */
export const LOOP_TYPES: Partial<Record<ProposeSignal, string[]>> = { waiting_on_you: ['commitment_owed_by_me', 'decision_pending'], owe_reply: ['unanswered_inbound'] };

/**
 * The pages an accepted job works on: for loop jobs the oldest open items in the window (explicit order, stable
 * tie-break, the caller's own read policy), each with the ids of its open loops; for the others the given pages.
 */
export async function firstUnitItems(engine: BrainEngine, signal: ProposeSignal, cites: Cite[], opts: { days?: number; now?: Date; sourceIds?: string[] | null; forCaller?: boolean; limit?: number; dedupeWaiting?: boolean } = {}): Promise<JobItem[]> {
  const limit = opts.limit ?? 3;
  const types = LOOP_TYPES[signal];
  if (!types) return cites.slice(0, limit);
  const vis: Vis = opts.forCaller ? privatePagesFilterForCaller : null;
  // A thread that also holds a promise the caller can see belongs to waiting_on_you, as in the count.
  const overlap = signal === 'owe_reply' && opts.dedupeWaiting !== false
    ? `AND NOT EXISTS (SELECT 1 FROM open_loops w WHERE w.source_id = l.source_id AND w.thread_id = l.thread_id AND w.status = 'open'
         AND w.loop_type = ANY(string_to_array('${LOOP_TYPES.waiting_on_you!.join(',')}', ',')) AND w.last_activity_at >= $3::timestamptz
         ${vis ? `AND EXISTS (SELECT 1 FROM pages wp WHERE wp.source_id = w.source_id AND wp.slug = w.page_slug AND wp.deleted_at IS NULL AND ${vis('wp')})` : ''})`
    : '';
  const since = new Date((opts.now ?? new Date()).getTime() - clampDays(opts.days ?? PROPOSE_DEFAULT_DAYS) * 86_400_000);
  const gate = vis ? `EXISTS (SELECT 1 FROM pages vp WHERE vp.source_id = l.source_id AND vp.slug = l.page_slug AND vp.deleted_at IS NULL AND ${vis('vp')})` : 'TRUE';
  const rows = await engine.executeRaw<Cite & { id: number | string }>(
    `SELECT l.source_id, l.page_slug AS slug, l.id FROM open_loops l
      WHERE l.status = 'open' AND l.page_slug IS NOT NULL AND l.loop_type = ANY(string_to_array($2::text, ',')) AND l.last_activity_at >= $3::timestamptz AND ${srcSql('l', 1)} AND ${gate} ${overlap}
      ORDER BY l.last_activity_at ASC, l.id ASC LIMIT ${Math.max(limit * 4, 50)}`, [srcParam(opts.sourceIds ?? null), types.join(','), since.toISOString()]);
  const out: Array<Cite & { loop_ids: number[] }> = [];
  for (const r of rows) {
    const seen = out.find(c => c.slug === r.slug && c.source_id === r.source_id);
    if (seen) seen.loop_ids.push(Number(r.id));
    else if (out.length < limit) out.push({ source_id: r.source_id, slug: r.slug, loop_ids: [Number(r.id)] });
  }
  return out;
}

type Transcripts = () => Promise<{ signals: TranscriptSignals; capped: boolean }>;

/**
 * One detector, by signal. `scope` null reads every source (the owner's own lanes); else the caller's sources.
 * The conversation signals share `transcripts`, one read of the archive per proposal run.
 */
async function detect(engine: BrainEngine, signal: ProposeSignal, scope: Scope, now: Date, days: number, vis: Vis, transcripts: Transcripts): Promise<Found> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const fromTranscripts = async (s: 'repeat_question' | 'repeat_task' | 'repasted_context') => {
    const t = await transcripts();
    return transcriptFound(t.signals[s], t.signals.conversations, t.capped, days);
  };
  switch (signal) {
    case 'waiting_on_you': return loopSignal(engine, scope, vis, since, LOOP_TYPES.waiting_on_you!, r => r.counterparty_email ?? r.counterparty_slug ?? `loop:${r.id}`);
    case 'owe_reply': return loopSignal(engine, scope, vis, since, LOOP_TYPES.owe_reply!, r => r.thread_id ?? r.page_slug ?? `loop:${r.id}`);
    case 'meeting_prep': return meetingPrep(engine, scope, vis, now, days);
    case 'repeat_question': return fromTranscripts('repeat_question');
    case 'bulk_senders': return bulkSenders(engine, scope, vis, since, days);
    case 'repeat_task': return fromTranscripts('repeat_task');
    case 'repasted_context': return fromTranscripts('repasted_context');
  }
}

export function clampDays(days: unknown): number {
  const n = typeof days === 'number' ? days : Number(days);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, PROPOSE_MAX_DAYS) : PROPOSE_DEFAULT_DAYS;
}

export interface ResolverOpts { home?: string; env?: NodeJS.ProcessEnv }

/**
 * The skill an installed catalog declares for one signal (`gbrain_jobs`) whose requirements the brain meets, first in
 * catalog and index order, or null. `met` answers each requirement once per run.
 */
async function declaredSkillFor(signal: ProposeSignal, declared: readonly DeclaredJob[], met: (r: SkillJobRequirement) => Promise<boolean>): Promise<HandledBy & { kind: 'skill' } | null> {
  for (const d of declared) {
    if (d.signal !== signal) continue;
    let ok = true;
    for (const r of d.requires) if (!(await met(r))) { ok = false; break; }
    if (!ok) continue;
    return { kind: 'skill', id: d.id, name: d.name, catalog: d.catalog,
      declared: { requires: d.requires, job: d.job, ...(d.est_minutes_per_unit !== undefined ? { est_minutes_per_unit: d.est_minutes_per_unit } : {}) } };
  }
  return null;
}

/**
 * Whether the brain, in the caller's scope, holds what a declared job requires: a synced Google source reading mail or
 * calendar, or an archived conversation of the owner's (the run's one archive read, shared with the conversation signals).
 */
async function requirementMet(engine: BrainEngine, scope: Scope, transcripts: Transcripts, r: SkillJobRequirement): Promise<boolean> {
  if (r !== 'transcripts') return (await syncedGoogleServices(engine, scope)).has(r);
  return (await transcripts()).signals.conversations > 0;
}

/** The installed skill for one signal through the resolver's word match, or null; never a provider call (d14). */
async function skillFor(signal: ProposeSignal, opts: ResolverOpts): Promise<{ skill: HandledBy & { kind: 'skill' } | null; error?: string }> {
  const { resolveSkills } = await import('../skills/resolver/index.ts');
  const r = await resolveSkills({ message: SIGNAL_LABEL[signal], top_k: 1 }, { ...opts, offline: true, router: false, failOpen: true, deadlineMs: 2000 });
  const top = r.output.suggestions[0];
  return { skill: top ? { kind: 'skill', id: top.id, name: top.name, catalog: top.catalog } : null, ...(r.output.error ? { error: r.output.error.code } : {}) };
}

/**
 * Every job with something to propose, in signal order, plus the signals that found nothing. `items`, when given, is
 * filled with the pages (and loop ids) accepting each presented job would store, and `ranking` with every job found
 * (past the display cap too), ranked, by signal and its count-only sentence.
 */
export async function proposeJobs(engine: BrainEngine, opts: { days?: number; now?: Date; sourceIds?: string[] | null; resolver?: ResolverOpts; forCaller?: boolean; examples?: boolean; settings?: EstimateSettings; maxJobs?: number; items?: Map<ProposeSignal, JobItem[]>; ranking?: Array<{ signal: ProposeSignal; sentence: string }> } = {}): Promise<ProposeResult> {
  const now = opts.now ?? new Date();
  const days = clampDays(opts.days ?? PROPOSE_DEFAULT_DAYS);
  const scope = opts.sourceIds ?? null;
  const decisions = await proposalDecisions(engine);
  const settings = opts.settings ?? await readEstimateSettings(engine, PROPOSE_SIGNALS);
  const vis: Vis = opts.forCaller ? privatePagesFilterForCaller : null;
  const active = PROPOSE_SIGNALS.filter(s => !settings.signalsOff.includes(s));
  const found = new Map<ProposeSignal, Found>();
  let read: ReturnType<Transcripts> | undefined;
  const transcripts: Transcripts = () => (read ??= readTranscripts(engine, scope, vis, new Date(now.getTime() - days * 86_400_000)));
  await Promise.all(active.map(async s => { found.set(s, await detect(engine, s, scope, now, days, vis, transcripts)); }));
  // A thread both owed a reply and holding a promise counts once, toward the job with more minutes per unit.
  const owe = found.get('owe_reply');
  const waiting = found.get('waiting_on_you');
  if (owe?.keyThreads && waiting?.threads) {
    owe.count = owe.units = owe.keyThreads.filter(t => !t || !waiting.threads!.has(t)).length;
    owe.cites = [];
    for (const c of owe.citeThreads ?? []) if (!c.thread || !waiting.threads.has(c.thread)) addCite(owe.cites, c.cite);
  }
  const ranked: Array<Omit<ProposedJob, 'rank' | 'items_hash' | 'offer'>> = [];
  const quiet: ProposeSignal[] = [];
  const quietCapped: ProposeSignal[] = [];
  const { readDeclaredJobs } = await import('../skills/resolver/declared-jobs.ts');
  const declared = active.some(s => found.get(s)!.count > 0) ? readDeclaredJobs({ home: opts.resolver?.home, env: opts.resolver?.env }) : { jobs: [], errors: [] };
  let resolverError: string | undefined = declared.errors[0];
  const answers = new Map<SkillJobRequirement, Promise<boolean>>();
  const met = (r: SkillJobRequirement) => { let a = answers.get(r); if (!a) { a = requirementMet(engine, scope, transcripts, r); answers.set(r, a); } return a; };
  for (const signal of active) {
    const f = found.get(signal)!;
    if (f.count === 0) { quiet.push(signal); if (f.capped) quietCapped.push(signal); continue; }
    let skill = await declaredSkillFor(signal, declared.jobs, met);
    if (!skill) {
      const named = await skillFor(signal, opts.resolver ?? {});
      resolverError ??= named.error;
      skill = named.skill;
    }
    ranked.push({
      signal, count: f.count, sentence: sentenceFor(signal, f.count, days, f.read), cites: f.cites,
      handled_by: skill ?? { kind: 'command', command: CORE_COMMAND[signal] }, fallback_command: CORE_COMMAND[signal],
      decision: decisions[signal]?.decision ?? null,
      estimate: estimateFor(signal, f.units, settings, f.capped),
    });
  }
  ranked.sort((a, b) => nextWeekMinutes(b.estimate) - nextWeekMinutes(a.estimate) || PROPOSE_SIGNALS.indexOf(a.signal) - PROPOSE_SIGNALS.indexOf(b.signal));
  const all = ranked.map((j, i) => ({ ...j, rank: i + 1 }));
  opts.ranking?.push(...all.map(j => ({ signal: j.signal, sentence: j.sentence })));
  const cap = opts.maxJobs ?? PROPOSE_MAX_JOBS;
  const jobs: ProposedJob[] = [];
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
  for (const j of all.slice(0, cap)) {
    const items = await firstUnitItems(engine, j.signal, found.get(j.signal)!.items ?? j.cites, { days, now, sourceIds: scope, forCaller: opts.forCaller, limit: ACCEPT_ITEMS_MAX, dedupeWaiting: !settings.signalsOff.includes('waiting_on_you') });
    opts.items?.set(j.signal, items);
    const items_hash = hash(items);
    jobs.push({ ...j, items_hash, offer: hash([j.signal, days, j.estimate.units, j.estimate.minutes, j.estimate.hourly_usd ?? null, items_hash]) });
  }
  if (opts.examples && !opts.forCaller) await attachExamples(engine, jobs);
  const more = all.slice(cap).map(j => ({ signal: j.signal, count: j.count, rank: j.rank }));
  const wider = days < 30 ? ['gbrain', 'propose', '--days', '30'] : ['gbrain', 'google', 'setup'];
  return {
    version: 2, days, as_of: now.toISOString(), jobs, more, quiet, quiet_capped: quietCapped, off: settings.signalsOff, settings_ignored: settings.ignored,
    skill_jobs_ignored: unknownSignalJobs(declared.jobs),
    resolver: { label: 'fixed', providers: 'off', ...(resolverError ? { error: resolverError } : {}) },
    ...(jobs.length ? {} : { empty: { code: 'propose_nothing_found' as const, fix: opts.forCaller ? { next: 'tell_user_to_run' as const, command: wider.join(' '), where: 'on the brain host' } : { next: 'run' as const, argv: wider } } }),
  };
}

/** Declared jobs naming a signal this gbrain does not know, once per skill and signal. */
function unknownSignalJobs(declared: readonly DeclaredJob[]): ProposeResult['skill_jobs_ignored'] {
  const out: ProposeResult['skill_jobs_ignored'] = [];
  for (const d of declared) if (!isProposeSignal(d.signal) && !out.some(o => o.skill === d.id && o.catalog === d.catalog && o.signal === d.signal)) out.push({ skill: d.id, catalog: d.catalog, signal: d.signal });
  return out;
}

const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;

/** A page title as inert one-line data: escape sequences, bidi controls and markup delimiters removed, capped. */
export function exampleTitle(title: string): string {
  return quoteTitle(title.replace(ANSI, ' ').replace(BIDI, '').replace(/[\u0080-\u009f]/g, ''));
}

/** Titles for the first cited pages of each job, for the owner's own terminal only (never a remote caller). */
async function attachExamples(engine: BrainEngine, jobs: ProposedJob[]): Promise<void> {
  const cited = jobs.flatMap(j => j.cites.slice(0, PROPOSE_MAX_EXAMPLES));
  if (!cited.length) return;
  // By (source_id, slug), so pages_source_slug_key serves it; a concatenated key would read every page.
  const rows = await engine.executeRaw<{ source_id: string; slug: string; title: string | null }>(
    `SELECT p.source_id, p.slug, p.title FROM pages p WHERE p.deleted_at IS NULL AND (p.source_id, p.slug) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [cited.map(c => c.source_id), cited.map(c => c.slug)]);
  const title = new Map(rows.map(r => [`${r.source_id}/${r.slug}`, r.title ?? r.slug]));
  for (const j of jobs) j.examples = j.cites.slice(0, PROPOSE_MAX_EXAMPLES).map(c => ({ slug: c.slug, title: exampleTitle(title.get(`${c.source_id}/${c.slug}`) ?? c.slug) }));
}

/** The services (gmail, calendar, contacts) of Google sources that have finished a sync (the first stamps last_sync_at), in scope. */
async function syncedGoogleServices(engine: BrainEngine, scope: Scope): Promise<Set<string>> {
  const { parseGoogleSourceConfig } = await import('../google/source-config.ts');
  const rows = await engine.executeRaw<{ id: string; config: unknown }>(`SELECT id, config FROM sources WHERE archived IS NOT TRUE AND last_sync_at IS NOT NULL`, []);
  const services = new Set<string>();
  for (const r of rows) {
    const c = typeof r.config === 'string' ? (() => { try { return JSON.parse(r.config as string); } catch { return {}; } })() : r.config; // silent-read-ok: a malformed config is not a google source
    if (!c || typeof c !== 'object' || (c as { kind?: unknown }).kind !== 'google' || (scope && !scope.includes(r.id))) continue;
    for (const s of parseGoogleSourceConfig(c as Record<string, unknown>, '').services) services.add(s);
  }
  return services;
}

/** Whether a Google source has finished a sync. */
const googleSynced = async (engine: BrainEngine) => (await syncedGoogleServices(engine, null)).size > 0;

/** Signals read from Google mail and calendar pages and the loops built from them. */
const MAIL_SIGNALS: ReadonlySet<ProposeSignal> = new Set(['waiting_on_you', 'owe_reply', 'meeting_prep', 'bulk_senders']);

/** How long a cached top job stays fresh enough to offer at session start. */
export const PROPOSAL_CACHE_MAX_AGE_MS = 3 * 86_400_000;

/**
 * Recompute the first-session section's jobs and cache them in the first-session record: every job found (over every
 * source, the default window) with no answer from the owner yet, in proposeJobs' ranked order. Runs only
 * while the suggestion is armed, off the session-start path: after a Google sync, and on `gbrain propose`, which
 * passes the whole ranking its one detector pass already found (proposeJobs' `ranking`, past the display cap too). Only
 * the signal and its count-only sentence are stored.
 */
export async function refreshProposalCache(engine: BrainEngine, opts: { now?: Date; ranking?: ReadonlyArray<{ signal: ProposeSignal; sentence: string }> } = {}): Promise<{ signal: ProposeSignal; sentence: string } | null | 'not_armed'> {
  const now = opts.now ?? new Date();
  if ((await firstSessionStatus(engine, { now })).state !== 'armed') return 'not_armed';
  const decisions = await proposalDecisions(engine);
  // The same ranking as gbrain propose, undecided jobs picked before any cap.
  let ranked = opts.ranking;
  if (!ranked) { const all: Array<{ signal: ProposeSignal; sentence: string }> = []; await proposeJobs(engine, { now, ranking: all }); ranked = all; }
  const jobs = ranked.filter(j => !decisions[j.signal]).map(j => ({ signal: j.signal, sentence: j.sentence }));
  await writeProposalCache(engine, jobs, now);
  return jobs[0] ?? null;
}

/** The session-start read: the first cached job still unanswered, if the cache is fresh and a Google source has synced. No detector runs. */
export async function cachedProposalForFirstSession(engine: BrainEngine, opts: { now?: Date } = {}): Promise<{ signal: string; sentence: string } | null> {
  const cached = await readProposalCache(engine);
  const now = (opts.now ?? new Date()).getTime();
  if (!cached || !(now - Date.parse(cached.at) <= PROPOSAL_CACHE_MAX_AGE_MS)) return null;
  const decisions = await proposalDecisions(engine);
  let synced: boolean | null = null;
  for (const job of cached.jobs) {
    if (!isProposeSignal(job.signal) || decisions[job.signal]) continue;
    // Mail and calendar jobs wait for a finished Google sync; jobs from archived conversations do not.
    if (MAIL_SIGNALS.has(job.signal) && !(synced ??= await googleSynced(engine))) continue;
    return { signal: job.signal, sentence: job.sentence };
  }
  return null;
}

export function isProposeSignal(s: unknown): s is ProposeSignal {
  return typeof s === 'string' && (PROPOSE_SIGNALS as readonly string[]).includes(s);
}

/** Record the owner's accept or decline for one signal in the first-session record, read back before it is reported. */
export async function setProposalDecision(engine: BrainEngine, opts: { signal: ProposeSignal; decision: ProposalDecision; by: StoppedBy; now?: Date }) {
  return decideProposal(engine, opts);
}

export type { ProposalDecision, ProposalState };
