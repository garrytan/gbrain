/**
 * hermes-turn-hook.ts — Hermes's native per-turn hook for the brain-first
 * rule: a marked `hooks.pre_llm_call` shell hook in $HERMES_HOME/config.yaml
 * that echoes `{"context": <rule>}`, which Hermes appends to every user
 * message. The block in SOUL.md reaches the system prompt only, and bots read
 * it as identity; this puts the same rule next to each turn. The command is
 * self-contained (no gbrain process per turn), so a re-run after an upgrade
 * rewrites it with the new text.
 *
 * Hermes starts the command with its own PATH, not setup's: the systemd unit
 * `hermes gateway install` writes has no ~/.bun/bin on it (#13160). So the
 * command that also carries the active task names a Bun by absolute path that
 * setup has seen start under that PATH, and prints the rule alone when no Bun
 * starts; `runHermesTurnHook` tries a hook the same way for setup and doctor.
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
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { probeBlock, removeBlock, spliceBlock, type BlockMarkers } from '../managed-block.ts';
import { renderBrainFirstTurnRule, writeUnlessChanged, type BrainFirstAccess } from './brain-first.ts';
import { isSkillResolverCommand } from './skill-resolver-lane.ts';
import { launcherRuntimeDir, sameFile, shellWords } from './hook-launcher.ts';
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

function buildContinuityHookScript(base: string, explicitHome: string | null, srcFilter: string | null, ownFilter: string | null): string {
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
const BUN_FLAGS = `${BUN_FLAG_PREFIX}no-env-file ${BUN_FLAG_PREFIX}config=/dev/null -e`;
/** The forms before #13160, which find bun on Hermes's PATH: recognized so setup replaces them and doctor can say they fail. */
const HERMES_ENV_BUN_PREFIX = `/usr/bin/env bun ${BUN_FLAGS} `;
const HERMES_ENV_BUN_LEGACY_PREFIX = '/usr/bin/env bun -e ';

/** $1 the recorded bun, $2 the reader, $3 the rule alone. A bun that moved onto Hermes's PATH still serves; with none, the rule goes out without the active task. */
const HOOK_SH = `for b in "$1" bun; do o=$("$b" ${BUN_FLAGS} "$2" 2>/dev/null) && [ -n "$o" ] && { printf "%s\\n" "$o"; exit; }; done; printf "%s\\n" "$3"`;

function renderContinuityHookCommand(bun: string, base: string, script: string): string {
  return ['/bin/sh', '-c', HOOK_SH, 'gbrain-turn-rule', bun, script, JSON.stringify({ context: base })].map(shellQuote).join(' ');
}

/** The rule text of a script buildContinuityHookScript wrote, byte for byte; null for any other script. */
function continuityScriptBase(script: string): string | null {
  const m = /;const base=("(?:[^"\\]|\\.)*"),explicitHome=(null|"(?:[^"\\]|\\.)*"),srcFilter=(null|"(?:[^"\\]|\\.)*"),ownFilter=(null|"(?:[^"\\]|\\.)*");const envHome=/.exec(script);
  if (!m) return null;
  try {
    const [base, explicitHome, srcFilter, ownFilter] = m.slice(1).map((v) => JSON.parse(v) as string | null);
    return isValidTurnRuleText(base) && script === buildContinuityHookScript(base, explicitHome!, srcFilter!, ownFilter!) ? base : null;
  } catch { return null; }
}

interface ContinuityHook { base: string; bun: string | null }

/** A command exactly as this gbrain (`bun`: the recorded one) or an earlier one (`bun: null`, found on PATH) writes it; null for anything else, so nothing edited or forged passes as gbrain's. */
function parseContinuityHook(command: string): ContinuityHook | null {
  const words = shellWords(command);
  if (!words) return null;
  if (words[0] === '/bin/sh' && words.length === 7) {
    const [, , , , bun, script] = words as [string, string, string, string, string, string];
    const base = isAbsolute(bun) && /^bun(\.exe)?$/i.test(basename(bun)) ? continuityScriptBase(script) : null;
    return base !== null && command === renderContinuityHookCommand(bun, base, script) ? { base, bun } : null;
  }
  const prefix = [HERMES_ENV_BUN_PREFIX, HERMES_ENV_BUN_LEGACY_PREFIX].find((x) => command.startsWith(x));
  if (!prefix) return null;
  const script = words.at(-1)!.replace(/\\u0027/g, "'");
  const base = continuityScriptBase(script);
  return base !== null && command === `${prefix}'${script.replace(/'/g, '\\u0027')}'` ? { base, bun: null } : null;
}

