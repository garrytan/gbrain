/**
 * openclaw-skill-plugin.ts — `gbrain setup openclaw --skill-loading
 * resolve|shadow|off`: the generated OpenClaw plugin `gbrain-skill-resolver`,
 * a sibling of the brain-first `gbrain-turn-rule` plugin (a resolver bug can
 * never take the rule down with it).
 *
 * What setup writes:
 *  - the Node library, content-addressed at <gbrain home>/lib/<sha256>.mjs
 *    (built from this gbrain's own source, mode 0644);
 *  - one catalog per agent, `openclaw-<agent>`, over every skill root
 *    OpenClaw loads for that agent (extra dirs and plugin skill roots,
 *    bundled, custodian, workshop, managed, personal, the project's
 *    .agents/skills and the workspace's skills/), read from the gateway's
 *    skills.status (each entry's filePath and source) and ordered by
 *    OpenClaw's precedence, so a same-named skill resolves to the copy
 *    OpenClaw loads;
 *  - a data-only state file, <gbrain home>/openclaw-skill-resolver.json
 *    (mode 0600): the gbrain home it belongs to, and per agent its mode,
 *    catalog, skill roots (with their OpenClaw source), each skill's
 *    SKILL.md path, top_k, floor, live fraction, how the agent may read
 *    files by path and rendered pinned block, plus the library's sha256. It
 *    never names a path to code: the library directory and the gbrain bin
 *    are baked into the plugin's index.js;
 *  - the plugin itself under <OpenClaw state dir>/gbrain/gbrain-skill-resolver.
 *
 * Each agent's catalog is checked against what OpenClaw shows that agent's
 * model (the gateway's skills.status for the agent, else
 * `openclaw skills list --json --agent <id>`, `modelVisible`): a
 * skill OpenClaw hides from it (ineligible on this host, left out by the
 * agent's skill filter, model invocation disabled, or cut at load) is added
 * to the agent's exclude_ids, so it is never suggested. With no openclaw on
 * PATH, or a list that names none of the catalog's skills, nothing is
 * filtered and the result says so.
 *
 * OpenClaw's CLI (install --link, enable, the conversation-access grant) runs
 * only when the plugin files changed or OpenClaw's config does not show the
 * plugin installed, enabled and allowed, so a mode flip, a pin change or a
 * bare refresh writes the state file and nothing else: no reload, no drained
 * admission. A failed or partial install is never reported as success: it
 * ends `skill_resolver_plugin_not_installed` with the commands still to run.
 */
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { VERSION } from '../../version.ts';
import { buildSkillIndex, catalogStatus } from '../skills/resolver/build.ts';
import { ResolverError } from '../skills/resolver/errors.ts';
import { logsDir, skillIndexRoot } from '../skills/resolver/paths.ts';
import { readDirSources } from '../skills/resolver/sources.ts';
import { canonicalizePath, direntExists, openclawConfigPath, openclawPath, openclawStateDir, parseJson5ish, resolveOpenclawWorkspace } from './brain-first.ts';
import { OPENCLAW_SKILL_PLUGIN_CODE_VERSION, openclawSkillLoaderJs, openclawSkillWorkerJs } from './openclaw-skill-plugin-code.ts';
import { openclawConfigHasLoadPath, openclawConfigHasPluginRecord, openclawPluginInstallRecordNeedsCanonicalize, openclawPluginLoadPathsCleanupArgv, openclawPluginRegistered, removeOpenclawPluginEntry, runOpenclawCli, runOpenclawInstallAndCanonicalize, runOpenclawUninstallAndPrune } from './openclaw-turn-plugin.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { catalogSkillPaths, pinnedBlockFor, type PinClass } from './skill-pins.ts';
import { readResolverConfig } from './skill-resolver-config.ts';
import { effectiveSendGuard, readSendGuardOptin, recordSendGuardOptin, removeSendGuardOptin, SEND_GUARD_LIST_PIN, SEND_GUARD_PLUGIN_VERSION, sendGuardConfigured, sendGuardEntry, sendGuardFix, sendGuardReinstall, type SendGuardAgentFields, type SendGuardTuning } from './openclaw-send-guard.ts';
import { laneTurnSettings } from '../skills/resolver/config.ts';

export const OPENCLAW_SKILL_PLUGIN_ID = 'gbrain-skill-resolver';
export const OPENCLAW_SKILL_STATE_FILE = 'openclaw-skill-resolver.json';
export const OPENCLAW_TOP_K_DEFAULT = 3;
export const OPENCLAW_FLOOR_DEFAULT = 'description';
export type OpenclawSkillMode = 'live' | 'shadow' | 'off';
/** Session classes that --suggest-in accepts (cron and relay are opt-in fail-closed read-only classes, off by default). */
export type OpenclawSuggestClass = PinClass | 'cron' | 'relay';

export interface OpenclawSkillRoot { dir: string; source: string }
/** How the agent's model may read files by path: anywhere, only inside its workspace (tools.fs.workspaceOnly), or not at all (a sandbox). */
export type OpenclawPathReads = 'any' | 'workspace' | 'none';

export interface OpenclawSkillAgentState extends SendGuardAgentFields {
  mode: OpenclawSkillMode;
  catalog: string;
  /** The skill roots in OpenClaw's precedence, highest first (what the catalog is built from). */
  skill_dirs: string[];
  skill_roots?: OpenclawSkillRoot[];
  /** Host-discovered skill roots from the last OpenClaw report (excludes config-owned workspace, managed, and skills.load.extraDirs). */
  host_skill_roots?: OpenclawSkillRoot[];
  /** Each catalog skill's SKILL.md path, by id: a read of that path counts as a read of the skill. */
  skill_files?: Record<string, string>;
  path_reads?: OpenclawPathReads;
  workspace_dir?: string;
  top_k: number;
  min_match: string;
  /** skills.resolver.top_gate when set (0 turns the gate off); unset leaves the resolver's default. */
  top_gate?: number;
  /** skills.resolver.pinned: skills OpenClaw loads itself, so they are never suggested. */
  exclude_ids: string[];
  live_fraction: number;
  pins_route: 'system' | 'first_turn';
  /** The owner-session pins (the session-start brief when pins_route is first_turn). */
  pinned_block: string;
  pinned_ids: string[];
  /** The owner's session-start brief (pins added with --brief): once per owner session and again after a compaction or reset, whatever pins_route says. */
  brief_block?: string;
  brief_ids?: string[];
  /** One line from the operator (--operator-rule) sent on every owner turn, and one for conversations (--conversation-operator-rule), while the mode is live. */
  operator_rule?: string;
  conversation_operator_rule?: string;
  /** --require-owner-sender: with no memory audience from OpenClaw, the main session is the owner's only for a turn from one of owner_sender_ids (none set: never). */
  require_owner_sender?: boolean;
  /** The pins for conversations (groups, channels, other people's DMs), every turn. */
  conversation_pinned_block?: string;
  conversation_pinned_ids?: string[];
  /** The skills OpenClaw hid from this agent at the last refresh where it answered (hidden, cut and shadowed), kept when a later one gets no answer. */
  host_hidden?: string[];
  /** The catalog's build time (receipt build.built_at) the pins were rendered from; after a rebuild the plugin withholds conversation pins until a refresh renders them again. */
  pins_built_at?: string | null;
  /** The session classes that get suggestions (cron and relay are opt-in read-only non-owner classes; heartbeat, webhook and internal turns never do); absent means owner and conversation. */
  suggest_classes?: OpenclawSuggestClass[];
  owner_sender_ids: string[];
  /** --owner-skill: skill names kept to the owner's sessions whatever copy OpenClaw loads (a host-local copy without `audience: owner` included): never suggested or pinned in a conversation. */
  owner_skill_ids?: string[];
}
/** The longest operator rule line (--operator-rule, --conversation-operator-rule). */
export const OPERATOR_RULE_MAX = 200;

/** Why an operator rule line is not valid as written, or null: one line of visible text with no < or > (so it cannot open or close a block), at most OPERATOR_RULE_MAX characters. The plugin checks the same rule again before sending one. */
export function operatorRuleProblem(line: string): string | null {
  if (!line.trim() || line !== line.trim() || line.length > OPERATOR_RULE_MAX || /[\u0000-\u001f\u007f-\u009f\u2028\u2029<>]/.test(line)) return `must be one line of 1-${OPERATOR_RULE_MAX} characters with no < or >, no line breaks and no leading or trailing spaces`;
  return null;
}

export interface OpenclawSkillState { v: 1; gbrain_version: string; library_sha256: string; gbrain_home?: string; agents: Record<string, OpenclawSkillAgentState> }

export interface OpenclawSkillStep { step: 'library' | 'catalog' | 'state' | 'plugin' | 'install' | 'verify' | 'self-test'; action: 'write' | 'keep' | 'remove' | 'skip' | 'run'; detail: string }
export interface OpenclawSkillError { code: 'skill_resolver_plugin_not_installed' | 'skill_resolver_send_guard_set' | 'skill_resolver_setup_incomplete' | 'skill_resolver_host_not_local' | 'skill_resolver_selftest_failed' | 'skill_source_unreadable' | 'skill_resolver_config_invalid'; message: string; commands?: string[]; argv?: string[]; recovery?: string }
export interface OpenclawSkillResult {
  mode: OpenclawSkillMode;
  steps: OpenclawSkillStep[];
  agents: Array<{ id: string; mode: OpenclawSkillMode; catalog: string; skills: number; pins: number; conversation_pins?: number; brief?: number; unknown_pins: string[]; sources?: Record<string, number>; owner_skills?: string[] }>;
  notes: string[];
  error?: OpenclawSkillError;
}

type Run = (argv: string[]) => { ok: boolean; output: string; stdout?: string };

export interface OpenclawSkillDeps {
  openclawBin?: string | null;
  nodeBin?: string | null;
  run?: Run;
}

export const openclawSkillPluginLexicalDir = (): string => join(openclawStateDir(), 'gbrain', OPENCLAW_SKILL_PLUGIN_ID);
export const openclawSkillPluginDir = (): string => canonicalizePath(openclawSkillPluginLexicalDir());
export const openclawSkillStatePath = (home: string): string => join(home, OPENCLAW_SKILL_STATE_FILE);
export const openclawSkillLibDir = (home: string): string => join(home, 'lib');

function which(name: string): string | null {
  try { return Bun.which(name, { PATH: process.env.PATH ?? '' }); } catch { return null; }
}

