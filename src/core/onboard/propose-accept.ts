/**
 * propose-accept.ts: answering a proposed job and seeing what came of it (onboard --propose, PR 1a).
 *
 *   - Every `gbrain propose` listing on the owner's terminal stores what it printed (onboarding.first_session's
 *     propose_last_list: an id, the window, per entry the signal and the estimate shown), so
 *     `accept <rank> --expect <signal>@<list id>` resolves against the exact list the owner read and keeps the estimate they
 *     saw. MCP propose_jobs stores nothing; propose_decide takes the window the caller listed with.
 *   - Accepting is a transition: the first accept stores the estimate and the job's own items, unchanged by repeats.
 *   - Accept returns a read-only first-unit brief (page refs and an instruction, never page text) on the CLI and MCP.
 *   - Status measures progress on the accepted job's own items only, then lists the ledger actions an agent logged with
 *     approval rule propose:<signal>. Nothing is summed across jobs.
 */
import { randomUUID } from 'node:crypto';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { decideProposal, proposalDecisions, readProposeListReceipt, writeProposeListReceipt, type ProposalDecision, type ProposalState, type StoppedBy } from './first-session.ts';
import { CORE_COMMAND, LOOP_TYPES, PROPOSE_DEFAULT_DAYS, PROPOSE_SIGNALS, firstUnitItems, isProposeSignal, proposeJobs, type Cite, type ProposeResult, type ProposeSignal } from './propose.ts';
import type { Estimate } from './propose-estimate.ts';

/** The most page refs an accepted job stores for status to measure. */
export const ACCEPT_ITEMS_MAX = 100;

/** How long a printed list stays good for `accept <rank>`. */
export const PROPOSE_LIST_MAX_AGE_MS = 3 * 86_400_000;

/** Store what a listing printed; best-effort (a failed write leaves rank accepts refusing as stale). */
export async function recordProposeList(engine: BrainEngine, r: ProposeResult, now = new Date()): Promise<string | null> {
  const list_id = randomUUID().slice(0, 8);
  const entries = [...r.jobs.map(j => ({ signal: j.signal, estimate: j.estimate })), ...r.more.map(m => ({ signal: m.signal, estimate: null }))];
  try {
    return (await writeProposeListReceipt(engine, { list_id, at: now.toISOString(), days: r.days, entries })) ? list_id : null;
  } catch { return null; } // silent-read-ok: the receipt only enables accept by rank, which then refuses as stale
}

export type ProposeTarget =
  | { ok: true; signal: ProposeSignal; rank: number | null; days: number; estimate: Estimate | null; list_id: string | null }
  | { ok: false; code: 'invalid_params' | 'propose_list_stale' | 'propose_list_changed'; message: string; suggestion: string };

/**
 * Resolve `accept|decline <signal|rank> [--expect <signal>[@<list id>]]` against the last printed list. Reads only.
 * With a list id, the answer binds to that exact listing (window, rate and estimate), not just to the signal at that rank.
 */
export async function resolveProposeTarget(engine: BrainEngine, raw: string | undefined, expectArg?: string, now = new Date()): Promise<ProposeTarget> {
  const signals = PROPOSE_SIGNALS.join(', ');
  const [expect, expectList] = expectArg === undefined ? [undefined, undefined] : expectArg.split('@', 2) as [string, string | undefined];
  if (expect !== undefined && (!isProposeSignal(expect) || (expectArg!.includes('@') && !/^[0-9a-f]{8}$/.test(expectList ?? '')))) {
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
    return { ok: true, signal: raw, rank: null, days: entry ? list!.days : PROPOSE_DEFAULT_DAYS, estimate: entry?.estimate ?? null, list_id: entry ? list!.list_id : null };
  }
  if (!raw || !/^[1-9][0-9]{0,2}$/.test(raw)) return { ok: false, code: 'invalid_params', message: `Name the job by its rank in the list or by its signal; nothing was recorded.`, suggestion: `For example gbrain propose accept 1 --expect owe_reply, or one of ${signals}.` };
  const rank = Number(raw);
  if (!fresh) return { ok: false, code: 'propose_list_stale', message: `There is no ranked list from the last 3 days, so rank ${rank} names no job; nothing was recorded.`, suggestion: 'Run gbrain propose, then answer from the list it prints, or pass the signal instead of the rank.' };
  const entry = list!.entries[rank - 1];
  if (!entry || !isProposeSignal(entry.signal)) return { ok: false, code: 'invalid_params', message: `The last list has ${list!.entries.length} jobs, so rank ${rank} names none; nothing was recorded.`, suggestion: `Run gbrain propose --days ${list!.days} and choose again.` };
  if (expect && expect !== entry.signal) return { ok: false, code: 'propose_list_changed', message: `Rank ${rank} in the last printed list is ${entry.signal}, not ${expect}: a newer listing replaced the one you read. Nothing was recorded.`, suggestion: `Run gbrain propose --days ${list!.days} and choose again, or pass the signal: gbrain propose accept ${expect}.` };
  return { ok: true, signal: entry.signal, rank, days: list!.days, estimate: entry.estimate, list_id: list!.list_id };
}

/** The listed job's count no longer matches the brain (new mail, a closed loop, a meeting that passed): nothing is recorded. */
export class ProposeOfferChanged extends Error {
  constructor(readonly listed: number, readonly current: number) { super(`listed ${listed}, now ${current}`); }
}

