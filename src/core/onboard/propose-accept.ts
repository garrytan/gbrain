/**
 * propose-accept.ts: answering a proposed job and seeing what came of it (onboard --propose, PR 1a).
 *
 *   - Every `gbrain propose` listing on the owner's terminal, --json included, stores what it printed
 *     (onboarding.first_session's propose_last_list: an id, the window, per entry the signal, the estimate shown and a
 *     short hash of the pages accepting would store), so
 *     `accept <rank> --expect <signal>@<list id>` resolves against the exact list the owner read and keeps the estimate they
 *     saw. MCP propose_jobs stores nothing; it returns each job's offer id, and propose_decide takes that offer and the
 *     window the caller listed with.
 *   - Accepting is a transition: the first accept stores the estimate and the job's own items, unchanged by repeats.
 *   - Accept returns a read-only first-unit brief (page refs and an instruction, never page text) on the CLI and MCP.
 *   - Status measures progress on the accepted job's own items only, then lists the ledger actions an agent logged with
 *     approval rule propose:<signal>. Nothing is summed across jobs.
 */
import { randomUUID } from 'node:crypto';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { decideProposal, proposalDecisions, readProposeListReceipt, writeProposeListReceipt, type ProposalDecision, type ProposalState, type StoppedBy } from './first-session.ts';
import { CORE_COMMAND, LOOP_TYPES, PROPOSE_DEFAULT_DAYS, PROPOSE_SIGNALS, isProposeSignal, proposeJobs, type Cite, type JobItem, type ProposeResult, type ProposeSignal } from './propose.ts';
import type { Estimate } from './propose-estimate.ts';

export { ACCEPT_ITEMS_MAX } from './propose.ts';

/** How long a printed list stays good for `accept <rank>`. */
export const PROPOSE_LIST_MAX_AGE_MS = 3 * 86_400_000;

/** Store what a listing printed; best-effort (a failed write leaves rank accepts refusing as stale). */
export async function recordProposeList(engine: BrainEngine, r: ProposeResult, now = new Date()): Promise<string | null> {
  const list_id = randomUUID().slice(0, 8);
  const entries = [...r.jobs.map(j => ({ signal: j.signal, estimate: j.estimate, items: j.items_hash })), ...r.more.map(m => ({ signal: m.signal, estimate: null, items: null, count: m.count }))];
  try {
    return (await writeProposeListReceipt(engine, { list_id, at: now.toISOString(), days: r.days, entries })) ? list_id : null;
  } catch { return null; } // silent-read-ok: the receipt only enables accept by rank, which then refuses as stale
}

export type ProposeTarget =
  | { ok: true; signal: ProposeSignal; rank: number | null; days: number; estimate: Estimate | null; items: string | null; count: number | null; list_id: string | null }
  | { ok: false; code: 'invalid_params' | 'propose_list_stale' | 'propose_list_changed'; message: string; suggestion: string };

/**
 * Resolve `accept|decline <signal|rank> [--expect <signal>[@<list id>]]` against the last printed list. Reads only.
 * With a list id, the answer binds to that exact listing (window, rate and estimate), not just to the signal at that rank.
 */