const shown = (argv: string[]) => argv.map((a) => (/^[\w./:=@-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
const lastLine = (s: string) => s.trim().split('\n').at(-1) || 'no output';

/** `openclaw-<agent>`, folded to the catalog-name alphabet; an id the fold changes gets a short hash of itself, so two agents never share a catalog. */
export function openclawCatalogName(agentId: string): string {
  const slug = agentId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '');
  if (slug && slug === agentId && slug.length <= 54) return `openclaw-${slug}`;
  return `openclaw-${slug.slice(0, 45) || 'agent'}-${createHash('sha256').update(agentId).digest('hex').slice(0, 8)}`;
}

export interface RosterEntry { id: string; workspace?: string }

/** The agents openclaw.json defines (agents.list[] or agents.entries), each with its workspace when set. */
export function openclawRoster(): RosterEntry[] {
  try {
    const cfg = parseJson5ish(readFileSync(openclawConfigPath(), 'utf8')) as { agents?: { list?: unknown; entries?: unknown } } | undefined;
    const ws = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    if (Array.isArray(cfg?.agents?.list)) {
      return cfg!.agents!.list.flatMap((a): RosterEntry[] => (a && typeof (a as { id?: unknown }).id === 'string' ? [{ id: (a as { id: string }).id, workspace: ws((a as { workspace?: unknown }).workspace) }] : []));
    }
    if (cfg?.agents?.entries && typeof cfg.agents.entries === 'object') {
      return Object.entries(cfg.agents.entries as Record<string, { workspace?: unknown }>).map(([id, a]) => ({ id, workspace: ws(a?.workspace) }));
    }
  } catch { /* no readable config: the default agent only */ }
  return [];
}

type Cfg = Record<string, any>;

function openclawConfig(): Cfg {
  let text: string;
  try { text = readFileSync(openclawConfigPath(), 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}; // silent-read-ok: no openclaw.json means OpenClaw runs on its defaults (no extra dirs, listing on, reads unrestricted)
    throw err;
  }
  const parsed = parseJson5ish(text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Cfg) : {};
}

function agentConfig(cfg: Cfg, agentId: string): Cfg {
  const list = cfg.agents?.list;
  if (Array.isArray(list)) return list.find((a: Cfg) => a && a.id === agentId) ?? {};
  const entry = cfg.agents?.entries?.[agentId];
  return entry && typeof entry === 'object' ? entry : {};
}

const realOr = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFilesystemRoot = (p: string) => dirname(p) === p;
const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const CONFIG_OWNED_SOURCES = new Set(['openclaw-workspace', 'agents-skills-project', 'openclaw-managed', 'openclaw-extra']);

/**
 * OpenClaw's skill sources, highest precedence first. OpenClaw 2026.11.4 lists its roots lowest first
 * (src/skills/loading/workspace-skill-sources.ts: skills.load.extraDirs and plugin skill roots, bundled,
 * custodian, the agent's workshop, managed, personal ~/.agents/skills, the project's .agents/skills, the
 * workspace's skills/) and a later root's skill replaces an earlier one of the same name.
 */
export const OPENCLAW_SOURCE_ORDER = ['openclaw-workspace', 'agents-skills-project', 'agents-skills-personal', 'openclaw-managed', 'openclaw-workshop', 'openclaw-custodian', 'openclaw-bundled', 'openclaw-extra'] as const;

/** One skill as OpenClaw reports it for an agent: its source, its SKILL.md (the gateway and skills info carry it; skills list does not) and whether the agent's model may use it. */
export interface HostSkill { name: string; source: string; filePath?: string; visible: boolean }
export interface HostSkills { via: 'gateway' | 'cli'; workspaceDir?: string; managedSkillsDir?: string; skills: HostSkill[]; listed: Set<string>; visible: Set<string> }

/**
 * How an agent's model sees skills: whether OpenClaw lists any in its prompt (skillsLimits.maxSkillsPromptChars
 * or skills.limits.maxSkillsPromptChars / maxSkillsInPrompt at 0 turns the listing off), and whether it may read
 * a file by path (tools.fs.workspaceOnly keeps reads inside its workspace; a sandbox materializes skills under
 * other paths, so a host path is not readable).
 */
/** The root the agent's read tool may open: '' for none, undefined for any (the plugin's readRootOf mirrors this). */
const readRootFor = (reads: OpenclawPathReads | undefined, workspace: string | null | undefined): string | undefined =>
  reads === 'none' ? '' : reads === 'workspace' ? workspace || '' : undefined;

export interface OpenclawAgentPolicy { listing: 'on' | 'off'; path_reads: OpenclawPathReads; path_reads_why: string | null; workspace: string | null }

export function openclawAgentPolicy(agentId: string, roster: RosterEntry[] = openclawRoster(), hostWorkspace?: string): OpenclawAgentPolicy {
  const cfg = openclawConfig();
  const agent = agentConfig(cfg, agentId);
  const limits = cfg.skills?.limits ?? {};
  const chars = typeof agent.skillsLimits?.maxSkillsPromptChars === 'number' ? agent.skillsLimits.maxSkillsPromptChars : limits.maxSkillsPromptChars;
  const listing = chars === 0 || limits.maxSkillsInPrompt === 0 ? 'off' : 'on';
  const sandbox = agent.sandbox?.mode ?? cfg.agents?.defaults?.sandbox?.mode;
  const workspaceOnly = (agent.tools?.fs?.workspaceOnly ?? cfg.tools?.fs?.workspaceOnly) === true;
  const ws = hostWorkspace ?? openclawAgentWorkspace(agentId, roster, cfg);
  const [path_reads, path_reads_why]: [OpenclawPathReads, string | null] = typeof sandbox === 'string' && sandbox !== 'off' ? ['none', `sandbox.mode ${sandbox}`]
    : workspaceOnly ? ['workspace', 'tools.fs.workspaceOnly'] : ['any', null];
  return { listing, path_reads, path_reads_why, workspace: ws ? realOr(ws) : null };
}

/**
 * The agent's workspace as OpenClaw resolves it (src/agents/agent-scope-config.ts resolveAgentWorkspaceDir): its own
 * workspace, else the default agent's, else agents.defaults.workspace/<id>, else <state dir>/workspace-<id>.
 */
export function openclawAgentWorkspace(agentId: string, roster: RosterEntry[], cfg?: Cfg): string | undefined {
  const entry = roster.find((r) => r.id === agentId);
  if (entry?.workspace) return openclawPath(entry.workspace);
  if (roster.length <= 1 || agentId === 'main') {
    const w = resolveOpenclawWorkspace();
    if (!('error' in w)) return openclawPath(w.path);
  }
  let fallback: unknown;
  try { fallback = (cfg ?? openclawConfig()).agents?.defaults?.workspace; } catch { fallback = undefined; } // silent-read-ok: unreadable openclaw.json falls back to per-agent default workspace
  if (typeof fallback === 'string' && fallback.trim()) return join(openclawPath(fallback.trim()), agentId.toLowerCase());
  return join(openclawStateDir(), `workspace-${agentId.toLowerCase()}`);
}

/** skills.load.extraDirs from openclaw.json, resolved via openclawPath (~ expanded), deduplicated in config order (last listed wins). */
export function openclawExtraDirs(): string[] {
  let dirs: unknown;
  try { dirs = openclawConfig().skills?.load?.extraDirs; } catch { return []; } // silent-read-ok: unreadable openclaw.json defines no skills.load.extraDirs
  if (!Array.isArray(dirs)) return [];
  const out: string[] = [];
  const indexByKey = new Map<string, number>();
  for (const raw of dirs) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
    if (trimmed.startsWith('~') && trimmed !== '~' && !trimmed.startsWith('~/') && !trimmed.startsWith('~\\')) continue;
    const resolved = openclawPath(trimmed);
    const key = canonicalizePath(resolved);
    if (isFilesystemRoot(resolved) || isFilesystemRoot(key)) continue;
    const prior = indexByKey.get(key);
    if (prior !== undefined) out[prior] = '';
    indexByKey.set(key, out.length);
    out.push(resolved);
  }
  return out.filter(Boolean);
}

/**
 * The skill roots one agent's catalog is built from, highest precedence first, so the catalog's
 * first-wins rule picks the copy of a same-named skill that OpenClaw loads. Known roots come from the
 * host's report (workspace, managed) and openclaw.json (extraDirs, last listed wins); every other
 * root (bundled, custodian, workshop, personal, a plugin's skill root) is the folder holding a skill
 * the host reports. With the CLI fallback (no filePath in skills list), one `openclaw skills info` per
 * such source finds its root. With no host report, the workspace, project, managed and extra roots.
 */
export function openclawSkillRoots(agentId: string, host: HostSkills | null, deps: { run?: Run; bin?: string | null; roster?: RosterEntry[]; prior?: readonly OpenclawSkillRoot[]; priorHost?: readonly OpenclawSkillRoot[] } = {}): { roots: OpenclawSkillRoot[]; hostRoots: OpenclawSkillRoot[]; notes: string[] } {
  const roster = deps.roster ?? openclawRoster();
  const notes: string[] = [];
  const localWs = openclawAgentWorkspace(agentId, roster);
  const localManaged = join(openclawStateDir(), 'skills');
  const ws = host?.workspaceDir ?? localWs;
  const extras = openclawExtraDirs();
  const hostReported: OpenclawSkillRoot[] = [
    ...(host?.workspaceDir && (!localWs || realOr(host.workspaceDir) !== realOr(localWs)) ? [{ dir: join(host.workspaceDir, 'skills'), source: 'openclaw-workspace' }, { dir: join(host.workspaceDir, '.agents', 'skills'), source: 'agents-skills-project' }] : []),
    ...(host?.managedSkillsDir && realOr(host.managedSkillsDir) !== realOr(localManaged) ? [{ dir: host.managedSkillsDir, source: 'openclaw-managed' }] : []),
  ];
  const known: OpenclawSkillRoot[] = [
    ...(ws ? [{ dir: join(ws, 'skills'), source: 'openclaw-workspace' }, { dir: join(ws, '.agents', 'skills'), source: 'agents-skills-project' }] : []),
    { dir: host?.managedSkillsDir ?? localManaged, source: 'openclaw-managed' },
    ...extras.map((dir) => ({ dir, source: 'openclaw-extra' })).reverse(),
  ];
  const found: OpenclawSkillRoot[] = [];
  const placed = (file: string) => [...known, ...found].some((r) => within(realOr(file), realOr(r.dir)));
  const add = (file: string, source: string) => { if (!placed(file)) found.push({ dir: dirname(dirname(file)), source }); };
  for (const s of host?.skills ?? []) if (s.filePath) add(s.filePath, s.source);
  if (!host) {
    const priorCandidates = deps.priorHost ?? (deps.prior?.filter((r) => !CONFIG_OWNED_SOURCES.has(r.source)) ?? []);
    const kept = priorCandidates.filter((r) => { const real = realOr(r.dir); return !isFilesystemRoot(real) && !known.some((k) => realOr(k.dir) === real) && isDir(real); });
    found.push(...kept.map((r) => ({ dir: r.dir, source: r.source })));
    if (kept.length) notes.push(`OpenClaw did not answer, so the ${kept.length} skill root(s) it reported last time (${[...new Set(kept.map((r) => r.source))].join(', ')}) were kept`);
  }
  if (host && deps.run && deps.bin) {
    let calls = 0;
    const lookedUp = new Set<string>();
    for (const s of host.skills) {
      if (s.filePath || lookedUp.has(s.source)) continue;
      if ([...known, ...found].some((r) => isDir(join(r.dir, s.name)))) continue;
      if (calls >= OPENCLAW_INFO_CALLS_MAX) { notes.push(`\`openclaw skills info\` was called ${OPENCLAW_INFO_CALLS_MAX} times without placing every skill's folder, so some ${s.source} skills may be missing from the catalog; start the gateway and run setup again, so its skills.status names every path`); break; }
      calls++;
      const info = skillInfo(deps.run, deps.bin, agentId, s.name);
      if (info?.filePath) add(info.filePath, info.source ?? s.source);
      if (s.source !== 'openclaw-extra') lookedUp.add(s.source);
    }
  }
  const rank = (src: string) => { const i = (OPENCLAW_SOURCE_ORDER as readonly string[]).indexOf(src); return i < 0 ? OPENCLAW_SOURCE_ORDER.length : i; };
  const extraFound = found.filter((r) => r.source === 'openclaw-extra');
  const ordered = [...known.filter((r) => r.source !== 'openclaw-extra'), ...found.filter((r) => r.source !== 'openclaw-extra'), ...extraFound, ...known.filter((r) => r.source === 'openclaw-extra')]
    .map((r, i) => ({ r, i })).sort((a, b) => rank(a.r.source) - rank(b.r.source) || a.i - b.i).map(({ r }) => r);
  const seen = new Set<string>();
  const roots = ordered.flatMap((r) => { const real = realOr(r.dir); if (!isDir(real) || isFilesystemRoot(real) || seen.has(real)) return []; seen.add(real); return [{ dir: real, source: r.source }]; });
  const hostSeen = new Set<string>();
  const hostRoots = [...hostReported, ...found].flatMap((r) => { const real = realOr(r.dir); if (!isDir(real) || isFilesystemRoot(real) || hostSeen.has(real)) return []; hostSeen.add(real); return [{ dir: real, source: r.source }]; });
  return { roots, hostRoots, notes };
}

const OPENCLAW_INFO_CALLS_MAX = 12;
/** How long setup waits for one read-only OpenClaw call (skills.status, skills list, skills info); installs keep runOpenclawCli's own limit. */
const OPENCLAW_PROBE_TIMEOUT_MS = 20_000;

/** One skill's entry from `openclaw skills info <name> --json --agent <id>` (it carries filePath), or null. */
function skillInfo(run: Run, bin: string, agentId: string, name: string): { filePath?: string; source?: string } | null {
  const r = run([bin, 'skills', 'info', name, '--json', '--agent', agentId]);
  if (!r.ok) return null;
  try {
    const stdout = r.stdout ?? r.output;
    const j = JSON.parse(stdout.slice(stdout.indexOf('{'))) as { filePath?: unknown; source?: unknown };
    return { ...(typeof j.filePath === 'string' ? { filePath: j.filePath } : {}), ...(typeof j.source === 'string' ? { source: j.source } : {}) };
  } catch { return null; }
}

/** The OpenClaw source of a SKILL.md path: the first (highest-precedence) root that holds it. */
export function sourceOfPath(path: string, roots: readonly OpenclawSkillRoot[]): string | null {
  return roots.find((r) => within(path, realOr(r.dir)))?.source ?? null;
}

function ownerHiddenIds(names: readonly string[], ids: Iterable<string>): string[] {
  return [...new Set([...names, ...[...ids].filter((id) => names.some((n) => id.endsWith(':' + n)))])];
}

function catalogBuiltAt(home: string, catalog: string): string | null {
  // silent-read-ok: no readable receipt records no build, and the loader withholds conversation pins once a receipt with a build appears
  try { const at = JSON.parse(readFileSync(join(skillIndexRoot(home), catalog, 'receipt.json'), 'utf8'))?.build?.built_at; return typeof at === 'string' ? at : null; } catch { return null; }
}

export function readOpenclawSkillState(home: string): OpenclawSkillState | null {
  try {
    const s = JSON.parse(readFileSync(openclawSkillStatePath(home), 'utf8')) as OpenclawSkillState;
    return s && s.v === 1 && s.agents && typeof s.agents === 'object' ? s : null;
  } catch { return null; }
}

function pluginFiles(home: string, gbrainBin: string, gbrainHomeEnv: string | null): Record<string, string> {
  return {
    'package.json': `${JSON.stringify({ name: OPENCLAW_SKILL_PLUGIN_ID, version: '1.0.0', private: true, type: 'module', openclaw: { extensions: ['./index.js'] } }, null, 2)}\n`,
    'openclaw.plugin.json': `${JSON.stringify({ id: OPENCLAW_SKILL_PLUGIN_ID, name: 'GBrain skill resolver', description: 'Suggests the installed skills that fit each user message, plus the operator\'s pinned skills (managed by gbrain setup openclaw).', configSchema: { type: 'object', properties: { excludedAgentIds: { type: 'array', items: { type: 'string' }, description: 'OpenClaw agent IDs completely opted out of GBrain skill resolution and hook execution (a workspace .gbrain-context-disabled sentinel triggers the same opt-out).' } }, additionalProperties: false } }, null, 2)}\n`,
    'index.js': openclawSkillLoaderJs({ home, libDir: openclawSkillLibDir(home), statePath: openclawSkillStatePath(home), logDir: logsDir(home), gbrainBin, gbrainHomeEnv }),
    'worker.js': openclawSkillWorkerJs(),
  };
}

const installArgv = (bin: string, dir: string): string[][] => [
  [bin, 'plugins', 'install', '--link', dir, '--force', '--accept-capabilities'],
  [bin, 'plugins', 'enable', OPENCLAW_SKILL_PLUGIN_ID],
  [bin, 'config', 'set', `plugins.entries.${OPENCLAW_SKILL_PLUGIN_ID}.hooks.allowConversationAccess`, 'true'],
];

/** Whether OpenClaw's config already loads, enables and allows the plugin (so no CLI call is needed). */
export function openclawSkillPluginRegistered(dir = openclawSkillPluginDir()): boolean {
  return openclawPluginRegistered(OPENCLAW_SKILL_PLUGIN_ID, dir);
}

/** Build the library from this gbrain's source and keep it at <lib>/<sha256>.mjs, writable by its owner only; the prune keeps every library a consumer's state (OpenClaw, Pi) still names. */
export async function ensureResolverLibrary(home: string): Promise<{ sha256: string; wrote: boolean; path: string }> {
  const { buildResolverLibrary, LIBRARY_FILE } = await import('../../commands/skill-resolver-library.ts');
  const dir = openclawSkillLibDir(home);
  const built = await buildResolverLibrary(join(dir, LIBRARY_FILE));
  const target = join(dir, `${built.sha256}.mjs`);
  const wrote = !existsSync(target);
  if (wrote) copyFileSync(built.path, target);
  chmodSync(target, 0o644);
  const { readPiSkillState } = await import('./pi-skill-extension.ts');
  const keep = new Set([built.sha256, readOpenclawSkillState(home)?.library_sha256, readPiSkillState(home)?.library_sha256].map((s) => `${s}.mjs`));
  for (const f of readdirSync(dir)) {
    if (/^[0-9a-f]{64}\.mjs$/.test(f) && !keep.has(f)) rmSync(join(dir, f), { force: true });
  }
  return { sha256: built.sha256, wrote, path: target };
}

function sampleMessage(dirs: string[]): string {
  try { return readDirSources(dirs).skills.find((s) => s.description)?.description ?? 'help'; } catch { return 'help'; }
}

/** Run one turn through the generated plugin under Node (the runtime the gateway uses), with this shell's NODE_OPTIONS. */
function selfTest(node: string, dir: string, agentId: string, message: string, run: Run): { ok: boolean; detail: string } {
  const script = `import(${JSON.stringify(pathToFileURL(join(dir, 'index.js')).href)}).then((m) => m.default.selfTest(${JSON.stringify(agentId)}, ${JSON.stringify(message)})).then((r) => { console.log(JSON.stringify(r)); process.exit(0); }, (e) => { console.log(JSON.stringify({ ok: false, code: String(e && e.code || e) })); process.exit(0); });`;
  const r = run([node, '--input-type', 'module', '-e', script]);
  let doc: { ok?: boolean; code?: string; ms?: number; suggested?: string[] } = {};
  try { doc = JSON.parse(lastLine(r.output)); } catch { /* reported below */ }
  if (r.ok && doc.ok) return { ok: true, detail: `one turn through the plugin under ${node}: ${doc.suggested?.length ?? 0} suggestion(s) in ${doc.ms ?? '?'} ms` };
  return { ok: false, detail: `the plugin's self-test under ${node} failed (${doc.code ?? lastLine(r.output)})` };
}

function parseSkillReport(r: { ok: boolean; output: string; stdout?: string }, via: HostSkills['via']): HostSkills | null {
  if (!r.ok) return null;
  try {
    const stdout = r.stdout ?? r.output;
    const j = JSON.parse(stdout.slice(stdout.indexOf('{'))) as Record<string, unknown>;
    const list = Array.isArray(j?.skills) ? j.skills as Array<Record<string, unknown>> : null;
    if (!list) return null;
    const named = list.filter((e) => e && typeof e.name === 'string');
    const shows = (e: Record<string, unknown>) => (typeof e.modelVisible === 'boolean' ? e.modelVisible
      : e.eligible === true && e.disabled !== true && e.blockedByAgentFilter !== true && e.blockedByAllowlist !== true);
    const skills = named.map((e): HostSkill => ({ name: e.name as string, source: typeof e.source === 'string' ? e.source : 'unknown', ...(typeof e.filePath === 'string' && e.filePath ? { filePath: e.filePath } : {}), visible: shows(e) }));
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    return { via, ...(str(j.workspaceDir) ? { workspaceDir: str(j.workspaceDir) } : {}), ...(str(j.managedSkillsDir) ? { managedSkillsDir: str(j.managedSkillsDir) } : {}), skills,
      listed: new Set(skills.map((s) => s.name)), visible: new Set(skills.filter((s) => s.visible).map((s) => s.name)) };
  } catch { return null; }
}

/**
 * What OpenClaw loads for one agent and which of those skills its model can use (modelVisible; else eligible and
 * not hidden): the gateway's skills.status, whose entries carry each skill's filePath and source, else
 * `openclaw skills list --json --agent <id>` (no filePath on OpenClaw 2026.11.4); null when both fail.
 */
export function hostSkills(run: Run, bin: string, agentId: string): HostSkills | null {
  return parseSkillReport(run([bin, 'gateway', 'call', 'skills.status', '--params', JSON.stringify({ agentId }), '--json']), 'gateway')
    ?? parseSkillReport(run([bin, 'skills', 'list', '--json', '--agent', agentId]), 'cli');
}

/**
 * Doctor's re-check of what setup filtered: the agent's catalog skills that setup still offers (not in excluded) but
 * OpenClaw now hides from the agent's model (hidden) or no longer lists at all (cut, its load limits). Read-only; null
 * with no openclaw on PATH, a failed list, or a list naming none of the catalog.
 */
export function openclawHostDrift(agentId: string, catalogIds: string[], excluded: string[], deps: OpenclawSkillDeps = {}): { hidden: string[]; cut: string[] } | null {
  const bin = deps.openclawBin !== undefined ? deps.openclawBin : which('openclaw');
  if (!bin) return null;
  const host = hostSkills(deps.run ?? ((argv) => runOpenclawCli(argv, 20_000)), bin, agentId);
  if (!host || !catalogIds.some((n) => host.listed.has(n))) return null;
  const offered = catalogIds.filter((n) => !excluded.includes(n) && !host.visible.has(n));
  const cut = offered.filter((n) => !host.listed.has(n));
  return { hidden: offered.filter((n) => !cut.includes(n)), cut };
}

const someNames = (ids: string[]) => `${ids.slice(0, 10).join(', ')}${ids.length > 10 ? ` and ${ids.length - 10} more` : ''}`;

/** Rollout knobs from setup flags; an empty operator rule clears it. */
export interface OpenclawSkillTuning extends SendGuardTuning { live_fraction?: number; pins_route?: 'system' | 'first_turn'; owner_sender_ids?: string[]; suggest_classes?: OpenclawSuggestClass[]; operator_rule?: string; conversation_operator_rule?: string; require_owner_sender?: boolean; owner_skills_add?: string[]; owner_skills_remove?: string[] }

/**
 * Whether OpenClaw may put another person's direct message on this agent's shared main session: session.dmScope is
 * main (OpenClaw's default, so every DM lands there) globally or on a route binding for the agent. Such a turn carries
 * the main session key, so without a memory audience from OpenClaw only owner_sender_ids tell the owner apart.
 */
export function openclawDmScopeMain(agentId: string): boolean {
  let cfg: Cfg;
  try { cfg = openclawConfig(); } catch { return true; } // silent-read-ok: an unreadable openclaw.json leaves OpenClaw's default, dmScope main, so the warning stays on
  if ((cfg.session?.dmScope ?? 'main') === 'main') return true;
  return Array.isArray(cfg.bindings) && cfg.bindings.some((b: Cfg) => b && b.agentId === agentId && b.session?.dmScope === 'main');
}

/** A live agent whose main session counts as the owner's for anyone who messages it directly: dmScope main, no owner_sender_ids and no require_owner_sender. OpenClaw's memory audience, when it sends one, still decides per turn. */
export function openclawOwnerUnverified(agentId: string, a: Pick<OpenclawSkillAgentState, 'mode' | 'owner_sender_ids' | 'require_owner_sender'>): boolean {
  return a.mode === 'live' && !(a.owner_sender_ids ?? []).length && a.require_owner_sender !== true && openclawDmScopeMain(agentId);
}

/** The plugin code version installed in OpenClaw (its index.js), or null when none is readable. An older one ignores state fields added since. */
export function openclawLoaderVersion(): number | null {
  try { const m = /const PLUGIN_VERSION = "(\d+)";/.exec(readFileSync(join(openclawSkillPluginDir(), 'index.js'), 'utf8')); return m ? Number(m[1]) : null; } catch { // silent-read-ok: null is not "healthy" here: doctor reports an unreadable loader as skill_resolver_plugin_outdated
    return null;
  }
}

export const OPENCLAW_LOG_WINDOW_MS = 24 * 3600 * 1000;
export const OPENCLAW_LOG_READ_CAP = 4 * 1024 * 1024;

/** The last OPENCLAW_LOG_READ_CAP bytes of a daily turn log, read from the end, so a log that grew past the cap is never loaded whole. */
export function readOpenclawLogTail(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, OPENCLAW_LOG_READ_CAP);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

/**
 * GST-4004: the final read, merge and write of the state file run one at a time across setup runs (the gateway's own
 * refresh included), so a save that lands between another run's read and its rename is never lost. GST-4068: the lock
 * is an OS lock on `<state>.lock` owned by the holding process, so the OS frees it when that process exits and a live
 * holder is never broken, however long it holds it; a lock held past 10 seconds refuses the run. Exported for tests.
 */
export function withOpenclawStateLock<T>(path: string, fn: () => T): T | null {
  const lock = acquireNativeLockSync(`${path}.lock`, { timeoutMs: 10_000 });
  if (!lock) return null;
  try { return fn(); } finally { lock.release(); }
}

/** The plugin code version the gateway ran on the newest turn it logged in the last 24 hours (0: code from before turns recorded it), null with none logged. */
export function openclawRunningVersion(home: string, now = Date.now(), sinceMs = 0): number | null {
  const dir = logsDir(home);
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => /^openclaw-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-2); } catch { return null; } // silent-read-ok: no log folder means no logged turn, so the running code is unknown (null), never assumed current
  let running: number | null = null;
  for (const f of files) {
    let text = '';
    try {
      text = readOpenclawLogTail(join(dir, f));
    } catch { continue; } // silent-read-ok: a log file removed mid-read holds no turn to count
    for (const line of text.split('\n')) {
      let j: { at?: unknown; agent?: unknown; plugin?: unknown; outcome?: unknown };
      try { j = JSON.parse(line); } catch { continue; } // silent-read-ok: a torn or blank log line is not a turn
      if (typeof j.outcome !== 'string' || typeof j.at !== 'string' || now - Date.parse(j.at) > OPENCLAW_LOG_WINDOW_MS || Date.parse(j.at) < sinceMs) continue;
      if (typeof j.agent === 'string') running = Number(j.plugin) || 0;
    }
  }
  return running;
}

