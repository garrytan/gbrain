/**
 * The open-loop half of the facts drain (#13296): runs queued `loops_extract` jobs inside the process that owns a
 * PGLite brain, which has no job worker, so a promise in a new mail reaches `gbrain waiting`. runFactsDrain
 * (src/core/facts/drain.ts) calls it first in every run, so schedule, owners and shutdown are the drain's.
 *
 * Only mail that arrives from this brain's first run on is read; older threads are set aside (./loops-older-mail.ts).
 * With no chat model, with `loops.extraction_enabled false` or with `loops.extraction_max_usd_per_day 0` nothing is
 * claimed, so the jobs wait with no attempt counted. A job's call counts toward the day it is read, and approved older
 * mail toward its own approval; when that day's amount is used up, new mail waits and approved mail goes on. The facts
 * drain's budget is not charged.
 */
import type { Action, Notice } from '../agent-output.ts';
import { mayNotReadYet, olderMailRows, setAsideOlderMail, supersededMailJobs, waitingMailJobs } from '../engine-sql/older-mail.ts';
import type { BrainEngine } from '../engine.ts';
import { formatUsdAmount } from '../budget/format-usd.ts';
import { LOOPS_EXTRACT_JOB } from './loops-extract.ts';
import { mailReadingAllowance, mailReadSince, previewOlderMail, READ_OLDER_MAIL_ARGV, type OlderMail } from './loops-older-mail.ts';

const OLDER_MAIL_NOTICED_KEY = 'loops.older_mail_noticed_at';
const SPEND_RETRY_MS = 60 * 60_000;

export interface LoopsDrainResult {
  outcome: 'drained' | 'idle' | 'disabled' | 'no_key' | 'max_jobs' | 'deadline' | 'aborted' | 'provider_halted' | 'spend_refused' | 'error';
  completed: number;
  failed: number;
  deferred: number;
  /** Threads still queued after the run. */
  waiting: number;
  /** Older threads set aside until the user runs `gbrain loops read-older`. */
  older: number;
  notice?: Notice;
}

export interface LoopsDrainOpts { signal?: AbortSignal; deadlineAtMs: number; maxJobs: number; yieldMs?: number; log: (line: string) => void }

let noKeyNoticed = false;
/** Test-only: reset the process-wide notice memo. */
export function __resetLoopsDrainNoticesForTests(): void { noKeyNoticed = false; }

