/**
 * policy-hook.ts — the enforcing pre/post tool hooks for Claude Code and Codex (GST-4183, plan R2-I).
 *
 * Each harness gets one PreToolUse group and one PostToolUse group with no matcher. The command is
 * `env GBRAIN_HOOK_LANE=policy /bin/sh <policy>/prefilter.sh <policy>/prefilter.tsv <launcher> <gbrain> hook pre-tool --harness X`:
 * the POSIX prefilter reads the hook input and starts gbrain only when a tool-map glob (and its fixed string) matches, so an
 * ordinary Bash call or an unmapped tool costs one shell and gbrain stays silent. gbrain serve rewrites prefilter.tsv
 * from the tool map on every publication (served.ts); an empty file (enforcement off) skips gbrain entirely, and a
 * missing one falls back to the shipped default map embedded in the script.
 *
 * The command never changes when the map does, so Codex keeps trusting it: the trust entry Codex requires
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
import { ensureHookLauncher, hookLauncherPath, hookShellPath } from './hook-launcher.ts';

export const POLICY_HOOK_MARKER = 'policy-hook-v1';
export const POLICY_HOOK_LANE_TOKEN = 'GBRAIN_HOOK_LANE=policy';
export const POLICY_HOOK_TIMEOUT_SECS = 5;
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
    'if [ -f "$map" ]; then',
    '  table=$(cat "$map") || exit 0',
    'else',
    "  table=$(cat <<'POLICY_DEFAULT_MAP'",
    ...prefilterLines(DEFAULT_TOOL_MAP).trimEnd().split('\n'),
    'POLICY_DEFAULT_MAP',
    ')',
    'fi',
    '[ -n "$table" ] || exit 0',
    "tab=$(printf '\\t')",
    'now=$(date +%s 2>/dev/null) || now=0',
    'hit=',
    'while IFS="$tab" read -r glob hint; do',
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
    '',
  ].join('\n');
}

export function policyHookCommand(o: { harness: PolicyHookHarness; event: PolicyHookEvent; gbrainBin: string; gbrainHome?: string; launcher: string; policyDir: string }): string {
  const sp = o.harness === 'claude-code' ? hookShellPath : (s: string) => s;
  return ['env', POLICY_HOOK_LANE_TOKEN, ...(o.gbrainHome ? [`GBRAIN_HOME=${o.gbrainHome}`] : []), '/bin/sh', sp(prefilterScriptPath(o.policyDir)), sp(mapPath(o.policyDir)),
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

/** Replace this lane's group in place (dropping extra copies) or append it. Returns the index and whether anything changed. */
function converge(doc: HookFile, event: PolicyHookEvent, want: Group): { changed: boolean; index: number; dropped: Group[] } {
  const groups = Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : [];
  const ours = groups.flatMap((g, i) => isOurs(g, event) ? [i] : []);
  const first = ours[0];
  const next = first === undefined ? [...groups, want] : groups.flatMap((g, i) => i === first ? [want] : ours.includes(i) ? [] : [g]);
  const changed = JSON.stringify(next) !== JSON.stringify(groups);
  const hooks = { ...(doc.hooks ?? {}) };
  hooks[event] = next;
  doc.hooks = hooks;
  return { changed, index: first ?? next.length - 1, dropped: ours.map(i => groups[i]!) };
}

const trustPath = (key: string) => ['hooks', 'state', key];
const trustKey = (hooksPath: string, event: PolicyHookEvent, index: number) => `${hooksPath}:${EVENTS[event].state}:${index}:0`;
type Handler = { command: string; timeout?: unknown };
const handlerOf = (g: Group | undefined) => g?.hooks?.find(h => typeof h.command === 'string') as Handler | undefined;
const trustHashOf = (event: PolicyHookEvent, g: Group | undefined, h = handlerOf(g)) => {
  return h ? codexHookTrustHash(EVENTS[event].state, h.command, typeof h.timeout === 'number' ? Math.max(1, h.timeout) : 600) : null;
};