/** Whether --require-owner-sender is in force (GST-4004): the installed plugin code and the code the gateway last ran both enforce it. Doctor and setup read it the same way. */
export const openclawGuardRuns = (loader: number | null, running: number | null): boolean =>
  loader !== null && loader >= OPENCLAW_SKILL_PLUGIN_CODE_VERSION && running !== null && running >= OPENCLAW_SKILL_PLUGIN_CODE_VERSION;

/** The settings a person gives an agent; everything else in its state is rebuilt from the host on each run. */
const OPENCLAW_SETTINGS = ['mode', 'live_fraction', 'pins_route', 'suggest_classes', 'owner_sender_ids', 'operator_rule', 'conversation_operator_rule', 'require_owner_sender', 'owner_skill_ids', 'send_guard', 'send_guard_allow'] as const;

type OpenclawPinFields = 'pinned_block' | 'pinned_ids' | 'conversation_pinned_block' | 'conversation_pinned_ids' | 'brief_block' | 'brief_ids' | 'pins_built_at' | 'owner_skill_ids';

/** What a run built for one agent: its entry without the pins, and the render of its pins from config.json for a list of owner-only skills, which also adds the agent's line and pin notes to the run's result. */
interface OpenclawBuiltAgent {
  entry: Omit<OpenclawSkillAgentState, OpenclawPinFields>;
  render: (ownerSkills: string[]) => Pick<OpenclawSkillAgentState, OpenclawPinFields>;
}

