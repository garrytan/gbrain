/** Engine-free parsing and delegation for explicitly local writer administration. */
import { resolve } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { CONFIRMATION_REQUIRED_EXIT_CODE } from '../core/exit-codes.ts';
import { finishCliTeardown, setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { isThinClient, loadConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { loadMounts } from '../core/brain-registry.ts';
import { opError } from '../core/ops/contract.ts';
import { readFix } from '../core/ops/op-fix.ts';
import { maybeDelegateLocalAdministration, persistenceConfigForBrain } from '../core/persistence/local-client.ts';
import { runPersistenceAdministration } from '../core/persistence/administration.ts';
import type { PersistenceAdminOperation } from '../core/persistence/admin-contract.ts';
import { reportPersistenceCliError } from './persistence-delegate.ts';
import { bigintToStringReplacer } from '../core/utils.ts';

export const WRITER_HELP = `Usage:
  gbrain sources writer status [<source>] [--probe] [--json]
  gbrain sources writer failures <source> [--state all] [--group-by category] [--since 7d] [--limit 20] [--before <cursor>]
    [--category <c>] [--code <c>] [--origin <o>|none] [--operation <op>] [--json]
  gbrain sources writer movement [<source>] [--wait <dur>] [--warn-only] [--json]
  gbrain sources writer retry-effects <source> --request-id <uuid> [--admin-intent writer_retry_effects --expected-state <admin_state>] [--dry-run] [--json]
  gbrain sources writer retry-effects <source> --parked-pushes [--dry-run] [--json]
  gbrain sources writer retry-effects <source> --parked-code <code> [--dry-run] [--json]
  gbrain sources writer settle-effects <source> --request-id <uuid>|--parked-code <code> [--unsettle | --retire] [--dry-run | --apply --expect <plan_hash>] [--json]
  gbrain sources writer git-durability <source> --enable|--disable [--pat-file <path>] [administration options] [--dry-run] [--json]
  gbrain sources writer claim <source> --path <directory> [administration options] [--dry-run] [--json]
  gbrain sources writer activate --confirm-quiesced [--cleanup-dead-local-locks] [--shared-skills] [administration options] [--dry-run] [--json]
  gbrain sources writer deactivate [--admin-intent writer_deactivate --expected-state <admin_state>] [--dry-run] [--json]
  gbrain sources writer deactivate --retire-lost-owner [--copied-identity] [--owner-host <id>] [administration options] [--dry-run] [--json]
  gbrain sources writer transfer prepare <source> [--self-transfer [--confirm-relocated-root]] [administration options] [--dry-run] [--json]
  gbrain sources writer transfer accept <source> --path <worktree-root> --expected-epoch <n> --manifest <sha256> [--self-transfer [--confirm-relocated-root]] [administration options] [--dry-run] [--json]
  gbrain sources writer transfer cancel <source> --expected-epoch <n> [administration options] [--dry-run] [--json]
  gbrain sources writer lock [--json]
  gbrain sources writer unlock [--json]

failures (read-only) lists the source's write receipts that ended without committing
(failed, conflict, cancelled) plus any still holding a recovery record, newest first, each
with its class, safe actions, whether a person decides, its disposition (superseded,
already_written, duplicate or unknown), an inspect command and its fix. --group-by category
groups them on code, origin and category (a sync_fault group also on its operation), each
group with its exact drill-down filter; --operation <op> keeps one write operation.
A full page prints truncated with the next command (--before <cursor>). Unresolved rows by
default; --state all adds resolved and historical ones. Human table by default, JSON with --json.
Inspect status first. movement proves that managed sync data moves over a window
(committed pages and the head's step, never a lease or a lock): run it after
restarting serve and the workers; see movement --help for its states and exits.
Routine diagnosis, doctor --fix, startup, and maintenance
must not change ownership or activate managed persistence. Read the operator
procedure in docs/architecture/topologies.md before deliberate administration.
git-durability records whether this owner commits (and pushes) page writes through
its Git effect; --enable runs a read-only push probe first and re-queues the Git
effects skipped while it was off, --pat-file wires a repo-scoped push credential
(same keys as sources harden) and retries this worktree's parked pushes.
Non-dry-run changes require --admin-intent <writer_claim|writer_activate|writer_deactivate|writer_transfer_prepare|writer_transfer_accept|writer_transfer_cancel|writer_git_durability>
matching the action and --expected-state <admin_state from reviewed status>.
These checks also apply to interactive terminals; --yes is not a substitute.
Explicit noninteractive administration is supported. Stale state is rejected.
Use --brain <id> to select a database. Prepare drains the current owner and records
an exact manifest; accept requires that epoch and matching bytes on the successor.
Cancel, on the owner host, returns a prepared transfer nobody accepted to active at
the same epoch and clears its manifest (pages and files untouched); an accept with
that epoch then refuses. --dry-run shows whether the transfer is cancellable.
Before activation, upgrade and stop older writers on every host, claim every
filesystem source, and inspect/release remaining legacy locks. A claim alone
fences legacy sync, sources push and lint --fix for that checkout; claim output
says so while persistence is not activated. --confirm-quiesced
attests quiescence but does not grant administration intent. --dry-run never enables.
Self-transfer is opt-in on both phases and only repairs this host's recorded
canonical root; it never relocates a checkout. Inspect status again after prepare.
Activation may explicitly remove exact dead local legacy holders with
--cleanup-dead-local-locks; expiry alone is never evidence of death.
--shared-skills activates recoverable skill bundles and blocks older writers.
No command takes over an owner based on a stale heartbeat.
deactivate converts the whole brain back to classic mode (it takes no <source>):
--dry-run prints every blocker with its exit and what would change, and changes
nothing. It refuses while the writer admin lock is set or any request, effect,
recovery or connector/maintenance lease is pending, naming each blocker's exit
(gbrain cancel-write-request <request_id>, gbrain sync --source <id> --no-pull,
gbrain repair embedding-effects --source <id>, gbrain sources
writer retry-effects <source> --request-id <id> --dry-run, gbrain sources writer
unlock). It retires every worktree, removes source and host bindings, and keeps
canonical files and database pages. Its output and status report the database
mode (classic) separately from this host's local_markers (cleared, or pending
with each path). Older binaries honor local markers: run a command from this
release (for example gbrain sources writer status) once on every other host
before an older binary writes there. Runbook: docs/architecture/topologies.md.
deactivate --retire-lost-owner is for a brain whose owner is another machine that will not come back: a PGLite
brain moved to this machine, or a shared Postgres brain whose owner died. --dry-run shows the old owner, when it
was last active and what waits for it. Applying asks the brain's owner to type the old machine's id at a
terminal, to confirm that it has stopped writing (an agent that controls a real terminal could type it, and
GBrain cannot tell). No flag, pipe or --yes confirms it: without a terminal nothing changes, the command exits 3
and prints what the owner has to run. It ends the waiting writes with their content kept and makes this database
refuse the old machine, even if it only slept, until the current owner of a source transfers one to it.
PGLite: stop the resident server here first. The brain is classic afterwards; then gbrain sources set-path
<source> <folder> if the folder moved. GBrain cannot stop a computer it cannot reach: if the old one runs gbrain
again it writes to its own separate copy, those changes never reach this brain, and if both push to one Git
remote it can push first.
Postgres: the brain stays managed, and other machines keep their checkouts; then gbrain sources writer claim
<source> --path <folder> here. An owner that is still running is refused (use transfer), and with several other
owners --owner-host <id> names the lost one.
Then gbrain repair failed-writes resubmits the safe writes and lists the rest. --copied-identity: this machine
was cloned with the old machine's id (host.json); it gets a new id first, so only the old one is retired.
retry-effects handles parked Git/withdrawal effects and failed embedding effects.
A Git or withdrawal target parks after five consecutive failures; the command
previews parked targets with --dry-run and otherwise authorizes one more attempt
per parked target (a target that fails again parks again). For embeddings it
reconciles existing complete vectors or authorizes one additional bounded retry
cycle per request; repeating it never renews that allowance. --dry-run never queues work.
It never changes ownership or activation and needs no topology admin-intent, except
when the original writer was revoked: --dry-run then reports action owner_revoked,
and --admin-intent writer_retry_effects with the reviewed --expected-state lets the
owner host retry the parked Git effect once under its own authority (recorded as
retried_under: owner_host); a withdrawal effect is never retried that way.
git-durability --pat-file retries every parked push of the worktree; requests refused
on their own are listed in parked_pushes.refused, the result is status partial, and it exits 1.
retry-effects <source> --parked-pushes does the same without a credential change: one more
attempt per Git effect of the source's worktree parked on a push (git_push_unavailable,
push_unconfirmed, integrate_conflict, publish_secret_found); a push the remote rejected because it moved publishes
over the remote without moving the checkout (gbrain sources refresh brings remote files in).
retry-effects <source> --parked-code <code> gives one more attempt to every Git effect of the
source's worktree with a target parked on that code; doctor parked_effects and writer status list
each parked code with its command. A target a .gitignore rule excludes parks at once as
git_target_ignored, naming the rule: change the rule first, or the retry parks it again.
settle-effects records a settled disposition on Git effects a retry can never move, only on an
exact-target proof: the target is now declared db_only in gbrain.yml, or the effect belongs to a
former canonical worktree and the fetched remote branch holds the current bytes a later pushed Git
effect wrote (nothing is fetched). The failure, request and target bytes are kept; doctor and
retries skip settled effects. Preview first; --apply needs the preview's --expect <plan_hash>.
--unsettle (previewed and plan-bound the same way) reverses a settlement; both stay in history.
--retire settles an effect of a former binding that nothing current owes: its source was replaced,
or each target's page is gone, deleted or past the revision the effect owed; a page still at that
revision is refused (write it through gbrain, then preview again). Ask the user first.
lock sets an opt-in, brain-level writer admin lock (config key persistence.writer_admin_lock)
and unlock clears it; both are local-only, idempotent and print the resulting state.
While locked, writer claim, activate and transfer (prepare, accept and cancel) are refused with
writer_admin_locked for every caller; ordinary writes continue. lock refuses while a transfer
is prepared and not yet accepted. There is no --force: the escape hatch is the local unlock
(operator workflow: unlock, administer, lock). The lock guards against routine or accidental
agent administration; it is not a security boundary against a caller with the same shell.
Binaries older than this release do not consult the lock. status shows admin_lock,
local_host_id, blocking effects and the latest admitter/consumer versions per host.`;

export const LOCAL_WRITER_HELP = `Usage:
  gbrain auth local-writer list [--limit <1-1000>] [--before <uuid>] [--json]
  gbrain auth local-writer register <cli|stdio> [--source-ids <csv>] [--scopes read,write]
    [--allowed-operations <csv>] [--slug-prefixes <csv>] [--replace] [--dry-run] [--json]
  gbrain auth local-writer revoke <uuid> [--dry-run] [--json]

Use --brain <id> to select a database. Registrations default to all sources and
read/write operations. Existing grants never widen silently: --replace requires
the complete intended grant and revokes the prior registration. Credentials stay
in private local files. CLI is the trusted administration lane; stdio stays remote.
A revoked CLI cannot replace itself through a running owner. Stop that owner and
explicitly register --replace locally to authorize a new principal.`;

/**
 * The brain-host preconditions of every local administration command: a
 * configured brain, reached locally (an ordinary remote token is not
 * administration authority).
 */
export function adminHostConfig<T extends GBrainConfig>(config: T | null | undefined, brainId: string, what: string, command: string): T {
  if (!config) throw opError('invalid_params', 'No brain is configured. Run gbrain init first.',
    `No brain ${brainId} is configured under this GBRAIN_HOME. Run the command on the brain host with its GBRAIN_HOME; creating a brain here with gbrain init is the user's decision.`,
    { fix: readFix('Reports which config and brain this machine resolves, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) });
  if (isThinClient(config)) throw opError('permission_denied', `${what} runs locally on the selected brain host; an ordinary remote token is not administration authority.`,
    `This install reaches brain ${brainId} through a remote token. Ask the user to run the same gbrain ${command} command in a terminal on the machine that hosts the brain.`,
    { fix: { argv: ['gbrain', 'whoami', '--json'], consent: [], actor: 'agent', why: 'Shows which remote brain and principal this install uses, read-only.', requires_exclusive: false,
      user_message: `${what} has to run on the machine that hosts this brain. Please run the same command in a terminal there.` } });
  return config;
}

type Group = 'writer' | 'local-writer';
const GROUP_ARGV: Record<Group, string[]> = { writer: ['gbrain', 'sources', 'writer'], 'local-writer': ['gbrain', 'auth', 'local-writer'] };
const BARE_FLAGS = ['--json', '--dry-run', '--replace', '--probe', '--confirm-quiesced', '--self-transfer', '--confirm-relocated-root', '--retire-lost-owner', '--copied-identity', '--cleanup-dead-local-locks', '--shared-skills', '--enable', '--disable', '--parked-pushes', '--apply', '--unsettle', '--retire'];
/** A CLI usage refusal: the exact usage in the suggestion, the group's help as the read-only fix. */
function invalid(group: Group, message: string, suggestion: string) {
  return opError('invalid_params', message, suggestion, {
    fix: readFix(`Prints every ${GROUP_ARGV[group].slice(1).join(' ')} form with its flags.`, { argv: [...GROUP_ARGV[group], '--help'] }),
  });
}
export function parsePersistenceAdminArgs(group: Group, args: string[]): {
  operation: PersistenceAdminOperation; params: Record<string, unknown>; brain?: string; json: boolean;
} {
  const positional: string[] = [];
  const params: Record<string, unknown> = {};
  let brain: string | undefined, json = false;
  const values: Record<string, string> = {
    '--path': 'path', '--source': 'source_id', '--expected-epoch': 'expected_epoch', '--manifest': 'manifest',
    '--source-ids': 'source_ids', '--scopes': 'scopes', '--allowed-operations': 'allowed_operations',
    '--slug-prefixes': 'slug_prefixes', '--limit': 'limit', '--before': 'before',
    '--admin-intent': 'admin_intent', '--expected-state': 'expected_state', '--request-id': 'request_id', '--pat-file': 'pat_file', '--parked-code': 'parked_code',
    '--state': 'state', '--group-by': 'group_by', '--since': 'since', '--code': 'code', '--origin': 'origin', '--category': 'category', '--expect': 'expect', '--operation': 'operation', '--owner-host': 'owner_host',
  };
  const arrays = new Set(['source_ids', 'scopes', 'allowed_operations', 'slug_prefixes']);
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('-')) { positional.push(token); continue; }
    const equal = token.indexOf('=');
    const flag = equal < 0 ? token : token.slice(0, equal);
    if (seen.has(flag)) throw invalid(group, `Duplicate option ${flag}.`, `Pass ${flag} once; for a list, give one comma-separated value (e.g. --scopes read,write).`);
    seen.add(flag);
    if (BARE_FLAGS.includes(flag)) {
      if (equal >= 0) throw invalid(group, `${flag} does not accept a value.`, `Write ${flag} on its own (no =value); leave it out to keep it off.`);
      if (flag === '--json') json = true;
      else params[flag.slice(2).replaceAll('-', '_')] = true;
      continue;
    }
    if (flag !== '--brain' && !values[flag]) throw invalid(group, `Unknown administration option: ${flag}.`,
      `Remove ${flag}; the accepted options are --brain, ${Object.keys(values).join(', ')} and the bare flags ${BARE_FLAGS.join(', ')}.`);
    const value = equal >= 0 ? token.slice(equal + 1) : args[++i];
    if (value === undefined || value.startsWith('--')) throw invalid(group, `${flag} requires a value.`,
      `Give ${flag} its value right after it, as ${flag} <value> or ${flag}=<value>.`);
    if (flag === '--brain') { brain = value; continue; }
    const key = values[flag];
    params[key] = arrays.has(key) ? value.split(',').map(part => part.trim()).filter(Boolean)
      : key === 'limit' ? Number(value) : key === 'path' || key === 'pat_file' ? resolve(value) : value;
  }
  let operation: PersistenceAdminOperation;
  if (group === 'writer') {
    const verb = positional.shift();
    if (verb === 'status') operation = 'writer_status';
    else if (verb === 'failures') operation = 'writer_failures';
    else if (verb === 'retry-effects') operation = 'writer_retry_effects';
    else if (verb === 'settle-effects') operation = 'writer_settle_effects';
    else if (verb === 'git-durability') operation = 'writer_git_durability';
    else if (verb === 'claim') operation = 'writer_claim';
    else if (verb === 'activate') operation = 'writer_activate';
    else if (verb === 'deactivate') operation = 'writer_deactivate';
    else if (verb === 'lock') operation = 'writer_lock';
    else if (verb === 'unlock') operation = 'writer_unlock';
    else if (verb === 'transfer') {
      const phase = positional.shift();
      if (phase !== 'prepare' && phase !== 'accept' && phase !== 'cancel') throw invalid(group, 'Transfer requires prepare or accept (or cancel, which ends a prepared transfer).',
        'Run gbrain sources writer transfer prepare on the current owner host first, then gbrain sources writer transfer accept on the successor with the epoch and manifest prepare printed; gbrain sources writer transfer cancel <source> --expected-epoch <n> on the owner host ends a transfer nobody will accept.');
      operation = phase === 'prepare' ? 'writer_transfer_prepare' : phase === 'accept' ? 'writer_transfer_accept' : 'writer_transfer_cancel';
    } else throw invalid(group, 'Writer administration requires status, failures, movement, retry-effects, settle-effects, git-durability, claim, activate, deactivate, transfer, lock, or unlock.',
      `Name the action after gbrain sources writer${verb ? ` instead of ${verb}` : ''}; start with gbrain sources writer status --json, which changes nothing.`);
    const source = positional.shift();
    if (source !== undefined) {
      if (params.source_id !== undefined) throw invalid(group, 'Specify the source once.',
        `Name the source either as the argument after the action or with --source, not both (here ${source} and ${String(params.source_id)}).`);
      params.source_id = source;
    }
  } else {
    const verb = positional.shift();
    if (verb === 'list') operation = 'local_writer_list';
    else if (verb === 'register') { operation = 'local_writer_register'; params.lane = positional.shift(); }
    else if (verb === 'revoke') { operation = 'local_writer_revoke'; params.id = positional.shift(); }
    else throw invalid(group, 'Local writer administration requires list, register, or revoke.',
      `Name the action after gbrain auth local-writer${verb ? ` instead of ${verb}` : ''}: list (read-only), register cli|stdio, or revoke followed by a writer id from list.`);
  }
  if (positional.length) throw invalid(group, `Unexpected argument: ${positional[0]}.`,
    `Remove ${positional[0]}; this action takes at most one positional argument, and every other value goes after its flag.`);
  return { operation, params, brain, json };
}

export async function runPersistenceAdminCli(group: Group, args: string[], connected?: BrainEngine): Promise<void> {
  // #6317 (I2): the movement check waits a window on this process's own engine; it never crosses the owner IPC.
  if (group === 'writer' && args[0] === 'movement') {
    const { runWriterMovementCli } = await import('./sources-writer-movement-cli.ts');
    return runWriterMovementCli(args.slice(1), connected);
  }
  if (!args.length || args.some(arg => arg === '--help' || arg === '-h')) {
    console.log(group === 'writer' ? WRITER_HELP : LOCAL_WRITER_HELP);
    return;
  }
  let owned: BrainEngine | undefined;
  try {
    const parsed = parsePersistenceAdminArgs(group, args);
    const brainId = resolveBrainId(parsed.brain ?? getCliOptions().brain);
    const config = adminHostConfig(persistenceConfigForBrain(brainId === 'host' ? loadConfig() : null, brainId, brainId === 'host' ? [] : loadMounts()), brainId,
      'Writer administration', GROUP_ARGV[group].slice(1).join(' '));
    // #12976: retiring a lost owner needs the database to itself, and its preview must leave a fresh home untouched.
    const retiring = parsed.operation === 'writer_deactivate' && parsed.params.retire_lost_owner === true;
    const delegated = connected || retiring ? { handled: false as const } : await maybeDelegateLocalAdministration(parsed.operation, parsed.params, config,
      { timeoutMs: getCliOptions().timeoutMs ?? undefined });
    let result: unknown;
    if (delegated.handled) result = delegated.result;
    else {
      const { isReadOnlyPersistenceAdmin } = await import('../core/persistence/admin-contract.ts');
      const isReadOnlyAdmin = isReadOnlyPersistenceAdmin(parsed.operation, parsed.params);
      if (!connected) {
        if (isReadOnlyAdmin) {
          const { constructEngine } = await import('../core/engine-construct.ts');
          owned = await constructEngine(toEngineConfig(config));
        } else {
          const { createEngine } = await import('../core/engine-factory.ts');
          owned = await createEngine(toEngineConfig(config));
        }
        if (retiring || isReadOnlyAdmin && ['writer_deactivate', 'writer_status'].includes(parsed.operation)) (await import('../core/persistence/filesystem-guard.ts')).suppressConnectRootRefresh(owned);
        await owned.connect(toEngineConfig(config));
        if (retiring && !isReadOnlyAdmin && await (await import('../core/migrate-pending.ts')).hasPendingMigrations(owned)) await owned.initSchema({ ifNeeded: true });
      }
      const targetEngine = isReadOnlyAdmin
        ? (await import('../core/read-only-engine.ts')).createReadOnlyEngine(connected ?? owned!, 'persistence-admin:' + parsed.operation)
        : (connected ?? owned!);
      result = await runPersistenceAdministration(targetEngine, parsed.operation, parsed.params, config,
        brainId === 'host' ? 'owner' : 'mounted_database');
    }
    if (['writer_status', 'writer_lock', 'writer_unlock'].includes(parsed.operation)) result = { selected_brain: brainId, ...(result as Record<string, unknown>) };
    // #6650: the failures drill-down prints a table for a person and JSON only with --json (fixes rendered for the CLI either way).
    if (parsed.operation === 'writer_failures') {
      const { renderWriterFailures } = await import('./sources-writer-failures.ts');
      await writeStdoutFinal(renderWriterFailures(result as Parameters<typeof renderWriterFailures>[0], parsed.json));
      return;
    }
    // #5182: activation proceeds, but a source whose Git effects it leaves skipped is named for a person on stderr too.
    if (parsed.operation === 'writer_activate' && !parsed.json) {
      for (const warning of (result as { warnings?: Array<{ message: string }> }).warnings ?? []) process.stderr.write(`warning: ${warning.message}\n`);
    }
    await writeStdoutFinal(JSON.stringify(result, bigintToStringReplacer, 2) + '\n');
    // #6678: a credential repair that refused some parked pushes on their own is partial and exits 1.
    if ((parsed.operation === 'writer_git_durability' || parsed.operation === 'writer_retry_effects') && (result as { status?: unknown }).status === 'partial') setCliExitVerdict(1);
  } catch (error) {
    if (!await reportPersistenceCliError(error, args.includes('--json'))) {
      console.error(error instanceof Error ? error.message : String(error));
      setCliExitVerdict(1);
    } else if ((error as { code?: unknown }).code === 'confirmation_required') setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
  } finally { if (owned) await finishCliTeardown({ engine: owned, drainTimeoutMs: 1000 }); }
}
