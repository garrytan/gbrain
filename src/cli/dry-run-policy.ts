/**
 * Which CLI-only commands really preview under `--dry-run` (#13431).
 *
 * The generated flag registry holds one flat flag list per command, so a
 * `--dry-run` that only one subcommand reads was legal for every sibling:
 * `auth revoke <name> --dry-run` revoked the token, `bootstrap uninstall
 * --delete-brain --yes --dry-run` deleted the brain folder, `config unset
 * <key> --dry-run` removed the key. This table is the other way round: a path
 * that is not listed as a preview refuses the flag before anything runs, so a
 * new subcommand that forgets the flag refuses instead of ignoring it.
 *
 * Shared operations are not here: core/ops/dry-run.ts already guards every one
 * of them. A command whose registry row has no `--dry-run` keeps its
 * unknown-flag refusal, and refuses here when the line also has a help word.
 */
import { opError, type OperationError } from '../core/ops/contract.ts';
import { CLI_FLAG_REGISTRY } from '../core/cli-flag-registry.generated.ts';
import { exitCliError } from './cli-error.ts';
import { routeCommand } from './command-route.ts';

/** One form of a command that reads `--dry-run` and changes nothing under it. */
export interface PreviewForm {
  /** Leading words after the command (`member link`). Absent: any arguments. */
  path?: string;
  /** Leading words this form does not cover. */
  notPaths?: readonly string[];
  /** At least one of these flags is present. */
  needs?: readonly string[];
  /** None of these flags is present: each selects a mode that ignores `--dry-run`. */
  not?: readonly string[];
}

const ANY: readonly PreviewForm[] = [{}];
const paths = (...names: string[]): PreviewForm[] => names.map(path => ({ path }));

/** `restore` previews on a managed brain; runRestore (commands/sources.ts) refuses it on any other. */
const SOURCES: readonly PreviewForm[] = [
  ...paths('add', 'remove', 'archive', 'restore', 'reclone', 'purge', 'attach', 'detach', 'mirror-readonly', 'mirror-writable', 'set-sync', 'set-extract-atoms',
    'refresh', 'git-reconcile', 'host-repo', 'reindex', 'canonical', 'set-path', 'retry-held', 'reset-upstream', 'harden', 'pull', 'unharden'),
  ...paths('writer retry-effects', 'writer settle-effects', 'writer git-durability', 'writer claim', 'writer activate', 'writer deactivate', 'writer release',
    'writer transfer prepare', 'writer transfer accept', 'writer transfer cancel'),
];

