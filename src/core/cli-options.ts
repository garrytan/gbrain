/**
 * Global CLI flags parsed before command dispatch.
 *
 * Keeping this separate from per-command flag parsing so that
 * `gbrain --progress-json doctor` works: the global flag is stripped
 * before cli.ts looks at argv[0] for the subcommand.
 *
 * Threading: every command handler receives a resolved CliOptions object.
 * Shared-operation handlers see the same values via OperationContext.cliOpts.
 */

import type { ProgressOptions } from './progress.ts';
import { opError } from './ops/contract.ts';

export interface CliOptions {
  rawDryRun?: boolean;
  quiet: boolean;
  progressJson: boolean;
  progressInterval: number; // ms
  /**
   * v0.31.1 (Issue #734, ENG-4): user-supplied per-call timeout for thin-client
   * routed MCP calls. `null` means "use the per-command default" (30s for most
   * ops, 180s for `think`). When set, applies to every routed call in the
   * current invocation.
   */
  timeoutMs: number | null;
  /**
   * v0.40.4 — `--explain` flag for `gbrain search/query`. Switches the
   * default formatter to a per-stage attribution view that shows
   * base_score + each boost stage's multiplier + rank delta from
   * the reranker. Has no effect on other commands.
   */
  explain: boolean;
  /** `--timings` on `gbrain search/query`: per-phase `timings_ms` and model-call `cost` (cli/search-timings.ts). */
  timings?: boolean;
  /**
   * `--brain <id>` — which BRAIN (database) this invocation targets: 'host'
   * or a mount id from ~/.gbrain/mounts.json. Parsed here (stripped before
   * per-command parsing, like --source) so it can never collide with
   * per-op flag parsing. `null` = no explicit flag; connectEngine resolves
   * the ambient tiers (GBRAIN_BRAIN_ID / .gbrain-mount / mount-path / 'host')
   * via src/core/brain-resolver.ts.
   */
  brain: string | null;
  /**
   * #5232: `--wait <seconds>` — how long a write waits for its commit before
   * the CLI reports it pending (persistence/write-wait.ts). `null` = resolve
   * GBRAIN_WRITE_WAIT_MS / persistence.write_wait_ms / the 30 s default. Unset when
   * the flag is absent.
   */
  writeWaitMs?: number | null;
  /** #5232: `--accept-pending` (true) / `--no-accept-pending` (false); unset = GBRAIN_ACCEPT_PENDING. */
  acceptPending?: boolean | null;
  /**
   * GBRA-218: `--as <member>` — preview an operation's reads as that member
   * (src/cli/main.ts validates the member and sets the caller-access record).
   * Unset when the flag is absent. `gbrain access` owns its own `--as`.
   */
  as?: string;
  /**
   * GBRA-498: `--room <list>` — the shared chat this answer goes to (member ids, group:<id>, guest). It never changes
   * what is read: the result is marked for the room (src/cli/room.ts). A `--room` with no value is `''`, a declared
   * room that could not be read, so every item is marked unknown instead of the flag being dropped. Unset when absent.
   */
  room?: string;
}

export const THIN_CLIENT_BRAIN_FLAG_MESSAGE = '--brain is not supported on a thin-client install: the remote server is a single brain.';

export const DEFAULT_CLI_OPTIONS: CliOptions = {
  quiet: false,
  progressJson: false,
  progressInterval: 1000,
  timeoutMs: null,
  explain: false,
  brain: null,
};

/** `--wait` takes seconds (`--wait 45`, `--wait 2.5`), 0 to 600. A malformed value is a usage error (exit 2). */
function parseWaitSeconds(val: string | undefined): number {
  const seconds = val !== undefined && /^\d+(?:\.\d+)?$/.test(val) ? Number(val) : NaN;
  if (!Number.isFinite(seconds) || seconds > 600) {
    throw opError('invalid_params',
      `--wait requires a number of seconds from 0 to 600, no units (got ${val === undefined ? 'nothing' : JSON.stringify(val)}).`,
      'Give --wait seconds with no unit, for example --wait 45 or --wait 300 for five minutes.');
  }
  return Math.round(seconds * 1000);
}

/**
 * Brain-id shape. Same regex as brain-registry's BRAIN_ID_RE (kept in sync;
 * brain-resolver.ts follows the same convention). 'host' matches. Validated
 * at parse time so an invalid id fails LOUDLY here — and so childGlobalFlags
 * can safely splice the value into execSync('gbrain ...') command strings.
 */
const BRAIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

function parseBrainValue(val: string | undefined): string {
  if (val === undefined || val.length === 0 || val.startsWith('-')) {
    throw new Error('--brain requires a value (a mount id from `gbrain mounts list`, or "host").');
  }
  if (!BRAIN_ID_RE.test(val)) {
    throw new Error(
      `Invalid --brain value "${val}". Must match [a-z0-9-]{1,32}, start+end alphanumeric.`,
    );
  }
  return val;
}

/**
 * Parse recognized global flags from the front / anywhere in argv and return
 * the resolved options plus the remaining argv (with global flags stripped).
 *
 * Recognized:
 *   --quiet
 *   --progress-json
 *   --progress-interval=<ms>
 *   --progress-interval <ms>   (space-separated form)
 *
 * Unknown flags are passed through unchanged — per-command parsers see them.
 */
/**
 * #3013: commands that parse their own `--timeout` flag out of argv.
 * `sync` reads a seconds-based graceful-abort budget (src/commands/sync.ts +
 * resolveSyncHardDeadline); `remote` reads a ms-based request budget
 * (src/commands/remote.ts). For these commands the global parser must hand
 * the flag back: claiming it stripped the flag before the per-command parser
 * could read it, and — for `sync` — a non-null global timeoutMs flipped the
 * read-only dispatch gate in cli.ts, rerouting a write command into
 * dispatchReadOnlyCommand (exit 1 before any work ran).
 */
export const TIMEOUT_OWNING_COMMANDS = new Set(['sync', 'remote']);

/**
 * #4541: commands whose result formatter consumes the GLOBAL --explain (the
 * v0.40.4 per-stage search attribution view in cli.ts's query/search
 * formatter; `ask` is the query alias rewritten before dispatch). For every
 * OTHER command the global parser hands the flag back IN PLACE — `extract
 * --explain <kind>`, `whoknows --explain`, and `onboard --check --explain`
 * parse it themselves, and the blanket claim starved them: `extract
 * --explain timeline` fell through to the WRITE-pass extraction instead of
 * the explain view.
 *
 * wave-g: `call` claims it too — `gbrain call <op>` maps leftover argv into
 * op params, so a handed-back --explain would surface as an
 * unknown-parameter error instead of being ignored (the pre-#4541 global
 * behavior for `call query --explain`).
 */
export const EXPLAIN_CLAIMING_COMMANDS = new Set(['query', 'search', 'ask', 'call']);

/** Commands whose result formatter reads the global `--timings`; every other command gets the flag back in place. */
export const TIMINGS_CLAIMING_COMMANDS = new Set(['query', 'search', 'ask']);

/**
 * #6625: command routes whose own parser reads `--wait` (a duration such as
 * `5m`, not the #5232 write wait in seconds). For these the global parser
 * hands every `--wait` back, appended in the space-separated spelling;
 * everyone else keeps the global write wait. Matched on the leading plain
 * tokens, so `sources writer movement` owns it and `sources list` does not.
 */
export const WAIT_OWNING_ROUTES: readonly (readonly string[])[] = [['sources', 'writer', 'movement']];

/**
 * Commands that take a key. A global flag is read before the command runs, so for these a value it cannot use is refused
 * by the flag's name alone: the text may be a secret typed in the wrong place.
 */
const KEY_TAKING_COMMANDS: ReadonlySet<string> = new Set(['custody', 'backup']);
const GLOBAL_VALUE_FLAGS: Readonly<Record<string, (value: string) => boolean>> = {
  '--progress-interval': value => parseInterval(value) !== null,
  '--timeout': value => parseTimeout(value) !== null,
  '--wait': value => { try { parseWaitSeconds(value); return true; } catch { return false; } },
  '--brain': value => BRAIN_ID_RE.test(value),
  '--as': value => value.length > 0 && !value.startsWith('-'),
  '--room': () => true,
};
const GLOBAL_SWITCHES: ReadonlySet<string> = new Set(['--quiet', '--progress-json', '--explain', '--timings', '--accept-pending', '--no-accept-pending']);
/**
 * Each global flag written with a value, and the first word that is neither a flag nor such a value. After an unknown
 * option in front, a command that takes a key counts wherever it stands: no other reading runs, and the words before it
 * may be a secret. `before` is how many words come before the command, and `unknown` says that one of them is unknown.
 */
