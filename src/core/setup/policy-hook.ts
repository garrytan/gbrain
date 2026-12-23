/**
 * policy-hook.ts — the enforcing pre/post tool hooks for Claude Code and Codex (GST-4183, plan R2-I).
 *
 * Each harness gets one PreToolUse group and one PostToolUse group with no matcher. The command is
 * `env GBRAIN_POLICY_ENFORCEMENT=<enforced|not_enforced> GBRAIN_POLICY_BRAIN=<ref> /bin/sh -c '<guard>' gbrain-policy-hook <policy>/prefilter.sh <settings file>
 * env GBRAIN_HOOK_LANE=policy /bin/sh <policy>/prefilter.sh <policy>/prefilter.tsv <launcher> <gbrain> hook pre-tool --harness X`.
 *
 * The guard (#13626) is for the day gbrain's folder is gone and only this command is left. While the owner's policy is
 * enforced, a missing prefilter blocks the call (exit 2 in every shell, one message); otherwise the call goes through
 * with one stderr line. The command itself has to say which, and for which brain (GBRAIN_POLICY_BRAIN, its brain_ref),
 * so gbrain policy setup and every enforcement change on this machine write it (reconcilePolicyHooks). Only the brain it
 * names can take an enforced mark back, or the owner's code (nextMark). A hook from an older gbrain has no mark: it keeps
 * working as it did until setup runs again.
 *
 * The POSIX prefilter reads the hook input and starts gbrain only when a tool-map glob (and its fixed string) matches, so an
 * ordinary Bash call or an unmapped tool costs one shell and gbrain stays silent. gbrain serve rewrites prefilter.tsv
 * from the tool map on every publication (served.ts); an empty file (enforcement off) skips gbrain entirely, and a
 * missing one falls back to the shipped default map embedded in the script.
 *
 * The command never changes when the map does (only when enforcement does, and then its trust entry changes with it), so Codex keeps trusting it: the trust entry Codex requires
 * (`[hooks.state."<hooks.json>:pre_tool_use:<index>:0"]`) is written beside the group and owned by its hash.
 *
 * Ownership: Claude Code entries carry the `policy-hook-v1` marker; the lane token plus the subcommand identifies them
 * when the marker was dropped, and identifies Codex groups. Nothing else in either file is touched. A harness reads its
 * hooks when a session starts, so a write takes effect in the next session (`restart`).
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { codexHookTrustHash } from '../bootstrap/codex-hooks.ts';
import { planCodexTrust, readCodexTomlTable, type CodexTrustEdit } from '../bootstrap/codex-toml.ts';
import { GBRAIN_HOOK_MARKER_KEY, claudeUserSettingsPath, codexConfigPath, codexHooksPath } from '../bootstrap/host-specs.ts';
import { readBrainRef } from '../brain-ref.ts';
import type { BrainEngine } from '../engine.ts';
import { POLICY_BRAIN_ENV, POLICY_ENFORCEMENT_ENV, readEnforcement, UNKNOWN_BRAIN } from '../policy/enforcement.ts';
import { DEFAULT_TOOL_MAP, prefilterLines } from '../policy/tool-map.ts';
import { policyDir, PREFILTER_ENFORCED_FOR, PREFILTER_SILENT_UNTIL } from '../policy/served.ts';
import { ensureHookLauncher, hookLauncherPath, hookLauncherState, hookShellPath, shellWords } from './hook-launcher.ts';

export const POLICY_HOOK_MARKER = 'policy-hook-v1';
export const POLICY_HOOK_LANE_TOKEN = 'GBRAIN_HOOK_LANE=policy';
export const POLICY_HOOK_TIMEOUT_SECS = 5;
/** What the hook's command says about enforcement; it decides what a missing prefilter does. */
export type PolicyHookMark = 'enforced' | 'not_enforced';
interface Mark { mark: PolicyHookMark; brain: string | null }
/** The enforcement a hook should carry, read from the brain. `proven`: the owner's proof for that exact mode verifies. */
export interface PolicyHookEnforcement { enforced: boolean; proven: boolean; brain: string | null }
const MARKED = new RegExp(`^env ${POLICY_ENFORCEMENT_ENV}=(enforced|not_enforced) ${POLICY_BRAIN_ENV}=([0-9a-z]+) .* gbrain-policy-hook `);
const markOf = (command: unknown): Mark | null => {
  const m = typeof command === 'string' ? MARKED.exec(command) : null;
  return m ? { mark: m[1] as PolicyHookMark, brain: m[2] === UNKNOWN_BRAIN ? null : m[2]! } : null;
};

/**
 * The mark a hook gets. An enforced one comes only from the owner's verified choice, and goes only when the brain it names
 * says so with the owner's proof, or when the owner has just confirmed it (`confirmed`): another brain, a new brain after
 * a reinstall or an unreadable record never takes it back.
 */
export function nextMark(now: Mark | null, want: PolicyHookEnforcement, confirmed = false): Mark {
  if (want.enforced && want.proven) return { mark: 'enforced', brain: want.brain };
  if (now?.mark === 'enforced' && (want.enforced || !(confirmed || (want.proven && want.brain !== null && want.brain === now.brain)))) return now;
  return { mark: 'not_enforced', brain: want.brain };
}