/**
 * GST-4004: the state to write, merged with the newest one on disk. A run reads the state, probes the host and builds
 * catalogs, then writes, and a setup that finished meanwhile (the gateway's own refresh runs this same path) must not be
 * undone. Agents this run did not build keep the newest entry; a built agent keeps each setting someone changed since
 * this run read it, unless this run sets it itself. GST-4068: this runs under the state lock, so a built agent's
 * owner-only skills are this run's --owner-skill and --no-owner-skill applied to the newest list, and its pins are
 * rendered here from the current config.json, so a pin added or removed while this run probed the host is kept.
 */
function mergeLatestSettings(built: Map<string, OpenclawBuiltAgent>, prior: OpenclawSkillState | null, latest: OpenclawSkillState | null, explicit: Set<string>, tune: OpenclawSkillTuning): Record<string, OpenclawSkillAgentState> {
  const merged: Record<string, OpenclawSkillAgentState> = { ...(latest?.agents ?? {}) };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const [id, { entry, render }] of built) {
    const mine: Record<string, unknown> = { ...entry };
    const then = prior?.agents[id];
    const now = latest?.agents[id];
    if (now) for (const k of OPENCLAW_SETTINGS) if (k !== 'owner_skill_ids' && !explicit.has(k) && !same(now[k], then?.[k])) { if (now[k] === undefined) delete mine[k]; else mine[k] = now[k]; }
    if (mine.send_guard === 'off' && !explicit.has('send_guard_allow')) mine.send_guard_allow = [];
    const ownerSkills = [...new Set([...((now ?? then)?.owner_skill_ids ?? []), ...(tune.owner_skills_add ?? [])])].filter((n) => !(tune.owner_skills_remove ?? []).includes(n)).sort();
    const guarded = mine.send_guard !== undefined || mine.send_guard_allow !== undefined ? { send_guard_list: { ...SEND_GUARD_LIST_PIN } } : {};
    merged[id] = { ...mine, ...render(ownerSkills), ...guarded } as unknown as OpenclawSkillAgentState;
  }
  return merged;
}