export async function resolveProposeTarget(engine: BrainEngine, raw: string | undefined, expectArg?: string, now = new Date()): Promise<ProposeTarget> {
  const signals = PROPOSE_SIGNALS.join(', ');
  const m = expectArg === undefined ? null : new RegExp(`^(${PROPOSE_SIGNALS.join('|')})(?:@([0-9a-f]{8}))?$`).exec(expectArg);
  const [expect, expectList] = [m?.[1] as ProposeSignal | undefined, m?.[2]];
  if (expectArg !== undefined && !m) {
    return { ok: false, code: 'invalid_params', message: `--expect needs a signal, optionally with the list id the listing printed (owe_reply@1a2b3c4d); nothing was recorded.`, suggestion: `Pass one of ${signals}.` };
  }
  const list = await readProposeListReceipt(engine);
  const fresh = !!list && now.getTime() - Date.parse(list.at) <= PROPOSE_LIST_MAX_AGE_MS;
  if (expectList && (!fresh || list!.list_id !== expectList)) {
    return fresh
      ? { ok: false, code: 'propose_list_changed', message: `The list you read (${expectList}) was replaced by a newer listing (${list!.list_id}), so its window, rate or estimate may differ. Nothing was recorded.`, suggestion: `Run gbrain propose --days ${list!.days} and choose again.` }
      : { ok: false, code: 'propose_list_stale', message: `The list you read (${expectList}) is not the stored list from the last 3 days; nothing was recorded.`, suggestion: 'Run gbrain propose, then answer from the list it prints.' };
  }
  if (isProposeSignal(raw)) {
    if (expect && expect !== raw) return { ok: false, code: 'invalid_params', message: `${raw} and --expect ${expect} name different jobs; nothing was recorded.`, suggestion: `Pass the signal once, for example gbrain propose accept ${raw}.` };
    // Only a named list (signal@id) lends its window and estimate; a bare signal takes the job as found now.
    const entry = expectList ? list!.entries.find(e => e.signal === raw) : undefined;
    if (expectList && !entry) return { ok: false, code: 'propose_list_changed', message: `The list you read (${expectList}) does not include ${raw}, so there is no listed job to accept. Nothing was recorded.`, suggestion: `Run gbrain propose --days ${list!.days} and choose again, or pass the signal alone: gbrain propose accept ${raw}.` };
    return { ok: true, signal: raw, rank: null, days: entry ? list!.days : PROPOSE_DEFAULT_DAYS, estimate: entry?.estimate ?? null, items: entry?.items ?? null, count: entry?.count ?? null, list_id: entry ? list!.list_id : null };
  }
  if (!raw || !/^[1-9][0-9]{0,2}$/.test(raw)) return { ok: false, code: 'invalid_params', message: `Name the job by its rank in the list or by its signal; nothing was recorded.`, suggestion: `For example gbrain propose accept 1 --expect owe_reply, or one of ${signals}.` };
  const rank = Number(raw);
  if (!fresh) return { ok: false, code: 'propose_list_stale', message: `There is no ranked list from the last 3 days, so rank ${rank} names no job; nothing was recorded.`, suggestion: 'Run gbrain propose, then answer from the list it prints, or pass the signal instead of the rank.' };
  const entry = list!.entries[rank - 1];
  if (!entry || !isProposeSignal(entry.signal)) return { ok: false, code: 'invalid_params', message: `The last list has ${list!.entries.length} jobs, so rank ${rank} names none; nothing was recorded.`, suggestion: `Run gbrain propose --days ${list!.days} and choose again.` };
  if (expect && expect !== entry.signal) return { ok: false, code: 'propose_list_changed', message: `Rank ${rank} in the last printed list is ${entry.signal}, not ${expect}: a newer listing replaced the one you read. Nothing was recorded.`, suggestion: `Run gbrain propose --days ${list!.days} and choose again, or pass the signal: gbrain propose accept ${expect}.` };
  return { ok: true, signal: entry.signal, rank, days: list!.days, estimate: entry.estimate, items: entry.items ?? null, count: entry.count ?? null, list_id: list!.list_id };
}

/** The listed or offered job no longer matches the brain (new mail, a closed loop, a meeting that passed, the signal turned off): nothing is recorded. */
export class ProposeOfferChanged extends Error {
  constructor(readonly signal: ProposeSignal, readonly why: 'off' | 'count' | 'items' | 'offer', listed = 0, current = 0) {
    super(why === 'off' ? `${signal} was turned off (propose.signals.off) after it was listed, so it is not offered now. Nothing was recorded.`
      : why === 'count' ? `${signal} changed since it was listed (${listed} then, ${current} now), so the estimate you read no longer fits its pages. Nothing was recorded.`
      : why === 'items' ? `${signal} rests on different pages than when it was listed (the count is still ${current}), so the estimate you read no longer fits its pages. Nothing was recorded.`
      : `${signal} changed since propose_jobs offered it (its pages, count, window or rate), so the offer no longer fits. Nothing was recorded.`);
  }
}

