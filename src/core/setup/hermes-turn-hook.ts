/**
 * hermes-turn-hook.ts — Hermes's native per-turn hook for the brain-first
 * rule: a marked `hooks.pre_llm_call` shell hook in $HERMES_HOME/config.yaml
 * that prints `{"context": <rule>}`, which Hermes appends to every user
 * message. The block in SOUL.md reaches the system prompt only, and bots read
 * it as identity; this puts the same rule next to each turn. A re-run after an
 * upgrade rewrites the command with the new text.
 *
 * Hermes starts the command with its own PATH, not setup's: the systemd unit
 * `hermes gateway install` writes has no ~/.bun/bin on it (#13160). So the rule
 * comes from /bin/sh alone. The active task is added on top by `gbrain hook
 * hermes-turn`, started through the hook launcher (hook-launcher.ts), which
 * knows where Bun is, and only for a turn that may get it; whatever goes wrong
 * there, the turn still gets the rule. The brain is the one Hermes's own MCP
 * entry names (hermesBrainHome); without one the command is a plain echo.
 *
 * Ownership is by YAML comment markers; text outside them is never touched.
 * gbrain appends its block only when config.yaml has no top-level `hooks:`
 * key (a second one would be invalid YAML) and prints the entry to add by
 * hand otherwise. Hermes runs a shell hook only after approval, so setup
 * records the approval for this exact command in Hermes's own allowlist, the
 * way `gbrain setup codex` writes its hook trust entries. Removal strips the
 * block and that approval.
 *
 * The same block also carries the skill-resolver lane's entry
 * (`gbrain setup hermes --skill-loading resolve`, skill-resolver-hook.ts):
 * config.yaml can hold one top-level `hooks:` key, so both lanes share one
 * marked block, each entry with its own approval. Each lane writes and removes
 * only its own entry, so declining the brain-first rule keeps the resolver
 * and the reverse; the block goes when its last entry does.
 */
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { probeBlock, removeBlock, spliceBlock, type BlockMarkers } from '../managed-block.ts';
import { renderBrainFirstTurnRule, writeUnlessChanged, type BrainFirstAccess } from './brain-first.ts';
import { isSkillResolverCommand } from './skill-resolver-lane.ts';
import { HOOK_LAUNCHER_NAME, hookLauncherState, isHookLauncherPath, shellWords } from './hook-launcher.ts';
import { STDIO_MEMBER_FLAG } from '../stdio-member-flag.ts';
import { shellQuote } from '../shell-quote.ts';

const MARKERS: BlockMarkers = { begin: '# gbrain:turn-rule:begin', end: '# gbrain:turn-rule:end', label: 'turn-rule', rerun: 'gbrain setup hermes --instructions-only' };
const EVENT = 'pre_llm_call';
const ALLOWLIST = 'shell-hooks-allowlist.json';

const TURN_RULE_LEAD = 'GBrain: before answering this turn, check GBrain first (';

function isValidTurnRuleText(text: unknown): text is string {
  return typeof text === 'string'
    && text.startsWith(TURN_RULE_LEAD)
    && text.includes(') for the people, companies, projects, meetings and decisions it touches.');
}

/** The reader the hooks of 0.60.877.0 to 0.60.881.0 run, rendered only to recognize one byte for byte. */
function legacyHookScript(base: string, explicitHome: string | null, srcFilter: string | null, ownFilter: string | null): string {
  return [
    'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
    `const base=${JSON.stringify(base)},explicitHome=${JSON.stringify(explicitHome)},srcFilter=${JSON.stringify(srcFilter)},ownFilter=${JSON.stringify(ownFilter)};`,
    'const envHome=process.env.GBRAIN_HOME&&process.env.GBRAIN_HOME.trim();',
    'const envSrc=(process.env.GBRAIN_SOURCE&&process.env.GBRAIN_SOURCE.trim())||null;',
    'const effSrc=srcFilter||envSrc;',
    'const home=explicitHome||(envHome?path.join(envHome,".gbrain"):path.join(os.homedir(),".gbrain"));',
    'const p=path.join(home,"integrations","continuity","turn1-envelope.json");',
    'let block="";',
    'try{if(fs.existsSync(p)){const r=JSON.parse(fs.readFileSync(p,"utf8"));',
    'if(r&&r.schema==="gbrain.continuity.turn1.v1"&&r.envelope&&r.envelope.status==="active"&&typeof r.rendered_block==="string"){',
    'if((!effSrc||r.source_id===effSrc)&&(!ownFilter||r.owner_id===ownFilter)){',
    'const b=r.rendered_block.trim();if(b&&Buffer.byteLength(b,"utf8")<=2048)block=b;}}}}catch{}',
    'process.stdout.write(JSON.stringify({context:block?block+"\\n\\n"+base:base})+"\\n");',
  ].join('');
}

