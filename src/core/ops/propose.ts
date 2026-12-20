/**
 * Lane 5 (O2): onboarding job proposals for agents. propose_jobs reads (read scope) the ranked, priced jobs
 * src/core/onboard/propose.ts finds and writes nothing; propose_decide records the owner's accept or decline for one
 * signal in the first-session record (write scope, no new grant), reads it back, and on accept returns the same
 * read-only first-unit brief the CLI prints (page refs only). Both answer only the install's owner (callerIsInstallOwner:
 * the trusted local CLI, a stdio server bound to no member or to the owner, or a credential bound to the owner
 * member); anyone else gets propose_owner_only and nothing is read or changed. An unexpected failure returns
 * propose_unexpected with a reference id logged on the host, never a path or the raw cause. The CLI front door is
 * `gbrain propose` (src/commands/propose.ts); these ops are hidden there. Never import from '../operations.ts' here (cycle).
 */
import { randomUUID } from 'node:crypto';
import { OperationError, opError, type Operation, type OperationContext } from './contract.ts';
import { rejectDryRun } from './op-fix.ts';
import { PROPOSE_SIGNALS } from '../onboard/propose-signals.ts';
import { StructuredAgentError } from '../errors.ts';
import { GBrainError } from '../types.ts';
import { classifyPgAccessError } from '../pg-access-classify.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';

/**
 * The owner's own unnarrowed view: the install's owner, and for a remote call no audience it speaks for, no attested
 * actor and no labelled-only grant (an owner credential narrowed to a group would otherwise see the owner's pages).
 */
async function requireOwner(ctx: OperationContext, action: string): Promise<void> {
  const { callerIsInstallOwner } = await import('./onboarding.ts');
  const { currentCallerAccess } = await import('../search/private-visibility.ts');
  const acc = currentCallerAccess();
  const narrowed = appliesRemoteReadPolicy(ctx.remote) && (!!acc.audience?.length || !!acc.actor || acc.labelledOnly);
  if (!narrowed && await callerIsInstallOwner(ctx)) return;
  throw opError('propose_owner_only', `Only the owner of this install can ${action} job proposals, and this connection is not bound to the owner, so nothing was ${action === 'read' ? 'read' : 'changed'}.`,
    'Ask the brain owner to run gbrain propose on the brain host.', { why: 'Job proposals read the owner\'s mail, calendar, open loops and agent history; a member-bound connection never sees them.' });
}

/**
 * Known refusals and classified failures (typed gbrain errors, database faults the dispatcher maps to a repair step)
 * pass through; anything else is logged on the host under a reference id the caller gets instead.
 */