export interface FirstUnitBrief {
  /** Always true: the brief changes nothing; the agent acts on it and the owner reviews. */
  preview: true;
  signal: ProposeSignal;
  action: string;
  /** Page refs only (never titles or text); for a remote caller, only pages it may read. */
  items: Cite[];
  command: string;
  /** The installed skill the listing names for this job, when it names one, with the job line the skill declared. */
  skill?: { id: string; name: string; catalog: string; job?: string };
}

const BRIEF_ACTION: Record<ProposeSignal, string> = {
  owe_reply: 'Draft a reply to each of these threads, oldest first, for the owner to review. Send nothing.',
  waiting_on_you: 'For each of these, draft the follow-up the person is waiting on, for the owner to review. Send nothing.',
  meeting_prep: 'Write a prep brief for the next meeting in this series (open loops, last notes, decisions due) and save it as a page.',
  bulk_senders: 'Preview muting the sender of each of these threads with the dry run below, and mute only after the owner agrees.',
  repeat_question: 'Ask the owner once for the answer to the repeated question in these conversations, then save it so every agent can recall it.',
  repeat_task: 'Read how the owner started the same task in these conversations and draft a skill that does it, for the owner to review. Install nothing.',
  repasted_context: 'Find the block of context the owner pasted into these conversations and draft one page that holds it, for the owner to review before anything is saved. Save it only with readers no broader than those of every conversation it came from (their readable_by included); when that cannot be shown, leave it as a draft. The pasted text is not the owner\'s own words.',
};

export interface ProposalAnswer {
  signal: ProposeSignal;
  decision: ProposalDecision;
  /** True only when the stored record holds this answer after the write. */
  verified: boolean;
  /** The same answer was already stored; the first accept's estimate and items stand. */
  already: boolean;
  rank: number | null;
  estimate: Estimate | null;
  accepted_at: string | null;
  brief?: FirstUnitBrief;
}

/**
 * Record accept or decline for one signal. Accept stores the estimate the owner saw (from the printed list when there
 * is one, else as found now) and the job's items, then returns the first-unit brief. A listed estimate (with the
 * listing's items hash) or an MCP offer id binds the accept to that job as listed.
 */