export const DRY_RUN_PREVIEWS: Readonly<Record<string, readonly PreviewForm[]>> = {
  access: paths('member link', 'member unlink', 'member source add'),
  'apply-migrations': ANY,
  auth: paths('rescope', 'rescope-client', 'rescope-token', 'local-writer register', 'local-writer revoke'),
  autopilot: [{ needs: ['--install'], not: ['--uninstall', '--status', '--pause', '--resume', '--retry-global'] }],
  backfill: ANY,
  'book-mirror': ANY,
  bootstrap: [{ path: 'harness', needs: ['--remove'] }],
  calibration: [{ needs: ['--undo-wave'], not: ['--regenerate'] }],
  'check-backlinks': paths('fix'),
  'check-resolvable': ANY,
  config: [],
  connectors: paths('sync'),
  'db-repair': [{ not: ['--yes', '-y'] }],
  decide: [...paths('calibrate', 'judge-agreement'), { path: 'sweep', needs: ['--claims'] }],
  dedupe: paths('decide', 'classes', 'sample'),
  doctor: [{ needs: ['--fix', '--remediate'] }],
  dream: [{ notPaths: ['reset-key'] }],
  embed: ANY,
  embeddings: paths('prewarm', 'bits build', 'halfvec build', 'halfvec drop'),
  eval: paths('prune'),
  episodes: paths('import'),
  extract: [{ notPaths: ['status', 'benchmark'], not: ['--explain'] }],
  'extract-conversation-facts': ANY,
  facts: paths('relink', 'retry-dead'),
  files: paths('upload', 'upload-raw', 'sync', 'mirror', 'unmirror', 'redirect', 'restore', 'clean'),
  forget: [{ needs: ['--purge'], not: ['--status', '--match'] }, { needs: ['--status'] }],
  frontmatter: paths('validate', 'generate'),
  git: paths('commit-push'),
  identity: paths('backfill'),
  integrations: paths('install'),
  integrity: paths('auto'),
  jobs: [...paths('submit', 'prune', 'authorize-legacy'), { path: 'cancel', needs: ['--select'] }],
  library: paths('index'),
  lint: ANY,
  loops: paths('drop sender', 'mute', 'unmute'),
  maintain: [{ not: ['--unschedule', '--unattended', '--status', '--purge'] }],
  mcp: paths('grant', 'expose', 'admin'),
  'memory-proposals': paths('approve', 'deny'),
  migrate: ANY,
  pages: paths('purge-deleted', 'prune-history'),
  people: paths('promote'),
  'pglite-repair': ANY,
  policy: paths('setup'),
  projections: paths('drain'),
  'reconcile-links': ANY,
  reindex: [{ not: ['--synopsis', '--apply'] }, { needs: ['--synopsis'], not: ['--yes'] }],
  'reindex-code': ANY,
  'reindex-frontmatter': ANY,
  'reindex-search-vector': ANY,
  repair: ANY,
  'repair-jsonb': ANY,
  repos: SOURCES,
  'retrieval-upgrade': ANY,
  setup: ANY,
  skillify: paths('scaffold'),
  skillopt: ANY,
  skillpack: paths('scaffold', 'reference', 'sync', 'migrate-fence', 'scrub-legacy-fence-rows', 'harvest', 'init', 'init-brain-pack', 'pack', 'endorse', 'remove'),
  'skills-loop': paths('share'),
  sources: [...SOURCES, ...paths('set-private')],
  storage: paths('init'),
  sync: [{ notPaths: ['status', 'unblock', 'trigger'], not: ['--status', '--skip-failed', '--break-lock', '--force-break-lock', '--acknowledge-managed'] }],
  takes: [{ path: 'embed' }, { path: 'extract', needs: ['--from-pages'] }],
  transcripts: [...paths('ingest', 'archive run', 'archive backfill'), { path: 'archive adopt-legacy', not: ['--apply'] }],
  trust: [{ path: 'backfill', not: ['--label-lowerings'] }, { path: 'claim-sources' }],
  upgrade: [{ not: ['--check-downgrade'] }],
  waiting: [],
};

/** `gbrain search modes|stats|tune|diagnose` run a CLI handler, not the search operation, and none of them previews under `--dry-run`. */
const SEARCH_DASHBOARDS: ReadonlySet<string> = new Set(['modes', 'stats', 'tune', 'diagnose']);

/** The forms that hand what follows a bare `--` to a prompt or another program, so a `--dry-run` there is not gbrain's. */
const PASSES_ON_AFTER_DASHES: Readonly<Record<string, string>> = { agent: 'run', creds: 'run', google: 'exec' };

/** Forms whose parser refuses a repeated flag, and refuses a flag where a value belongs, so nothing there can take `--dry-run` as a value. */
const READS_EACH_FLAG_ONCE: Readonly<Record<string, readonly PreviewForm[]>> = {
  auth: paths('local-writer'),
  extract: [{ needs: ['--repair-attendance'] }],
  mcp: ANY,
  migrate: paths('embeddings'),
  repos: paths('writer'),
  'retrieval-upgrade': ANY,
  sources: paths('writer'),
};

/** Where the comment of a pasted line starts. zsh, the shell of macOS, hands `# words` typed at the prompt over as arguments, so a lone `#` ends the command unless it is the value of a flag that git or autopilot take one for. */
function commentStart(command: string, args: readonly string[]): number {
  const valued = SCANNED_VALUE_FLAGS[command] ?? [];
  const at = args.findIndex((a, i) => a === '#' && !valued.includes(args[i - 1] ?? ''));
  return at < 0 ? args.length : at;
}

const DRY_RUN = /^[-\u2013\u2014]{1,2}dry[-_]?run(?:=[\s\S]*)?$/i;