/** The skill_resolver_owner_unverified note setup prints for an agent; `pending` when --require-owner-sender is saved but the gateway does not run the code that enforces it yet. */
const ownerUnverifiedNote = (id: string, pending: boolean): string => `agent ${id}: OpenClaw puts every direct message on this agent's main session (session.dmScope main) and no --owner-sender is set, so unless OpenClaw sends a memory audience, anyone who messages the agent directly gets the owner's pins, brief, operator rule and owner-only suggestions. `
  + (pending ? `--require-owner-sender is saved, but no turn in the last 24 hours shows the gateway running the plugin code that enforces it (version ${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so it is not in force yet: restart the gateway; doctor's warning clears after the first turn on the new code. Or set the owner: ${ownerSenderFix(id)} (skill_resolver_owner_unverified)`
    : `Fix: ${ownerSenderFix(id)} (your id on the channel: the bare id, for example 123456789 on Telegram, or commands.ownerAllowFrom's telegram:123456789 form), or add --require-owner-sender to treat the main session as another person's DM until one is set (skill_resolver_owner_unverified)`);

/** The setup command that sets an owner sender for an agent (the fix doctor and setup print). */
export const ownerSenderFix = (agentId: string): string => `gbrain setup openclaw --skills-index-only --agent ${agentId} --owner-sender <your sender id>`;

export interface OpenclawSkillSyncOptions {
  mode: 'live' | 'shadow' | null;
  agents: string[] | 'all' | null;
  home: string;
  gbrainBin: string;
  gbrainHomeEnv: string | null;
  dryRun: boolean;
  /** Library, catalogs and state only: never the plugin files or OpenClaw's CLI (setup --skills-index-only, the plugin's own skew refresh). */
  refreshOnly?: boolean;
  /** Rollout knobs from setup flags; unset ones keep the agent's prior value. */
  tuning?: OpenclawSkillTuning;
  deps?: OpenclawSkillDeps;
}

/** The lane's own turn settings for openclaw (per_harness, then the global keys), else the OpenClaw defaults. Throws skill_resolver_config_invalid on a bad value, as every lane does. */
function openclawLaneConfig(home: string): { top_k: number; min_match: string; top_gate?: number; exclude_ids: string[] } {
  const read = readResolverConfig(home);
  const section = read.state === 'ok' ? (read.doc.skills as { resolver?: Record<string, unknown> } | undefined)?.resolver ?? {} : {};
  const s = laneTurnSettings(section, 'openclaw');
  return { top_k: s.top_k ?? OPENCLAW_TOP_K_DEFAULT, min_match: s.min_match_strength ?? OPENCLAW_FLOOR_DEFAULT, ...(s.top_gate !== undefined ? { top_gate: s.top_gate } : {}), exclude_ids: s.exclude ?? [] };
}

