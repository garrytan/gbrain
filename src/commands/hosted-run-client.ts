/**
 * The CLI half of work the process holding a local brain runs for it (core/persistence/hosted-run.ts): prints its output
 * on the streams it was written to, asks its questions here, leaves its exit code and refusals as a direct run leaves
 * them, and passes on Ctrl-C and termination signals.
 */
import type { GBrainConfig } from '../core/config.ts';
import { setCliExitVerdict, writeJsonDocument, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { reviveOperationError } from '../core/cli-socket/protocol.ts';
import { noteCommittedProgress, noteForwardProgress } from '../core/forward-progress.ts';
import type { PersistenceAdminExtension } from '../core/persistence/admin-contract.ts';
import type { HostedFailure, HostedPoll } from '../core/persistence/hosted-run.ts';
import { ownerAdministers, PersistenceIpcTransportError } from '../core/persistence/ipc.ts';
import { maybeDelegateLocalAdministration, residentOwnerCapabilities } from '../core/persistence/local-client.ts';
import type { ResidentOwner } from '../core/persistence/resident-owner.ts';
import { refusedAttempt } from '../core/persistence/write-wait.ts';
import { registerCleanup, registerSignalOwner } from '../core/process-cleanup.ts';
import { endSlowRead, noteInterrupted } from '../core/read-heartbeat.ts';
import { CALLER_ENV, hookSessionCwd } from '../core/session-cwd.ts';
import { SyncLockBusyError } from '../core/sync-lock.ts';

const POLL_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 2_000;
const QUESTION_BEAT_MS = 10_000;

/** Once `unless` is aborted, a request still waiting for room is not sent. */
export type HostedSend = (params: Record<string, unknown>, unless?: AbortSignal) => Promise<Record<string, unknown>>;

/** Sends one run's requests to the owner; `ownerGone` is what the CLI says when that process stopped in between. */
export function hostedRunSender(operation: PersistenceAdminExtension, runId: string, config: GBrainConfig, ownerGone: () => Error): HostedSend {
  return async (params, unless) => {
    const answer = await maybeDelegateLocalAdministration(operation, { run_id: runId, ...params }, config, { timeoutMs: params.action === 'stop' ? STOP_TIMEOUT_MS : POLL_TIMEOUT_MS, unless });
    if (!answer.handled) throw ownerGone();
    return answer.result as Record<string, unknown>;
  };
}

/** What a `start` says about the shell the command was typed in. */
export const hostedStart = (args: string[], brain: string | null, brainId: string, interactive: boolean): Record<string, unknown> => ({
  action: 'start', args, cwd: hookSessionCwd(), env: Object.fromEntries(CALLER_ENV.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
  brain, brain_id: brainId, pid: process.pid, interactive, ...(args.includes('--dry-run') ? { dry_run: true } : {}),
});

/**
 * Whether the owner runs `operation`; an older owner, or a failure to reach it, leaves the command to its own path. An owner
 * too busy to answer, or to take the question, within `timeoutMs` throws: it still holds the brain, so that path could only refuse.
 */
export async function ownerHosts(owner: ResidentOwner, operation: PersistenceAdminExtension, timeoutMs?: number): Promise<boolean> {
  if (!owner.hostsRuns || !owner.socketPath) return false;
  try { return ownerAdministers(await residentOwnerCapabilities(owner.socketPath, owner.inspect, owner.holder, undefined, timeoutMs), operation); } catch (error) {
    if (refusedAttempt(error) || error instanceof PersistenceIpcTransportError && error.timedOut) throw error;
    return false;
  }
}

export async function followHostedRun(owner: ResidentOwner, send: HostedSend, client: {
  ownerGone(): Error;
  /** Asks a question in this terminal; returns the `answer` request's fields. */
  ask(question: string): Promise<Record<string, unknown>>;
  /** Printed when the work failed and nobody stopped it. */
  onFailure?: string;
  /** SIGTERM and SIGHUP too reach work that stops by itself, whose result is then waited for. */
  passSignals?: boolean;
}): Promise<void> {
  const interrupt = new AbortController();
  let interrupted = false, stopped = false, asking = false, stops = !client.passSignals;
  const tell = () => { interrupt.abort(); return send({ action: 'stop' }).then(() => { stopped = true; }, () => undefined); };
  // The first signal stops the work and waits for what it reports; at a question, a second time, or when the work does not stop by itself, it ends this process.
  const onSignal = (code: number, signal?: string) => {
    if (interrupted) process.exit(code);
    interrupted = true;
    if (signal && !stops) noteInterrupted(signal);
    const told = tell();
    if (asking || !stops) void told.then(() => process.exit(code));
  };
  const onSigint = () => onSignal(130);
  process.on('SIGINT', onSigint);
  // Otherwise SIGTERM, SIGHUP and a hard deadline's own exit end this process at once, as they end a direct run. An owner
  // too busy to take the stop sees that this process is gone.
  const release = client.passSignals ? registerSignalOwner('hosted-run', signal => onSignal(signal === 'SIGHUP' ? 129 : 143, signal), ['SIGTERM', 'SIGHUP'])
    : registerCleanup('hosted-run', async () => { await tell(); });
  try {
    let after = 0, committed = 0, progressed = 0;
    for (;;) {
      let poll: HostedPoll;
      try {
        // A stop the owner was too busy to take is sent again before the next poll.
        if (interrupted && !stopped) { await send({ action: 'stop' }); stopped = true; }
        // The first poll starts the work, so one still waiting for room when the signal comes is not sent before the stop.
        poll = await send({ action: 'poll', after }, stopped ? undefined : interrupt.signal) as unknown as HostedPoll;
      } catch (error) {
        // The owner had no room for the call for as long as it could wait, and the run goes on there.
        if (refusedAttempt(error)) continue;
        // A long statement can hold the owner's event loop past one call; the same call is safe to repeat while it lives.
        const now = error instanceof PersistenceIpcTransportError ? await owner.inspect() : null;
        if (now?.held && now.pid === owner.holder.pid) { await new Promise(done => setTimeout(done, 250)); continue; }
        throw now ? client.ownerGone() : error;
      }
      for (const [stream, text] of poll.output) {
        if (stream !== 'stderr') endSlowRead();
        if (stream === 'json') await writeJsonDocument(text);
        else if (stream === 'final') await writeStdoutFinal(text);
        else process[stream].write(text);
      }
      after = poll.next;
      if (client.passSignals) stops = poll.stops === true;
      if (committed && poll.committed_at > committed) noteCommittedProgress();
      else if (progressed && poll.progress_at > progressed) noteForwardProgress();
      committed = poll.committed_at || 1;
      progressed = poll.progress_at || 1;
      if (poll.question !== undefined) {
        // A person may take longer to answer than the owner waits for a CLI that went away.
        const beat = setInterval(() => { void send({ action: 'poll', after }).catch(() => undefined); }, QUESTION_BEAT_MS);
        let answer: Record<string, unknown>;
        asking = true;
        try { answer = await client.ask(poll.question); } finally { asking = false; clearInterval(beat); }
        // An answer still waiting for room when the signal comes is not sent: the stop goes first.
        try { await send({ action: 'answer', ...answer }, interrupt.signal); } catch (error) { if (!interrupted) throw error; }
      }
      if (!poll.done) continue;
      if (!interrupted && client.onFailure && (poll.done.failure || poll.done.exit_code)) process.stderr.write(`${client.onFailure}\n`);
      if (poll.done.failure) throw failureError(poll.done.failure);
      if (poll.done.exit_code !== null) setCliExitVerdict(poll.done.exit_code);
      return;
    }
  } finally {
    release();
    process.off('SIGINT', onSigint);
  }
}

function failureError(failure: HostedFailure): Error {
  switch (failure.kind) {
    case 'operation': return reviveOperationError(failure.error);
    case 'lock_busy': return new SyncLockBusyError(failure.message, failure.lock_key);
    case 'error': return new Error(failure.message);
  }
}
