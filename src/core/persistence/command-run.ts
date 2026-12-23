/**
 * One CLI command run inside the process that holds a local brain, for the CLI it was typed in (`writer_command`, an
 * administration extension). hosted-commands.ts lists the commands; hosted-run.ts has the conversation; hosted-command.ts
 * gives the command its caller's terminal, flags and exit code. The command itself is the one the CLI would have run with
 * no serve open, on this process's engine: a preview gets the same read-only engine, and an apply asks the same question.
 */
import { homedir } from 'node:os';
import type { BrainEngine } from '../engine.ts';
import type { CliOptions } from '../cli-options.ts';
import { withCliReadOnlyConnectOpts } from '../cli-read-only.ts';
import { gbrainPath } from '../config.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { HostedCommand, HostedCommandExit, processTimeZone, withHostedCommand, type HostedCaller } from '../hosted-command.ts';
import { opError } from '../ops/contract.ts';
import { holdSavedRulesOrRefuse } from '../policy/saved-rules.ts';
import { withCallerShell } from '../session-cwd.ts';
import { isHostedCommand } from './hosted-commands.ts';
import { controlHostedRun, hasHostedRun, hostedCaller, hostedClientVisible, hostRun, readHostedStart, type HostedRun } from './hosted-run.ts';
import type { LocalGrant } from './identity.ts';
import { isWriteRequestId } from './types.ts';

const invalid = () => opError('invalid_params', 'Invalid hosted command request.',
  'Run the command with the gbrain CLI; it builds the request this owner accepts. A CLI on another gbrain release sends the request of its own release: run one release on both sides.');
const gone = () => opError('owner_unavailable', 'The running owner does not know this command run.',
  'The process that holds this brain restarted, or the run ended and was already collected. Run the same command again.', { reason: 'hosted_run_gone' });

type Dispatch = (command: string, engine: BrainEngine, args: string[]) => Promise<void>;
let dispatch: Dispatch | undefined;
/** The CLI hands over its dispatcher when it starts a serve. Core never imports it: a program that bundles only the engine would carry the whole CLI. */
export function hostCommandsWith(cli: Dispatch): void { dispatch = cli; }

/** The command runs with the whole brain, as it does without a serve; a narrowed registration keeps the CLI's own refusal. */
const wholeBrain = (grant: LocalGrant): boolean => grant.sourceIds.includes('*') && !grant.operations && !grant.slugPrefixes && ['read', 'write'].every(scope => grant.scopes.includes(scope));

export async function runCommandAdministration(engine: BrainEngine, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const writer = hostedCaller('A command run by the owner');
  const owner = writer.principal.id;
  if (params.action !== 'start') return controlHostedRun(params, owner, { invalid, gone });
  const id = params.run_id, start = readHostedStart(params), caller = readCaller(params, start?.cwd ?? '');
  if (!isWriteRequestId(id) || !start || !caller || typeof params.home !== 'string') throw invalid();
  const [command, ...args] = caller.argv;
  if (hasHostedRun(id)) return { hosted: true };
  // Another GBRAIN_HOME has other settings and state files than this process reads.
  if (!dispatch || params.home !== gbrainPath() || !hostedClientVisible(start.pid) || !wholeBrain(writer.grant) || command === undefined || !isHostedCommand(command, args)) return { hosted: false };
  // Another home has other agent sessions than this process finds; "today" depends on the time zone this process runs in.
  if (params.user_home !== homedir() || args.includes('--today') && caller.timeZone !== processTimeZone()) return { hosted: false };
  // Kept for the life of this process from its first use, which may not be a command with another setting.
  getFtsLanguage();
  const work = (run: HostedRun) => withCallerShell(start.cwd, start.env, () => runCommand(engine, command, args, caller, run));
  hostRun(engine, id, { owner, brain: start.brainId, pid: start.pid }, work);
  return { hosted: true };
}

function readCaller(params: Record<string, unknown>, cwd: string): HostedCaller | null {
  const { caller, args } = params;
  if (typeof caller !== 'object' || caller === null || !Array.isArray(args)) return null;
  const { cli_options, tty, json_guard, host_brain, settings, time_zone, slow_read_started_at } = caller as Record<string, unknown>;
  if (typeof cli_options !== 'object' || cli_options === null || typeof host_brain !== 'boolean'
    || typeof tty !== 'object' || tty === null || ['stdin', 'stdout', 'stderr'].some(name => typeof (tty as Record<string, unknown>)[name] !== 'boolean')
    || json_guard !== null && json_guard !== 'document' && json_guard !== 'ndjson'
    || typeof settings !== 'object' || settings === null || Object.values(settings).some(value => typeof value !== 'string') || typeof time_zone !== 'string'
    || slow_read_started_at !== undefined && typeof slow_read_started_at !== 'number') return null;
  return { argv: args as string[], cwd, cliOptions: cli_options as unknown as CliOptions, tty: tty as HostedCaller['tty'],
    jsonGuard: json_guard, hostBrain: host_brain, env: settings as Record<string, string>, timeZone: time_zone, ...(slow_read_started_at !== undefined ? { slowReadStartedAt: slow_read_started_at } : {}) };
}

async function runCommand(engine: BrainEngine, command: string, args: string[], caller: HostedCaller, run: HostedRun): Promise<number> {
  const connect = withCliReadOnlyConnectOpts<{ readOnly?: boolean; allowPreviewApprovalWrite?: boolean }>(undefined, command, args, caller.cliOptions.rawDryRun, engine.kind);
  const brain = connect?.readOnly ? (await import('../read-only-engine.ts')).createReadOnlyEngine(engine, 'hosted-command:read_only', { noDisconnect: true, ...(connect.allowPreviewApprovalWrite ? { allowPreviewApprovalWrite: true } : {}) }) : engine;
  const hosted = new HostedCommand(caller, { signal: run.controller.signal, print: (stream, text) => run.push(stream, text), ask: question => run.ask(question), stopsItself: yes => { run.stops = yes; }, callerGone: () => run.orphaned });
  return withHostedCommand(hosted, async () => {
    try {
      if (!connect?.readOnly) await holdSavedRulesOrRefuse(engine);
      await dispatch!(command, brain, args);
    } catch (error) {
      // An exit that something in between turned into another error is still the exit.
      if (!(error instanceof HostedCommandExit) && !hosted.exited) throw error;
    }
    const code = hosted.exitCode ?? 0;
    hosted.settle(code);
    return code;
  });
}
