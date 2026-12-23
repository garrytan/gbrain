/**
 * #13297, the CLI half of `writer_source_sync` (core/persistence/source-sync-run.ts): a plain-folder or connector sync
 * while another process holds the brain. The owner runs this very command; here its output is printed on the streams it
 * was written to, its exit code and refusals are left as a direct run leaves them, and Ctrl-C or a termination signal
 * stops it there. False when the owner does not host this command (a Git source, an older owner): `writer_sync` takes it.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { GBrainConfig } from '../core/config.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { setCliExitVerdict, writeJsonDocument } from '../core/cli-force-exit.ts';
import { reviveOperationError } from '../core/cli-socket/protocol.ts';
import { promptYesNo } from '../core/confirm-prompt.ts';
import { noteCommittedProgress, noteForwardProgress } from '../core/forward-progress.ts';
import { opError } from '../core/ops/contract.ts';
import { requestPersistenceCapabilities, ownerAdministers, PersistenceIpcTransportError } from '../core/persistence/ipc.ts';
import { maybeDelegateLocalAdministration, OWNER_STARTUP_WAIT_MS } from '../core/persistence/local-client.ts';
import { engineLabel, type ResidentOwner } from '../core/persistence/resident-owner.ts';
import type { SourceSyncFailure, SourceSyncPoll } from '../core/persistence/source-sync-run.ts';
import { refusedAttempt } from '../core/persistence/write-wait.ts';
import { registerCleanup } from '../core/process-cleanup.ts';
import { CALLER_ENV, hookSessionCwd } from '../core/session-cwd.ts';
import { SyncLockBusyError } from '../core/sync-lock.ts';

const POLL_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 2_000;
const QUESTION_BEAT_MS = 10_000;

export async function maybeHostSourceSync(args: string[], config: GBrainConfig, owner: ResidentOwner, brainId: string): Promise<boolean> {
  const call = async (params: Record<string, unknown>, timeoutMs = POLL_TIMEOUT_MS, unless?: AbortSignal) => {
    const answer = await maybeDelegateLocalAdministration('writer_source_sync', params, config, { timeoutMs, unless });
    if (!answer.handled) throw ownerGone(args);
    return answer.result as Record<string, unknown>;
  };
  const run_id = randomUUID();
  if (!await hosts(owner)) return false;
  const start = await call({ action: 'start', run_id, args: args.map((arg, i) => args[i - 1] === '--repo' && arg && !arg.startsWith('--') ? resolve(arg) : arg), cwd: hookSessionCwd(),
    env: Object.fromEntries(CALLER_ENV.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])), brain: getCliOptions().brain ?? null, brain_id: brainId, pid: process.pid,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY), ...(args.includes('--dry-run') ? { dry_run: true } : {}) });
  if (start.hosted !== true) return false;
  process.stderr.write(`[sync] Running inside the registered ${engineLabel(owner.engine)} owner (PID ${owner.holder.pid}), which holds this brain.\n`);
  const { renderSyncRefusals } = await import('../cli/commands/sync.ts');
  await renderSyncRefusals(args, () => follow(args, owner, (params, unless) => call({ run_id, ...params }, params.action === 'stop' ? STOP_TIMEOUT_MS : undefined, unless)));
  return true;
}

/** An owner that predates hosted runs keeps today's `writer_sync` answer; any other failure to reach it is that path's to report. */
async function hosts(owner: ResidentOwner): Promise<boolean> {
  if (!owner.hostsRuns || !owner.socketPath) return false;
  for (const deadline = Date.now() + OWNER_STARTUP_WAIT_MS; ;) {
    try { return ownerAdministers(await requestPersistenceCapabilities(owner.socketPath), 'writer_source_sync'); } catch (error) {
      if (!(error instanceof PersistenceIpcTransportError) || Date.now() > deadline || !(await owner.inspect()).held) return false;
      await new Promise(done => setTimeout(done, 100));
    }
  }
}