function readGlobalValues(argv: readonly string[]): { command: string | undefined; values: Array<[flag: string, value: string]>; before: number; unknown: boolean } {
  const values: Array<[string, string]> = [];
  let command: string | undefined, before = argv.length, unknown = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    const at = token.indexOf('=');
    const flag = at < 0 ? token : token.slice(0, at);
    if (Object.hasOwn(GLOBAL_VALUE_FLAGS, flag)) {
      if (at >= 0) values.push([flag, token.slice(at + 1)]);
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) values.push([flag, argv[++i]!]);
      else if (flag !== '--room') values.push([flag, '']);
    } else if (command === undefined && token.startsWith('-')) unknown ||= !GLOBAL_SWITCHES.has(token);
    else if (command === undefined && (!unknown || KEY_TAKING_COMMANDS.has(token))) { command = token; before = i; }
  }
  return { command, values, before, unknown };
}
const keyTakingCommandNamed = (argv: readonly string[]): boolean => KEY_TAKING_COMMANDS.has(readGlobalValues(argv).command ?? '');
const unreadableGlobalFlag = (argv: readonly string[]): string | null => readGlobalValues(argv).values.find(([flag, value]) => !GLOBAL_VALUE_FLAGS[flag]!(value))?.[0] ?? null;

/** `custody` checks its own words and answers in its own shape, so only what is read here is checked for it. */
function refuseKeysIn(argv: readonly string[]): void {
  const { command, values, before, unknown } = readGlobalValues(argv);
  const { refuseTypedKeys } = require('./custody/typed-key.ts') as typeof import('./custody/typed-key.ts');
  refuseTypedKeys(command === 'custody' ? [...argv.slice(0, before), ...values.flat()] : argv);
  if (unknown) throw opError('invalid_params', `An option before ${command} is not one that gbrain has. It is not shown, because this command handles keys.`, `Put the options of ${command} after it. Keys are only read from a file or from standard input. If what you typed was a secret, it is now in your shell history: treat it as exposed.`);
}

/** A command word as it may be shown and recorded. Anything that isn't a plain word may be a secret in the wrong place. */
export function shownCommand(word: string): string {
  const plain = /^(-{0,2}[a-z][a-z0-9_-]{0,47})(?:=|$)/i.exec(word)?.[1];
  const { looksLikeKey } = require('./custody/typed-key.ts') as typeof import('./custody/typed-key.ts');
  return plain && !looksLikeKey(word) ? plain : '(not shown: it could be a secret)';
}