const BUN_FLAG_PREFIX = '--';
const LEGACY_PREFIXES = [`/usr/bin/env bun ${BUN_FLAG_PREFIX}no-env-file ${BUN_FLAG_PREFIX}config=/dev/null -e `, '/usr/bin/env bun -e '];

/**
 * $1 the rule as JSON, $2 the brain's GBRAIN_HOME, $3 the hook launcher, $4 gbrain, $5 config.yaml, $6 the MCP server's name.
 * gbrain starts only when there is a task and Hermes's payload can be a terminal turn (a JSON string cannot hold an
 * unescaped `"platform":`); the command itself decides. No output from it means the rule alone.
 */
const HOOK_SH = 'i=$(cat); case $i in *\\"platform\\":*\\"cli\\"*) [ -s "$2/.gbrain/integrations/continuity/turn1-envelope.json" ] && o=$(printf "%s" "$i" | GBRAIN_HOME="$2" "$3" "$4" hook hermes-turn "$5" "$6" "$1" 2>/dev/null) && [ -n "$o" ] && { printf "%s\\n" "$o"; exit; };; esac; printf "%s\\n" "$1"';

/** What the active-task form runs: the brain Hermes's MCP entry `server` in `configYaml` names, and gbrain behind its hook launcher. */
export interface HermesTaskHook { gbrainHome: string; launcher: string; gbrainBin: string; configYaml: string; server: string }

/** The pre_llm_call command that prints the rule, and the active task with it for a turn that may get it. Hermes splits it like shlex and starts /bin/sh. */
export function hermesTaskHookCommand(access: BrainFirstAccess, task: HermesTaskHook): string {
  return renderTaskHook(JSON.stringify({ context: renderBrainFirstTurnRule(access, 'hermes') }), task);
}

const renderTaskHook = (rule: string, t: HermesTaskHook) =>
  ['/bin/sh', '-c', HOOK_SH, 'gbrain-turn-rule', rule, t.gbrainHome, t.launcher, t.gbrainBin, t.configYaml, t.server].map(shellQuote).join(' ');

/** The rule text of a script legacyHookScript renders, byte for byte; null for any other script. */
function legacyScriptBase(script: string): string | null {
  const m = /;const base=("(?:[^"\\]|\\.)*"),explicitHome=(null|"(?:[^"\\]|\\.)*"),srcFilter=(null|"(?:[^"\\]|\\.)*"),ownFilter=(null|"(?:[^"\\]|\\.)*");const envHome=/.exec(script);
  if (!m) return null;
  try {
    const [base, explicitHome, srcFilter, ownFilter] = m.slice(1).map((v) => JSON.parse(v) as string | null);
    return isValidTurnRuleText(base) && script === legacyHookScript(base, explicitHome!, srcFilter!, ownFilter!) ? base : null;
  } catch { return null; }
}

/** A command that carries the active task exactly as this gbrain (`task`) or an earlier one (`task: null`) writes it; null for anything else, so nothing edited or forged passes as gbrain's. */
export function parseHermesTaskHook(command: string): { rule: string; task: HermesTaskHook | null } | null {
  const words = shellWords(command);
  if (!words) return null;
  if (words[0] === '/bin/sh' && words.length === 10) {
    const [, , , , rule, gbrainHome, launcher, gbrainBin, configYaml, server] = words as [string, string, string, string, string, string, string, string, string, string];
    const task = { gbrainHome, launcher, gbrainBin, configYaml, server };
    let context: unknown;
    try { context = (JSON.parse(rule) as { context?: unknown }).context; } catch { return null; }
    return isValidTurnRuleText(context) && rule === JSON.stringify({ context }) && isHookLauncherPath(launcher) && command === renderTaskHook(rule, task) ? { rule: context, task } : null;
  }
  const prefix = LEGACY_PREFIXES.find((x) => command.startsWith(x));
  if (!prefix) return null;
  const script = words.at(-1)!.replace(/\\u0027/g, "'");
  const rule = legacyScriptBase(script);
  return rule !== null && command === `${prefix}'${script.replace(/'/g, '\\u0027')}'` ? { rule, task: null } : null;
}