async function guarded<T>(op: string, effects: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof OperationError || e instanceof StructuredAgentError || e instanceof GBrainError) throw e;
    if (classifyPgAccessError(e).reason !== 'unknown') throw e;
    const ref = randomUUID().slice(0, 12);
    console.error(`[gbrain ${op} ref=${ref}] ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    throw opError('propose_unexpected', `${op} failed unexpectedly (reference ${ref}); ${effects}`, `Call propose_jobs to read the stored state before trying again; if it repeats, give the brain owner reference ${ref}.`);
  }
}

const sourceIdsOf = async (ctx: OperationContext) => {
  const { federatedSearchScope } = await import('./context.ts');
  const scope = federatedSearchScope(ctx);
  return scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : null);
};

const propose_jobs: Operation = {
  name: 'propose_jobs',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description:
    'Up to five jobs your agent could take on, found in data already in the brain with no model call and ranked by estimated minutes saved in the next ' +
    '7 days: people waiting on the user, threads they owe a reply, recurring meetings with no prep page, bulk senders they never wrote to, the same ' +
    'question asked in two agents, a task started the same way in three conversations, and context pasted into two. Each job has a rank, a count, the ' +
    'pages it rests on, a sentence, an estimate with its arithmetic (an assumption, never summed across jobs; dollars only from the owner\'s own rate) ' +
    'and the installed skill or gbrain command that does it; a skill that declares the job (gbrain_jobs) carries its own job line and minutes, which ' +
    'are its estimate and never rank the job. The owner only. Offer one job ' +
    'at a time; propose_decide records the user\'s yes or no, given the job\'s offer id so it binds to the job as offered. An empty result carries ' +
    'empty.fix: what to run or tell the user.',
  params: {
    days: { type: 'number', description: 'How many days back to look (1-90, default 7).' },
  },
  scope: 'read',
  annotations: { readOnlyHint: true },
  cliHints: { name: 'propose-jobs', hidden: true },
  handler: async (ctx, p) => {
    await requireOwner(ctx, 'read');
    return guarded('propose_jobs', 'nothing was changed.', async () => {
      const { proposeJobs } = await import('../onboard/propose.ts');
      return proposeJobs(ctx.engine, { days: p.days as number | undefined, sourceIds: await sourceIdsOf(ctx), forCaller: appliesRemoteReadPolicy(ctx.remote) });
    });
  },
};

const propose_decide: Operation = {
  name: 'propose_decide',
  mutating: true,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description:
    'Record the user\'s answer to one proposed job (the owner only): accepted or declined, by signal. The first accept keeps the job\'s estimate and pages; ' +
    'a declined job is not offered again. Reads the answer back: say it was recorded only when verified is true. On accept the result carries brief, a ' +
    'read-only first unit of work (an instruction, page refs, a command, and the installed skill named for the job when there is one) to act on now; it sends and changes nothing.',
  params: {
    signal: { type: 'string', required: true, enum: [...PROPOSE_SIGNALS], description: 'The job\'s signal, as propose_jobs returns it.' },
    decision: { type: 'string', required: true, enum: ['accepted', 'declined'], description: 'The user\'s answer.' },
    days: { type: 'number', description: 'The window propose_jobs listed with (1-90, default 7), so the kept estimate and pages match what the user saw.' },
    offer: { type: 'string', description: 'The job\'s offer id from propose_jobs. On accept, a job that changed since (new mail, a closed loop, a passed meeting) is refused with propose_list_changed and nothing is recorded.' },
  },
  scope: 'write',
  annotations: { destructiveHint: false, idempotentHint: true },
  cliHints: { name: 'propose-decide', hidden: true },
  handler: async (ctx, p) => {
    await requireOwner(ctx, 'answer');
    rejectDryRun(ctx, p, 'propose_decide', 'Use propose_jobs to check the current proposals before recording an answer.');
    const { isProposeSignal } = await import('../onboard/propose.ts');
    const days = p.days;
    const offer = p.offer;
    if (!isProposeSignal(p.signal) || (p.decision !== 'accepted' && p.decision !== 'declined') || (days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 90))
      || (offer !== undefined && !(typeof offer === 'string' && /^[0-9a-f]{12}$/.test(offer)))) {
      throw opError('invalid_params', `signal must be one of ${PROPOSE_SIGNALS.join(', ')}, decision accepted or declined, days a whole number from 1 to 90, and offer the id propose_jobs returned; nothing was recorded.`,
        'Pass the signal and offer propose_jobs returned, the user\'s answer and the days you listed with.');
    }
    const signal = p.signal;
    const decision = p.decision;
    const r = await guarded('propose_decide', 'whether the answer was stored is unknown (each job in propose_jobs shows its stored decision).', async () => {
      const { ProposeOfferChanged, answerProposal } = await import('../onboard/propose-accept.ts');
      return answerProposal(ctx.engine, { signal, decision, days: days as number | undefined, offer: offer as string | undefined, by: ctx.remote === false ? 'cli' : 'mcp', sourceIds: await sourceIdsOf(ctx), forCaller: appliesRemoteReadPolicy(ctx.remote) }).catch(e => {
        if (e instanceof ProposeOfferChanged) throw opError('propose_list_changed', e.message, 'Call propose_jobs again and offer the job as it is now.');
        throw e;
      });
    });
    if (!r.verified) {
      throw opError('propose_answer_unverified', `${signal}: the answer did not show up in the stored state, so it is not confirmed (effects unknown).`,
        'Call propose_jobs to read what is stored (each job shows its decision), then answer again.');
    }
    // The brief's page refs and the estimate's counts are reads a trust floor cannot be checked against, so a floored connection gets neither.
    if (ctx.remote !== false && ctx.auth?.minTrust) {
      return { ...r, estimate: null, estimate_withheld: 'trust_floor', ...(r.brief ? { brief: { ...r.brief, items: [], items_withheld: 'trust_floor' } } : {}) };
    }
    return r;
  },
};

export const proposeOperations: Operation[] = [propose_jobs, propose_decide];