/** What the brain says about enforcement now, for the hooks on this machine. */
export async function policyHookEnforcement(engine: Pick<BrainEngine, 'getConfig' | 'readPersistenceBrainId'>): Promise<PolicyHookEnforcement> {
  const read = await readEnforcement(engine);
  return { enforced: read.mode === 'enforced', proven: read.proof !== null, brain: await readBrainRef(engine) };
}
const EVENTS = { PreToolUse: { sub: 'pre-tool', state: 'pre_tool_use' }, PostToolUse: { sub: 'post-tool', state: 'post_tool_use' } } as const;
export type PolicyHookEvent = keyof typeof EVENTS;
export const POLICY_HOOK_EVENTS = Object.keys(EVENTS) as PolicyHookEvent[];
export type PolicyHookHarness = 'claude-code' | 'codex';
export const isPolicyHookHarness = (h: string): h is PolicyHookHarness => h === 'claude-code' || h === 'codex';

export interface PolicyHookPaths {
  claudeSettings?: string;
  codexHooks?: string;
  codexConfig?: string;
  hookLauncher?: string;
  /** The brain's policy directory (default: <gbrain home>/policy), holding prefilter.sh and prefilter.tsv. */
  policyDir?: string;
}

export type PolicyHookState = 'active' | 'missing' | 'partial' | 'needs_retrust' | 'unreadable';

export interface PolicyHookOutcome {
  harness: PolicyHookHarness;
  action: 'write' | 'keep' | 'remove' | 'skip' | 'print';
  path: string;
  detail: string;
  /** The harness reads hooks at session start: true after a write or removal. */
  restart: boolean;
  next?: string;
}

interface Group { matcher?: unknown; hooks?: Array<Record<string, unknown>>; [k: string]: unknown }
type HookFile = Record<string, unknown> & { hooks?: Record<string, Group[]> };

const dirOf = (p: PolicyHookPaths) => p.policyDir ?? policyDir();
export const prefilterScriptPath = (dir: string): string => join(dir, 'prefilter.sh');
const mapPath = (dir: string): string => join(dir, 'prefilter.tsv');
const fileOf = (harness: PolicyHookHarness, p: PolicyHookPaths) => harness === 'codex' ? p.codexHooks ?? codexHooksPath() : p.claudeSettings ?? claudeUserSettingsPath();
const configOf = (p: PolicyHookPaths) => p.codexConfig ?? codexConfigPath();

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_.:/@=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The prefilter: starts gbrain only when a map line's glob matches the input's tool_name and its fixed string appears in the input. */
export function prefilterScript(): string {
  return [
    '#!/bin/sh',
    '# gbrain policy prefilter (policy-hook-v1). gbrain policy setup writes it; edits are overwritten.',
    '# Starts gbrain only for a tool call the tool map could gate. Map lines: a tool-name glob, a tab, and a',
    '# fixed string the input must also contain (empty for none). An empty map means enforcement is off, and so does',
    '# a first line #silent-until<tab><epoch second> until that second (then the map below it gates: the copy is stale).',
    '# Neither counts when the hook command says the policy is enforced. Then a pre-tool call skips gbrain only if the map',
    '# opens with #enforced-for<tab><the brain the command names>: any other map is not that policy, so gbrain is asked.',
    'map=$1',
    'shift',
    '# The liveness mark gbrain doctor reads: the harness ran this hook (policy_hook_silent after 7 days without one).',
    'for last; do :; done',
    'case "$last" in claude-code|codex) (: > "${map%/*}/seen-$last") 2>/dev/null ;; esac',
    'input=$(cat) || exit 0',
    "tab=$(printf '\\t')",
    'hit=',
    'table=',
    'if [ -f "$map" ] && [ -s "$map" ] && table=$(cat "$map" 2>/dev/null); then',
    '  :',
    `elif [ "$${POLICY_ENFORCEMENT_ENV}" = enforced ] && [ "$4" = pre-tool ]; then`,
    '  :',
    'elif [ -f "$map" ]; then',
    '  exit 0',
    'else',
    "  table=$(cat <<'POLICY_DEFAULT_MAP'",
    ...prefilterLines(DEFAULT_TOOL_MAP).trimEnd().split('\n'),
    'POLICY_DEFAULT_MAP',
    ')',
    'fi',
    `if [ "$${POLICY_ENFORCEMENT_ENV}" = enforced ] && [ "$4" = pre-tool ]; then`,
    '  case "$table" in',
    `    "${PREFILTER_ENFORCED_FOR}$tab$${POLICY_BRAIN_ENV}`,
    `"*) ;;`,
    '    *) hit=1 ;;',
    '  esac',
    'fi',
    '[ -n "$hit$table" ] || exit 0',
    'now=$(date +%s 2>/dev/null) || now=0',
    '[ -n "$hit" ] || while IFS="$tab" read -r glob hint; do',
    '  [ -n "$glob" ] || continue',
    `  case "$glob" in '${PREFILTER_SILENT_UNTIL}') [ "$${POLICY_ENFORCEMENT_ENV}" != enforced ] && [ "$now" -lt "$hint" ] 2>/dev/null && exit 0; continue ;; '#'*) continue ;; esac`,
    String.raw`  re=$(printf '%s' "$glob" | sed -e 's/[.]/\\./g' -e 's/[*]/[^"]*/g')`,
    String.raw`  printf '%s' "$input" | grep -Eq "\"tool_name\"[[:space:]]*:[[:space:]]*\"$re\"" || continue`,
    String.raw`  if [ -n "$hint" ]; then printf '%s' "$input" | grep -Fq -e "$hint" || continue; fi`,
    '  hit=1',
    '  break',
    'done <<POLICY_TABLE',
    '$table',
    'POLICY_TABLE',
    '[ -n "$hit" ] || exit 0',
    String.raw`printf '%s' "$input" | "$@"`,
    'code=$?',
    '# 126 and 127: the launcher or gbrain could not be started, so nobody checked this call.',
    `case "$${POLICY_ENFORCEMENT_ENV}:$4:$code" in`,
    '  enforced:pre-tool:126|enforced:pre-tool:127)',
    `    echo "gbrain policy: blocked. Your agent policy is enforced, but gbrain could not be started, so it can't check this call. Reinstall gbrain, then run in your own terminal: gbrain policy setup --harness $last" >&2`,
    '    exit 2 ;;',
    'esac',
    'exit "$code"',
    '',
  ].join('\n');
}