export function parseGlobalFlags(argv: string[]): { cliOpts: CliOptions; rest: string[] } {
  if (keyTakingCommandNamed(argv)) refuseKeysIn(argv);
  const unread = keyTakingCommandNamed(argv) ? unreadableGlobalFlag(argv) : null;
  if (unread) throw opError('invalid_params', `${unread} was given a value it does not take. The value is not shown, because this command handles keys.`, `Correct ${unread}, or leave it out. Keys are only read from a file or from standard input. If what you typed was a secret, it is now in your shell history: treat it as exposed.`);
  // What follows `--` belongs to the program that `creds run` starts, its --quiet and --timeout included.
  const end = argv.indexOf('--');
  if (end > 0 && argv.lastIndexOf('creds', end) >= 0) {
    const own = parseGlobalFlags(argv.slice(0, end));
    if (own.rest[0] === 'creds' && own.rest[1] === 'run') return { cliOpts: own.cliOpts, rest: [...own.rest, ...argv.slice(end)] };
  }
  const cliOpts: CliOptions = { ...DEFAULT_CLI_OPTIONS };
  // #3013: --timeout can't be resolved inline — whether the GLOBAL parser
  // claims it depends on which command is running, and the command token is
  // only known once the whole argv has been scanned (global flags may precede
  // it). The scan collects positional slots; --timeout slots are resolved in
  // a second pass below.
  type Slot =
    | { plain: string }
    | { timeoutValue: string; equalsForm: boolean }
    | { explainFlag: true }
    | { timingsFlag: true }
    | { waitValue: string | undefined }
    | { asValue: string };
  const slots: Slot[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quiet') {
      cliOpts.quiet = true;
      continue;
    }
    if (a === '--progress-json') {
      cliOpts.progressJson = true;
      continue;
    }
    if (a === '--progress-interval' && i + 1 < argv.length) {
      const next = argv[i + 1];
      const parsed = parseInterval(next);
      if (parsed !== null) {
        cliOpts.progressInterval = parsed;
        i++;
        continue;
      }
      // not a number — let per-command parser handle; pass through
      slots.push({ plain: a });
      continue;
    }
    if (a.startsWith('--progress-interval=')) {
      const val = a.slice('--progress-interval='.length);
      const parsed = parseInterval(val);
      if (parsed !== null) {
        cliOpts.progressInterval = parsed;
        continue;
      }
      slots.push({ plain: a });
      continue;
    }
    // v0.31.1: --timeout=Ns or --timeout Ns. Accepts plain ms, "30s", "2m".
    // A following token that is itself a flag is NOT a value — leave it for
    // its own iteration (pre-#3013 behavior: an unparseable next token was
    // never consumed).
    if (a === '--timeout' && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
      slots.push({ timeoutValue: argv[i + 1], equalsForm: false });
      i++;
      continue;
    }
    if (a.startsWith('--timeout=')) {
      slots.push({ timeoutValue: a.slice('--timeout='.length), equalsForm: true });
      continue;
    }
    if (a === '--timings') {
      slots.push({ timingsFlag: true });
      continue;
    }
    // v0.40.4 — --explain for `gbrain search/query` per-stage attribution.
    // #4541: like --timeout, whether the global parser claims it depends on
    // the command, which is only known after the full scan — slot it.
    if (a === '--explain') {
      slots.push({ explainFlag: true });
      continue;
    }
    // --brain <id> / --brain=<id> — brain (database) axis. Exact-match only:
    // `--brain-wide-max-cost-usd` (skillopt) and other `--brain-*` flags pass
    // through to per-command parsers untouched. A missing or malformed value
    // THROWS rather than falling through — a dropped --brain silently routes
    // to the wrong database (the exact bug class this flag's wiring fixes).
    if (a === '--brain') {
      cliOpts.brain = parseBrainValue(argv[i + 1]);
      i++;
      continue;
    }
    if (a.startsWith('--brain=')) {
      cliOpts.brain = parseBrainValue(a.slice('--brain='.length));
      continue;
    }
    // #5232 write wait + pending opt-in. Global like --timeout so every write
    // lane (generated ops, call, capture, remember, takes) reads one value.
    // #6625: slotted like --timeout, since `sources writer movement` owns its own --wait.
    if (a === '--wait') {
      slots.push({ waitValue: argv[i + 1] });
      i++;
      continue;
    }
    if (a.startsWith('--wait=')) {
      slots.push({ waitValue: a.slice('--wait='.length) });
      continue;
    }
    // GBRA-218: --as <member>. Slotted like --wait: `gbrain access check` owns its own --as list.
    if (a === '--as' || a.startsWith('--as=')) {
      const value = a === '--as' ? argv[++i] : a.slice('--as='.length);
      if (value === undefined || value.length === 0 || value.startsWith('-')) throw new Error('--as requires a member id (gbrain access member list).');
      slots.push({ asValue: value });
      continue;
    }
    if (a === '--room' || a.startsWith('--room=')) {
      const next = argv[i + 1];
      if (a !== '--room') cliOpts.room = a.slice('--room='.length);
      else if (next === undefined || next.startsWith('-')) cliOpts.room = '';
      else { cliOpts.room = next; i++; }
      continue;
    }
    if (a === '--accept-pending' || a === '--no-accept-pending') {
      cliOpts.acceptPending = a === '--accept-pending';
      continue;
    }
    slots.push({ plain: a });
  }

  // The command is the first plain token (matches `command = rest[0]` in
  // cli.ts). If it owns --timeout, every --timeout is handed back in the
  // space-separated spelling (the only form the owning parsers read; this
  // also normalizes `--timeout=60s`), value verbatim so the owning command
  // applies its own unit + validity rules (`sync`: bare integers are
  // SECONDS, `ms`/fractional rejected loudly; `remote` accepts `h`).
  // Handed-back flags are APPENDED after every other token: both owning
  // commands treat leading args as positional subcommands (`sync trigger`,
  // `remote ping`) and locate --timeout by scanning args, so appending can't
  // shadow a subcommand while duplicate flags keep their argv order (the
  // owning parsers' first-occurrence-wins precedence matches what the user
  // typed). Non-owning commands keep the pre-#3013 global behavior:
  // parseable values are claimed into cliOpts.timeoutMs (last one wins),
  // unparseable ones pass through in their original spelling for the
  // per-command parser.
  const commandSlot = slots.find((s): s is { plain: string } => 'plain' in s);
  const commandOwnsTimeout =
    commandSlot !== undefined && TIMEOUT_OWNING_COMMANDS.has(commandSlot.plain);
  // #4541: only the search/query formatter commands claim --explain globally;
  // everyone else gets it back in place (extract/whoknows/onboard own it).
  const commandClaimsExplain =
    commandSlot !== undefined && EXPLAIN_CLAIMING_COMMANDS.has(commandSlot.plain);
  const leading = slots.filter((s): s is { plain: string } => 'plain' in s).map(s => s.plain);
  const routeOwnsWait = WAIT_OWNING_ROUTES.some(route => route.every((token, i) => leading[i] === token));

  const rest: string[] = [];
  const handback: string[] = [];
  // #4557: a handed-back --explain that arrived BEFORE the command token
  // (`gbrain --explain extract timeline`, the documented global-flag-first
  // invocation style) must not be re-inserted at its original position —
  // that puts it at rest[0], and cli.ts dispatches on `args[0]` as the
  // command, so the literal string '--explain' gets treated as the command
  // and dispatch breaks for every non-claiming command. Defer it until the
  // command slot is emitted, then flush right after — this reproduces
  // `<command> --explain ...` exactly as if the user had typed it there. An
  // --explain that arrives AFTER the command (`extract --explain timeline`,
  // already correct today) is left in its natural scanned position: moving
  // it further (e.g. to the very end like the --timeout handback) would
  // change its position relative to a following value token, and
  // extract-explain.ts's kind lookup is positional
  // (`args.indexOf('--explain') + 1`) — reordering it "just to be safe"
  // would break the case that already works.
  const deferredExplain: string[] = [];
  let commandEmitted = false;
  for (const s of slots) {
    if ('plain' in s) {
      rest.push(s.plain);
      if (s === commandSlot) {
        commandEmitted = true;
        if (deferredExplain.length > 0) {
          rest.push(...deferredExplain);
          deferredExplain.length = 0;
        }
      }
      continue;
    }
    if ('explainFlag' in s) {
      if (commandClaimsExplain) {
        cliOpts.explain = true;
      } else if (commandEmitted) {
        rest.push('--explain');
      } else {
        deferredExplain.push('--explain');
      }
      continue;
    }
    if ('timingsFlag' in s) {
      if (commandSlot !== undefined && TIMINGS_CLAIMING_COMMANDS.has(commandSlot.plain)) cliOpts.timings = true;
      else rest.push('--timings');
      continue;
    }
    if ('asValue' in s) {
      if (commandSlot?.plain === 'access') rest.push('--as', s.asValue);
      else cliOpts.as = s.asValue;
      continue;
    }
    if ('waitValue' in s) {
      if (!routeOwnsWait) cliOpts.writeWaitMs = parseWaitSeconds(s.waitValue);
      else if (s.waitValue === undefined) handback.push('--wait');
      else handback.push('--wait', s.waitValue);
      continue;
    }
    if (commandOwnsTimeout) {
      handback.push('--timeout', s.timeoutValue);
      continue;
    }
    const parsed = parseTimeout(s.timeoutValue);
    if (parsed !== null) {
      cliOpts.timeoutMs = parsed;
    } else if (s.equalsForm) {
      rest.push(`--timeout=${s.timeoutValue}`);
    } else {
      rest.push('--timeout', s.timeoutValue);
    }
  }
  // No plain (command) slot was ever found — nothing to flush against, so
  // any deferred --explain(s) go at the end (there's no command to garble).
  rest.push(...deferredExplain);
  rest.push(...handback);

  return { cliOpts, rest };
}

