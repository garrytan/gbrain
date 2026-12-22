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
 * unknown-flag refusal.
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
  ...paths('writer retry-effects', 'writer settle-effects', 'writer git-durability', 'writer claim', 'writer activate', 'writer deactivate',
    'writer transfer prepare', 'writer transfer accept', 'writer transfer cancel'),
];

export const DRY_RUN_PREVIEWS: Readonly<Record<string, readonly PreviewForm[]>> = {
  access: paths('member link', 'member unlink', 'member source add'),
  'apply-migrations': ANY,
  auth: paths('rescope', 'rescope-client', 'rescope-token', 'local-writer register', 'local-writer revoke'),
  autopilot: [{ needs: ['--install'], not: ['--uninstall', '--status'] }],
  backfill: ANY,
  'book-mirror': ANY,
  bootstrap: [{ path: 'harness', needs: ['--remove'] }],
  calibration: [{ needs: ['--undo-wave'] }],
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
  embeddings: paths('prewarm', 'halfvec build', 'halfvec drop'),
  engine: paths('swap'),
  enrich: ANY,
  episodes: paths('import'),
  extract: [{ notPaths: ['status', 'benchmark'], not: ['--explain'] }],
  'extract-conversation-facts': ANY,
  facts: paths('relink', 'retry-dead'),
  files: paths('upload', 'upload-raw', 'sync', 'mirror', 'unmirror', 'redirect', 'restore', 'clean'),
  forget: [{ needs: ['--purge'], not: ['--status', '--match'] }],
  frontmatter: paths('validate', 'generate'),
  git: paths('commit-push'),
  identity: paths('backfill'),
  integrations: paths('install'),
  integrity: paths('auto'),
  jobs: [...paths('submit', 'prune', 'authorize-legacy'), { path: 'cancel', needs: ['--select'] }],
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
  reindex: ANY,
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
  sources: SOURCES,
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

/** Commands whose arguments after a bare `--` are text or file names; the others read flags there. */
const TEXT_AFTER_DASHES: ReadonlySet<string> = new Set(['agent', 'git']);

const MISSPELLED = /^--dry[-_]?run(?:=[\s\S]*)?$/i;

/** The dry-run flag as typed: `--dry-run`, or a misspelling every handler would drop (`--dry_run`, `--dryrun`, `--DRY-RUN`). */
function dryRunToken(command: string, args: readonly string[]): string | undefined {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  if ((TEXT_AFTER_DASHES.has(command) ? options : args).some(a => a.split('=')[0] === '--dry-run')) return '--dry-run';
  return options.find(a => MISSPELLED.test(a))?.split('=')[0];
}

const hasFlag = (args: readonly string[], flags: readonly string[]) => args.some(a => flags.includes(a.split('=')[0]!));

/** `gbrain git` flags that take the next argument, as commands/git.ts parses them. */
const GIT_VALUE_FLAGS: ReadonlySet<string> = new Set(['-m', '--message', '--path', '--repo', '--source', '--expect', '--resolve', '--base', '--branch', '--expect-remote', '--scan-timeout', '--from', '--to']);

/** The command's leading words. `git` reads its subcommand after flags too (`git --path x commit-push`). */
function leads(command: string, args: readonly string[], path: string): boolean {
  if (command === 'git') return args.find((a, i) => !a.startsWith('-') && !GIT_VALUE_FLAGS.has(args[i - 1] ?? '')) === path;
  return path.split(' ').every((word, i) => args[i] === word);
}

function covers(command: string, form: PreviewForm, args: readonly string[]): boolean {
  return (form.path === undefined || leads(command, args, form.path))
    && !(form.notPaths ?? []).some(p => leads(command, args, p))
    && (form.needs === undefined || hasFlag(args, form.needs))
    && !(form.not !== undefined && hasFlag(args, form.not));
}

/** Whether this invocation is a form that reads `--dry-run` and changes nothing under it. */
export function previewsDryRun(command: string, args: readonly string[]): boolean {
  return (DRY_RUN_PREVIEWS[command] ?? []).some(form => covers(command, form, args));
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
export function dryRunRefusal(command: string, args: readonly string[]): OperationError | null {
  const dashboard = command === 'search' && SEARCH_DASHBOARDS.has(args[0] ?? '');
  const legal = CLI_FLAG_REGISTRY[command];
  if (command === 'call' || !dashboard && !legal) return null; // `gbrain call` refuses the flag itself (commands/call.ts)
  const token = dryRunToken(command, args);
  if (token === undefined) return null;
  const asked = askedText(command, args);
  if (token !== '--dry-run') {
    return opError('invalid_params', `${asked} does not read ${token}, so nothing was run.`,
      `The flag is spelled --dry-run. Use that spelling where the command has a preview: gbrain ${command} --help.`);
  }
  if (!dashboard && !legal!.includes('--dry-run')) return null;
  if (previewsDryRun(command, args)) return null;
  if (previewsDryRun(command, args.filter(a => a !== '--dry-run'))) {
    return opError('invalid_params', `gbrain ${command} reads its subcommand first, so nothing was run or changed.`, 'Move --dry-run after the subcommand.');
  }
  const forms = (DRY_RUN_PREVIEWS[command] ?? []).filter(f => f.path !== undefined || f.needs !== undefined).map(f => formText(command, f));
  const previews = !forms.length ? '' : forms.length > 5 ? ` Other forms of this command do preview: gbrain ${command} --help.` : ` What does preview: ${forms.join('; ')}.`;
  return opError('invalid_params', `${asked} has no dry run, so nothing was run or changed (unknown flag: --dry-run).`,
    `To run it for real, leave out --dry-run; ask the user first if it deletes, revokes or overwrites anything.${previews}`);
}

/** main()'s call: the command as typed, aliases included. Exits 2 on a refusal. */
export function refuseIgnoredDryRun(command: string, args: string[]): void {
  const asked = routeCommand(command === 'ask' ? 'query' : command, args);
  const refusal = dryRunRefusal(asked.command, asked.subArgs);
  if (refusal) exitCliError(refusal, asked.command);
}