async function follow(args: string[], owner: ResidentOwner, send: (params: Record<string, unknown>, unless?: AbortSignal) => Promise<Record<string, unknown>>): Promise<void> {
  const interrupt = new AbortController();
  let interrupted = false, stopped = false, asking = false;
  // The first Ctrl-C stops the run and waits for what it reports; at the question, or a second time, it ends this process.
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    interrupt.abort();
    const told = send({ action: 'stop' }).then(() => { stopped = true; }, () => undefined);
    if (asking) void told.then(() => process.exit(130));
  };
  process.on('SIGINT', onSigint);
  // SIGTERM, SIGHUP and the hard deadline's own exit end this process at once, as they end a direct connector sync. An
  // owner too busy to take the stop sees that this process is gone.
  const release = registerCleanup('hosted-source-sync', async () => { interrupt.abort(); await send({ action: 'stop' }).catch(() => undefined); });
  try {
    let after = 0, committed = 0, progressed = 0;
    for (;;) {
      let poll: SourceSyncPoll;
      try {
        // A stop the owner was too busy to take is sent again before the next poll.
        if (interrupted && !stopped) { await send({ action: 'stop' }); stopped = true; }
        // The first poll starts the run, so one still waiting for room when Ctrl-C comes is not sent before the stop.
        poll = await send({ action: 'poll', after }, stopped ? undefined : interrupt.signal) as unknown as SourceSyncPoll;
      } catch (error) {
        // The owner had no room for the call for as long as it could wait, and the run goes on there.
        if (refusedAttempt(error)) continue;
        // A long statement can hold the owner's event loop past one call; the same call is safe to repeat while it lives.
        const now = error instanceof PersistenceIpcTransportError ? await owner.inspect() : null;
        if (now?.held && now.pid === owner.holder.pid) { await new Promise(done => setTimeout(done, 250)); continue; }
        throw now ? ownerGone(args) : error;
      }
      for (const [stream, text] of poll.output) {
        if (stream === 'json') await writeJsonDocument(text);
        else process[stream].write(text);
      }
      after = poll.next;
      if (committed && poll.committed_at > committed) noteCommittedProgress();
      else if (progressed && poll.progress_at > progressed) noteForwardProgress();
      committed = poll.committed_at || 1;
      progressed = poll.progress_at || 1;
      if (poll.question !== undefined) {
        // A person may take longer to answer than the owner waits for a CLI that went away.
        const beat = setInterval(() => { void send({ action: 'poll', after }).catch(() => undefined); }, QUESTION_BEAT_MS);
        let yes = false;
        asking = true;
        try { yes = await promptYesNo(poll.question); } finally { asking = false; clearInterval(beat); }
        // A yes still waiting for room when Ctrl-C comes is not sent: the stop goes first.
        try { await send({ action: 'answer', yes }, interrupt.signal); } catch (error) { if (!interrupted) throw error; }
      }
      if (!poll.done) continue;
      if (!interrupted && (poll.done.failure || poll.done.exit_code)) {
        process.stderr.write(`[sync] This sync ran inside the process that holds the brain (PID ${owner.holder.pid}). It uses the environment that process was started with, so an API key or token set only in this shell is not visible to it.\n`);
      }
      if (poll.done.failure) throw failureError(poll.done.failure);
      if (poll.done.exit_code !== null) setCliExitVerdict(poll.done.exit_code);
      return;
    }
  } finally {
    release();
    process.off('SIGINT', onSigint);
  }
}

function failureError(failure: SourceSyncFailure): Error {
  switch (failure.kind) {
    case 'operation': return reviveOperationError(failure.error);
    case 'lock_busy': return new SyncLockBusyError(failure.message, failure.lock_key);
    case 'error': return new Error(failure.message);
  }
}

const ownerGone = (args: string[]) => opError('owner_unavailable', 'The process that holds this brain stopped before the sync finished.',
  'What it had imported is saved. Run the same command again: it continues from there.',
  { fix: { argv: ['gbrain', 'sync', ...args], consent: [], actor: 'agent', requires_exclusive: false, why: 'The same options resume the sync from what was saved.' } });