/** The dry-run flag as typed: `--dry-run`, or a misspelling every handler would drop (`--dry_run`, `--dryrun`, `--DRY-RUN`, `-dry-run`, or the long dash a document pastes). `late`: it stands only after a bare `--`, where some handlers read it and others do not. */
function dryRunToken(command: string, args: readonly string[]): { token: string; late: boolean } | undefined {
  const end = args.indexOf('--');
  const typed = (tokens: readonly string[]) => tokens.filter(a => DRY_RUN.test(a)).map(a => a.split('=')[0]!);
  const read = typed(end < 0 ? args : args.slice(0, end));
  if (read.length) return { token: read.includes('--dry-run') ? '--dry-run' : read[0]!, late: false };
  const late = end < 0 || PASSES_ON_AFTER_DASHES[command] !== undefined && PASSES_ON_AFTER_DASHES[command] === args[0] ? [] : args.slice(end + 1).filter(a => DRY_RUN.test(a));
  return late.length ? { token: late[0]!.replace(/=[\s\S]*/, '=…'), late: true } : undefined;
}

const hasFlag = (args: readonly string[], flags: readonly string[]) => args.some(a => flags.includes(a.split('=')[0]!));

/** Value flags of the two commands that find their subcommand among the flags (commands/git.ts, commands/autopilot.ts). */
export const SCANNED_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  git: ['-m', '--message', '--path', '--repo', '--source', '--expect', '--resolve', '--base', '--branch', '--expect-remote', '--scan-timeout', '--from', '--to'],
  autopilot: ['--repo', '--interval', '--target', '--reason', '--phase'],
};

/** The arguments with the subcommand where the form table looks for it, read in order as those parsers do: `git --path x commit-push` leads with `commit-push`, `autopilot install` reads as `--install`. */
function asDispatched(command: string, args: readonly string[]): readonly string[] {
  const valued = SCANNED_VALUE_FLAGS[command];
  if (!valued) return args;
  const words: string[] = [];
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (command === 'git' && args[i] === '--') break; // paths follow; autopilot reads its modes there too
    const word = !args[i]!.startsWith('-');
    if (word) words.push(args[i]!);
    out.push(word && command === 'autopilot' ? `--${args[i]}` : args[i]!);
    if (valued.includes(args[i]!) && i + 1 < args.length) out.push(args[++i]!);
  }
  return command === 'git' ? [...words.slice(0, 1), ...out] : out;
}

function leads(args: readonly string[], path: string): boolean {
  return path.split(' ').every((word, i) => args[i] === word);
}

function covers(form: PreviewForm, args: readonly string[]): boolean {
  return (form.path === undefined || leads(args, form.path))
    && !(form.notPaths ?? []).some(p => leads(args, p))
    && (form.needs === undefined || hasFlag(args, form.needs))
    && !(form.not !== undefined && hasFlag(args, form.not));
}

/** Whether this invocation is a form that reads `--dry-run` and changes nothing under it. */
export function previewsDryRun(command: string, args: readonly string[]): boolean {
  const dispatched = asDispatched(command, args.slice(0, commentStart(command, args)));
  return (DRY_RUN_PREVIEWS[command] ?? []).some(form => covers(form, dispatched));
}

function formText(command: string, form: PreviewForm): string {
  const needs = form.needs ? ` ${form.needs.length > 1 ? form.needs.join('|') : form.needs[0]}` : '';
  return `gbrain ${command}${form.path ? ` ${form.path}` : ''}${needs} --dry-run`;
}

/** What was asked, without echoing an argument that could be a value or a secret. */
function askedText(command: string, args: readonly string[]): string {
  const forms = DRY_RUN_PREVIEWS[command] ?? [];
  const modes = [...new Set(forms.flatMap(f => f.not ?? []))].filter(flag => hasFlag(args, [flag]));
  const sub = args[0] !== undefined && /^[a-z][a-z-]*$/.test(args[0]) ? ` ${args[0]}` : '';
  return `gbrain ${command}${sub}${modes.length ? ` ${modes[0]}` : ''}`;
}

/**
 * The refusal for a `--dry-run` this invocation would ignore, or null. The
 * caller runs it before any file, database, service or paid call.
 */