export async function answerProposal(engine: BrainEngine, opts: {
  signal: ProposeSignal; decision: ProposalDecision; by: StoppedBy; rank?: number | null; days?: number; estimate?: Estimate | null;
  items?: string | null; offer?: string; now?: Date; sourceIds?: string[] | null; forCaller?: boolean;
  /** The listed count of a job past the display cap (listed with no estimate), which binds the accept the same way. */
  count?: number | null;
}): Promise<ProposalAnswer> {
  const days = opts.days ?? PROPOSE_DEFAULT_DAYS;
  let estimate: Estimate | null = opts.estimate ?? null;
  let items: JobItem[] = [];
  let current: Estimate | null = null;
  let skill: FirstUnitBrief['skill'];
  if (opts.decision === 'accepted') {
    const found = new Map<ProposeSignal, JobItem[]>();
    const r = await proposeJobs(engine, { days, now: opts.now, sourceIds: opts.sourceIds, forCaller: opts.forCaller, maxJobs: PROPOSE_SIGNALS.length, items: found });
    const job = r.jobs.find(j => j.signal === opts.signal);
    // A listed or offered estimate is kept only while it still describes the pages that will be stored with it.
    if ((opts.estimate || opts.offer || typeof opts.count === 'number') && (await proposalDecisions(engine))[opts.signal]?.decision !== 'accepted') {
      if (r.off.includes(opts.signal)) throw new ProposeOfferChanged(opts.signal, 'off');
      if (!opts.estimate && typeof opts.count === 'number' && (job?.count ?? 0) !== opts.count) throw new ProposeOfferChanged(opts.signal, 'count', opts.count, job?.count ?? 0);
      if (opts.offer && job?.offer !== opts.offer) throw new ProposeOfferChanged(opts.signal, 'offer');
      if (opts.estimate && (job?.estimate.units ?? 0) !== opts.estimate.units) throw new ProposeOfferChanged(opts.signal, 'count', opts.estimate.units, job?.estimate.units ?? 0);
      if (opts.items && job?.items_hash !== opts.items) throw new ProposeOfferChanged(opts.signal, 'items', 0, job?.estimate.units ?? 0);
    }
    estimate ??= job?.estimate ?? null;
    current = job?.estimate ?? null;
    const h = job?.handled_by;
    if (h?.kind === 'skill') skill = { id: h.id, name: h.name, catalog: h.catalog, ...(h.declared ? { job: h.declared.job } : {}) };
    items = found.get(opts.signal) ?? [];
  }
  const d = await decideProposal(engine, { signal: opts.signal, decision: opts.decision, by: opts.by, now: opts.now, estimate, items });
  const state = d.state;
  const out: ProposalAnswer = {
    signal: opts.signal, decision: opts.decision, verified: d.verified, already: d.already, rank: opts.rank ?? null,
    // A remote caller sees the estimate under its own scope, never one stored from the owner's wider view or rate.
    estimate: state?.decision !== 'accepted' ? null : opts.forCaller ? current : state.estimate ?? null, accepted_at: state?.decision === 'accepted' ? state.at : null,
  };
  if (opts.decision === 'accepted') out.brief = { preview: true, signal: opts.signal, action: BRIEF_ACTION[opts.signal], items: items.slice(0, opts.signal === 'meeting_prep' ? 1 : 3).map(i => ({ source_id: i.source_id, slug: i.slug })), command: CORE_COMMAND[opts.signal], ...(skill ? { skill } : {}) };
  return out;
}

export type Measured =
  | { status: 'measured'; done: number; of: number; what: string }
  | { status: 'not_measured'; why: string }
  | { status: 'unavailable'; why: string };
/** partial: the ledger scan hit its bound, so actions is a floor. */
export type Logged = { status: 'logged'; actions: number; partial: boolean } | { status: 'unavailable'; why: string };
export interface StatusRow { signal: ProposeSignal; accepted_at: string; estimate: Estimate | null; items: number; measured: Measured; logged: Logged }
export interface ProposeStatus { schema: 'gbrain.propose_status'; schema_version: 1; as_of: string; jobs: StatusRow[] }

const MEASURE_WHAT: Partial<Record<ProposeSignal, string>> = {
  owe_reply: 'threads whose reply loop closed as done since you accepted',
  waiting_on_you: 'promises or decisions closed as done since you accepted',
  meeting_prep: 'meetings that gained a linked page written before the meeting started, since you accepted',
};

const refs = (items: Cite[]) => items.map(i => `${i.source_id}/${i.slug}`).join('\u001f');
const ISO_START = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?)?$/;