/** Turn the plugin on (live or shadow) for some agents, or refresh what is on. Never throws for an expected failure. */
export async function syncOpenclawSkillPlugin(opts: OpenclawSkillSyncOptions): Promise<OpenclawSkillResult> {
  const { home, dryRun } = opts;
  const deps = opts.deps ?? {};
  const run = deps.run ?? runOpenclawCli;
  const probe: Run = deps.run ?? ((argv) => runOpenclawCli(argv, OPENCLAW_PROBE_TIMEOUT_MS));
  const out: OpenclawSkillResult = { mode: opts.mode ?? 'live', steps: [], agents: [], notes: [] };
  const fail = (e: OpenclawSkillError) => ({ ...out, error: e });
  const bin = deps.openclawBin !== undefined ? deps.openclawBin : which('openclaw');
  if (!bin && !existsSync(openclawStateDir())) {
    return fail({ code: 'skill_resolver_host_not_local', message: `No openclaw on PATH and no OpenClaw state directory at ${openclawStateDir()}, so this is not the OpenClaw host. The plugin runs inside the gateway and needs this gbrain home, library and bin on the same machine.` });
  }
  if (!opts.gbrainBin.startsWith('/')) return fail({ code: 'skill_resolver_setup_incomplete', message: 'No absolute gbrain binary was found for the plugin (the gateway inherits no PATH); pass --gbrain-bin. Nothing was written.' });

  const prior = readOpenclawSkillState(home);
  const roster = openclawRoster();
  const on = prior ? Object.keys(prior.agents).filter((id) => prior.agents[id]!.mode !== 'off') : [];
  const ids = opts.agents === 'all' ? (roster.length ? roster.map((r) => r.id) : ['main'])
    : opts.agents ?? (on.length || !opts.mode ? on : prior && Object.keys(prior.agents).length ? Object.keys(prior.agents) : ['main']);
  if (ids.length === 0) return { ...out, notes: ['No agent has the skill resolver on; nothing to refresh.'] };

  let lane: ReturnType<typeof openclawLaneConfig>;
  try { lane = openclawLaneConfig(home); } catch (e) {
    if (e instanceof ResolverError && e.code === 'skill_resolver_config_invalid') return fail({ code: 'skill_resolver_config_invalid', message: `${e.message} Nothing was written.` });
    throw e;
  }
  try { openclawConfig(); } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? 'unreadable';
    return fail({ code: 'skill_resolver_setup_incomplete', message: `${openclawConfigPath()} could not be read (${code}). Nothing was written.` });
  }
  const tune = opts.tuning ?? {};
  const explicit = new Set<string>([...Object.keys(tune).map((k) => (k.startsWith('owner_skills_') ? 'owner_skill_ids' : k)), ...(opts.mode ? ['mode'] : [])]);
  const guardRuns = openclawGuardRuns(opts.refreshOnly ? openclawLoaderVersion() : OPENCLAW_SKILL_PLUGIN_CODE_VERSION, openclawRunningVersion(home));
  const built = new Map<string, OpenclawBuiltAgent>();
  const skipped: Array<{ id: string; why: string }> = [];
  for (const id of ids) {
    const before = prior?.agents[id];
    const host = bin ? hostSkills(probe, bin, id) : null;
    const { roots, hostRoots, notes: rootNotes } = openclawSkillRoots(id, host, { run: probe, bin, roster, prior: before?.skill_roots, priorHost: before?.host_skill_roots });
    for (const n of rootNotes) out.notes.push(`agent ${id}: ${n}`);
    const dirs = roots.map((r) => r.dir);
    const catalog = openclawCatalogName(id);
    if (dirs.length === 0) { out.notes.push(`agent ${id}: no skill directory exists (looked for <workspace>/skills, <workspace>/.agents/skills, ${join(openclawStateDir(), 'skills')}, skills.load.extraDirs and every root OpenClaw reports), so it was skipped`); skipped.push({ id, why: 'no skill directory exists' }); continue; }
    let skills = 0;
    const status = existsSync(join(skillIndexRoot(home), catalog, 'receipt.json')) ? await catalogStatus(catalog, { home }) : null;
    const fresh = !!status?.fresh && JSON.stringify(status.receipt?.source.dirs ?? null) === JSON.stringify(dirs) && (status.receipt?.skill_count ?? 0) > 0;
    if (fresh) skills = status!.receipt!.skill_count;
    else if (dryRun) skills = readDirSources(dirs).skills.length;
    else {
      try { skills = (await buildSkillIndex({ catalog, dirs, harness: 'openclaw' }, { home })).catalog.skill_count; } catch (e) {
        const code = e instanceof ResolverError ? e.code : (e as Error).message;
        out.notes.push(`agent ${id}: the catalog build failed (${code}), so it was skipped`);
        skipped.push({ id, why: `the catalog build failed (${code})` });
        continue;
      }
    }
    if (skills < 1) { out.notes.push(`agent ${id}: no model-invocable skill in ${dirs.join(', ')}, so it was skipped`); skipped.push({ id, why: 'no model-invocable skill' }); continue; }
    out.steps.push({ step: 'catalog', action: fresh ? 'keep' : 'write', detail: `${catalog}: ${skills} skills from ${dirs.join(', ')}` });
    const files = dryRun && !fresh ? new Map(readDirSources(dirs).skills.map((s) => [s.id, s.path ?? ''])) : (catalogSkillPaths(home, catalog) ?? new Map<string, string>());
    const catalogIds = [...files.keys()];
    let hidden: string[] = [];
    const kept = !host && before ? (before.host_hidden ?? (before.exclude_ids ?? []).filter((x) => !lane.exclude_ids.includes(x))).filter((n) => files.has(n)) : [];
    if (kept.length) out.notes.push(`agent ${id}: OpenClaw did not answer, so the ${kept.length} skill(s) it hid from this agent last time stay hidden: ${someNames(kept)}`);
    else if (bin && !host) out.notes.push(`agent ${id}: \`openclaw gateway call skills.status\` and \`openclaw skills list --json --agent ${id}\` failed, so skills OpenClaw hides from this agent were not filtered out of ${catalog}`);
    else if (host && !catalogIds.some((n) => host.listed.has(n))) out.notes.push(`agent ${id}: OpenClaw lists none of ${catalog}'s skills for this agent, so the catalog was not filtered (check that the agent's workspace is ${dirs[0]})`);
    else if (host) hidden = catalogIds.filter((n) => !host.visible.has(n));
    const shadowed = host ? host.skills.filter((s) => s.filePath && files.get(s.name) && realOr(s.filePath) !== realOr(files.get(s.name)!) && !hidden.includes(s.name)).map((s) => s.name) : [];
    if (shadowed.length) out.notes.push(`agent ${id}: for ${shadowed.length} skill(s) OpenClaw loads a different copy than ${catalog} holds, so they are never suggested: ${someNames(shadowed)}`);
    const missing = host ? host.skills.filter((s) => s.visible && !files.has(s.name)).map((s) => s.name) : [];
    if (missing.length) out.notes.push(`agent ${id}: ${missing.length} skill(s) OpenClaw loads for this agent are not in ${catalog} (their folder is in no root setup found): ${someNames(missing)}`);
    const cut = host ? hidden.filter((n) => !host.listed.has(n)) : [];
    const shut = hidden.filter((n) => !cut.includes(n));
    if (shut.length) out.notes.push(`agent ${id}: ${shut.length} skill(s) OpenClaw hides from this agent's model (ineligible on this host, outside its skill filter, or model invocation off) are never suggested: ${someNames(shut)}`);
    if (cut.length) out.notes.push(`agent ${id}: OpenClaw does not list ${cut.length} of ${catalog}'s skills (dropped at load by skills.limits.maxCandidatesPerRoot or skills.limits.maxSkillsLoadedPerSource, or not in its skill roots), so they are never suggested: ${someNames(cut)} (skill_resolver_host_load_cut)`);
    hidden.push(...shadowed, ...kept);
    const policy = openclawAgentPolicy(id, roster, host?.workspaceDir);
    const none = { block: '', ids: [] as string[], unknown: [] as string[], withheld: [] as string[] };
    const root = readRootFor(policy.path_reads, policy.workspace);
    const rule = (key: 'operator_rule' | 'conversation_operator_rule') => {
      const v = tune[key] ?? before?.[key];
      return typeof v === 'string' && v && !operatorRuleProblem(v) ? { [key]: v } : {};
    };
    const requireOwner = tune.require_owner_sender ?? before?.require_owner_sender ?? false;
    const sources: Record<string, number> = {};
    for (const [sid, p] of files) if (!hidden.includes(sid)) { const s = sourceOfPath(p, roots) ?? 'unknown'; sources[s] = (sources[s] ?? 0) + 1; }
    const entry: OpenclawBuiltAgent['entry'] = {
      mode: opts.mode ?? before?.mode ?? 'live', catalog, skill_dirs: dirs, skill_roots: roots, ...(hostRoots.length ? { host_skill_roots: hostRoots } : {}), skill_files: Object.fromEntries([...files].filter(([, p]) => p)),
      path_reads: policy.path_reads, ...(policy.workspace ? { workspace_dir: policy.workspace } : {}),
      top_k: lane.top_k, min_match: lane.min_match, ...(lane.top_gate !== undefined ? { top_gate: lane.top_gate } : {}), exclude_ids: [...new Set([...lane.exclude_ids, ...hidden])],
      live_fraction: tune.live_fraction ?? before?.live_fraction ?? 1, pins_route: tune.pins_route ?? before?.pins_route ?? 'system',
      host_hidden: [...new Set(hidden)],
      ...((tune.suggest_classes ?? before?.suggest_classes) ? { suggest_classes: tune.suggest_classes ?? before!.suggest_classes } : {}),
      owner_sender_ids: tune.owner_sender_ids ?? before?.owner_sender_ids ?? [],
      ...rule('operator_rule'), ...rule('conversation_operator_rule'), ...(requireOwner ? { require_owner_sender: true } : {}), ...sendGuardEntry(tune, before),
    };
    const render = (ownerSkills: string[]) => {
      const pins = dryRun ? none : pinnedBlockFor(home, catalog, 'openclaw', root, { cls: 'owner', hidden });
      const talk = dryRun ? none : pinnedBlockFor(home, catalog, 'openclaw', root, { cls: 'conversation', hidden: [...hidden, ...ownerHiddenIds(ownerSkills, files.keys())] });
      const brief = dryRun ? none : pinnedBlockFor(home, catalog, 'openclaw', root, { cls: 'owner', hidden, brief: true });
      const absent = ownerSkills.filter((n) => !ownerHiddenIds([n], files.keys()).some((x) => files.has(x)));
      if (absent.length) out.notes.push(`agent ${id}: owner-only skill name(s) not in ${catalog}, kept so they stay owner-only once installed: ${someNames(absent)}`);
      const unknown = [...new Set([...pins.unknown, ...talk.unknown, ...brief.unknown])];
      const withheld = [...new Set([...pins.withheld, ...talk.withheld, ...brief.withheld])];
      out.agents.push({ id, mode: entry.mode, catalog, skills: skills - new Set(hidden).size, pins: pins.ids.length, conversation_pins: talk.ids.length, brief: brief.ids.length, unknown_pins: unknown, sources, ...(ownerSkills.length ? { owner_skills: ownerSkills } : {}) });
      if (unknown.length) out.notes.push(`agent ${id}: pinned skill(s) not in ${catalog}, left out of the block: ${unknown.join(', ')} (skill_resolver_pin_unknown)`);
      if (withheld.length) out.notes.push(`agent ${id}: pinned skill(s) OpenClaw hides from this agent, loads from another folder, or marks audience: owner (kept out of conversations), left out of the block: ${withheld.join(', ')} (skill_resolver_pin_withheld)`);
      return { pinned_block: pins.block, pinned_ids: pins.ids, conversation_pinned_block: talk.block, conversation_pinned_ids: talk.ids, pins_built_at: catalogBuiltAt(home, catalog),
        brief_block: brief.block, brief_ids: brief.ids, ...(ownerSkills.length ? { owner_skill_ids: ownerSkills } : {}) };
    };
    built.set(id, { entry, render });
  }
  if (built.size === 0) return fail({ code: 'skill_resolver_setup_incomplete', message: `The skill resolver was not turned on for any agent: ${out.notes.join('; ')}. Nothing was written.` });

  const ownerNotes = (from: Record<string, OpenclawSkillAgentState>) => {
    for (const id of built.keys()) if (from[id] && openclawOwnerUnverified(id, guardRuns ? from[id]! : { ...from[id]!, require_owner_sender: false })) out.notes.push(ownerUnverifiedNote(id, !!from[id]!.require_owner_sender && !guardRuns));
    const loader = opts.refreshOnly ? openclawLoaderVersion() : OPENCLAW_SKILL_PLUGIN_CODE_VERSION;
    for (const id of built.keys()) {
      const a = from[id];
      if (!a || !sendGuardConfigured(a)) continue;
      if (a.send_guard === 'owner-direct' && !(a.owner_sender_ids ?? []).length) out.notes.push(`agent ${id}: --send-guard owner-direct lets only a verified owner sender's turns through, and no --owner-sender is set, so every listed call asks until one is: ${ownerSenderFix(id)}`);
      if (loader === null || loader < SEND_GUARD_PLUGIN_VERSION) out.notes.push(`agent ${id}: --send-guard ${a.send_guard} is saved, but the installed plugin code (${loader === null ? 'none readable' : `version ${loader}`}) predates the send guard (version ${SEND_GUARD_PLUGIN_VERSION}), so nothing asks yet: run ${sendGuardReinstall(id, a.mode)} (keep the --workspace and --name flags you installed with), then restart the OpenClaw gateway (skill_resolver_send_guard_outdated)`);
    }
  };
  const guardAsked = tune.send_guard === 'ask' || tune.send_guard === 'owner-direct';
  const wasOn = (id: string) => (prior?.agents[id]?.mode ?? 'off') !== 'off';
  const unapplied = explicit.size ? skipped.filter((s) => wasOn(s.id) || guardAsked) : [];
  const unappliedIds = unapplied.map((s) => s.id).join(', ');
  const partial: OpenclawSkillError | null = unapplied.length ? { code: 'skill_resolver_setup_incomplete',
    message: `${unapplied.map((s) => `agent ${s.id}: ${s.why}`).join('; ')}, so the settings this run gives${guardAsked ? ', the send guard included,' : ''} were not applied to ${unappliedIds}${unapplied.every((s) => wasOn(s.id)) ? `, which stay${unapplied.length === 1 ? 's' : ''} on with ${unapplied.length === 1 ? 'its' : 'their'} earlier settings` : ''}.`,
    recovery: `partial: the state was written for ${[...built.keys()].join(', ')}; fix what is named above for ${unappliedIds}, then run setup again with the same flags` } : null;
  const done = (r: OpenclawSkillResult): OpenclawSkillResult => (partial ? { ...r, error: partial } : r);
  const dir = openclawSkillPluginDir();
  const files = pluginFiles(home, opts.gbrainBin, opts.gbrainHomeEnv);
  const filesDiffer = () => Object.entries(files).some(([name, text]) => { try { return readFileSync(join(dir, name), 'utf8') !== text; } catch { return true; } });
  const canonicalizeNote = (needsPathCleanup: boolean, needsRelink: boolean): string => {
    const why = needsPathCleanup && needsRelink
      ? `plugins.load.paths and plugins.installs.${OPENCLAW_SKILL_PLUGIN_ID} reference ${OPENCLAW_SKILL_PLUGIN_ID} through a symlink alias`
      : needsPathCleanup
        ? `plugins.load.paths references ${OPENCLAW_SKILL_PLUGIN_ID} through a symlink alias`
        : `plugins.installs.${OPENCLAW_SKILL_PLUGIN_ID} records a symlink alias as its source path`;
    return `${why}; re-run gbrain setup openclaw on the OpenClaw host`;
  };
  if (dryRun) {
    const changed = filesDiffer();
    const registered = openclawSkillPluginRegistered(dir);
    const needsPathCleanup = openclawPluginLoadPathsCleanupArgv(bin ?? 'openclaw', dir) !== null;
    const needsRelink = openclawPluginInstallRecordNeedsCanonicalize(OPENCLAW_SKILL_PLUGIN_ID, dir);
    const cleanupOnly = !changed && registered;
    const needsWork = !cleanupOnly || needsPathCleanup || needsRelink;
    const installCommands = installArgv(bin ?? 'openclaw', dir);
    out.steps.push({ step: 'library', action: 'write', detail: `the Node library at ${openclawSkillLibDir(home)}/<sha256>.mjs` });
    out.steps.push({ step: 'state', action: 'write', detail: openclawSkillStatePath(home) });
    if (!opts.refreshOnly) {
      out.steps.push({ step: 'plugin', action: changed ? 'write' : 'keep', detail: `${OPENCLAW_SKILL_PLUGIN_ID} at ${dir}` });
      if (!needsWork) {
        out.steps.push({ step: 'install', action: 'skip', detail: 'already installed, enabled and allowed in OpenClaw' });
      } else if (cleanupOnly && !bin) {
        out.steps.push({ step: 'install', action: 'skip', detail: 'already installed, enabled and allowed in OpenClaw; no openclaw on PATH to canonicalize registration' });
        out.notes.push(canonicalizeNote(needsPathCleanup, needsRelink));
      } else {
        const suffix = needsPathCleanup ? '; then deduplicate plugins.load.paths' : '';
        out.steps.push({ step: 'install', action: 'run', detail: `${installCommands.map(shown).join('; ')}${suffix}` });
      }
    }
    ownerNotes(mergeLatestSettings(built, prior, prior, explicit, tune));
    return done(out);
  }

  let lib: { sha256: string; wrote: boolean; path: string };
  try { lib = await ensureResolverLibrary(home); } catch (e) {
    return fail({ code: e instanceof ResolverError && e.code === 'skill_source_unreadable' ? 'skill_source_unreadable' : 'skill_resolver_setup_incomplete',
      message: `The skill resolver library could not be built (${(e as Error).message}). The catalogs were built; the state file and the plugin were not written.` });
  }
  out.steps.push({ step: 'library', action: lib.wrote ? 'write' : 'keep', detail: lib.path });
  mkdirSync(home, { recursive: true });
  const saved = withOpenclawStateLock(openclawSkillStatePath(home), () => {
    const latest = readOpenclawSkillState(home);
    if (prior && !latest && !opts.mode) return 'removed' as const;
    const merged = mergeLatestSettings(built, prior, latest, explicit, tune);
    if (tune.send_guard_allow?.length && [...built.keys()].some((id) => !sendGuardConfigured(merged[id]))) return 'allow_without_guard' as const;
    const stateText = `${JSON.stringify({ v: 1, gbrain_version: VERSION, library_sha256: lib.sha256, gbrain_home: home, agents: merged } satisfies OpenclawSkillState, null, 2)}\n`;
    const changedNow = (() => { try { return readFileSync(openclawSkillStatePath(home), 'utf8') !== stateText; } catch { return true; } })();
    recordSendGuardOptin(home, merged);
    if (changedNow) { atomicWriteTextFile(openclawSkillStatePath(home), stateText, { freshMode: 0o600 }); chmodSync(openclawSkillStatePath(home), 0o600); }
    return { written: merged, stateChanged: changedNow };
  });
  if (saved === null) return fail({ code: 'skill_resolver_setup_incomplete', message: `Another gbrain setup openclaw run held ${openclawSkillStatePath(home)}.lock for more than 10 seconds, so this run wrote no state.`, recovery: 'partial: the library and catalogs were written; run setup again once the other run finishes' });
  if (saved === 'allow_without_guard') return fail({ code: 'skill_resolver_config_invalid', message: '--send-guard-allow requires an active --send-guard mode (ask or owner-direct); the guard is off on one or more target agents, so nothing was written.' });
  if (saved === 'removed') { out.notes.push(`${openclawSkillStatePath(home)} was removed while this run worked (gbrain setup openclaw --remove), so it was not written again`); return out; }
  const { written, stateChanged } = saved;
  ownerNotes(written);
  out.steps.push({ step: 'state', action: stateChanged ? 'write' : 'keep', detail: `${openclawSkillStatePath(home)} (${Object.entries(written).map(([id, a]) => `${id} ${a.mode}`).join(', ')})` });
  if (opts.refreshOnly) {
    const loader = openclawLoaderVersion();
    if (loader !== null && loader < OPENCLAW_SKILL_PLUGIN_CODE_VERSION) out.notes.push(`the installed plugin code (version ${loader}) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so it ignores the operator rule, the --brief pins, --require-owner-sender and --owner-skill, does not withdraw the owner's context on another person's turn, and does not log owner_sender on its turn lines; rerun gbrain setup openclaw with the flags you installed with (--workspace, --name, --agent) to update it, then restart the gateway (skill_resolver_plugin_outdated)`);
    return done(out);
  }

  const changed = filesDiffer();
  const registered = openclawSkillPluginRegistered(dir);
  try {
    if (changed) {
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files)) atomicWriteTextFile(join(dir, name), text, { freshMode: 0o644 });
    }
  } catch (e) {
    return fail({ code: 'skill_resolver_plugin_not_installed', message: `The plugin could not be written to ${dir} (${(e as Error).message}).`, recovery: 'partial: the library, catalogs and state were written; the plugin files were not, and no OpenClaw command ran.' });
  }
  out.steps.push({ step: 'plugin', action: changed ? 'write' : 'keep', detail: `${OPENCLAW_SKILL_PLUGIN_ID} at ${dir}` });
  const needsPathCleanup = openclawPluginLoadPathsCleanupArgv(bin ?? 'openclaw', dir) !== null;
  const needsRelink = openclawPluginInstallRecordNeedsCanonicalize(OPENCLAW_SKILL_PLUGIN_ID, dir);
  const cleanupOnly = !changed && registered;
  const needsWork = !cleanupOnly || needsPathCleanup || needsRelink;
  const commands = installArgv(bin ?? 'openclaw', dir);
  if (!needsWork) out.steps.push({ step: 'install', action: 'skip', detail: 'already installed, enabled and allowed in OpenClaw; mode and pins are read from the state file, so nothing reloads' });
  else if (!bin && cleanupOnly) {
    out.steps.push({ step: 'install', action: 'skip', detail: 'already installed, enabled and allowed in OpenClaw; no openclaw on PATH to canonicalize registration' });
    out.notes.push(canonicalizeNote(needsPathCleanup, needsRelink));
  } else {
    if (!bin) {
      if (needsPathCleanup) out.notes.push(canonicalizeNote(needsPathCleanup, needsRelink));
      return fail({ code: 'skill_resolver_plugin_not_installed', message: `The plugin was written to ${dir}, but there is no openclaw on PATH, so OpenClaw has not installed it.`, commands: commands.map(shown), argv: commands[0], recovery: `partial: files written, 0 of ${commands.length} commands ran; run them on the OpenClaw host, restart the gateway, then gbrain doctor --only skill_resolver` });
    }
    const applied = runOpenclawInstallAndCanonicalize(bin, dir, commands, run);
    if (!applied.ok) {
      if (applied.stage === 'install' && applied.argv && applied.failedIndex !== undefined) {
        return fail({ code: 'skill_resolver_plugin_not_installed', message: `\`${shown(applied.argv)}\` failed (${lastLine(applied.output)}).`, commands: commands.slice(applied.failedIndex).map(shown), argv: applied.argv, recovery: `partial: files written, ${applied.failedIndex} of ${commands.length} commands ran; run the rest, restart the gateway, then gbrain doctor --only skill_resolver` });
      }
      return fail({ code: 'skill_resolver_plugin_not_installed', message: `canonicalizing plugins.load.paths failed (${lastLine(applied.output)}).`, commands: ['gbrain setup openclaw'], argv: ['gbrain', 'setup', 'openclaw'], recovery: 'partial: plugin installed, but canonicalizing plugins.load.paths failed; re-run gbrain setup openclaw on the OpenClaw host, then gbrain doctor --only skill_resolver' });
    }
    out.steps.push({ step: 'install', action: 'run', detail: cleanupOnly ? 'canonicalized OpenClaw plugin registration with the openclaw CLI; restart the gateway once if it is running' : 'installed, enabled and allowed with the openclaw CLI; restart the gateway once to load new plugin code' });
    const inspect = run([bin, 'plugins', 'inspect', OPENCLAW_SKILL_PLUGIN_ID, '--runtime', '--json']);
    const loaded = inspect.ok && inspect.output.includes('before_prompt_build') && /"status"\s*:\s*"loaded"|"imported"\s*:\s*true/.test(inspect.output) && !/"status"\s*:\s*"(?:error|disabled)"/.test(inspect.output);
    if (!loaded) return fail({ code: 'skill_resolver_plugin_not_installed', message: `\`openclaw plugins inspect ${OPENCLAW_SKILL_PLUGIN_ID} --runtime --json\` does not show the plugin loaded with before_prompt_build (${lastLine(inspect.output)}).`, commands: [shown([bin, 'plugins', 'inspect', OPENCLAW_SKILL_PLUGIN_ID, '--runtime', '--json'])], argv: [bin, 'plugins', 'inspect', OPENCLAW_SKILL_PLUGIN_ID, '--runtime', '--json'], recovery: `partial: files written, ${commands.length} of ${commands.length} commands ran, but OpenClaw does not load the plugin; check the inspect output, then gbrain doctor --only skill_resolver` });
    out.steps.push({ step: 'verify', action: 'run', detail: 'openclaw loads it with before_prompt_build' });
  }
  const node = deps.nodeBin !== undefined ? deps.nodeBin : which('node');
  if (!node) out.notes.push('no node on PATH, so the plugin self-test did not run; the gateway runs it under its own Node');
  else {
    const first = out.agents[0]!;
    const t = selfTest(node, dir, first.id, sampleMessage(written[first.id]!.skill_dirs), run);
    if (!t.ok) return fail({ code: 'skill_resolver_selftest_failed', message: `${t.detail}. The plugin is installed but would not resolve a turn.` });
    out.steps.push({ step: 'self-test', action: 'run', detail: t.detail });
  }
  return done(out);
}