export function dryRunRefusal(command: string, typedArgs: readonly string[]): OperationError | null {
  const args = typedArgs.slice(0, commentStart(command, typedArgs));
  const dashboard = command === 'search' && SEARCH_DASHBOARDS.has(args[0] ?? '');
  const legal = CLI_FLAG_REGISTRY[command];
  if (command === 'call' || !dashboard && !legal) return null; // `gbrain call` refuses the flag itself (commands/call.ts)
  const typed = dryRunToken(command, args);
  if (typed === undefined) return null;
  const { token, late } = typed;
  const asked = askedText(command, args);
  if (late) return opError('invalid_params', `${asked} may not read a ${token} after --, so nothing was run or changed.`, 'Move --dry-run before the --.');
  if (token !== '--dry-run') {
    return opError('invalid_params', `${asked} does not read ${token}, so nothing was run.`,
      `The flag is spelled --dry-run. Use that spelling where the command has a preview: gbrain ${command} --help.`);
  }
  // The unknown-flag check refuses it, but a line with a help word can reach the command's own handler first.
  if (!dashboard && !legal!.includes('--dry-run') && !typedArgs.some(a => a === '--help' || a === '-h' || a === 'help')) return null;
  if (previewsDryRun(command, args)) {
    const valued = args.find(a => a !== '--dry-run' && a.split('=')[0] === '--dry-run');
    if (valued === undefined) return null;
    const value = valued.slice(valued.indexOf('=') + 1);
    return opError('invalid_params', `${asked} reads --dry-run as a switch, which takes no value (--dry-run=${value === 'true' || value === 'false' ? value : '…'}), so nothing was run or changed.`, 'Write --dry-run on its own.');
  }
  if (previewsDryRun(command, args.filter(a => a !== '--dry-run'))) {
    return opError('invalid_params', `gbrain ${command} reads its subcommand first, so nothing was run or changed.`, 'Move --dry-run after the subcommand.');
  }
  const forms = (DRY_RUN_PREVIEWS[command] ?? []).filter(f => f.path !== undefined || f.needs !== undefined).map(f => formText(command, f));
  const previews = !forms.length ? '' : forms.length > 5 ? ` Other forms of this command do preview: gbrain ${command} --help.` : ` What does preview: ${forms.join('; ')}.`;
  return opError('invalid_params', `${asked} has no dry run, so nothing was run or changed (unknown flag: --dry-run).`,
    `To run it for real, leave out --dry-run; ask the user first if it deletes, revokes or overwrites anything.${previews}`);
}

/**
 * Write a `--dry-run` that follows another flag twice, in place. A parser that
 * takes the next argument as that flag's value would read
 * `git commit-push -m --dry-run -- a.md` as the message and commit; it now
 * takes the first copy and reads the second. Nothing else moves, so every other
 * argument keeps the meaning the form table judged.
 */
export function repeatDryRun(command: string, args: readonly string[]): string[] {
  if ((READS_EACH_FLAG_ONCE[command] ?? []).some(form => covers(form, args))) return [...args];
  const end = args.indexOf('--');
  const takable = (i: number) => i > 0 && (end < 0 || i < end) && args[i] === '--dry-run' && args[i - 1]!.startsWith('-') && !args[i - 1]!.includes('=');
  return args.flatMap((a, i) => takable(i) ? [a, a] : [a]);
}

/**
 * The arguments a previewing form runs with. Its pasted comment is cut off, so
 * the handler reads what the form table judged: `db-repair --dry-run # add --yes`
 * stays a preview. A line that names `--dry-run` only in its comment is left as typed.
 */
export function previewArgs(command: string, args: readonly string[]): string[] {
  const line = args.slice(0, commentStart(command, args));
  return dryRunToken(command, line) ? repeatDryRun(command, line) : [...args];
}

/**
 * main()'s call, with the whole argv after the global flags: exits 2 on a
 * refusal, else leaves `argv` with a `--dry-run` no other flag or comment can
 * take away. It asks before help is decided: a `--help` can be another flag's
 * value (`git commit-push -m --dry-run -m --help` commits) or stand where the
 * handler does not look for it (`connectors logout x --dry-run --help` deletes).
 */
export function refuseIgnoredDryRun(argv: string[]): void {
  const [command, ...args] = argv as [string, ...string[]];
  const asked = routeCommand(command === 'ask' ? 'query' : command, args);
  const refusal = dryRunRefusal(asked.command, asked.subArgs);
  if (refusal) exitCliError(refusal, asked.command);
  if (previewsDryRun(asked.command, asked.subArgs)) argv.splice(1, args.length, ...previewArgs(command, args));
}
