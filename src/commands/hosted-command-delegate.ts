/**
 * The CLI half of `writer_command` (core/persistence/command-run.ts): a command that needs the brain while `gbrain serve`
 * holds it runs inside that serve and looks here as if it had run by itself. False when no serve holds the brain or the
 * serve does not take the command; the command then goes its ordinary way, up to the refusal that names the serve.
 */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { HOST_BRAIN_ID, loadMounts } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { jsonGuardActive } from '../core/cli-force-exit.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { gbrainPath, isThinClient, type GBrainConfig } from '../core/config.ts';
import { callerSettings, processTimeZone } from '../core/hosted-command.ts';
import { promptLineStderr } from '../core/interaction.ts';
import { opError } from '../core/ops/contract.ts';
import { isHostedCommand } from '../core/persistence/hosted-commands.ts';
import { PersistenceIpcTransportError } from '../core/persistence/ipc.ts';
import { persistenceConfigForBrain } from '../core/persistence/local-client.ts';
import { persistenceResidentOwner } from '../core/persistence/resident-owner.ts';
import { slowReadStartedAt } from '../core/read-heartbeat.ts';
import { followHostedRun, hostedRunSender, hostedStart, ownerHosts } from './hosted-run-client.ts';
import { reportPersistenceCliError } from './persistence-delegate.ts';

export async function maybeHostCommand(hostConfig: GBrainConfig | null, command: string, args: string[]): Promise<boolean> {
  const cli = getCliOptions();
  // A read previewed as another member (`--as`, an enforced member) is answered with that member's rights, which this lane does not carry.
  if (!isHostedCommand(command, args) || isThinClient(hostConfig) || cli.as !== undefined || process.env.GBRAIN_ENFORCED_MEMBER !== undefined) return false;
  const brainId = resolveBrainId(cli.brain, process.cwd());
  const config = persistenceConfigForBrain(hostConfig, brainId, brainId === HOST_BRAIN_ID ? [] : loadMounts());
  const owner = config ? await persistenceResidentOwner(config) : null;
  if (!config || owner?.holder.serve !== true) return false;
  try {
    if (!await ownerHosts(owner, 'writer_command', cli.timeoutMs ?? undefined)) return false;
  } catch (error) {
    if (command === 'recall' && cli.timeoutMs && error instanceof PersistenceIpcTransportError) error.readDeadlineMs = cli.timeoutMs;
    if (await reportPersistenceCliError(error, args.includes('--json'))) return true;
    throw error;
  }
  const argv = [command, ...args];
  const ownerGone = () => opError('owner_unavailable', 'The process that holds this brain stopped before the command finished.',
    'Run the same command again. What it had written is saved.',
    { fix: { argv: ['gbrain', ...argv], consent: [], actor: 'agent', requires_exclusive: false, why: 'The same command reads what is saved and continues from there.' } });
  const send = hostedRunSender('writer_command', randomUUID(), config, ownerGone);
  const tty = { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true, stderr: process.stderr.isTTY === true }, readStarted = slowReadStartedAt();
  const start = await send({ ...hostedStart(argv, cli.brain ?? null, brainId, tty.stdin), home: gbrainPath(), user_home: homedir(), caller: {
    cli_options: cli, tty, json_guard: jsonGuardActive(), host_brain: brainId === HOST_BRAIN_ID, settings: callerSettings(), time_zone: processTimeZone(),
    ...(readStarted !== undefined ? { slow_read_started_at: readStarted } : {}),
  } });
  if (start.hosted !== true) return false;
  await followHostedRun(owner, send, { ownerGone, ask: async question => ({ text: await promptLineStderr(question) }), passSignals: true });
  return true;
}