/**
 * What runs before the prefilter: $1 is the prefilter, $2 the settings file that holds this hook, the rest the command to
 * run. It holds only the message for its own enforcement, because Claude Code prints a failing hook's whole command. The
 * post hook stays quiet: its call has already run, and the pre hook has said it.
 */
function guardScript(harness: PolicyHookHarness, event: PolicyHookEvent, enforced: boolean): string {
  const run = 'p=$1; s=$2; shift 2; if [ -f "$p" ] && [ -r "$p" ] && [ -s "$p" ]; then exec "$@"; fi; ';
  if (event === 'PostToolUse') return `${run}exit 0`;
  const byHand = `delete the PreToolUse and PostToolUse entries that contain ${POLICY_HOOK_LANE_TOKEN} from $s`;
  const say = (text: string, code: number) => `${run}printf "%s\\n" "gbrain policy: ${text}" >&2; exit ${code}`;
  return enforced
    ? say(`blocked. Your agent policy is enforced, but the gbrain folder is missing ($p is not there), so nothing can check this call. Reinstall gbrain and run gbrain policy setup --harness ${harness} in your own terminal, or ${byHand} by hand. Then start a new session.`, 2)
    : say(`not checked. The gbrain folder is missing ($p is not there); your agent policy is not enforced, so the call goes through. To stop this line, ${byHand}.`, 0);
}

const GUARD_NAME = 'gbrain-policy-hook';
/** The part of the command that says the enforcement: everything before GUARD_NAME. */
const markedPrefix = (harness: PolicyHookHarness, event: PolicyHookEvent, m: Mark) =>
  ['env', `${POLICY_ENFORCEMENT_ENV}=${m.mark}`, `${POLICY_BRAIN_ENV}=${m.brain ?? UNKNOWN_BRAIN}`, '/bin/sh', '-c', guardScript(harness, event, m.mark === 'enforced')].map(shellQuote).join(' ');
/** A marked command with another mark. */
const remarked = (harness: PolicyHookHarness, event: PolicyHookEvent, command: string, m: Mark) =>
  markedPrefix(harness, event, m) + command.slice(command.indexOf(` ${GUARD_NAME} `));

export function policyHookCommand(o: { harness: PolicyHookHarness; event: PolicyHookEvent; mark: Mark; settingsPath: string; gbrainBin: string; gbrainHome?: string; launcher: string; policyDir: string }): string {
  const sp = o.harness === 'claude-code' ? hookShellPath : (s: string) => s;
  return `${markedPrefix(o.harness, o.event, o.mark)} ` + [GUARD_NAME, sp(prefilterScriptPath(o.policyDir)), o.settingsPath,
    'env', POLICY_HOOK_LANE_TOKEN, ...(o.gbrainHome ? [`GBRAIN_HOME=${o.gbrainHome}`] : []), '/bin/sh', sp(prefilterScriptPath(o.policyDir)), sp(mapPath(o.policyDir)),
    sp(o.launcher), sp(o.gbrainBin), 'hook', EVENTS[o.event].sub, '--harness', o.harness].map(shellQuote).join(' ');
}

/** A hook entry that is this lane's for `event`: marked, or (marker dropped, or Codex) its command shape. */
export function isPolicyHookEntry(entry: unknown, event: PolicyHookEvent): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  const shaped = typeof e.command === 'string' && e.command.includes(POLICY_HOOK_LANE_TOKEN) && e.command.includes(` hook ${EVENTS[event].sub} `);
  return e[GBRAIN_HOOK_MARKER_KEY] === POLICY_HOOK_MARKER || (!(GBRAIN_HOOK_MARKER_KEY in e) && shaped);
}


