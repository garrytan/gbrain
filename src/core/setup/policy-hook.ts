/**
 * policy-hook.ts — the enforcing pre/post tool hooks for Claude Code and Codex (GST-4183, plan R2-I).
 *
 * Each harness gets one PreToolUse group and one PostToolUse group with no matcher. The command is
 * `env GBRAIN_POLICY_ENFORCEMENT=<enforced|not_enforced> /bin/sh -c '<guard>' gbrain-policy-hook <policy>/prefilter.sh <settings file>
 * env GBRAIN_HOOK_LANE=policy /bin/sh <policy>/prefilter.sh <policy>/prefilter.tsv <launcher> <gbrain> hook pre-tool --harness X`.
 *
 * The guard (#13626) is for the day gbrain's folder is gone and only this command is left. While the owner's policy is
 * enforced, a missing prefilter blocks the call (exit 2 in every shell, one message); otherwise the call goes through
 * with one stderr line. The command itself has to say which, so gbrain policy setup and every enforcement change on this
 * machine write it (markPolicyHooks). A hook from an older gbrain has no mark: it keeps working as it did until setup
 * runs again.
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
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { codexHookTrustHash } from '../bootstrap/codex-hooks.ts';
import { appendCodexTomlTable, readCodexTomlTable, removeCodexTomlTable } from '../bootstrap/codex-toml.ts';
import { GBRAIN_HOOK_MARKER_KEY, claudeUserSettingsPath, codexConfigPath, codexHooksPath } from '../bootstrap/host-specs.ts';
import { DEFAULT_TOOL_MAP, prefilterLines } from '../policy/tool-map.ts';
import { policyDir, PREFILTER_SILENT_UNTIL } from '../policy/served.ts';
import { ensureHookLauncher, hookLauncherPath, hookShellPath, shellWords } from './hook-launcher.ts';

export const POLICY_HOOK_MARKER = 'policy-hook-v1';
export const POLICY_HOOK_LANE_TOKEN = 'GBRAIN_HOOK_LANE=policy';
export const POLICY_HOOK_TIMEOUT_SECS = 5;
/** What the hook's command says about enforcement; it decides what a missing prefilter does. */
export const POLICY_ENFORCEMENT_ENV = 'GBRAIN_POLICY_ENFORCEMENT';
export type PolicyHookMark = 'enforced' | 'not_enforced';
const MARKED = new RegExp(`^env ${POLICY_ENFORCEMENT_ENV}=(enforced|not_enforced) .* gbrain-policy-hook `);
const markFor = (enforced: boolean): PolicyHookMark => enforced ? 'enforced' : 'not_enforced';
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
    'map=$1',
    'shift',
    '# The liveness mark gbrain doctor reads: the harness ran this hook (policy_hook_silent after 7 days without one).',
    'for last; do :; done',
    'case "$last" in claude-code|codex) : > "${map%/*}/seen-$last" 2>/dev/null ;; esac',
    'input=$(cat) || exit 0',
    'hit=',
    'if [ -f "$map" ]; then',
    '  table=$(cat "$map") || exit 0',
    '# Enforced, and the map gbrain published is gone: gbrain itself decides about every call until it publishes again.',
    `elif [ "$${POLICY_ENFORCEMENT_ENV}" = enforced ]; then`,
    '  table=all',
    '  hit=1',
    'else',
    "  table=$(cat <<'POLICY_DEFAULT_MAP'",
    ...prefilterLines(DEFAULT_TOOL_MAP).trimEnd().split('\n'),
    'POLICY_DEFAULT_MAP',
    ')',
    'fi',
    '[ -n "$table" ] || exit 0',
    "tab=$(printf '\\t')",
    'now=$(date +%s 2>/dev/null) || now=0',
    '[ -n "$hit" ] || while IFS="$tab" read -r glob hint; do',
    '  [ -n "$glob" ] || continue',
    `  case "$glob" in '${PREFILTER_SILENT_UNTIL}') [ "$now" -lt "$hint" ] 2>/dev/null && exit 0; continue ;; '#'*) continue ;; esac`,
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
const markedPrefix = (harness: PolicyHookHarness, event: PolicyHookEvent, enforced: boolean) =>
  ['env', `${POLICY_ENFORCEMENT_ENV}=${markFor(enforced)}`, '/bin/sh', '-c', guardScript(harness, event, enforced)].map(shellQuote).join(' ');