/** Exactly the echo hermesTurnHookCommand writes, or a command that carries the active task. */
function isTurnRuleCommand(command: string): boolean {
  if (parseHermesTaskHook(command)) return true;
  const m = /^\/bin\/echo '([^']*)'$/.exec(command);
  if (!m) return false;
  let context: unknown;
  try { context = (JSON.parse(m[1]!) as { context?: unknown }).context; } catch { return false; }
  return isValidTurnRuleText(context)
    && command === `/bin/echo '${JSON.stringify({ context }).replace(/'/g, '\\u0027')}'`;
}

/**
 * The brain behind Hermes's MCP entry `server`, as the GBRAIN_HOME gbrain's server starts with. `why`: there is no such
 * entry, it is off, remote or not gbrain's, or it says something else about the brain (no GBRAIN_HOME, more environment,
 * a flag setup does not write), so which brain Hermes reaches is not certain.
 */
export function hermesBrainHome(configYaml: string, server: string): { home: string } | { why: string } {
  let entry: Record<string, unknown> | null;
  try { entry = readHermesMcpEntry(configYaml, server); } catch (e) { return { why: `${configYaml} cannot be read (${(e as Error).message.split('\n')[0]})` }; }
  const name = `the MCP server ${server} in ${configYaml}`;
  if (!entry) return { why: `${configYaml} has no MCP server ${server}` };
  if (entry.enabled !== undefined && entry.enabled !== true) return { why: `${name} is turned off` };
  if (entry.url !== undefined || !isGbrainMcpEntry(entry)) return { why: `${name} does not start a gbrain on this machine` };
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const env = (entry.env && typeof entry.env === 'object' ? entry.env : {}) as Record<string, unknown>;
  const home = env.GBRAIN_HOME;
  if (typeof home !== 'string' || !isAbsolute(home)) return { why: `${name} does not name its brain with an absolute GBRAIN_HOME` };
  if (args.indexOf('serve') !== (basename(String(entry.command)) === HOOK_LAUNCHER_NAME ? 1 : 0) || unmanagedHermesMcpSettings(entry).length > 0) return { why: `${name} has settings gbrain did not write` };
  return { home };
}

export function readHermesMcpEntry(path: string, name: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  const doc = loadBoundedYaml(readFileSync(path, 'utf8')) as { mcp_servers?: Record<string, unknown> } | null;
  const entry = doc && typeof doc === 'object' ? doc.mcp_servers?.[name] : undefined;
  return entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
}

/** An entry gbrain wrote: its command is gbrain or gbrain's launcher. A URL or another command is the user's. */
export function isGbrainMcpEntry(entry: Record<string, unknown>): boolean {
  return typeof entry.command === 'string' && (basename(entry.command) === 'gbrain' || basename(entry.command) === HOOK_LAUNCHER_NAME);
}

const MANAGED_KEYS = new Set(['command', 'args', 'env', 'enabled', 'connect_timeout']);
const SERVE_FLAGS = new Set(['--surface', '--advertise', STDIO_MEMBER_FLAG]);

/** What gbrain's entry holds that setup does not carry over: keys beyond command/args/env, env beyond GBRAIN_HOME, and serve flags setup does not write. */
export function unmanagedHermesMcpSettings(entry: Record<string, unknown>): string[] {
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const rest = args.slice(args.indexOf('serve') + 1);
  const flags = rest.filter((a, i) => !SERVE_FLAGS.has(a) && !SERVE_FLAGS.has(rest[i - 1] ?? ''));
  const env = entry.env && typeof entry.env === 'object' ? Object.keys(entry.env).filter((k) => k !== 'GBRAIN_HOME').map((k) => `env ${k}`) : [];
  return [...Object.keys(entry).filter((k) => !MANAGED_KEYS.has(k)), ...env, ...flags, ...(SERVE_FLAGS.has(rest.at(-1) ?? '') ? [rest.at(-1)!] : [])];
}

/** Starts an argv as Hermes's gateway service does (hermesServiceStart, turn-hook-check.ts), with nothing on stdin; throws when it cannot start. */
export type HermesStart = (argv: string[], timeoutMs: number) => { exit: number | string; stdout: string; stderr: string };
/** failed: the turn gets nothing; outdated: an earlier gbrain wrote it; rule_only: it cannot add the active task. `why` completes "the hook ...". */
export type HermesTurnHookProblem = { state: 'hook_failed' | 'outdated' | 'rule_only'; why: string };