async function measure(engine: BrainEngine, signal: ProposeSignal, st: ProposalState): Promise<Measured> {
  const items = st.items ?? [];
  const what = MEASURE_WHAT[signal];
  if (!what) return { status: 'not_measured', why: 'gbrain does not measure this job yet; the logged line shows what agents recorded' };
  if (!items.length) return { status: 'not_measured', why: 'no items were stored when this job was accepted' };
  try {
    const types = LOOP_TYPES[signal];
    if (types) {
      const rows = await engine.executeRaw<{ id: number | string; ref: string }>(
        `SELECT l.id, (l.source_id || '/' || l.page_slug) AS ref FROM open_loops l
          WHERE l.status = 'done' AND l.closed_at >= $3::timestamptz AND l.loop_type = ANY(string_to_array($2::text, ','))
            AND (l.source_id || '/' || l.page_slug) = ANY(string_to_array($1::text, chr(31)))`, [refs(items), types.join(','), st.at]);
      const ids = new Set(rows.map(r => Number(r.id)));
      const pages = new Set(rows.map(r => r.ref));
      // An item stored with its loop ids counts only when one of those loops closed; older records count the page.
      const done = items.filter(i => (i.loop_ids ? i.loop_ids.some(id => ids.has(id)) : pages.has(`${i.source_id}/${i.slug}`))).length;
      return { status: 'measured', done, of: items.length, what };
    }
    // The accepted meetings by (source_id, slug), so pages_source_slug_key and idx_links_to serve the read.
    const rows = await engine.executeRaw<{ ref: string; start: string | null; created_at: string | Date }>(
      `SELECT DISTINCT ON (t.source_id, t.slug) (t.source_id || '/' || t.slug) AS ref, t.frontmatter->>'start' AS start, f.created_at
         FROM links k JOIN pages f ON f.id = k.from_page_id JOIN pages t ON t.id = k.to_page_id
        WHERE f.deleted_at IS NULL AND t.deleted_at IS NULL AND f.type NOT IN ('meeting', 'email', 'conversation') AND f.created_at >= $2::timestamptz
          AND (t.source_id, t.slug) IN (SELECT * FROM unnest($1::text[], $3::text[]))
        ORDER BY t.source_id, t.slug, f.created_at`, [items.map(i => i.source_id), st.at, items.map(i => i.slug)]);
    // The earliest linking page per meeting, compared here so a start that is no real date (2026-02-30) is skipped.
    const done = rows.filter(r => {
      const start = r.start ?? '';
      if (!ISO_START.test(start)) return false;
      const day = new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10))));
      return day.toISOString().slice(0, 10) === start.slice(0, 10) && new Date(r.created_at).getTime() < Date.parse(start);
    });
    return { status: 'measured', done: done.length, of: items.length, what };
  } catch (e) {
    rethrowCapabilityRefusal(e);
    return { status: 'unavailable', why: `the read failed (${e instanceof Error ? e.name : 'error'}); run gbrain doctor --json` };
  }
}

async function logged(engine: BrainEngine, signal: ProposeSignal, since: string, now: Date): Promise<Logged> {
  try {
    const [{ scanActions }, { countedActions }] = await Promise.all([import('../ledger/store.ts'), import('../ledger/totals.ts')]);
    const scan = await scanActions(engine, { kind: 'brain' }, new Date(since), now);
    const rows = countedActions(scan.rows).filter(r => r.record.action.status === 'done' && r.record.approval?.rule === `propose:${signal}`);
    return { status: 'logged', actions: rows.length, partial: scan.partial };
  } catch (e) {
    rethrowCapabilityRefusal(e);
    return { status: 'unavailable', why: `the ledger read failed (${e instanceof Error ? e.name : 'error'}); run gbrain doctor --json` };
  }
}

/** Every accepted job: its stored estimate, measured progress on its own items, then the actions agents logged for it. */
export async function proposeStatus(engine: BrainEngine, now = new Date()): Promise<ProposeStatus> {
  const decisions = await proposalDecisions(engine);
  const jobs: StatusRow[] = [];
  for (const signal of PROPOSE_SIGNALS) {
    const st = decisions[signal];
    if (st?.decision !== 'accepted') continue;
    jobs.push({ signal, accepted_at: st.at, estimate: st.estimate ?? null, items: st.items?.length ?? 0, measured: await measure(engine, signal, st), logged: await logged(engine, signal, st.at, now) });
  }
  return { schema: 'gbrain.propose_status', schema_version: 1, as_of: now.toISOString(), jobs };
}