export interface FirstUnitBrief {
  /** Always true: the brief changes nothing; the agent acts on it and the owner reviews. */
  preview: true;
  signal: ProposeSignal;
  action: string;
  /** Page refs only (never titles or text); for a remote caller, only pages it may read. */
  items: Cite[];
  command: string;
}

const BRIEF_ACTION: Record<ProposeSignal, string> = {
  owe_reply: 'Draft a reply to each of these threads, oldest first, for the owner to review. Send nothing.',
  waiting_on_you: 'For each of these, draft the follow-up the person is waiting on, for the owner to review. Send nothing.',
  meeting_prep: 'Write a prep brief for the next meeting in this series (open loops, last notes, decisions due) and save it as a page.',
  bulk_senders: 'Preview muting the sender of each of these threads with the dry run below, and mute only after the owner agrees.',
  repeat_question: 'Ask the owner once for the answer to the repeated question in these conversations, then save it so every agent can recall it.',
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
 * is one, else as found now) and the job's items, then returns the first-unit brief.
 */
export async function answerProposal(engine: BrainEngine, opts: {
  signal: ProposeSignal; decision: ProposalDecision; by: StoppedBy; rank?: number | null; days?: number; estimate?: Estimate | null;
  now?: Date; sourceIds?: string[] | null; forCaller?: boolean;
}): Promise<ProposalAnswer> {
  const days = opts.days ?? PROPOSE_DEFAULT_DAYS;
  let estimate: Estimate | null = opts.estimate ?? null;
  let items: Cite[] = [];
  let current: Estimate | null = null;
  if (opts.decision === 'accepted') {
    const r = await proposeJobs(engine, { days, now: opts.now, sourceIds: opts.sourceIds, forCaller: opts.forCaller });
    const job = r.jobs.find(j => j.signal === opts.signal);
    // A listed estimate is kept only while it still describes the pages that will be stored with it.
    if (opts.estimate && (job?.estimate.units ?? 0) !== opts.estimate.units && (await proposalDecisions(engine))[opts.signal]?.decision !== 'accepted') {
      throw new ProposeOfferChanged(opts.estimate.units, job?.estimate.units ?? 0);
    }
    estimate ??= job?.estimate ?? null;
    current = job?.estimate ?? null;
    items = await firstUnitItems(engine, opts.signal, job?.cites ?? [], { days, now: opts.now, sourceIds: opts.sourceIds, forCaller: opts.forCaller, limit: ACCEPT_ITEMS_MAX, dedupeWaiting: !r.off.includes('waiting_on_you') });
  }
  const d = await decideProposal(engine, { signal: opts.signal, decision: opts.decision, by: opts.by, now: opts.now, estimate, items });
  const state = d.state;
  const out: ProposalAnswer = {
    signal: opts.signal, decision: opts.decision, verified: d.verified, already: d.already, rank: opts.rank ?? null,
    // A remote caller sees the estimate under its own scope, never one stored from the owner's wider view or rate.
    estimate: state?.decision !== 'accepted' ? null : opts.forCaller ? current : state.estimate ?? null, accepted_at: state?.decision === 'accepted' ? state.at : null,
  };
  if (opts.decision === 'accepted') out.brief = { preview: true, signal: opts.signal, action: BRIEF_ACTION[opts.signal], items: items.slice(0, opts.signal === 'meeting_prep' ? 1 : 3), command: CORE_COMMAND[opts.signal] };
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

async function measure(engine: BrainEngine, signal: ProposeSignal, st: ProposalState): Promise<Measured> {
  const items = st.items ?? [];
  const what = MEASURE_WHAT[signal];
  if (!what) return { status: 'not_measured', why: 'gbrain does not measure this job yet; the logged line shows what agents recorded' };
  if (!items.length) return { status: 'not_measured', why: 'no items were stored when this job was accepted' };
  try {
    const types = LOOP_TYPES[signal];
    const rows = types
      ? await engine.executeRaw<{ ref: string }>(
        `SELECT DISTINCT (l.source_id || '/' || l.page_slug) AS ref FROM open_loops l
          WHERE l.status = 'done' AND l.closed_at >= $3::timestamptz AND l.loop_type = ANY(string_to_array($2::text, ','))
            AND (l.source_id || '/' || l.page_slug) = ANY(string_to_array($1::text, chr(31)))`, [refs(items), types.join(','), st.at])
      : await engine.executeRaw<{ ref: string }>(
        `SELECT DISTINCT (t.source_id || '/' || t.slug) AS ref FROM links k JOIN pages f ON f.id = k.from_page_id JOIN pages t ON t.id = k.to_page_id
          WHERE f.deleted_at IS NULL AND t.deleted_at IS NULL AND f.type NOT IN ('meeting', 'email', 'conversation') AND f.created_at >= $2::timestamptz
            AND CASE WHEN t.frontmatter->>'start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?)?$'
                     THEN f.created_at < (t.frontmatter->>'start')::timestamptz ELSE FALSE END
            AND (t.source_id || '/' || t.slug) = ANY(string_to_array($1::text, chr(31)))`, [refs(items), st.at]);
    return { status: 'measured', done: rows.length, of: items.length, what };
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