/** Try an approved turn-rule command, which must be one gbrain wrote, byte for byte: 'unverified' for any other (edited in place, say), null when it works. With nothing on stdin it prints the rule and starts no gbrain. */
export function checkHermesTurnHook(command: string, start: HermesStart): HermesTurnHookProblem | 'unverified' | null {
  if (!isTurnRuleCommand(command)) return 'unverified';
  try {
    const r = start(shellWords(command)!, LANES['turn-rule'].timeout * 1000);
    if (r.exit !== 0) throw new Error(['exit ' + r.exit, r.stderr.trim().split('\n').at(-1)].filter(Boolean).join(', '));
    if (!String((JSON.parse(r.stdout) as { context?: unknown }).context).includes(TURN_RULE_LEAD)) throw new Error('its output does not hold the rule');
  } catch (e) { return { state: 'hook_failed', why: `fails with the PATH Hermes's Linux gateway service has (${(e as Error).message})` }; }
  const hook = parseHermesTaskHook(command);
  if (!hook) return null;
  if (!hook.task) return { state: 'outdated', why: 'was written by an earlier gbrain' };
  const { task } = hook;
  const brain = hermesBrainHome(task.configYaml, task.server);
  if ('why' in brain) return { state: 'rule_only', why: `adds the rule without the active task: ${brain.why}` };
  if (brain.home !== task.gbrainHome) return { state: 'rule_only', why: `adds the rule without the active task: it was written for the brain in ${task.gbrainHome}, and Hermes now uses the one in ${brain.home}` };
  const launcher = hookLauncherState(task.launcher);
  if (launcher.state !== 'current') return { state: 'rule_only', why: `adds the rule without the active task: ${launcher.detail}` };
  try { accessSync(task.gbrainBin, constants.X_OK); } catch { return { state: 'rule_only', why: `adds the rule without the active task: ${task.gbrainBin} is no longer there` }; }
  return null;
}

export interface HermesTurnHookOutcome { action: 'write' | 'keep' | 'print' | 'remove' | 'skip'; path: string; detail: string; snippet?: string }

/** `/bin/echo '<json>'`: Hermes splits the command without a shell (and checks the first path, /bin/echo, exists), and a quote in the rule is a JSON escape. */
import { readTurn1ContinuityBlockFromFs } from '../continuity/turn1-reader.ts';

/** Cold Hermes Turn-1 pre_llm_call payload carrying the bounded <= 2 KB continuity envelope (CF-6). */
export function renderHermesTurn1ContinuityPayload(access: BrainFirstAccess, gbrainHome?: string | null, opts: { sourceId?: string; ownerId?: string } = {}): { context: string; continuityBytes: number } {
  const base = renderBrainFirstTurnRule(access, 'hermes');
  const continuity = readTurn1ContinuityBlockFromFs(gbrainHome, { existsSync, readFileSync }, { sourceId: opts.sourceId, ownerId: opts.ownerId });
  if (!continuity) return { context: base, continuityBytes: 0 };
  return { context: `${continuity}\n\n${base}`, continuityBytes: Buffer.byteLength(continuity, 'utf8') };
}

export function hermesTurnHookCommand(access: BrainFirstAccess): string {
  return `/bin/echo '${JSON.stringify({ context: renderBrainFirstTurnRule(access, 'hermes') }).replace(/'/g, '\\u0027')}'`;
}

/** The lanes that own an entry in gbrain's block, in the order the block lists them, with each entry's timeout. */
export type HermesHookLane = 'turn-rule' | 'skill-resolver';
const LANES: Record<HermesHookLane, { timeout: number; what: string }> = {
  'turn-rule': { timeout: 10, what: 'per-turn rule hook' },
  'skill-resolver': { timeout: 15, what: 'skill-resolver lane hook' },
};
const laneOf = (command: string): HermesHookLane => (isSkillResolverCommand(command) ? 'skill-resolver' : 'turn-rule');

/** Each lane's command in the block (the first entry of each lane). */
function entriesIn(interior: string | undefined): Partial<Record<HermesHookLane, string>> {
  const out: Partial<Record<HermesHookLane, string>> = {};
  for (const m of (interior ?? '').matchAll(/command: (".*")/g)) {
    const command = JSON.parse(m[1]!) as string;
    out[laneOf(command)] ??= command;
  }
  return out;
}