/**
 * Re-render every OpenClaw agent's pinned block from config.json into the
 * state file (gbrain skills pin add|remove). The plugin re-reads the state on
 * its next turn, so nothing reloads and no OpenClaw command runs. Returns the
 * agents whose block changed, or null when another setup run held the state lock past 10 seconds (nothing written).
 * GST-4004: it reads and writes the state under the state lock, so a setup that saves an owner guard meanwhile is kept.
 */
export function refreshOpenclawPins(home: string): string[] | null {
  if (!existsSync(openclawSkillStatePath(home))) return [];
  return withOpenclawStateLock(openclawSkillStatePath(home), () => renderOpenclawPins(home));
}

function renderOpenclawPins(home: string): string[] {
  const prior = readOpenclawSkillState(home);
  if (!prior) return [];
  const changed: string[] = [];
  const agents = { ...prior.agents };
  let lane: string[] = [];
  try { lane = openclawLaneConfig(home).exclude_ids; } catch { /* a bad config: setup reports it; every exclude counts as hidden here */ }
  for (const [id, a] of Object.entries(agents)) {
    const hidden = a.host_hidden ?? (a.exclude_ids ?? []).filter((x) => !lane.includes(x));
    const root = readRootFor(a.path_reads, a.workspace_dir);
    const builtAt = catalogBuiltAt(home, a.catalog);
    const pins = pinnedBlockFor(home, a.catalog, 'openclaw', root, { cls: 'owner', hidden });
    const talk = pinnedBlockFor(home, a.catalog, 'openclaw', root, { cls: 'conversation', hidden: [...hidden, ...ownerHiddenIds(a.owner_skill_ids ?? [], Object.keys(a.skill_files ?? {}))] });
    const brief = pinnedBlockFor(home, a.catalog, 'openclaw', root, { cls: 'owner', hidden, brief: true });
    if (pins.block === a.pinned_block && JSON.stringify(pins.ids) === JSON.stringify(a.pinned_ids)
      && talk.block === (a.conversation_pinned_block ?? '') && JSON.stringify(talk.ids) === JSON.stringify(a.conversation_pinned_ids ?? [])
      && brief.block === (a.brief_block ?? '') && JSON.stringify(brief.ids) === JSON.stringify(a.brief_ids ?? []) && builtAt === (a.pins_built_at ?? null)) continue;
    agents[id] = { ...a, pinned_block: pins.block, pinned_ids: pins.ids, conversation_pinned_block: talk.block, conversation_pinned_ids: talk.ids, brief_block: brief.block, brief_ids: brief.ids, pins_built_at: builtAt };
    changed.push(id);
  }
  if (changed.length) atomicWriteTextFile(openclawSkillStatePath(home), `${JSON.stringify({ ...prior, agents }, null, 2)}\n`, { freshMode: 0o600 });
  return changed;
}