/**
 * v0.31.1: parse a timeout value. Accepts:
 *   "30000" / "30000ms" → 30000
 *   "30s"               → 30000
 *   "2m"                → 120000
 *   "1.5s"              → 1500
 * Returns null on parse failure (caller decides whether to error or fall through).
 */
export function parseTimeout(s: string): number | null {
  const m = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m)?$/.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2] ?? 'ms';
  const ms = unit === 'ms' ? n : unit === 's' ? n * 1000 : n * 60_000;
  return Math.floor(ms);
}

function parseInterval(s: string): number | null {
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

/**
 * Map resolved CliOptions to ProgressOptions for createProgress().
 *
 * Mode resolution:
 *   --quiet          → 'quiet'
 *   --progress-json  → 'json'
 *   otherwise        → 'auto' (TTY: human-\r, non-TTY: human-plain)
 *
 * Agents that want structured events on a non-TTY stream must pass
 * --progress-json explicitly. Non-TTY default is plain human lines so
 * shell pipelines don't suddenly see JSON noise.
 */
export function cliOptsToProgressOptions(cliOpts: CliOptions): ProgressOptions {
  if (cliOpts.quiet) return { mode: 'quiet' };
  if (cliOpts.progressJson) return { mode: 'json', minIntervalMs: cliOpts.progressInterval };
  return { mode: 'auto', minIntervalMs: cliOpts.progressInterval };
}

// ---------------------------------------------------------------------------
// Module-level singleton (set once by cli.ts after parsing global flags; read
// by any bulk command that wants to construct a reporter). Same pattern as
// Commander's `program.opts()`. Also threaded into OperationContext for
// shared ops that run under the MCP server (which sets its own defaults).
// ---------------------------------------------------------------------------

let activeCliOptions: CliOptions = { ...DEFAULT_CLI_OPTIONS };

export function setCliOptions(opts: CliOptions): void {
  activeCliOptions = { ...opts };
}

export function getCliOptions(): CliOptions {
  return activeCliOptions;
}

/**
 * Reset singleton to defaults. Only used by tests.
 */
export function _resetCliOptionsForTest(): void {
  activeCliOptions = { ...DEFAULT_CLI_OPTIONS };
}

/**
 * Build the global-flag suffix to append to child `gbrain …` subprocess
 * commands so children inherit the parent's progress-mode.
 *
 * Returns a string ready to concat onto an execSync command string, with
 * a leading space when non-empty. E.g. " --progress-json --quiet".
 *
 * Empty string when nothing to propagate (so the child's behavior is
 * unchanged for the common no-flag case).
 */
export function childGlobalFlags(cliOpts?: CliOptions): string {
  const opts = cliOpts ?? activeCliOptions;
  const parts: string[] = [];
  if (opts.quiet) parts.push('--quiet');
  if (opts.progressJson) parts.push('--progress-json');
  if (opts.progressInterval !== DEFAULT_CLI_OPTIONS.progressInterval) {
    parts.push(`--progress-interval=${opts.progressInterval}`);
  }
  // Brain routing must survive into child `gbrain ...` subprocesses: the env
  // and dotfile tiers self-propagate (children inherit env + cwd), but an
  // explicit --brain does not — without this, a parent routed to a mount
  // spawns children that silently operate on the host brain. The value is
  // BRAIN_ID_RE-validated at parse time, so splicing it into an exec string
  // is safe.
  if (opts.brain) parts.push(`--brain=${opts.brain}`);
  return parts.length > 0 ? ' ' + parts.join(' ') : '';
}

// ============================================================
// v0.36+ brain-health-100 wave: --background flag (D9 + T7)
//
// Per the locked decision: --background means submit-and-exit ALWAYS.
// Same semantics in TTY and cron. Composable in shell pipelines:
//
//   JOB=$(gbrain embed --stale --background | grep -oE 'job_id=[0-9]+' | cut -d= -f2)
//   gbrain jobs get $JOB
//
// `--background --follow` submits then execs `gbrain jobs follow <id>`
// so the user sees live stream while still getting durable queue
// semantics (worker survives if user disconnects).
//
// PGLite degrades to inline with a clear stderr note. NOT a no-op,
// NOT silent. Doc-stated semantic difference because PGLite has no
// worker daemon.
// ============================================================

import type { BrainEngine } from './engine.ts';
import type { SpendAuthorization } from './minions/spend-record.ts';
import { createHash } from 'crypto';

export interface MaybeBackgroundOpts {
  engine: BrainEngine;
  args: string[];
  jobName: string;
  paramBuilder: (args: string[]) => Record<string, unknown>;
  /** Source id for the idempotency key namespace. Default 'cli'. */
  source?: string;
  /** Job data that differs between repeats of one request, so it stays out of the idempotency key. */
  unkeyed?: Record<string, unknown>;
  /** False hands back the completed job this request maps to instead of queueing a new one (#12403). One that waits, runs or failed is always reused. */
  afterCompleted?: boolean;
  /** The user's spend authorization for a consent-gated paid job (stored on the row, never in data). */
  spendAuthorization?: SpendAuthorization;
}

let lastBackgroundJobId: number | null = null;
/** D2: the job `maybeBackground` submitted in this process (for `--json` result documents). */
export function lastBackgroundJob(): number | null { return lastBackgroundJobId; }

/**
 * If `--background` is in args, submit a Minion job and return true
 * (caller should exit). Otherwise return false (caller does inline work).
 *
 * Strips `--background` and `--follow` from args before paramBuilder
 * runs so the param shape stays clean. On submit failure, prints stderr
 * + exits 1 (no orphan job; no silent fallthrough to inline).
 *
 * @returns true if backgrounded (caller MUST exit), false otherwise.
 */
export async function maybeBackground(opts: MaybeBackgroundOpts): Promise<boolean> {
  if (!opts.args.includes('--background')) return false;

  const filtered = opts.args.filter((a) => a !== '--background' && a !== '--follow');
  const params = opts.paramBuilder(filtered);
  const follow = opts.args.includes('--follow');
  const source = opts.source ?? 'cli';

  // PGLite has no worker daemon. Per the doc-stated semantics, degrade
  // to inline with a clear stderr note rather than silently failing.
  if (opts.engine.kind === 'pglite') {
    process.stderr.write(
      `[--background] PGLite has no worker daemon; running inline.\n`,
    );
    return false;  // caller runs inline
  }

  // D9: content-hash idempotency key. No time-slot — same intent = same
  // key until that job completed. Failed-row replay is the doctor --remediate loop's job, not
  // the CLI --background path's job.
  const request = `${source}:${opts.jobName}`;

  try {
    const { MinionQueue } = await import('./minions/queue.ts');
    const queue = new MinionQueue(opts.engine);
    const idempotency_key = opts.afterCompleted === false ? contentKey(request, params) : await backgroundRequestKey(opts.engine, request, params);
    const job = await queue.add(opts.jobName, { ...params, ...opts.unkeyed }, {
      queue: 'default',
      idempotency_key,
      max_attempts: 2,
    }, opts.spendAuthorization ? { spendAuthorization: opts.spendAuthorization } : undefined);
    process.stdout.write(`job_id=${job.id}\n`);
    if (opts.spendAuthorization) {
      const { spendSubmitSummary } = await import('./minions/spend-authorization.ts');
      for (const line of spendSubmitSummary(opts.spendAuthorization, [job], opts.spendAuthorization.argv ?? []).lines) process.stderr.write(`${line}\n`);
    }
    lastBackgroundJobId = job.id;

    if (follow) {
      // exec `gbrain jobs follow <id>` so the user sees live stream
      // without losing the durable-queue submission.
      const { spawnCliChild } = await import('./cli-force-exit.ts');
      const cmd = process.argv[0] ?? 'bun';
      const script = process.argv[1] ?? '';
      const child = spawnCliChild(cmd, [script, 'jobs', 'follow', String(job.id)]);
      await new Promise<void>((resolve) => child.on('exit', () => resolve()));
    }
    return true;  // caller exits
  } catch (e) {
    process.stderr.write(`[--background] submit failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

const contentKey = (request: string, params: unknown): string => `${request}:${sha8(canonicalJson(params))}`;

/** The idempotency key of one background request: the same request joins a job that still waits or runs, and starts anew once it completed. */
export async function backgroundRequestKey(engine: BrainEngine, request: string, params: unknown): Promise<string> {
  const { completedJobWithKey } = await import('./engine-sql/jobs.ts');
  const first = contentKey(request, params);
  let key = first;
  for (let last = await completedJobWithKey(engine, first); last !== undefined; last = await completedJobWithKey(engine, key)) key = `${first}:after-${last}`;
  return key;
}

function sha8(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 8);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
}