const commandIn = (interior: string | undefined): string | null => entriesIn(interior)['turn-rule'] ?? null;

function hooksYaml(entries: Partial<Record<HermesHookLane, string>>): string {
  const items = (Object.keys(LANES) as HermesHookLane[]).flatMap((lane) => (entries[lane] ? [`    - command: ${JSON.stringify(entries[lane])}\n      timeout: ${LANES[lane].timeout}\n`] : []));
  return `hooks:\n  ${EVENT}:\n${items.join('')}`;
}

interface Allowlist { approvals: Array<Record<string, unknown>> }

/** Throws on a file gbrain cannot read as Hermes does (utf-8-sig JSON object), so it is never rewritten without the user's approvals. */
function readAllowlist(path: string): Allowlist {
  if (!existsSync(path)) return { approvals: [] };
  const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Allowlist;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${ALLOWLIST} is not a JSON object`);
  return Array.isArray(raw.approvals) ? raw : { ...raw, approvals: [] };
}

const approves = (e: Record<string, unknown>, command: string) => e.event === EVENT && e.command === command;

/**
 * Read-modify-write the allowlist under Hermes's own lock: an exclusive
 * flock(2) on the sibling `shell-hooks-allowlist.json.lock` (Hermes's
 * agent/shell_hooks.py `_locked_update_approvals`), so an approval Hermes
 * records at the same moment is never lost. Fails closed: a lock held past
 * the wait, or no lock primitive on this host, throws and writes nothing.
 */
function withAllowlistLock(path: string, update: (list: Allowlist) => Allowlist | null): void {
  const lockPath = `${path}.lock`;
  const lock = acquireNativeLockSync(lockPath, { timeoutMs: 3000 });
  if (!lock) throw new Error(`Hermes holds ${lockPath}; ${ALLOWLIST} was not changed. Run setup again once Hermes is idle`);
  try {
    const next = update(readAllowlist(path));
    if (next) atomicWriteTextFile(path, `${JSON.stringify(next, null, 2)}\n`, { freshMode: 0o600 });
  } finally {
    lock.release();
  }
}

function approve(hermesHome: string, command: string): void {
  withAllowlistLock(join(hermesHome, ALLOWLIST), (list) => {
    if (list.approvals.some((e) => approves(e, command))) return null;
    list.approvals.push({ event: EVENT, command, approved_at: new Date().toISOString(), script_mtime_at_approval: null });
    return list;
  });
}

function revoke(hermesHome: string, command: string): void {
  const path = join(hermesHome, ALLOWLIST);
  if (!existsSync(path)) return;
  withAllowlistLock(path, (list) => {
    const kept = list.approvals.filter((e) => !approves(e, command));
    return kept.length === list.approvals.length ? null : { ...list, approvals: kept };
  });
}

/** Write or update the hook (accepted decision). `task`: also carry the active task, or `why` this hook can carry only the rule. Never throws: anything gbrain cannot edit safely is printed to add by hand. */
export function syncHermesTurnHook(opts: { hermesHome: string; access: BrainFirstAccess; dryRun: boolean; task?: HermesTaskHook | { why: string } }): HermesTurnHookOutcome {
  const command = opts.task && !('why' in opts.task) ? hermesTaskHookCommand(opts.access, opts.task) : hermesTurnHookCommand(opts.access);
  const outcome = syncHermesHook({ hermesHome: opts.hermesHome, lane: 'turn-rule', command, dryRun: opts.dryRun });
  return opts.task && 'why' in opts.task ? { ...outcome, detail: `${outcome.detail}; it adds the rule without the active task, because ${opts.task.why}` } : outcome;
}

/** A `pre_llm_call` entry with exactly this command in config.yaml outside gbrain's block (pasted by hand from a printed snippet). */
function pastedIn(doc: Record<string, unknown> | null | undefined, command: string): boolean {
  const entries = (doc?.hooks as Record<string, unknown> | undefined)?.[EVENT];
  return Array.isArray(entries) && entries.some((e) => (e as { command?: unknown } | null)?.command === command);
}

/**
 * Write or update one lane's entry in gbrain's block, keeping the other
 * lane's. Never throws: anything gbrain cannot edit safely is printed to add
 * by hand. The resolver's entry pasted by hand under the user's own `hooks:`
 * (the printed snippet) is kept and approved.
 */
export function syncHermesHook(opts: { hermesHome: string; lane: HermesHookLane; command: string; dryRun: boolean }): HermesTurnHookOutcome {
  const path = join(opts.hermesHome, 'config.yaml');
  const { command, lane } = opts;
  const what = LANES[lane].what;
  const print = (why: string): HermesTurnHookOutcome => ({ action: 'print', path, detail: `${why}; add this to ${path} and approve it when Hermes asks (non-interactive runs: HERMES_ACCEPT_HOOKS=1)`, snippet: hooksYaml({ [lane]: command }) });
  if (!existsSync(opts.hermesHome)) return print(`${opts.hermesHome} does not exist yet`);
  try {
    const missing = !existsSync(path);
    const text = missing ? '' : readFileSync(path, 'utf8');
    const probe = probeBlock(MARKERS, text);
    if (probe.state === 'damaged') return print('the gbrain turn-rule markers in config.yaml are damaged');
    if (probe.state === 'absent') {
      const doc = loadBoundedYaml(text) as Record<string, unknown> | null | undefined;
      if (doc !== null && doc !== undefined && typeof doc !== 'object') return print('config.yaml is not a YAML mapping');
      if (doc && lane === 'skill-resolver' && pastedIn(doc as Record<string, unknown>, command)) {
        readAllowlist(join(opts.hermesHome, ALLOWLIST));
        if (!opts.dryRun) approve(opts.hermesHome, command);
        return { action: 'keep', path, detail: `${what} (${EVENT}) in ${path}, added by hand` };
      }
      if (doc && 'hooks' in doc) return print('config.yaml already has a hooks: section, which gbrain does not edit');
    }
    readAllowlist(join(opts.hermesHome, ALLOWLIST));
    const entries = entriesIn(probe.interior);
    const next = spliceBlock(MARKERS, text, hooksYaml({ ...entries, [lane]: command }));
    if (probe.state === 'absent' && !(loadBoundedYaml(next) as Record<string, unknown> | null)?.hooks) return print('config.yaml would not parse with the hook appended');
    if (next === text) {
      if (!opts.dryRun) approve(opts.hermesHome, command);
      return { action: 'keep', path, detail: `${what} (${EVENT}) in ${path}` };
    }
    if (!opts.dryRun) {
      writeUnlessChanged(path, text, missing, next);
      const previous = entries[lane];
      if (previous && previous !== command) revoke(opts.hermesHome, previous);
      approve(opts.hermesHome, command);
    }
    return { action: 'write', path, detail: `${what} (${EVENT}) in ${path}, approved in ${ALLOWLIST}` };
  } catch (e) {
    return print(`config.yaml could not be updated (${(e as Error).message})`);
  }
}

/**
 * Run `fn`, a Hermes CLI call that rewrites config.yaml as plain YAML (dropping comments, gbrain's markers among
 * them), with gbrain's block taken out, then put the block back unchanged, so a later run still finds its markers.
 * If Hermes wrote a top-level `hooks:` key of its own, the block stays out (a second key would be a duplicate) and
 * the next `gbrain setup hermes` prints the hook to add.
 */
export function withHermesHookBlockSetAside<T>(hermesHome: string, fn: () => T): T {
  const path = join(hermesHome, 'config.yaml');
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const probe = probeBlock(MARKERS, text);
  if (probe.state !== 'present') return fn();
  writeUnlessChanged(path, text, false, removeBlock(MARKERS, text).text);
  try {
    return fn();
  } finally {
    const missing = !existsSync(path);
    const now = missing ? '' : readFileSync(path, 'utf8');
    if (!/^hooks\s*:/m.test(now)) writeUnlessChanged(path, now, missing, spliceBlock(MARKERS, now, probe.interior!));
  }
}

/** Strip the hook and its approval (decline or --remove). Never throws. */
export function removeHermesTurnHook(opts: { hermesHome: string; dryRun: boolean }): HermesTurnHookOutcome {
  return removeHermesHook({ ...opts, lane: 'turn-rule' });
}

/** Strip one lane's entry and its approval, keeping the other lane's; the block goes with its last entry. Never throws. */
export function removeHermesHook(opts: { hermesHome: string; lane: HermesHookLane; dryRun: boolean }): HermesTurnHookOutcome {
  const path = join(opts.hermesHome, 'config.yaml');
  const what = LANES[opts.lane].what;
  try {
    if (!existsSync(path)) return { action: 'skip', path, detail: `no ${what} in ${path}` };
    const text = readFileSync(path, 'utf8');
    const probe = probeBlock(MARKERS, text);
    const entries = probe.state === 'present' ? entriesIn(probe.interior) : {};
    const command = entries[opts.lane];
    const pasted = probe.state === 'absent' && opts.lane === 'skill-resolver' ? inspectHermesResolverHook(opts.hermesHome).command : undefined;
    if (pasted) {
      if (!opts.dryRun) revoke(opts.hermesHome, pasted);
      return { action: 'skip', path, detail: `the ${what} you pasted under your own hooks: in ${path} is not gbrain's to edit, so delete it there; its approval in ${ALLOWLIST} is withdrawn` };
    }
    if (probe.state !== 'present' || (!command && (opts.lane === 'skill-resolver' || Object.keys(entries).length > 0))) return { action: 'skip', path, detail: `no ${what} in ${path}` };
    const rest = { ...entries, [opts.lane]: undefined };
    const left = Object.values(rest).some(Boolean);
    if (!opts.dryRun) {
      writeUnlessChanged(path, text, false, left ? spliceBlock(MARKERS, text, hooksYaml(rest)) : removeBlock(MARKERS, text).text);
      if (command) revoke(opts.hermesHome, command);
    }
    return { action: 'remove', path, detail: `${what} removed from ${path}` };
  } catch (e) {
    return { action: 'skip', path, detail: `${what} in ${path} left as it is (${(e as Error).message})` };
  }
}