function load(path: string): HookFile {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (text.trim() === '') return {};
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { throw new Error(`${path} does not parse as JSON; setup never rewrites a file it cannot parse. Fix it, then run setup again.`); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`${path} is not a JSON object; setup leaves it untouched.`);
  const hooks = (doc as HookFile).hooks;
  if (hooks !== undefined && (!hooks || typeof hooks !== 'object' || Array.isArray(hooks))) throw new Error(`${path} has a "hooks" key that is not an object; setup leaves it untouched.`);
  return doc as HookFile;
}

type Entry = Record<string, unknown> & { command?: unknown; timeout?: unknown };
interface Found { event: PolicyHookEvent; index: number; handler: number; group: Group; entry: Entry }

/** This lane's hook entries for `event`, with where each one stands. */
function findOurs(doc: HookFile, event: PolicyHookEvent): Found[] {
  const groups = Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : [];
  return groups.flatMap((group, index) => (Array.isArray(group?.hooks) ? group.hooks : []).flatMap((entry, handler) => isPolicyHookEntry(entry, event) ? [{ event, index, handler, group, entry: entry as Entry }] : []));
}
const sharesGroup = (f: Found) => f.group.hooks!.some(h => !isPolicyHookEntry(h, f.event));
/** A group whose matcher names tools runs gbrain's hook for those only. */
const coversEveryTool = (f: Found) => ['', '*', undefined].includes(f.group.matcher as string | undefined);

/**
 * Put `want` where this lane's entry is (dropping extra copies) or append it in a group of its own. A group gbrain shares
 * with another hook keeps that hook and everything else in it; one that cannot be kept that way is refused.
 */
function converge(doc: HookFile, event: PolicyHookEvent, want: Entry, path: string): { changed: boolean; index: number; handler: number; was: Entry[] } {
  const groups = Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : [];
  const ours = findOurs(doc, event);
  const first = ours[0];
  let next: Group[];
  let handler = 0;
  if (!first) next = [...groups, { hooks: [want] }];
  else if (ours.some(sharesGroup)) {
    if (ours.length > 1 || !coversEveryTool(first)) throw new Error(`${path} keeps gbrain's ${event} hook in one group with another hook; move that other hook into a group of its own, then run this again`);
    handler = first.handler;
    next = groups.map(g => g === first.group ? { ...g, hooks: g.hooks!.map((h, i) => i === handler ? want : h) } : g);
  } else next = groups.flatMap((g, i) => i === first.index ? [{ hooks: [want] }] : ours.some(o => o.index === i) ? [] : [g]);
  const changed = JSON.stringify(next) !== JSON.stringify(groups);
  doc.hooks = { ...(doc.hooks ?? {}), [event]: next };
  return { changed, index: first?.index ?? next.length - 1, handler, was: ours.map(o => o.entry) };
}

const trustPath = (key: string) => ['hooks', 'state', key];
const trustKey = (hooksPath: string, event: PolicyHookEvent, index: number, handler: number) => `${hooksPath}:${EVENTS[event].state}:${index}:${handler}`;
const trustHashOf = (event: PolicyHookEvent, e: Entry, command = e.command) => codexHookTrustHash(EVENTS[event].state, String(command), typeof e.timeout === 'number' ? Math.max(1, e.timeout) : 600);

/** Every hash Codex may hold for this entry from an earlier gbrain write: as it is, with the other mark, and unmarked. */
function ownedHashes(event: PolicyHookEvent, entries: Entry[]): Set<string> {
  return new Set(entries.filter(e => typeof e.command === 'string').flatMap(e => {
    const command = e.command as string;
    const m = markOf(command);
    const others = m ? [...(['enforced', 'not_enforced'] as const).map(mark => remarked('codex', event, command, { ...m, mark })), command.slice(command.indexOf(` env ${POLICY_HOOK_LANE_TOKEN} `) + 1)] : [];
    return [command, ...others].map(c => trustHashOf(event, e, c));
  }));
}

type TrustTable = { enabled?: unknown; trusted_hash?: unknown };
/** Codex's hook trust tables. The parser's own message can quote a line of the file, so it is never passed on. */
function trustTables(config: string): Record<string, TrustTable> {
  try { return (readCodexTomlTable(config, ['hooks', 'state']) ?? {}) as Record<string, TrustTable>; }
  catch { throw new Error(`${config} does not parse as TOML; fix it, then run this again`); }
}
const TRUST_COMMENT = 'gbrain setup: trusts the policy hook; owned by its hash (gbrain policy setup)';
function planTrust(config: string, edits: { remove?: string[][]; set: CodexTrustEdit[] }): (() => void) | null {
  try { return planCodexTrust(config, { ...edits, comment: TRUST_COMMENT }).write; }
  catch { throw new Error(`the trust entries for gbrain's hooks in ${config} are not the ones gbrain wrote, or could not be changed on their own; trust gbrain's hooks in Codex's /hooks`); }
}