/** Install or refresh both hooks and the prefilter. Never throws; what it cannot write safely comes back as `print` with the command that wires it. */
export function syncPolicyHook(opts: { harness: PolicyHookHarness; gbrainBin: string | null; gbrainHome?: string; paths?: PolicyHookPaths; dryRun?: boolean; rerun: string }): PolicyHookOutcome {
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
    const groups = Object.fromEntries(POLICY_HOOK_EVENTS.map(event => [event, { hooks: [{ type: 'command', command: policyHookCommand({ harness: opts.harness, event, gbrainBin: opts.gbrainBin!, gbrainHome: opts.gbrainHome, launcher, policyDir: dir }), timeout: POLICY_HOOK_TIMEOUT_SECS, ...(opts.harness === 'claude-code' ? { [GBRAIN_HOOK_MARKER_KEY]: POLICY_HOOK_MARKER } : {}) }] }])) as unknown as Record<PolicyHookEvent, Group>;
    const results = POLICY_HOOK_EVENTS.map(event => ({ event, ...converge(doc, event, groups[event]) }));
    const config = configOf(paths);
    const trust = opts.harness === 'codex' ? results.map(r => ({ event: r.event, key: trustKey(path, r.event, r.index), hash: trustHashOf(r.event, groups[r.event])!, dropped: r.dropped })) : [];
    const trusted = trust.every(t => (readCodexTomlTable(config, trustPath(t.key)) as { trusted_hash?: unknown } | undefined)?.trusted_hash === t.hash);
    const detail = opts.harness === 'codex' ? `policy hooks (PreToolUse, PostToolUse) in ${path}, trusted in ${config}` : `policy hooks (PreToolUse, PostToolUse) in ${path}`;
    if (!results.some(r => r.changed) && trusted && scriptFresh) return { harness: opts.harness, action: 'keep', path, detail, restart: false };
    if (opts.dryRun) return { harness: opts.harness, action: 'write', path, detail, restart: true };
    ensureHookLauncher(launcher);
    atomicWriteTextFile(prefilterScriptPath(dir), script, { forceMode: 0o700 });
    for (const t of trust) {
      for (let i = 0; i < 64; i++) {
        const key = trustKey(path, t.event, i);
        const table = readCodexTomlTable(config, trustPath(key)) as { trusted_hash?: unknown } | undefined;
        if (table && key !== t.key && t.dropped.some(g => trustHashOf(t.event, g) === table.trusted_hash)) removeCodexTomlTable(config, trustPath(key));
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

/** What a harness runs today (R2-I): active, missing, partial (one event or the prefilter missing), needs_retrust (Codex), unreadable. */
export function inspectPolicyHook(harness: PolicyHookHarness, paths: PolicyHookPaths = {}): { state: PolicyHookState; path: string; detail: string } {
  const path = fileOf(harness, paths);
  let doc: HookFile;
  try { doc = load(path); } catch (e) { return { state: 'unreadable', path, detail: (e as Error).message }; }
  const found = POLICY_HOOK_EVENTS.map(event => {
    const groups = Array.isArray(doc.hooks?.[event]) ? doc.hooks![event]! : [];
    const index = groups.findIndex(g => isOurs(g, event));
    return { event, index, group: index < 0 ? undefined : groups[index] };
  });
  if (found.every(f => f.index < 0)) return { state: 'missing', path, detail: `no policy hook in ${path}` };
  if (found.some(f => f.index < 0) || !existsSync(prefilterScriptPath(dirOf(paths)))) return { state: 'partial', path, detail: `policy hook incomplete in ${path} (${found.filter(f => f.index < 0).map(f => f.event).join(', ') || 'prefilter script missing'})` };
  if (harness === 'codex') {
    let states: Record<string, { enabled?: unknown; trusted_hash?: unknown } | undefined> | undefined;
    try { states = readCodexTomlTable(configOf(paths), ['hooks', 'state']) as typeof states; } catch (e) { return { state: 'unreadable', path: configOf(paths), detail: (e as Error).message }; }
    const stale = found.filter(f => { const s = states?.[trustKey(path, f.event, f.index)]; return !s || s.enabled === false || s.trusted_hash !== trustHashOf(f.event, f.group); });
    if (stale.length) return { state: 'needs_retrust', path, detail: `Codex does not trust gbrain's ${stale.map(f => f.event).join(' and ')} hook; trust it in Codex's /hooks` };
  }
  return { state: 'active', path, detail: `policy hooks active in ${path}` };
}

export interface PolicyHookHealth {
  harness: PolicyHookHarness;
  /** The harness's own settings are on this machine, so it may run tool calls here. */
  present: boolean;
  state: PolicyHookState;
  detail: string;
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
    return { harness, present, state: seen.state, detail: seen.detail, last_seen: mtimeIso(join(dirOf(paths), `seen-${harness}`)), wired_at: mtimeIso(prefilterScriptPath(dirOf(paths))) };
  });
}

/** A policy hook entry whose command runs the prefilter of this gbrain folder's policy directory. */
function runsPrefilterOf(entry: unknown, event: PolicyHookEvent, dir: string): boolean {
  const script = prefilterScriptPath(dir);
  const command = (entry as { command?: unknown } | null)?.command;
  return isPolicyHookEntry(entry, event) && typeof command === 'string' && [script, hookShellPath(script)].some(s => command.includes(` ${shellQuote(s)} `));
}

/** Remove this gbrain folder's hooks and their Codex trust entries. Another folder's hooks and the user's own stay, and so does the prefilter script (harmless without a hook). Never throws. */
export function removePolicyHook(opts: { harness: PolicyHookHarness; paths?: PolicyHookPaths; dryRun?: boolean }): PolicyHookOutcome {
  const paths = opts.paths ?? {};
  const path = fileOf(opts.harness, paths);
  try {
    const dir = dirOf(paths);
    const doc = load(path);
    const hooks = { ...(doc.hooks ?? {}) };
    const dropped: Array<{ event: PolicyHookEvent; hash: string | null }> = [];
    let shifted = 0;
    for (const event of POLICY_HOOK_EVENTS) {
      const groups = Array.isArray(hooks[event]) ? hooks[event]! : [];
      const mine = groups.map(g => Array.isArray(g?.hooks) && g.hooks.some(h => runsPrefilterOf(h, event, dir)));
      const first = mine.indexOf(true);
      if (first < 0) continue;
      const next = groups.flatMap((g, i) => {
        if (!mine[i]) return [g];
        dropped.push({ event, hash: trustHashOf(event, g, g.hooks!.find(h => runsPrefilterOf(h, event, dir)) as Handler) });
        const rest = g.hooks!.filter(h => !runsPrefilterOf(h, event, dir));
        return rest.length ? [{ ...g, hooks: rest }] : [];
      });
      shifted += groups.filter((_, i) => i > first && !mine[i]).length;
      if (next.length) hooks[event] = next; else delete hooks[event];
    }
    if (!dropped.length) return { harness: opts.harness, action: 'skip', path, detail: `no policy hook of this gbrain folder in ${path}`, restart: false };
    if (!opts.dryRun) {
      if (opts.harness === 'codex') {
        const config = configOf(paths);
        for (const d of dropped) for (let i = 0; i < 64; i++) {
          const key = trustKey(path, d.event, i);
          const table = readCodexTomlTable(config, trustPath(key)) as { trusted_hash?: unknown } | undefined;
          if (table && table.trusted_hash === d.hash) removeCodexTomlTable(config, trustPath(key));
        }
      }
      atomicWriteTextFile(path, `${JSON.stringify({ ...doc, hooks }, null, 2)}\n`, { freshMode: 0o600 });
    }
    const retrust = opts.harness === 'codex' && shifted > 0 ? `; ${shifted} of your own hook group(s) moved up one place, so trust them again in Codex's /hooks if they stop running` : '';
    return { harness: opts.harness, action: 'remove', path, detail: `gbrain's policy hooks in ${path}${retrust}`, restart: true };
  } catch (e) {
    return { harness: opts.harness, action: 'skip', path, detail: `policy hooks left as they are (${(e as Error).message})`, restart: false };
  }
}