/** `expectedBase`: the rule text the recorded access renders; the unhardened form counts only without one. */
function isContinuityHookCommand(command: string, expectedBase?: string): boolean {
  const hook = parseContinuityHook(command);
  return !!hook && (expectedBase === undefined || (hook.base === expectedBase && !command.startsWith(HERMES_ENV_BUN_LEGACY_PREFIX)));
}

/** Exactly the echo hermesTurnHookCommand writes, or the dynamic continuity Turn-1 reader command (#8846, CF-6). */
function isTurnRuleEcho(command: string): boolean {
  if (isContinuityHookCommand(command)) return true;
  const m = /^\/bin\/echo '([^']*)'$/.exec(command);
  if (!m) return false;
  let context: unknown;
  try { context = (JSON.parse(m[1]!) as { context?: unknown }).context; } catch { return false; }
  return isValidTurnRuleText(context)
    && command === `/bin/echo '${JSON.stringify({ context }).replace(/'/g, '\\u0027')}'`;
}

/** full: the rule, and the active task when there is one; rule_only: no Bun starts, so the active task never does; failed: the turn gets nothing. */
export type HermesTurnHookRun = { delivers: 'full' | 'rule_only' } | { delivers: 'failed'; why: string };
/** This machine, for trying a hook (hermesHost, turn-hook-check.ts): the caller's own PATH, the gateway service's, and `start`, which runs an argv as that service does and throws when it cannot start. */
export interface HermesHost {
  searchPath: string;
  servicePath: string;
  start: (argv: string[], timeoutMs: number) => { exit: number | string; stdout: string; stderr: string };
}

const bunOn = (path: string): string | null => { const bun = Bun.which('bun', { PATH: path }); return bun && isAbsolute(bun) ? bun : null; };
/** A recorded bun is started only when this machine already runs it: gbrain's own runtime or the bun on either PATH. One that is gone starts nothing. */
const mayStart = (bun: string, host: HermesHost) => !existsSync(bun) || [process.execPath, bunOn(host.searchPath), bunOn(host.servicePath)].some((known) => known && sameFile(known, bun));

function tryArgv(argv: string[], host: HermesHost): HermesTurnHookRun {
  try {
    const r = host.start(argv, LANES['turn-rule'].timeout * 1000);
    if (r.exit !== 0) return { delivers: 'failed', why: ['exit ' + r.exit, r.stderr.trim().split('\n').at(-1)].filter(Boolean).join(', ') };
    const context = (JSON.parse(r.stdout) as { context?: unknown }).context;
    return typeof context === 'string' && context.includes(TURN_RULE_LEAD) ? { delivers: 'full' } : { delivers: 'failed', why: 'its output does not hold the rule' };
  } catch (e) { return { delivers: 'failed', why: (e as Error).message }; }
}