/** Write the hook file, then Codex's trust; when the trust cannot be written, the hook file goes back, so Codex keeps a hook it trusts. */
function writeHooks(path: string, doc: HookFile, trust: (() => void) | null): void {
  const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
  atomicWriteTextFile(path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
  try { trust?.(); } catch (e) {
    if (before === null) rmSync(path, { force: true }); else atomicWriteTextFile(path, before);
    throw e;
  }
}

/** Install or refresh both hooks and the prefilter. Never throws; what it cannot write safely comes back as `print` with the command that wires it. */
export function syncPolicyHook(opts: { harness: PolicyHookHarness; enforcement: PolicyHookEnforcement; gbrainBin: string | null; gbrainHome?: string; paths?: PolicyHookPaths; dryRun?: boolean; rerun: string }): PolicyHookOutcome {
  const paths = opts.paths ?? {};
  const path = fileOf(opts.harness, paths);
  const print = (why: string): PolicyHookOutcome => ({ harness: opts.harness, action: 'print', path, detail: `policy hooks not installed: ${why}`, restart: false, next: opts.rerun });
  if (!opts.gbrainBin || !(opts.gbrainBin.startsWith('/') || win32.isAbsolute(opts.gbrainBin))) return print('no absolute gbrain binary was found (harnesses inherit no PATH); install gbrain globally or pass --gbrain-bin');
  if (opts.harness === 'codex' && !opts.gbrainBin.startsWith('/')) return print('Codex runs hook commands on Windows without a POSIX shell, so it cannot run the policy prefilter');
  try {
    const dir = dirOf(paths);
    const launcher = paths.hookLauncher ?? hookLauncherPath();
    const script = prefilterScript();
    const filesFresh = existsSync(prefilterScriptPath(dir)) && readFileSync(prefilterScriptPath(dir), 'utf8') === script && hookLauncherState(launcher).state === 'current';
    const doc = load(path);
    const marks = POLICY_HOOK_EVENTS.flatMap(event => findOurs(doc, event)).map(f => markOf(f.entry.command));
    const enforced = marks.filter(m => m?.mark === 'enforced');
    const elsewhere = enforced.some(m => m!.brain === null || m!.brain !== opts.enforcement.brain);
    // The command also says which gbrain answers, so another brain's enforced hook is not pointed at this one until the owner enforces this one.
    if (elsewhere && !(opts.enforcement.enforced && opts.enforcement.proven)) return { ...print(''), detail: `the policy hook in ${path} was left as it is: the owner enforced it for another brain. To use this brain instead, turn enforcement on here (gbrain policy enforce enforced), or delete the entries that contain ${POLICY_HOOK_LANE_TOKEN} from that file by hand; then run this again` };
    const mark = nextMark(enforced[0] ?? marks[0] ?? null, opts.enforcement);
    const results = POLICY_HOOK_EVENTS.map(event => {
      const entry: Entry = { type: 'command', command: policyHookCommand({ harness: opts.harness, event, mark, settingsPath: path, gbrainBin: opts.gbrainBin!, gbrainHome: opts.gbrainHome, launcher, policyDir: dir }), timeout: POLICY_HOOK_TIMEOUT_SECS, ...(opts.harness === 'claude-code' ? { [GBRAIN_HOOK_MARKER_KEY]: POLICY_HOOK_MARKER } : {}) };
      return { event, entry, ...converge(doc, event, entry, path) };
    });
    const config = configOf(paths);
    let trust: (() => void) | null = null;
    if (opts.harness === 'codex') {
      const tables = trustTables(config);
      const set: CodexTrustEdit[] = results.map(r => ({ path: trustPath(trustKey(path, r.event, r.index, r.handler)), hash: trustHashOf(r.event, r.entry), owned: ownedHashes(r.event, [...r.was, r.entry]) }));
      const held = results.flatMap((r, i) => Object.entries(tables).filter(([key, t]) => key.startsWith(`${path}:${EVENTS[r.event].state}:`) && typeof t?.trusted_hash === 'string' && set[i]!.owned.has(t.trusted_hash)));
      if (held.some(([, t]) => t.enabled === false)) return { ...print(`the user turned gbrain's policy hook off in Codex; turn it on in Codex's /hooks`), detail: `gbrain's policy hook is turned off in Codex (${config}); turn it on in Codex's /hooks` };
      const left = held.map(([key]) => key).filter(key => !set.some(t => t.path[2] === key));
      results.forEach((r, i) => {
        const at = tables[set[i]!.path[2]!] ? -1 : left.findIndex(key => key.startsWith(`${path}:${EVENTS[r.event].state}:`));
        if (at >= 0) set[i]!.from = trustPath(left.splice(at, 1)[0]!);
      });
      trust = planTrust(config, { remove: left.map(trustPath), set });
    }
    const detail = `policy hooks (PreToolUse, PostToolUse) in ${path}${opts.harness === 'codex' ? `, trusted in ${config}` : ''}${elsewhere ? '; they replace the ones enforced for another brain' : ''}`;
    if (!results.some(r => r.changed) && !trust && filesFresh) return { harness: opts.harness, action: 'keep', path, detail, restart: false };
    if (opts.dryRun) return { harness: opts.harness, action: 'write', path, detail, restart: true };
    ensureHookLauncher(launcher);
    atomicWriteTextFile(prefilterScriptPath(dir), script, { forceMode: 0o700 });
    if (results.some(r => r.changed)) writeHooks(path, doc, trust);
    else trust?.();
    return { harness: opts.harness, action: 'write', path, detail, restart: true };
  } catch (e) {
    return print((e as Error).message);
  }
}

export interface PolicyHookMarking { harness: PolicyHookHarness; state: 'updated' | 'kept' | 'held' | 'unmarked' | 'needs_retrust' | 'failed'; path: string; detail: string }

/**
 * Write the enforcement into the hooks this machine runs from this gbrain folder. Only an entry that already carries the
 * mark is changed; one from an older gbrain comes back `unmarked`, one whose enforcement this brain may not take back
 * `held`, one Codex does not trust `needs_retrust`, and a hook that runs another folder's prefilter is not mentioned.
 * Codex's trust moves with the command. An event's hook the user turned off in Codex stays as it is, so setup still finds
 * it off, while the other one follows. One in a group that covers only some tools is refused. Never throws.
 */
export function markPolicyHooks(opts: { enforcement: PolicyHookEnforcement; confirmed?: boolean; paths?: PolicyHookPaths }): PolicyHookMarking[] {
  const paths = opts.paths ?? {};
  return (['claude-code', 'codex'] as const).flatMap((harness): PolicyHookMarking[] => {
    const path = fileOf(harness, paths);
    const setup = `gbrain policy setup --harness ${harness}`;
    try {
      const doc = load(path);
      const { mine } = ourFolder(doc, paths);
      if (!mine.length) return [];
      const config = configOf(paths);
      const tables = harness === 'codex' ? trustTables(config) : {};
      if (mine.some(f => !coversEveryTool(f))) throw new Error(`gbrain's hook is in a group that covers only some tools`);
      const isOff = (f: Found) => Object.entries(tables).some(([key, t]) => t?.enabled === false && (key === trustKey(path, f.event, f.index, f.handler) || (key.startsWith(`${path}:${EVENTS[f.event].state}:`) && ownedHashes(f.event, [f.entry]).has(String(t.trusted_hash)))));
      const off = mine.filter(isOff);
      const set: CodexTrustEdit[] = [];
      let untrusted = false;
      let changed = false;
      let mark: Mark | null = null;
      for (const f of mine.filter(f => !off.includes(f))) {
        const now = markOf(f.entry.command);
        const next = now && nextMark(now, opts.enforcement, opts.confirmed);
        const owned = ownedHashes(f.event, [f.entry]);
        if (now && next && (now.mark !== next.mark || now.brain !== next.brain)) {
          f.entry.command = remarked(harness, f.event, f.entry.command as string, next);
          changed = true;
        }
        if (next && (f.event === 'PreToolUse' || !mark)) mark = next;
        const key = trustKey(path, f.event, f.index, f.handler);
        const table = tables[key];
        if (typeof table?.trusted_hash === 'string' && owned.has(table.trusted_hash)) set.push({ path: trustPath(key), hash: trustHashOf(f.event, f.entry), owned });
        else if (harness === 'codex') untrusted = true;
      }
      const trust = set.length ? planTrust(config, { set }) : null;
      if (changed) writeHooks(path, doc, trust);
      else trust?.();
      if (mine.some(f => !markOf(f.entry.command))) return [{ harness, state: 'unmarked', path, detail: `the policy hook in ${path} is from an older gbrain and does not record whether the policy is enforced; run ${setup} to refresh it` }];
      if (mark?.mark === 'enforced' && !opts.enforcement.enforced) return [{ harness, state: 'held', path, detail: `the policy hook in ${path} still says enforced, because the owner turned that on for another brain or gbrain cannot verify that it was turned off; to turn it off, delete the two entries that contain ${POLICY_HOOK_LANE_TOKEN} from that file by hand, then run ${setup}` }];
      if (off.length) return [{ harness, state: 'needs_retrust', path, detail: `Codex does not run gbrain's ${off.map(f => f.event).join(' and ')} hook in ${path}, because it is turned off there; that one was left as it is. Turn it on in Codex's /hooks` }];
      if (untrusted) return [{ harness, state: 'needs_retrust', path, detail: `Codex does not trust the policy hook in ${path}, so it does not run it; trust it in Codex's /hooks` }];
      return [changed || trust ? { harness, state: 'updated', path, detail: `the policy hook in ${path} now says ${mark!.mark}; start a new ${harness} session to load it` } : { harness, state: 'kept', path, detail: `the policy hook in ${path} already says ${mark!.mark}` }];
    } catch (e) {
      return [{ harness, state: 'failed', path, detail: `the policy hook in ${path} was not changed (${(e as Error).message}); fix that, then run ${setup}` }];
    }
  });
}

/**
 * markPolicyHooks with what the brain says now, not what a request asked for: two enforcement changes can finish in either
 * order, so the brain is read right before the write and again after it. `confirmed`: the owner just turned enforcement off.
 */
export async function reconcilePolicyHooks(engine: Pick<BrainEngine, 'getConfig' | 'readPersistenceBrainId'>, opts: { confirmed?: boolean; paths?: PolicyHookPaths } = {}): Promise<PolicyHookMarking[]> {
  let enforcement = await policyHookEnforcement(engine);
  for (let i = 0; ; i++) {
    const rows = markPolicyHooks({ enforcement, confirmed: opts.confirmed && !enforcement.enforced, ...(opts.paths ? { paths: opts.paths } : {}) });
    const now = await policyHookEnforcement(engine);
    if (i === 4 || JSON.stringify(now) === JSON.stringify(enforcement)) return rows;
    enforcement = now;
  }
}

/** What a harness runs today (R2-I): active, missing, partial (one event or the prefilter missing, or a matcher that leaves tools out), needs_retrust (Codex), unreadable. `mark` is what the pre-tool hook says about enforcement, null when it does not say. */
export function inspectPolicyHook(harness: PolicyHookHarness, paths: PolicyHookPaths = {}): { state: PolicyHookState; path: string; detail: string; mark?: PolicyHookMark | null; brain?: string | null } {
  const path = fileOf(harness, paths);
  let doc: HookFile;
  try { doc = load(path); } catch (e) { return { state: 'unreadable', path, detail: (e as Error).message }; }
  const found = POLICY_HOOK_EVENTS.map(event => ({ event, at: findOurs(doc, event)[0] }));
  if (found.every(f => !f.at)) return { state: 'missing', path, detail: `no policy hook in ${path}` };
  const said = markOf(found.find(f => f.event === 'PreToolUse')?.at?.entry.command);
  const mark = { mark: said?.mark ?? null, brain: said?.brain ?? null };
  if (found.some(f => !f.at) || !existsSync(prefilterScriptPath(dirOf(paths)))) return { state: 'partial', path, detail: `policy hook incomplete in ${path} (${found.filter(f => !f.at).map(f => f.event).join(', ') || 'prefilter script missing'})`, ...mark };
  const narrow = found.filter(f => !coversEveryTool(f.at!));
  if (narrow.length) return { state: 'partial', path, detail: `gbrain's ${narrow.map(f => f.event).join(' and ')} hook in ${path} is in a group whose matcher covers only some tools`, ...mark };
  if (harness === 'codex') {
    let tables: Record<string, TrustTable>;
    try { tables = trustTables(configOf(paths)); } catch (e) { return { state: 'unreadable', path: configOf(paths), detail: (e as Error).message, ...mark }; }
    const stale = found.filter(f => { const s = tables[trustKey(path, f.event, f.at!.index, f.at!.handler)]; return !s || s.enabled === false || s.trusted_hash !== trustHashOf(f.event, f.at!.entry); });
    if (stale.length) return { state: 'needs_retrust', path, detail: `Codex does not trust gbrain's ${stale.map(f => f.event).join(' and ')} hook; trust it in Codex's /hooks`, ...mark };
  }
  return { state: 'active', path, detail: `policy hooks active in ${path}`, ...mark };
}

export interface PolicyHookHealth {
  harness: PolicyHookHarness;
  /** The harness's own settings are on this machine, so it may run tool calls here. */
  present: boolean;
  state: PolicyHookState;
  detail: string;
  /** The harness file the hook is in. */
  path: string;
  /** What the installed hook says about enforcement; null when it does not say (an older gbrain wrote it) or there is none. */
  mark: PolicyHookMark | null;
  /** The brain (its brain_ref) that enforcement belongs to, or null. */
  brain: string | null;
  /** When the harness last ran the policy hook (the prefilter's liveness mark), or null. */
  last_seen: string | null;
  /** When gbrain policy setup last wrote the prefilter, or null. */
  wired_at: string | null;
}

const mtimeIso = (path: string): string | null => { try { return statSync(path).mtime.toISOString(); } catch { return null; } }; // silent-read-ok: a missing mark reads as never, which doctor reports

/** Each hook harness on this machine: whether it is there, what its hook state is and when it last ran the hook. */
export function policyHookHealth(paths: PolicyHookPaths = {}): PolicyHookHealth[] {
  return (['claude-code', 'codex'] as const).map(harness => {
    const file = fileOf(harness, paths);
    const present = existsSync(file) || existsSync(harness === 'codex' ? dirname(configOf(paths)) : dirname(file));
    const seen = inspectPolicyHook(harness, paths);
    return { harness, present, state: seen.state, detail: seen.detail, path: file, mark: seen.mark ?? null, brain: seen.brain ?? null, last_seen: mtimeIso(join(dirOf(paths), `seen-${harness}`)), wired_at: mtimeIso(prefilterScriptPath(dirOf(paths))) };
  });
}

/** Which policy hooks a harness file holds: this gbrain folder's, and whether another folder's is there too. */
export interface PolicyHooksHere { path: string; commands: string[]; marks: Array<PolicyHookMark | null>; elsewhere: boolean }
function ourFolder(doc: HookFile, paths: PolicyHookPaths): { mine: Found[]; elsewhere: boolean } {
  const script = prefilterScriptPath(dirOf(paths));
  const names = [script, hookShellPath(script)];
  const all = POLICY_HOOK_EVENTS.flatMap(event => findOurs(doc, event));
  const mine = all.filter(f => typeof f.entry.command === 'string' && (shellWords(f.entry.command) ?? []).some(w => names.includes(w)));
  return { mine, elsewhere: mine.length < all.length };
}

/** Throws when the file cannot be read and names this folder's prefilter; one that cannot be read and does not name it holds none of ours. */
export function policyHooksHere(harness: PolicyHookHarness, paths: PolicyHookPaths = {}): PolicyHooksHere {
  const path = fileOf(harness, paths);
  try {
    const { mine, elsewhere } = ourFolder(load(path), paths);
    return { path, commands: mine.map(f => f.entry.command as string), marks: mine.map(f => markOf(f.entry.command)?.mark ?? null), elsewhere };
  } catch (e) {
    const script = prefilterScriptPath(dirOf(paths));
    if ([script, hookShellPath(script)].some(s => readFileSync(path, 'utf8').includes(s))) throw e;
    return { path, commands: [], marks: [], elsewhere: false };
  }
}

/**
 * Remove this gbrain folder's hooks and their Codex trust entries. Another hook in the same group stays, and so does
 * another folder's hook. Codex trusts a hook by its place in the file, so the entries of the user's own hooks that move up
 * are renamed with everything in them. An entry is ours only by its hash, never by its place: one that already fits the
 * user's hook that lands there stays, and when it is unclear whose it is, or an entry would end up on another hook, nothing
 * is removed. The prefilter script stays
 * (harmless without a hook). `commands`: the hooks the caller looked at; anything else there now is refused. Never throws.
 */
export function removePolicyHook(opts: { harness: PolicyHookHarness; paths?: PolicyHookPaths; dryRun?: boolean; commands?: string[] }): PolicyHookOutcome & { failed?: boolean } {
  const paths = opts.paths ?? {};
  const path = fileOf(opts.harness, paths);
  try {
    const doc = load(path);
    const { mine } = ourFolder(doc, paths);
    if (opts.commands && JSON.stringify(mine.map(f => f.entry.command)) !== JSON.stringify(opts.commands)) throw new Error('they changed in the meantime; run this again');
    if (!mine.length) return { harness: opts.harness, action: 'skip', path, detail: `no policy hook in ${path}`, restart: false };
    const ours = new Set<unknown>(mine.map(f => f.entry));
    const kept: Array<{ from: string; to: string; hash: string }> = [];
    for (const event of POLICY_HOOK_EVENTS) {
      const groups = doc.hooks?.[event];
      if (!Array.isArray(groups)) continue;
      const left: Group[] = [];
      groups.forEach((g, index) => {
        const hooks = Array.isArray(g?.hooks) ? g.hooks : null;
        const rest = hooks?.filter(h => !ours.has(h)) ?? [];
        if (hooks?.length && !rest.length) return;
        rest.forEach((h, handler) => {
          kept.push({ from: trustKey(path, event, index, hooks!.indexOf(h)), to: trustKey(path, event, left.length, handler), hash: coversEveryTool({ group: g } as Found) ? trustHashOf(event, h) : '' });
        });
        left.push(hooks && rest.length < hooks.length ? { ...g, hooks: rest } : g);
      });
      if (left.length) doc.hooks![event] = left; else delete doc.hooks![event];
    }
    if (doc.hooks && !Object.keys(doc.hooks).length) delete doc.hooks;
    const config = configOf(paths);
    let trust: (() => void) | null = null;
    let stays = false;
    if (opts.harness === 'codex') {
      const tables = trustTables(config);
      const at = mine.map(f => trustKey(path, f.event, f.index, f.handler));
      const gone = Object.entries(tables).filter(([key, t]) => mine.some(f => key.startsWith(`${path}:${EVENTS[f.event].state}:`) && ownedHashes(f.event, [f.entry]).has(String(t?.trusted_hash)))).map(([key]) => key);
      const unclear = () => new Error(`Codex's trust entries in ${config} for your own hooks could not be kept with those hooks on their own`);
      const moves: Array<{ from: string; to: string }> = [];
      const want = kept.map(({ from, to, hash }) => {
        const have = gone.includes(from) ? undefined : tables[from];
        const there = from !== to && at.includes(to) && !gone.includes(to) ? tables[to] : undefined;
        if (there && (have || there.trusted_hash !== hash)) throw unclear();
        if (have && from !== to) moves.push({ from, to });
        return { to, table: there ?? have };
      });
      let after: Record<string, unknown>;
      try {
        const plan = planCodexTrust(config, { remove: gone.map(trustPath), set: moves.map(m => ({ path: trustPath(m.to), from: trustPath(m.from), hash: null, owned: new Set() })) });
        trust = plan.write;
        after = ((plan.after.hooks as Record<string, unknown> | undefined)?.state ?? {}) as Record<string, unknown>;
      } catch { throw unclear(); }
      if (want.some(w => JSON.stringify(after[w.to]) !== JSON.stringify(w.table))) throw unclear();
      stays = [...at, ...gone].some(key => key in after && !want.some(w => w.to === key));
    }
    if (!opts.dryRun) writeHooks(path, doc, trust);
    return { harness: opts.harness, action: 'remove', path, detail: `policy hooks (${[...new Set(mine.map(f => f.event))].join(', ')}) in ${path}${stays ? `; an entry in ${config} for the place they stood in stays, because gbrain did not write it or could not cut it out on its own` : ''}`, restart: true };
  } catch (e) {
    return { harness: opts.harness, action: 'skip', path, detail: `the policy hooks in ${path} were left as they are (${(e as Error).message})`, restart: false, failed: true };
  }
}