/** Read-only: is the skill-resolver lane's entry in config.yaml (gbrain's block, else pasted by hand), and does Hermes's allowlist approve it? */
export function inspectHermesResolverHook(hermesHome: string): { state: 'absent' | 'unapproved' | 'approved'; path: string; command?: string } {
  const path = join(hermesHome, 'config.yaml');
  try {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const probe = probeBlock(MARKERS, text);
    const doc = probe.state === 'absent' ? loadBoundedYaml(text) as Record<string, unknown> | null | undefined : null;
    const pasted = doc && typeof doc === 'object' ? ((doc.hooks as Record<string, unknown> | undefined)?.[EVENT] as Array<{ command?: unknown }> | undefined) : undefined;
    const command = probe.state === 'present' ? entriesIn(probe.interior)['skill-resolver']
      : Array.isArray(pasted) ? pasted.map((e) => e?.command).find((c): c is string => typeof c === 'string' && isSkillResolverCommand(c)) : undefined;
    if (!command) return { state: 'absent', path };
    return { state: readAllowlist(join(hermesHome, ALLOWLIST)).approvals.some((e) => approves(e, command)) ? 'approved' : 'unapproved', path, command };
  } catch {
    return { state: 'absent', path };
  }
}

/** Read-only: is the marked hook in config.yaml (or, without one, the exact entry setup printed for `access`, added by hand to the user's hooks: section), and does Hermes's allowlist approve its exact command? */
export function inspectHermesTurnHook(hermesHome: string, access?: BrainFirstAccess): { state: 'absent' | 'unapproved' | 'approved'; path: string; command?: string } {
  const path = join(hermesHome, 'config.yaml');
  try {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const probe = probeBlock(MARKERS, text);
    const printed = access && probe.state === 'absent' ? hermesTurnHookCommand(access) : null;
    const expectedRule = access && probe.state === 'absent' ? renderBrainFirstTurnRule(access, 'hermes') : undefined;
    const pasted = probe.state === 'absent' ? (loadBoundedYaml(text) as { hooks?: Record<string, unknown> } | null)?.hooks?.[EVENT] : undefined;
    // With no recorded access, a hand-added entry counts when it is exactly a command gbrain writes.
    const ours = (c: unknown): c is string => typeof c === 'string' && (printed ? (c === printed || parseHermesTaskHook(c)?.rule === expectedRule) : isTurnRuleCommand(c));
    const command = probe.state === 'present' ? commandIn(probe.interior)
      : Array.isArray(pasted) ? pasted.map((e) => (e as { command?: unknown } | null)?.command).find(ours) ?? null : null;
    if (!command) return { state: 'absent', path };
    return { state: readAllowlist(join(hermesHome, ALLOWLIST)).approvals.some((e) => approves(e, command)) ? 'approved' : 'unapproved', path, command };
  } catch {
    return { state: 'absent', path };
  }
}