/** Run a turn-rule command once. Only a command gbrain wrote, byte for byte, with a bun this machine already runs is started; null for any other (edited in place, say). */
export function runHermesTurnHook(command: string, host: HermesHost): HermesTurnHookRun | null {
  const recorded = parseContinuityHook(command)?.bun;
  if (!isTurnRuleEcho(command) || (recorded && !mayStart(recorded, host))) return null;
  const argv = shellWords(command)!;
  if (!recorded) return tryArgv(argv, host);
  // Without its last word (the rule alone) the command prints something only when a Bun ran the reader.
  if (tryArgv([...argv.slice(0, -1), ''], host).delivers === 'full') return { delivers: 'full' };
  const rule = tryArgv(argv, host);
  return rule.delivers === 'full' ? { delivers: 'rule_only' } : rule;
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

/**
 * Dynamic Hermes pre_llm_call command (Hermes splits it like shlex and starts /bin/sh, no shell parsing):
 * reads the live Turn-1 continuity snapshot on every turn so task_create / task_correct /
 * task_complete updates take effect immediately without re-running gbrain setup hermes (CF-6).
 * `bun`: the absolute path to record (default: the bun this gbrain runs under).
 */
export function hermesContinuityHookCommand(access: BrainFirstAccess, gbrainHome?: string | null, opts: { sourceId?: string; ownerId?: string; bun?: string } = {}): string {
  const base = renderBrainFirstTurnRule(access, 'hermes');
  const explicitHome = gbrainHome && gbrainHome.trim() ? gbrainHome.trim() : null;
  return renderContinuityHookCommand(opts.bun ?? process.execPath, base, buildContinuityHookScript(base, explicitHome, opts.sourceId || null, opts.ownerId || null));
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

/** What the active-task form needs besides the host: the gbrain home that keeps the task. `force`: look for a Bun even when none is on setup's PATH. */
export interface HermesTaskHook extends HermesHost { gbrainHome: string; force?: boolean }

/**
 * The command for this install: the one that carries the active task, naming the first Bun that starts under Hermes's
 * service PATH, else the plain echo of the rule. A Bun is looked for when setup's PATH has one or the approved hook already
 * uses one: the one on setup's PATH comes first (as launcherRuntimeDir reads it), then the approved hook's, gbrain's own
 * and the one on the service's. When none of them starts, an approved bun this shell may not start (mayStart) is kept
 * untried, so a re-run from a shell without bun keeps a hook that works.
 */
function turnRuleCommand(hermesHome: string, access: BrainFirstAccess, task: HermesTaskHook): string {
  const withBun = (bun: string) => hermesContinuityHookCommand(access, task.gbrainHome, { bun });
  const installed = inspectHermesTurnHook(hermesHome);
  const hook = installed.state === 'approved' ? parseContinuityHook(installed.command!) : null;
  const onPath = bunOn(task.searchPath);
  if (!hook && !task.force && !onPath) return hermesTurnHookCommand(access);
  const dir = launcherRuntimeDir(task.searchPath);
  const own = dir ? join(dir, 'bun') : onPath;
  // Each Bun is started by itself, not through the command, whose own search of the service PATH would pass a path that does not start.
  const reader = shellWords(withBun(process.execPath))![5]!;
  for (const bun of new Set([onPath && own, hook?.bun, own, bunOn(task.servicePath)])) {
    if (bun && mayStart(bun, task) && tryArgv([bun, ...BUN_FLAGS.split(' '), reader], task).delivers === 'full') return withBun(bun);
  }
  return hook?.bun && !mayStart(hook.bun, task) ? withBun(hook.bun) : hermesTurnHookCommand(access);
}

/** Write or update the hook (accepted decision). `task`: also carry the active task, when a Bun can read it. Never throws: anything gbrain cannot edit safely is printed to add by hand. */
export function syncHermesTurnHook(opts: { hermesHome: string; access: BrainFirstAccess; dryRun: boolean; task?: HermesTaskHook }): HermesTurnHookOutcome {
  const command = opts.task ? turnRuleCommand(opts.hermesHome, opts.access, opts.task) : hermesTurnHookCommand(opts.access);
  return syncHermesHook({ hermesHome: opts.hermesHome, lane: 'turn-rule', command, dryRun: opts.dryRun });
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
    const expectedBase = access && probe.state === 'absent' ? renderBrainFirstTurnRule(access, 'hermes') : undefined;
    const pasted = probe.state === 'absent' ? (loadBoundedYaml(text) as { hooks?: Record<string, unknown> } | null)?.hooks?.[EVENT] : undefined;
    // With no recorded access, a hand-added entry counts when it is exactly gbrain's rule echo or dynamic continuity hook.
    const ours = (c: unknown): c is string => typeof c === 'string' && (printed ? (c === printed || isContinuityHookCommand(c, expectedBase)) : isTurnRuleEcho(c));
    const command = probe.state === 'present' ? commandIn(probe.interior)
      : Array.isArray(pasted) ? pasted.map((e) => (e as { command?: unknown } | null)?.command).find(ours) ?? null : null;
    if (!command) return { state: 'absent', path };
    return { state: readAllowlist(join(hermesHome, ALLOWLIST)).approvals.some((e) => approves(e, command)) ? 'approved' : 'unapproved', path, command };
  } catch {
    return { state: 'absent', path };
  }
}