/**
 * Turn the plugin off for some agents (their pins stay in config.json), or
 * for every agent: then uninstall it, delete its directory and the state
 * file. The directory stays until the uninstall succeeds (OpenClaw refuses a
 * config whose load path is missing). Null when nothing of it exists.
 * GST-4068: it decides whether any agent is left on from the state it reads
 * under the state lock and holds the lock through the uninstall and the
 * unlink, so a setup that turns another agent on meanwhile either lands
 * first and keeps the plugin, or waits and installs it again.
 */
export function removeOpenclawSkillPlugin(opts: { home: string; agents: string[] | null; dryRun: boolean; remove?: boolean; dropGuard?: boolean; deps?: OpenclawSkillDeps }): OpenclawSkillResult | null {
  const lexicalDir = openclawSkillPluginLexicalDir();
  const dir = canonicalizePath(lexicalDir);
  const prior = readOpenclawSkillState(opts.home);
  const hasRegistration = openclawConfigHasPluginRecord(OPENCLAW_SKILL_PLUGIN_ID) || openclawConfigHasLoadPath(dir);
  if (!prior && !direntExists(lexicalDir) && !hasRegistration) return null;
  const statePath = openclawSkillStatePath(opts.home);
  if (opts.dryRun) return turnOpenclawSkillOff(opts, prior, lexicalDir);
  return withOpenclawStateLock(statePath, () => turnOpenclawSkillOff(opts, readOpenclawSkillState(opts.home), lexicalDir))
    ?? { mode: 'off', steps: [], agents: [], notes: [], error: { code: 'skill_resolver_setup_incomplete', message: `Another gbrain setup openclaw run held ${statePath}.lock for more than 10 seconds, so the state was not changed.`, recovery: 'partial: nothing was written; run the same command again once the other run finishes' } };
}

function sendGuardOffRefusal(opts: { home: string; agents: string[] | null; remove?: boolean; dropGuard?: boolean }, state: OpenclawSkillState | null): OpenclawSkillError | null {
  if (opts.remove || (opts.dropGuard && !opts.agents)) return null;
  const agents = { ...(state?.agents ?? {}) };
  for (const id of opts.agents ?? Object.keys(agents)) {
    if (agents[id]) agents[id] = { ...agents[id]!, mode: 'off', ...(opts.dropGuard ? { send_guard: 'off' as const } : {}) };
  }
  if (Object.values(agents).some((a) => a.mode !== 'off')) return null;
  const optin = readSendGuardOptin(opts.home);
  const dropped = new Set(opts.dropGuard ? opts.agents ?? [] : []);
  const guarded = optin === 'unreadable' ? ['every agent (the opt-in record is unreadable)']
    : [...new Set([...Object.keys(agents), ...(optin ?? [])])].filter((id) => !dropped.has(id) && effectiveSendGuard(agents[id]?.send_guard, !!optin?.has(id)).mode !== 'off');
  if (!guarded.length) return null;
  const named = optin === 'unreadable' ? [] : [...new Set([...(opts.agents ?? []), ...(opts.agents ? guarded : [])])];
  const dropCmd = `gbrain setup openclaw --skill-loading off${named.map((id) => ` --agent ${id}`).join('')} --send-guard off`;
  return { code: 'skill_resolver_send_guard_set', message: `Turning the resolver off here leaves no agent with it on, which would uninstall the plugin and with it the send guard set for ${guarded.join(', ')}${opts.dropGuard ? ' (this command drops only the guards of the agents it names)' : ''}, so nothing was written.`, commands: [dropCmd], recovery: `nothing changed: drop every one of those guards with the plugin (${dropCmd}), or use --remove to take everything out` };
}

function turnOpenclawSkillOff(opts: { home: string; agents: string[] | null; dryRun: boolean; remove?: boolean; dropGuard?: boolean; deps?: OpenclawSkillDeps }, state: OpenclawSkillState | null, lexicalDir: string): OpenclawSkillResult {
  const dir = canonicalizePath(lexicalDir);
  const out: OpenclawSkillResult = { mode: 'off', steps: [], agents: [], notes: [] };
  const agents = { ...(state?.agents ?? {}) };
  for (const id of opts.agents ?? Object.keys(agents)) {
    if (agents[id]) { agents[id] = { ...agents[id]!, mode: 'off', ...(opts.dropGuard ? { send_guard: 'off' as const, send_guard_allow: [] } : {}) }; out.agents.push({ id, mode: 'off', catalog: agents[id]!.catalog, skills: 0, pins: 0, unknown_pins: [] }); }
  }
  const writeOff = () => atomicWriteTextFile(openclawSkillStatePath(opts.home), `${JSON.stringify({ ...state!, agents }, null, 2)}\n`, { freshMode: 0o600 });
  const anyOn = Object.values(agents).some((a) => a.mode !== 'off');
  const refusal = sendGuardOffRefusal(opts, state);
  if (refusal) return { mode: 'off', steps: [], agents: [], notes: [], error: refusal };
  if (state && anyOn) {
    if (!opts.dryRun) writeOff();
    out.steps.push({ step: 'state', action: 'write', detail: `${openclawSkillStatePath(opts.home)} (${(opts.agents ?? []).join(', ')} off; the plugin stays for the others)` });
    return out;
  }
  const hasEntry = direntExists(lexicalDir);
  const hasRegistration = openclawConfigHasPluginRecord(OPENCLAW_SKILL_PLUGIN_ID) || openclawConfigHasLoadPath(dir);
  if (hasEntry || hasRegistration) {
    const deps = opts.deps ?? {};
    const bin = deps.openclawBin !== undefined ? deps.openclawBin : which('openclaw');
    const run = deps.run ?? runOpenclawCli;
    const uninstall = [bin ?? 'openclaw', 'plugins', 'uninstall', OPENCLAW_SKILL_PLUGIN_ID, '--force'];
    if (opts.dryRun) out.steps.push({ step: 'install', action: 'remove', detail: hasEntry ? `${shown(uninstall)}, then ${lexicalDir}` : shown(uninstall) });
    else if (!bin) {
      if (state) writeOff();
      return { ...out, error: { code: 'skill_resolver_plugin_not_installed', message: `Every agent is off (the plugin injects nothing now), but \`${shown(uninstall)}\` did not run (no openclaw on PATH), so ${lexicalDir} stays in place.`, commands: [shown(uninstall)], argv: uninstall, recovery: `partial: state set to off; run the command on the OpenClaw host, then delete ${lexicalDir}` } };
    } else {
      const uninstalled = runOpenclawUninstallAndPrune(bin, OPENCLAW_SKILL_PLUGIN_ID, dir, run);
      if (!uninstalled.ok) {
        if (state) writeOff();
        if (uninstalled.stage === 'uninstall') {
          return { ...out, error: { code: 'skill_resolver_plugin_not_installed', message: `Every agent is off (the plugin injects nothing now), but \`${shown(uninstall)}\` did not run (${lastLine(uninstalled.output)}), so ${lexicalDir} stays in place.`, commands: [shown(uninstall)], argv: uninstall, recovery: `partial: state set to off; run the command on the OpenClaw host, then delete ${lexicalDir}` } };
        }
        return { ...out, error: { code: 'skill_resolver_plugin_not_installed', message: `Every agent is off, but ${openclawConfigPath()} still references ${dir} in plugins.load.paths (${lastLine(uninstalled.output)}), so ${lexicalDir} stays in place.`, commands: ['gbrain setup openclaw --skill-loading off'], argv: ['gbrain', 'setup', 'openclaw', '--skill-loading', 'off'], recovery: 'partial: state set to off; re-run gbrain setup openclaw --skill-loading off on the OpenClaw host' } };
      }
      if (hasEntry) {
        try {
          removeOpenclawPluginEntry(lexicalDir);
        } catch { /* uninstalled; a leftover directory is no longer loaded */ }
        out.steps.push({ step: 'install', action: 'remove', detail: `${OPENCLAW_SKILL_PLUGIN_ID} uninstalled and ${lexicalDir} removed` });
      } else {
        out.steps.push({ step: 'install', action: 'remove', detail: `${OPENCLAW_SKILL_PLUGIN_ID} uninstalled` });
      }
    }
  }
  if (!opts.dryRun) removeSendGuardOptin(opts.home);
  if (state) {
    if (!opts.dryRun) { try { unlinkSync(openclawSkillStatePath(opts.home)); } catch { /* gone */ } }
    out.steps.push({ step: 'state', action: 'remove', detail: `${openclawSkillStatePath(opts.home)} (pins stay in config.json)` });
  }
  return out;
}

/** One human line per step, matching setup's step lines. */
export function describeOpenclawSkill(r: OpenclawSkillResult, dryRun: boolean): string[] {
  const lines = r.steps.map((s) => `  ${(dryRun && (s.action === 'write' || s.action === 'remove' || s.action === 'run') ? `would ${s.action}` : s.action).padEnd(8)} ${'resolver'.padEnd(7)} ${s.step}: ${s.detail}`);
  for (const a of r.agents) lines.push(`skill resolver (openclaw agent ${a.id}): ${a.mode}; ${a.skills} skills in ${a.catalog}${a.sources && Object.keys(a.sources).length ? ` (${Object.entries(a.sources).map(([s, n]) => `${s} ${n}`).join(', ')})` : ''}; ${a.pins} pinned${a.brief ? `, ${a.brief} in the session brief` : ''}${a.owner_skills?.length ? `; owner-only by name: ${someNames(a.owner_skills)}` : ''}`);
  for (const n of r.notes) lines.push(`  note     ${'resolver'.padEnd(7)} ${n}`);
  return lines;
}