export function policyHookCommand(o: { harness: PolicyHookHarness; event: PolicyHookEvent; enforced: boolean; settingsPath: string; gbrainBin: string; gbrainHome?: string; launcher: string; policyDir: string }): string {
  const sp = o.harness === 'claude-code' ? hookShellPath : (s: string) => s;
  return `${markedPrefix(o.harness, o.event, o.enforced)} ` + [GUARD_NAME, sp(prefilterScriptPath(o.policyDir)), o.settingsPath,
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

const isOurs = (g: Group, event: PolicyHookEvent) => Array.isArray(g?.hooks) && g.hooks.some(h => isPolicyHookEntry(h, event));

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

/** Replace this lane's group in place (dropping extra copies) or append it; `want: null` removes it. Returns the index and whether anything changed. */
function converge(doc: HookFile, event: PolicyHookEvent, want: Group | null): { changed: boolean; index: number | null; dropped: Group[] } {
  const groups = Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : [];
  const ours = groups.flatMap((g, i) => isOurs(g, event) ? [i] : []);
  const first = ours[0];
  const next = want
    ? first === undefined ? [...groups, want] : groups.flatMap((g, i) => i === first ? [want] : ours.includes(i) ? [] : [g])
    : groups.filter((_, i) => !ours.includes(i));
  const changed = JSON.stringify(next) !== JSON.stringify(groups);
  const hooks = { ...(doc.hooks ?? {}) };
  if (next.length) hooks[event] = next; else delete hooks[event];
  doc.hooks = hooks;
  return { changed, index: want ? first ?? next.length - 1 : null, dropped: ours.map(i => groups[i]!) };
}

const trustPath = (key: string) => ['hooks', 'state', key];
const trustKey = (hooksPath: string, event: PolicyHookEvent, index: number) => `${hooksPath}:${EVENTS[event].state}:${index}:0`;
const handlerOf = (g: Group | undefined) => g?.hooks?.find(h => typeof h.command === 'string') as { command: string; timeout?: unknown } | undefined;
const trustHashOf = (event: PolicyHookEvent, g: Group | undefined) => {
  const h = handlerOf(g);
  return h ? codexHookTrustHash(EVENTS[event].state, h.command, typeof h.timeout === 'number' ? Math.max(1, h.timeout) : 600) : null;
};

/** Install or refresh both hooks and the prefilter. `enforced` is the brain's enforcement now. Never throws; what it cannot write safely comes back as `print` with the command that wires it. */
export function syncPolicyHook(opts: { harness: PolicyHookHarness; enforced: boolean; gbrainBin: string | null; gbrainHome?: string; paths?: PolicyHookPaths; dryRun?: boolean; rerun: string }): PolicyHookOutcome {
  const paths = opts.paths ?? {};
  const path = fileOf(opts.harness, paths);
  const print = (why: string): PolicyHookOutcome => ({ harness: opts.harness, action: 'print', path, detail: `policy hooks not installed: ${why}`, restart: false, next: opts.rerun });
  if (!opts.gbrainBin || !(opts.gbrainBin.startsWith('/') || win32.isAbsolute(opts.gbrainBin))) return print('no absolute gbrain binary was found (harnesses inherit no PATH); install gbrain globally or pass --gbrain-bin');
  if (opts.harness === 'codex' && !opts.gbrainBin.startsWith('/')) return print('Codex runs hook commands on Windows without a POSIX shell, so it cannot run the policy prefilter');
  try {
    const dir = dirOf(paths);
    const launcher = paths.hookLauncher ?? hookLauncherPath();
    const script = prefilterScript();
    const scriptFresh = existsSync(prefilterScriptPath(dir)) && readFileSync(prefilterScriptPath(dir), 'utf8') === script;
    const doc = load(path);
    const groups = Object.fromEntries(POLICY_HOOK_EVENTS.map(event => [event, { hooks: [{ type: 'command', command: policyHookCommand({ harness: opts.harness, event, enforced: opts.enforced, settingsPath: path, gbrainBin: opts.gbrainBin!, gbrainHome: opts.gbrainHome, launcher, policyDir: dir }), timeout: POLICY_HOOK_TIMEOUT_SECS, ...(opts.harness === 'claude-code' ? { [GBRAIN_HOOK_MARKER_KEY]: POLICY_HOOK_MARKER } : {}) }] }])) as unknown as Record<PolicyHookEvent, Group>;
    const results = POLICY_HOOK_EVENTS.map(event => ({ event, ...converge(doc, event, groups[event]) }));
    const config = configOf(paths);
    const trust = opts.harness === 'codex' ? results.map(r => ({ event: r.event, key: trustKey(path, r.event, r.index!), hash: trustHashOf(r.event, groups[r.event])!, dropped: r.dropped })) : [];
    const trusted = trust.every(t => (readCodexTomlTable(config, trustPath(t.key)) as { trusted_hash?: unknown } | undefined)?.trusted_hash === t.hash);
    const detail = opts.harness === 'codex' ? `policy hooks (PreToolUse, PostToolUse) in ${path}, trusted in ${config}` : `policy hooks (PreToolUse, PostToolUse) in ${path}`;
    if (!results.some(r => r.changed) && trusted && scriptFresh) return { harness: opts.harness, action: 'keep', path, detail, restart: false };
    if (opts.dryRun) return { harness: opts.harness, action: 'write', path, detail, restart: true };
    ensureHookLauncher(launcher);
    atomicWriteTextFile(prefilterScriptPath(dir), script, { forceMode: 0o700 });
    for (const t of trust) {
      for (let i = 0; i < 64; i++) {
        const key = trustKey(path, t.event, i);
        const table = readCodexTomlTable(config, trustPath(key)) as { enabled?: unknown; trusted_hash?: unknown } | undefined;
        // At this hook's own key the trust moves to the new command, unless the user turned the hook off in Codex.
        if (table && (key !== t.key || (table.trusted_hash !== t.hash && table.enabled !== false)) && t.dropped.some(g => trustHashOf(t.event, g) === table.trusted_hash)) removeCodexTomlTable(config, trustPath(key));
      }
    }
    if (results.some(r => r.changed)) atomicWriteTextFile(path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
    for (const t of trust) {
      const existing = readCodexTomlTable(config, trustPath(t.key)) as { trusted_hash?: unknown } | undefined;
      if (existing === undefined) appendCodexTomlTable(config, trustPath(t.key), { trusted_hash: t.hash }, 'gbrain policy setup: trusts the policy hook; owned by its hash');
      else if (existing.trusted_hash !== t.hash) return { harness: 'codex', action: 'print', path, detail: `${config} already has a different [hooks.state."${t.key}"]; trust gbrain's ${t.event} hook in Codex's /hooks`, restart: true, next: opts.rerun };
    }
    return { harness: opts.harness, action: 'write', path, detail, restart: true };
  } catch (e) {
    return print((e as Error).message);
  }
}

export interface PolicyHookMarking { harness: PolicyHookHarness; state: 'updated' | 'kept' | 'unmarked' | 'failed'; path: string; detail: string }

/**
 * Write the enforcement into the hooks this machine runs for this brain, after enforcement changed. Only a hook that
 * already carries the mark and runs this brain's prefilter is changed; one from an older gbrain comes back `unmarked`
 * and another brain's hook is not mentioned. A Codex trust entry is moved to the new command only when it trusted the
 * old one and the user has not turned the hook off. A harness without a policy hook has no row. Never throws.
 */
export function markPolicyHooks(opts: { enforced: boolean; paths?: PolicyHookPaths }): PolicyHookMarking[] {
  const paths = opts.paths ?? {};
  const mark = markFor(opts.enforced);
  return (['claude-code', 'codex'] as const).flatMap((harness): PolicyHookMarking[] => {
    const path = fileOf(harness, paths);
    const setup = `gbrain policy setup --harness ${harness}`;
    try {
      const script = prefilterScriptPath(dirOf(paths));
      const names = [script, hookShellPath(script)];
      const doc = load(path);
      const mine = POLICY_HOOK_EVENTS.flatMap(event => (Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : []).flatMap((group, index) =>
        (Array.isArray(group?.hooks) ? group.hooks : []).filter(h => isPolicyHookEntry(h, event) && typeof h.command === 'string' && (shellWords(h.command) ?? []).some(w => names.includes(w)))
          .map(entry => ({ event, index, group, entry: entry as { command: string } }))));
      if (!mine.length) return [];
      if (mine.some(m => !MARKED.test(m.entry.command))) return [{ harness, state: 'unmarked', path, detail: `the policy hook in ${path} is from an older gbrain and does not record whether the policy is enforced; run ${setup} to refresh it` }];
      const stale = mine.filter(m => MARKED.exec(m.entry.command)![1] !== mark);
      if (!stale.length) return [{ harness, state: 'kept', path, detail: `the policy hook in ${path} already says ${mark}` }];
      const config = configOf(paths);
      const moved = stale.map(m => {
        const was = trustHashOf(m.event, m.group);
        m.entry.command = `${markedPrefix(harness, m.event, opts.enforced)}${m.entry.command.slice(m.entry.command.indexOf(` ${GUARD_NAME} `))}`;
        return { key: trustKey(path, m.event, m.index), was, now: trustHashOf(m.event, m.group)! };
      });
      const trusted = harness === 'codex' ? moved.filter(t => {
        const table = readCodexTomlTable(config, trustPath(t.key)) as { enabled?: unknown; trusted_hash?: unknown } | undefined;
        return table?.trusted_hash === t.was && table.enabled !== false;
      }) : [];
      atomicWriteTextFile(path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
      for (const t of trusted) {
        removeCodexTomlTable(config, trustPath(t.key));
        appendCodexTomlTable(config, trustPath(t.key), { trusted_hash: t.now }, 'gbrain policy setup: trusts the policy hook; owned by its hash');
      }
      return [{ harness, state: 'updated', path, detail: `the policy hook in ${path} now says ${mark}; start a new ${harness} session to load it` }];
    } catch (e) {
      return [{ harness, state: 'failed', path, detail: `the policy hook in ${path} still has the old enforcement (${(e as Error).message}); fix that, then run ${setup}` }];
    }
  });
}

/** What a harness runs today (R2-I): active, missing, partial (one event or the prefilter missing), needs_retrust (Codex), unreadable. `mark` is what the pre-tool hook says about enforcement, null when it does not say. */
export function inspectPolicyHook(harness: PolicyHookHarness, paths: PolicyHookPaths = {}): { state: PolicyHookState; path: string; detail: string; mark?: PolicyHookMark | null } {
  const path = fileOf(harness, paths);
  let doc: HookFile;
  try { doc = load(path); } catch (e) { return { state: 'unreadable', path, detail: (e as Error).message }; }
  const found = POLICY_HOOK_EVENTS.map(event => {
    const groups = Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : [];
    const index = groups.findIndex(g => isOurs(g, event));
    return { event, index, group: index < 0 ? undefined : groups[index] };
  });
  if (found.every(f => f.index < 0)) return { state: 'missing', path, detail: `no policy hook in ${path}` };
  const pre = found.find(f => f.event === 'PreToolUse')?.group?.hooks?.find(h => isPolicyHookEntry(h, 'PreToolUse'))?.command;
  const mark = (typeof pre === 'string' ? MARKED.exec(pre)?.[1] ?? null : null) as PolicyHookMark | null;
  if (found.some(f => f.index < 0) || !existsSync(prefilterScriptPath(dirOf(paths)))) return { state: 'partial', path, detail: `policy hook incomplete in ${path} (${found.filter(f => f.index < 0).map(f => f.event).join(', ') || 'prefilter script missing'})`, mark };
  if (harness === 'codex') {
    let states: Record<string, { enabled?: unknown; trusted_hash?: unknown } | undefined> | undefined;
    try { states = readCodexTomlTable(configOf(paths), ['hooks', 'state']) as typeof states; } catch (e) { return { state: 'unreadable', path: configOf(paths), detail: (e as Error).message }; }
    const stale = found.filter(f => { const s = states?.[trustKey(path, f.event, f.index)]; return !s || s.enabled === false || s.trusted_hash !== trustHashOf(f.event, f.group); });
    if (stale.length) return { state: 'needs_retrust', path, detail: `Codex does not trust gbrain's ${stale.map(f => f.event).join(' and ')} hook; trust it in Codex's /hooks`, mark };
  }
  return { state: 'active', path, detail: `policy hooks active in ${path}`, mark };
}

export interface PolicyHookHealth {
  harness: PolicyHookHarness;
  /** The harness's own settings are on this machine, so it may run tool calls here. */
  present: boolean;
  state: PolicyHookState;
  detail: string;
  /** What the installed hook says about enforcement; null when it does not say (an older gbrain wrote it) or there is none. */
  mark: PolicyHookMark | null;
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
    return { harness, present, state: seen.state, detail: seen.detail, mark: seen.mark ?? null, last_seen: mtimeIso(join(dirOf(paths), `seen-${harness}`)), wired_at: mtimeIso(prefilterScriptPath(dirOf(paths))) };
  });
}

/** Remove both hooks and their Codex trust entries. The prefilter script stays (harmless without a hook). Never throws. */
export function removePolicyHook(opts: { harness: PolicyHookHarness; paths?: PolicyHookPaths; dryRun?: boolean }): PolicyHookOutcome {
  const paths = opts.paths ?? {};
  const path = fileOf(opts.harness, paths);
  try {
    const doc = load(path);
    const results = POLICY_HOOK_EVENTS.map(event => ({ event, ...converge(doc, event, null) }));
    if (!results.some(r => r.changed)) return { harness: opts.harness, action: 'skip', path, detail: `no policy hook in ${path}`, restart: false };
    if (!opts.dryRun) {
      if (opts.harness === 'codex') {
        const config = configOf(paths);
        for (const r of results) for (let i = 0; i < 64; i++) {
          const key = trustKey(path, r.event, i);
          const table = readCodexTomlTable(config, trustPath(key)) as { trusted_hash?: unknown } | undefined;
          if (table && r.dropped.some(g => trustHashOf(r.event, g) === table.trusted_hash)) removeCodexTomlTable(config, trustPath(key));
        }
      }
      atomicWriteTextFile(path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
    }
    return { harness: opts.harness, action: 'remove', path, detail: `policy hooks removed from ${path}`, restart: true };
  } catch (e) {
    return { harness: opts.harness, action: 'skip', path, detail: `policy hooks left as they are (${(e as Error).message})`, restart: false };
  }
}