export async function runLoopsDrain(engine: BrainEngine, opts: LoopsDrainOpts): Promise<LoopsDrainResult> {
  const result: LoopsDrainResult = { outcome: 'idle', completed: 0, failed: 0, deferred: 0, waiting: 0, older: 0 };
  try {
    if (opts.signal?.aborted) return result;
    const since = await mailReadSince(engine);
    const { MinionQueue } = await import('../minions/queue.ts');
    const queue = new MinionQueue(engine);
    // Repeated before every job: a sync can queue mail, and the user can turn the switch off, while a call runs.
    const lookAgain = async (): Promise<boolean> => {
      await queue.promoteDelayed();
      await setAsideOlderMail(engine, since);
      await queue.cancelJobs(await supersededMailJobs(engine), { reason: 'another job reads this mail thread' });
      result.waiting = await waitingMailJobs(engine);
      return await mailReadingAllowance(engine) !== null;
    };
    await queue.handleStalled();
    const on = await lookAgain();
    result.older = await countOlderMail(engine, since);
    if (result.waiting === 0 && result.older === 0) return result;
    if (!on) return { ...result, outcome: 'disabled' };

    const { isAvailable, reconfigureGatewayWithEngine, refreshGatewayEnvFromFilePlane } = await import('../ai/gateway.ts');
    refreshGatewayEnvFromFilePlane();
    await reconfigureGatewayWithEngine(engine).catch(() => undefined);
    if (!isAvailable('chat')) {
      if (!noKeyNoticed) {
        noKeyNoticed = true;
        result.notice = noKeyNotice(result.waiting + result.older);
        opts.log(`[gbrain notice ${result.notice.code}] ${result.notice.why}`);
      }
      return { ...result, outcome: 'no_key' };
    }
    if (result.older > 0) {
      const notice = await olderMailNotice(engine);
      if (notice) { result.notice = notice; opts.log(`[gbrain notice ${notice.code}] ${notice.why} Next: ${READ_OLDER_MAIL_ARGV.join(' ')}`); }
    }
    const { makeLoopsExtractHandler } = await import('../minions/handlers/loops-extract.ts');
    const { withFactsAbsorbHaltCooldown } = await import('../minions/llm-halt-cooldown.ts');
    const { runInlineJob } = await import('../minions/inline-job.ts');
    const { JobDeferredError } = await import('../minions/errors.ts');
    const { SpendGroupRefusedError, runWithJobSpend } = await import('../minions/spend-authorization.ts');
    const { withEngineScope } = await import('../engine-scope.ts');
    const handler = withFactsAbsorbHaltCooldown(makeLoopsExtractHandler(engine));

    result.outcome = 'drained';
    let refused = false;
    for (let first = true; ; first = false) {
      if (opts.signal?.aborted) { result.outcome = 'aborted'; break; }
      if (result.completed + result.failed >= opts.maxJobs) { result.outcome = 'max_jobs'; break; }
      if (Date.now() >= opts.deadlineAtMs) { result.outcome = 'deadline'; break; }
      if (!first && !await lookAgain()) { result.outcome = 'disabled'; break; }
      let approved = false;
      const ran = await runInlineJob(engine, queue, {
        name: LOOPS_EXTRACT_JOB, queueName: 'default', signal: opts.signal,
        handler: async (ctx, job) => {
          if (await mayNotReadYet(engine, job.id, since)) throw new JobDeferredError('not_yet', 'older mail, or a thread another job reads', 0);
          approved = job.data.older_mail === 'approved';
          // New mail counts toward the day it is read. Kept on the day it was queued, one call that never reported its usage
          // would hold that day's amount for good, and every thread queued that day would be given up on unread.
          const today = await mailReadingAllowance(engine);
          if (today === null) throw new JobDeferredError('off', 'reading mail was turned off', 0);
          const spend = approved ? job.spend_authorization : today;
          return withEngineScope(engine, () => runWithJobSpend(engine, { ...job, spend_authorization: spend }, ctx, handler));
        },
        // Out of the way for an hour, so that approved older mail, which has its own amount, is not held up.
        deferOn: e => !approved && e instanceof SpendGroupRefusedError ? { note: `deferred (${e.envelope.code}): ${e.envelope.message}`, delayMs: SPEND_RETRY_MS } : null,
      });
      if (ran.kind === 'empty') break;
      if (ran.kind === 'completed') result.completed++;
      else if (ran.kind === 'aborted' || ran.kind === 'deferred') result.deferred++;
      else result.failed++;
      if (ran.kind === 'failed') opts.log(`[loops] could not check ${String(ran.job.data.slug ?? '')} for promises (job ${ran.job.id}, ${ran.dead ? 'given up' : 'tried again later'}): ${ran.message}`);
      if (ran.kind === 'deferred' && ran.error instanceof SpendGroupRefusedError) {
        if (!refused) opts.log(`[loops] new mail waits to be checked for promises: ${ran.error.envelope.message}`);
        refused = true;
      } else if (ran.kind === 'deferred' && !(ran.error instanceof JobDeferredError)) { result.outcome = 'provider_halted'; break; }
      await new Promise(resolve => setTimeout(resolve, opts.yieldMs ?? 25));
    }
    if (refused && result.outcome === 'drained') result.outcome = 'spend_refused';
    result.waiting = await waitingMailJobs(engine);
    result.older = await countOlderMail(engine, since);
  } catch (e) {
    result.outcome = 'error';
    opts.log(`[loops] checking mail for promises stopped: ${e instanceof Error ? e.message : String(e)}. The queued mail stays queued.`);
  }
  return result;
}

const countOlderMail = async (engine: BrainEngine, since: number) => (await olderMailRows(engine, since, null, 0)).threads;

function noKeyNotice(threads: number): Notice {
  const fix: Action = {
    argv: ['gbrain', 'providers', 'list'], consent: ['credentials', 'paid'], actor: 'user', requires_exclusive: false,
    why: 'Finding promises in mail takes one chat model call per thread; `gbrain providers list` shows what each provider needs.',
    user_message: 'Promises in your mail are not read, because that needs a chat model key (Anthropic or OpenAI, for example). Want to add one? It costs a little per mail thread.',
  };
  return { code: 'loops_no_chat_model', kind: 'degraded', fix,
    why: `Promises in mail are not read without a chat model key; ${threads} thread(s) wait. Threads waiting for your reply are still listed by gbrain waiting.` };
}

/** Once per brain: how much older mail is unread, what reading it costs, and the command that asks before it starts. */
async function olderMailNotice(engine: BrainEngine): Promise<Notice | null> {
  if (await engine.getConfig(OLDER_MAIL_NOTICED_KEY)) return null;
  const older = await previewOlderMail(engine);
  if (older.threads === 0) return null;
  await engine.setConfig(OLDER_MAIL_NOTICED_KEY, new Date().toISOString());
  return { code: 'loops_older_mail', kind: 'info', why: olderMailText(older),
    fix: { argv: [...READ_OLDER_MAIL_ARGV], consent: ['paid'], actor: 'agent', requires_exclusive: false,
      user_message: `${olderMailText(older)} Want them read too?`,
      why: 'Shows the count and the estimated cost, and starts only after the user agrees.' } };
}

export function olderMailText(older: OlderMail): string {
  const cost = older.model === null ? 'It needs a chat model key.'
    : `Reading them costs about ${older.est_usd === null ? 'an unknown amount' : formatUsdAmount(Math.ceil(older.est_usd * 100) / 100)} with ${older.model}.`;
  return `New mail is checked for promises automatically; ${older.threads} older mail thread(s) were never checked. ${cost}`;
}
