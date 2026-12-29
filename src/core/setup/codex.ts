/**
 * Codex wiring for `gbrain setup codex`: the stdio MCP table
 * `[mcp_servers.<name>]` in `$CODEX_HOME/config.toml`, setup's hook groups in
 * `$CODEX_HOME/hooks.json` (SessionStart + UserPromptSubmit read context;
 * SessionEnd capture only when accepted) and, for each group, the
 * `[hooks.state."<hooks.json>:<event>:<index>:0"]` trust table Codex requires
 * before it runs a user hook (without it the hook is listed and silently
 * skipped).
 *
 * Ownership is a hash: every owned entry (the MCP table, each hooks.json
 * group, each trust table) is fingerprinted with `ownedEntryFingerprint`
 * (sha256 over canonical JSON of the exact parsed entry) and recorded per
 * entry in the connection receipt `.gbrain-connection-codex-<name>.json`
 * beside config.toml (the name `gbrain connect --install` uses; a receipt
 * carrying `client_id` is a hosted one and is never adopted). Setup replaces
 * or removes an entry only when its current fingerprint is one the receipt
 * recorded (compare-and-swap); an edited entry is preserved and reported.
 * Receipt schema: `setup_receipt_version: 2` = the claude-code receipt's
 * fields plus `hooks_path`, `gbrain_home_env` and the per-event `trust` map.
 *
 * Write order, each step idempotent and resumable from the receipt:
 *   1. receipt `prepared`: the consent record (three decisions) and the
 *      pending MCP and hook fingerprints, before anything else is written;
 *   2. the MCP table, then the receipt records its fingerprint;
 *   3. the hooks.json groups (inert until trusted), then the receipt records
 *      their fingerprints and the pending trust fingerprints;
 *   4. the config.toml trust tables (activation, last), stale owned trust
 *      tables removed first; then the receipt records them;
 *   5. receipt `installed`.
 * `--remove` runs the reverse: trust, hooks, MCP, receipt. A crash anywhere
 * leaves pending fingerprints the next run treats as owned, so a resume never
 * duplicates an entry, and an untrusted hook never runs.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { ownedEntryFingerprint } from '../bootstrap/adopted-connections.ts';
import { acquireBootstrapLock } from '../bootstrap/lock.ts';
import { codexConfigPath } from '../bootstrap/host-specs.ts';
import { appendCodexTomlTable, codexToolPolicy, inspectCodexTomlTable, prependCodexTomlTopLevelInt, readCodexTomlTable, removeCodexFeatureOff, removeCodexTomlTable, removeCodexTomlTopLevelInt, replaceCodexTomlTable, setCodexFeatureOff, type CodexTomlValue, type SubtableSyncSpec } from '../bootstrap/codex-toml.ts';
import {
  CODEX_SETUP_EVENTS,
  CODEX_SETUP_LANE_TOKEN,
  codexHookCensus,
  codexSetupHookGroup,
  codexSetupTrustEntry,
  writeCodexSetupHooks,
  type CodexHookGroup,
  type CodexSetupEvent,
} from '../bootstrap/codex-hooks.ts';
import { stdioServeArgv } from '../mcp-registration.ts';
import { withStdioMember } from '../stdio-member-flag.ts';
import type { McpSurface } from '../../mcp/surface.ts';
import { isPlainServeEntryOf, SetupAbortInjected, type SetupConsent, type SetupStep } from './claude-code.ts';
import { detectHarnessBinary } from '../../commands/setup-harness-binary.ts';
import { isNewerVersion } from '../semver.ts';
import { ensureHookLauncher, hookLauncherPath, launcherStdioCommand } from './hook-launcher.ts';

export const CODEX_SETUP_RECEIPT_VERSION = 2;

/**
 * Codex (0.147+) gives MCP servers not marked `required` one shared 1 s window to start when it builds a turn's tool
 * list, then leaves out every server still starting, for the whole of a one-shot `codex exec`. `gbrain serve` takes
 * about 0.8 s to answer `initialize` and `tools/list` on a fast machine, so a slower one loses gbrain's tools for that
 * session. `0` makes Codex wait for each server up to its own `startup_timeout_sec` (Codex 0.151+; 0.147 to 0.150
 * ignore the key, except that `codex exec --strict-config` refuses it). It is a top-level key: setup writes it only
 * when absent, never changes a value the user set, and `--remove` deletes only its own `0`.
 */
export const CODEX_STARTUP_GRACE_KEY = 'mcp_optional_startup_grace_ms';

/**
 * Codex 0.180 starts a stdio MCP server only at the session's first call to one of its tools. The hooks ask the running
 * `gbrain serve`, so until then they get no answer and the session no context. `false` in `[features]` makes Codex
 * start every stdio server with the session, as before 0.180. Setup writes it only when absent, never changes a value the
 * user set, and `--remove` deletes only its own `false`. A Codex before 0.169 does not know the key: it warns about it at
 * every start, and with `--strict-config` it does not start. Such a Codex never needed it, so setup does not write it
 * there and takes its own line out again.
 */
export const CODEX_LAZY_START_KEY = 'mcp_lazy_stdio_startup';
const CODEX_LAZY_START_SINCE = '0.169.0';

/** False only when the installed Codex says it is older than the key. No Codex found, or no readable version, counts as current. */
function codexKnowsLazyStart(): boolean {
  const { path } = detectHarnessBinary('codex');
  if (!path) return true;
  const r = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  const version = r.status === 0 ? /^codex\S*\s+(\d+\.\d+\.\d+)/m.exec(r.stdout ?? '')?.[1] : undefined;
  return !version || !isNewerVersion(version, CODEX_LAZY_START_SINCE);
}
const lazyStartComment = (name: string) => `gbrain setup (${name}): Codex starts gbrain with the session, so its hooks can answer; \`gbrain setup codex --remove\` deletes it while it is false`;

type Hashes = Partial<Record<CodexSetupEvent, string>>;
interface TrustRecord { key: string; hash: string }
type TrustRecords = Partial<Record<CodexSetupEvent, TrustRecord>>;

export interface CodexSetupReceipt {
  harness: 'codex';
  connection: 'local-stdio';
  setup_receipt_version: typeof CODEX_SETUP_RECEIPT_VERSION;
  status: 'prepared' | 'installed' | 'removed';
  name: string;
  gbrain_home: string;
  gbrain_home_env?: string;
  launcher: string;
  source_id: string | null;
  /** GST-4069: the brain the table pins with GBRAIN_BRAIN_ID (absent: the session's directory picks it). */
  brain_id?: string;
  surface: McpSurface;
  /**
   * I1: `explicit` when --surface (or GBRAIN_SURFACE) chose the surface or setup adopted an entry it did not write;
   * `default` when it follows the Codex default (registrationProfile('codex')), which a re-run moves it to. Absent on a
   * receipt written before setup recorded it: a re-run keeps that entry and prints the line that would move it.
   */
  surface_origin?: 'explicit' | 'default';
  /** The registration's `--advertise` (absent: tools/list shows the whole surface). */
  advertise?: McpSurface;
  config_path: string;
  hooks_path: string;
  entry_hash: string | null;
  pending_entry_hash: string | null;
  mcp_adopted?: boolean;
  mcp_plugin?: string;
  hooks: { owned: Hashes; pending: Hashes; edited: Hashes };
  trust: { owned: TrustRecords; pending: TrustRecords; edited: TrustRecords };
  /** `written`: setup set `mcp_optional_startup_grace_ms = 0` (CODEX_STARTUP_GRACE_KEY); `--remove` deletes it while it is still 0. */
  startup_grace?: 'written';
  /** `written`: setup set `mcp_lazy_stdio_startup = false` in `[features]` (CODEX_LAZY_START_KEY); `--remove` deletes it while it is still false. */
  lazy_start?: 'written';
  consent: SetupConsent & { recorded_at: string };
  brain_created_by_setup: boolean;
  native_harness_verified: false;
  created_at: string;
  updated_at: string;
}

export interface CodexSetupPlan {
  name: string;
  launcher: string;
  brainHome: string;
  gbrainHomeEnv?: string;
  sourceId: string | null;
  /** GST-4069: GBRAIN_BRAIN_ID in the table, so its sessions open this brain wherever they start; unset leaves it to the session's directory. */
  brainId?: string;
  surface: McpSurface;
  /** `serve --advertise`; null lists the whole surface. */
  advertise: McpSurface | null;
  /** I1: recorded in the receipt as surface_origin; unset keeps a pre-origin receipt as it was. */
  surfaceOrigin?: 'explicit' | 'default';
  events: CodexSetupEvent[];
  /** GST-363: `serve --stdio-member`: this entry's sessions read as that member. Only a named --stdio-member or the entry setup already wrote sets it. */
  stdioMember?: string;
}

export type CodexSetupStep = Omit<SetupStep, 'step'> & { step: SetupStep['step'] | 'trust' };
export interface CodexPreserved { kind: 'mcp' | 'hook' | 'trust'; event?: string; reason: 'edited' | 'adopted' | 'unlocatable' | 'conflict' }

export interface CodexInspection {
  configPath: string;
  hooksPath: string;
  receiptPath: string;
  prior: CodexSetupReceipt | null;
  hostedReceipt: { mcp_url?: string } | null;
  /** stdioMember: the --stdio-member of an entry setup owns (current or owned), which a rewrite carries forward. adoptable: a plain `gbrain serve` table of this install that another tool wrote (isPlainServeEntryOf in claude-code.ts). */
  mcp: { state: 'absent' | 'current' | 'owned' | 'remote' | 'adoptable' | 'unowned'; url?: string; stdioMember?: string };
  /** Events already wired by gbrain's bootstrap Codex lane (token-owned). */
  otherLaneEvents: string[];
  /** Owned events whose group the user edited: preserved, never rewritten. */
  edited: Hashes;
  hooksCurrent: boolean;
  trustCurrent: boolean;
  /** CODEX_STARTUP_GRACE_KEY: `ours` = setup's 0, `user` = a value setup did not write (kept as is), `absent` = unset. */
  grace: { state: 'ours' | 'user' | 'absent'; value?: unknown };
  /** CODEX_LAZY_START_KEY, likewise; `unwritable`: unset, and `features` has a shape setup cannot add a key to. `unknown`: unset, and the installed Codex does not know the key; `stale`: setup's `false` in the config of such a Codex. */
  lazyStart: { state: 'ours' | 'user' | 'absent' | 'unwritable' | 'unknown' | 'stale'; value?: unknown };
}

/** True when a setup run has nothing to write or take out for CODEX_LAZY_START_KEY. */
export const lazyStartSettled = (l: CodexInspection['lazyStart']): boolean => l.state !== 'absent' && l.state !== 'stale';

export function codexSetupPaths(name: string): { configPath: string; hooksPath: string; receiptPath: string } {
  const configPath = codexConfigPath();
  return { configPath, hooksPath: join(dirname(configPath), 'hooks.json'), receiptPath: join(dirname(configPath), `.gbrain-connection-codex-${name}.json`) };
}

export function readCodexSetupReceipt(receiptPath: string): { setup: CodexSetupReceipt | null; hosted: { mcp_url?: string } | null } {
  if (!existsSync(receiptPath)) return { setup: null, hosted: null };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  } catch { throw new Error(`the connection receipt ${receiptPath} is unreadable; move it aside only if you know which install wrote it, then run setup again.`); }
  if (raw.client_id) return { setup: null, hosted: { mcp_url: typeof raw.mcp_url === 'string' ? raw.mcp_url : undefined } };
  if (raw.harness === 'codex' && raw.connection === 'local-stdio' && raw.setup_receipt_version === CODEX_SETUP_RECEIPT_VERSION) return { setup: raw as unknown as CodexSetupReceipt, hosted: null };
  throw new Error(`the connection receipt ${receiptPath} was not written by gbrain setup; it is left untouched. Choose another --name.`);
}

const writeReceipt = (path: string, receipt: CodexSetupReceipt) => atomicWriteTextFile(path, `${JSON.stringify(receipt, null, 2)}\n`, { forceMode: 0o600 });

/** Another setup install in the same config dir (`--name`) records the key as setup's, so it stays setup's and stays put. */
function ownedElsewhere(receiptPath: string, key: 'startup_grace' | 'lazy_start'): boolean {
  const dir = dirname(receiptPath);
  let names: string[];
  try { names = readdirSync(dir); } catch { return false; } // silent-read-ok: no readable receipt dir means no sibling install can claim the key
  return names.some((f) => {
    if (!f.startsWith('.gbrain-connection-codex-') || !f.endsWith('.json') || join(dir, f) === receiptPath) return false;
    try { const r = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Partial<CodexSetupReceipt>; return r[key] === 'written' && r.status !== 'removed'; }
    catch { return false; } // silent-read-ok: an unreadable or malformed sibling receipt records no claim on the key
  });
}

function inspectLazyStart(paths: { configPath: string; receiptPath: string }, prior: CodexSetupReceipt | null): CodexInspection['lazyStart'] {
  const value = readCodexTomlTable(paths.configPath, ['features', CODEX_LAZY_START_KEY]);
  if (value === undefined) {
    if (!codexKnowsLazyStart()) return { state: 'unknown' };
    return { state: setCodexFeatureOff(paths.configPath, CODEX_LAZY_START_KEY, '', { dryRun: true }) === 'written' ? 'absent' : 'unwritable' };
  }
  if (value !== false || !(prior?.lazy_start === 'written' || ownedElsewhere(paths.receiptPath, 'lazy_start'))) return { state: 'user', value };
  return { state: codexKnowsLazyStart() || removeCodexFeatureOff(paths.configPath, CODEX_LAZY_START_KEY, { dryRun: true }) !== 'removed' ? 'ours' : 'stale', value };
}

/**
 * post-upgrade: an install from before Codex 0.180 gets CODEX_LAZY_START_KEY too, or its sessions lose gbrain's
 * context without a word. A Codex that does not know the key loses setup's line instead. Entries, hooks and trust stay as they are.
 */
export async function startCodexServerWithSession(receiptPath: string): Promise<'written' | 'removed' | 'unchanged'> {
  const lock = await acquireBootstrapLock(dirname(receiptPath));
  try {
    const receipt = readCodexSetupReceipt(receiptPath).setup;
    if (receipt?.status !== 'installed') return 'unchanged';
    const { state } = inspectLazyStart({ configPath: receipt.config_path, receiptPath }, receipt);
    if (state !== 'absent' && state !== 'stale') return 'unchanged';
    const originals = readOriginals([receipt.config_path]);
    if (state === 'stale') {
      removeCodexFeatureOff(receipt.config_path, CODEX_LAZY_START_KEY);
      const { lazy_start: _gone, ...rest } = receipt;
      writeReceipt(receiptPath, { ...rest, updated_at: new Date().toISOString() });
      keepBackups(originals);
      return 'removed';
    }
    if (readCodexTomlTable(receipt.config_path, ['mcp_servers', receipt.name]) === undefined && !receipt.mcp_plugin) return 'unchanged';
    writeReceipt(receiptPath, { ...receipt, lazy_start: 'written', updated_at: new Date().toISOString() });
    setCodexFeatureOff(receipt.config_path, CODEX_LAZY_START_KEY, lazyStartComment(receipt.name));
    keepBackups(originals);
    return 'written';
  } finally {
    lock.release();
  }
}

/**
 * Provider key and endpoint names Codex forwards from its own environment to
 * serve. Codex starts stdio servers with a scrubbed environment, so a key the
 * user exported never reached serve and search stayed keyword-only. Names
 * only: Codex reads each value from its own environment at launch and skips
 * a name that is unset, so no value is ever written to config.toml. The
 * provider subset of the plugin lane's .codex-plugin/mcp.json env_vars
 * (test/setup-codex-env-vars.test.ts keeps them equal).
 */
export const CODEX_FORWARDED_PROVIDER_ENV: readonly string[] = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'AZURE_OPENAI_API_KEY', 'DASHSCOPE_API_KEY', 'DEEPGRAM_API_KEY', 'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_GENERATIVE_AI_BASE_URL', 'GROQ_API_KEY', 'JEV_TYPESAFE_API_KEY',
  'LITELLM_API_KEY', 'LITELLM_BASE_URL', 'LLAMA_SERVER_API_KEY', 'LLAMA_SERVER_BASE_URL', 'LLAMA_SERVER_RERANKER_API_KEY',
  'LLAMA_SERVER_RERANKER_BASE_URL', 'LMSTUDIO_API_KEY', 'LMSTUDIO_BASE_URL', 'MINIMAX_API_KEY', 'MISTRAL_API_KEY', 'MOONSHOT_API_KEY',
  'NAN_API_KEY', 'NVIDIA_API_KEY', 'OLLAMA_API_KEY', 'OLLAMA_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENROUTER_API_KEY',
  'OPENROUTER_BASE_URL', 'PARTICLE_API_KEY', 'PERPLEXITY_API_KEY', 'PPLX_API_KEY', 'TOGETHER_API_KEY', 'TYPESAFE_API_KEY',
  'VOYAGE_API_KEY', 'ZHIPUAI_API_KEY',
];

export function desiredCodexMcpEntry(plan: Pick<CodexSetupPlan, 'launcher' | 'brainHome' | 'surface' | 'advertise' | 'gbrainHomeEnv' | 'sourceId' | 'brainId' | 'stdioMember'>, platform: NodeJS.Platform = process.platform, bash?: () => string | null): Record<string, CodexTomlValue> {
  const env: Record<string, string> = {};
  if (plan.gbrainHomeEnv) env.GBRAIN_HOME = plan.gbrainHomeEnv;
  if (plan.sourceId) env.GBRAIN_SOURCE = plan.sourceId;
  if (plan.brainId) env.GBRAIN_BRAIN_ID = plan.brainId;
  // Codex starts stdio servers in the session's directory, so serve starts through the launcher too (#8426).
  const start = launcherStdioCommand(hookLauncherPath(plan.brainHome), platform, bash);
  return { command: start.command, args: [...start.args, ...stdioServeArgv(plan.launcher, plan.surface, plan.advertise, plan.stdioMember)], ...(Object.keys(env).length ? { env } : {}),
    env_vars: [...CODEX_FORWARDED_PROVIDER_ENV] };
}

function desiredGroups(plan: CodexSetupPlan): Partial<Record<CodexSetupEvent, CodexHookGroup>> {
  const env = { GBRAIN_HOME: plan.gbrainHomeEnv, GBRAIN_SOURCE: plan.sourceId ?? undefined };
  return Object.fromEntries(plan.events.map((e) => [e, codexSetupHookGroup(plan.launcher, e, env, 'setup', hookLauncherPath(plan.brainHome))]));
}

const hashes = (groups: Partial<Record<CodexSetupEvent, CodexHookGroup>>): Hashes =>
  Object.fromEntries(Object.entries(groups).map(([e, g]) => [e, ownedEntryFingerprint(g)]));
const values = (h: Hashes | undefined): string[] => Object.values(h ?? {}).filter((v): v is string => typeof v === 'string');
const trustPath = (key: string) => ['hooks', 'state', key];
const trustFingerprint = (key: string, table: unknown) => ownedEntryFingerprint({ key, table });
const consentValues = (c: SetupConsent): string => JSON.stringify([c.wiring_scope.value.hooks, c.capture.value, c.providers.value]);

/** A setup-lane group of THIS install (its launcher and GBRAIN_HOME pin), whatever its fingerprint. */
function isThisInstallsGroup(commands: string[], launcher: string, homeEnv: string | undefined): boolean {
  return commands.some((c) => c.includes(CODEX_SETUP_LANE_TOKEN) && c.includes(launcher)
    && (homeEnv ? c.includes(`GBRAIN_HOME=${homeEnv}`) : !c.includes('GBRAIN_HOME=')));
}

/** Desired trust records for the wanted groups at their current hooks.json indexes. */
function desiredTrust(hooksPath: string, groups: Partial<Record<CodexSetupEvent, CodexHookGroup>>, indexes: Partial<Record<CodexSetupEvent, number>>): Array<{ event: CodexSetupEvent; key: string; table: { trusted_hash: string }; hash: string }> {
  return (Object.keys(groups) as CodexSetupEvent[]).flatMap((event) => {
    const index = indexes[event];
    if (index === undefined) return [];
    const { key, trusted_hash } = codexSetupTrustEntry(hooksPath, event, index, groups[event]!);
    return [{ event, key, table: { trusted_hash }, hash: trustFingerprint(key, { trusted_hash }) }];
  });
}

/** Subtables beneath [mcp_servers.<name>] that setup preserves verbatim (user env overrides and Codex/GSkills tool policy). */
const TOLERATED_CODEX_SUBTABLES = ['env', 'tools'] as const;
/** Env keys written and updated by `gbrain setup codex` inside [mcp_servers.<name>] (or its .env subtable). */
const MANAGED_CODEX_ENV_KEYS = new Set(['GBRAIN_HOME', 'GBRAIN_SOURCE', 'GBRAIN_BRAIN_ID']);
/** Env keys that select which brain or database gbrain opens; any conflict stays in the ownership fingerprint so setup never reports a misrouted server as current. */
const ROUTING_CODEX_ENV_KEYS = new Set(['GBRAIN_HOME', 'GBRAIN_SOURCE', 'GBRAIN_BRAIN_ID', 'GBRAIN_DATABASE_URL', 'DATABASE_URL', 'HOME', 'USERPROFILE']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringRecord = (v: unknown): v is Record<string, string> => isRecord(v) && Object.values(v).every((val) => typeof val === 'string');

/**
 * Strip valid, separately-declared `[mcp_servers.<name>.tools.*]` and non-routing keys of
 * `[mcp_servers.<name>.env]` subtables so ownership fingerprinting compares only what setup owns,
 * while preserving genuine conflicts on server keys or brain/database routing env pins.
 */
function coreCodexMcpEntry(entry: unknown, subtables: Record<string, unknown> | undefined): unknown {
  if (!isRecord(entry) || !subtables) return entry;
  const core: Record<string, unknown> = { ...entry };
  if ('tools' in subtables && codexToolPolicy(entry.tools) !== null) delete core.tools;
  if ('env' in subtables && isStringRecord(entry.env)) {
    const routing: Record<string, string> = {};
    for (const [k, v] of Object.entries(entry.env)) if (ROUTING_CODEX_ENV_KEYS.has(k)) routing[k] = v;
    if (Object.keys(routing).length > 0) core.env = routing;
    else delete core.env;
  }
  return core;
}

function managedEnvMatches(subtableEnv: unknown, desiredEnv: Record<string, string> | undefined): boolean {
  if (!isStringRecord(subtableEnv)) return false;
  for (const key of ROUTING_CODEX_ENV_KEYS) {
    if (subtableEnv[key] !== desiredEnv?.[key]) return false;
  }
  return true;
}

/** True when config.toml has no `[mcp_servers.<name>]` server definition, only valid appendable tolerated subtables compatible with `desired`. */
function isToleratedSubtablesOnly(
  entry: unknown,
  subtables: Record<string, unknown> | undefined,
  desiredEnv: Record<string, string> | undefined,
): boolean {
  if (!isRecord(entry) || !subtables) return false;
  const keys = Object.keys(entry);
  if (keys.length === 0 || keys.some((k) => k !== 'tools' && k !== 'env')) return false;
  if ('tools' in entry && codexToolPolicy(entry.tools) === null) return false;
  if ('env' in entry) {
    if (!isStringRecord(entry.env)) return false;
    // Allow an existing .env subtable without a server table only if no routing key conflicts with this install.
    for (const key of ROUTING_CODEX_ENV_KEYS) {
      if (key in entry.env && entry.env[key] !== desiredEnv?.[key]) return false;
    }
  }
  return true;
}

function envSubtableHasComments(configPath: string, name: string): boolean {
  if (!existsSync(configPath)) return false;
  const lines = readFileSync(configPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => {
    const trimmed = l.trim();
    if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return false;
    try {
      const parsed = Bun.TOML.parse(trimmed) as Record<string, unknown>;
      const servers = Object.keys(parsed).length === 1 && isRecord(parsed.mcp_servers) ? parsed.mcp_servers : null;
      const srv = servers && Object.keys(servers).length === 1 && isRecord(servers[name]) ? servers[name] : null;
      return srv !== null && Object.keys(srv).length === 1 && isRecord(srv.env) && Object.keys(srv.env).length === 0;
    } catch { return false; }
  });
  if (start < 0) return false;
  let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  if (end < 0) end = lines.length;
  while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1]!)) end--;
  return lines.slice(start + 1, end).some((l) => /^\s*#/.test(l));
}

/**
 * Describe any subtables that would survive removing `[mcp_servers.<name>]` and leave Codex with a
 * transport-less server entry (empty headers, tool policies, user env keys, or commented env subtables).
 * Returns null when removing the server (and dropping any managed-only env subtable) leaves nothing behind.
 */
function orphanedSubtableDetail(name: string, configPath: string, subtables: Record<string, unknown> | undefined): string | null {
  if (!subtables) return null;
  const names: string[] = [];
  const actions: string[] = [];
  if ('tools' in subtables) {
    names.push(`[mcp_servers.${name}.tools.*]`);
    actions.push(`delete [mcp_servers.${name}.tools.*]`);
  }
  if ('env' in subtables && isRecord(subtables.env)) {
    const keys = Object.keys(subtables.env);
    const extraKeys = keys.filter((k) => !MANAGED_CODEX_ENV_KEYS.has(k));
    const managedPins = keys.filter((k) => MANAGED_CODEX_ENV_KEYS.has(k));
    if (extraKeys.length > 0 && managedPins.length > 0) {
      names.push(`[mcp_servers.${name}.env]`);
      actions.push(`remove the extra key(s) (${extraKeys.join(', ')}) from [mcp_servers.${name}.env] (keeping ${managedPins.join(', ')})`);
    } else if (extraKeys.length > 0 || managedPins.length === 0 || envSubtableHasComments(configPath, name)) {
      names.push(`[mcp_servers.${name}.env]`);
      actions.push(managedPins.length > 0
        ? `remove the comment lines inside [mcp_servers.${name}.env] (keeping ${managedPins.join(', ')})`
        : `delete [mcp_servers.${name}.env]`);
    }
  }
  if (names.length === 0) return null;
  return `[mcp_servers.${name}] has subtable settings (${names.join(', ')}) outside setup's table; removing the server would leave them without a transport. In ${configPath}, ${actions.join(' and ')}, then re-run --remove.`;
}

/** Read-only: what setup would find and own. Throws on an unparseable config or hooks file. */
export function inspectCodexSetup(plan: CodexSetupPlan): CodexInspection {
  const paths = codexSetupPaths(plan.name);
  const { setup: prior, hosted } = readCodexSetupReceipt(paths.receiptPath);
  const inspected = inspectCodexTomlTable(paths.configPath, ['mcp_servers', plan.name]);
  const entry = inspected.value;
  const desiredEntry = desiredCodexMcpEntry(plan);
  const desiredEnv = isStringRecord(desiredEntry.env) ? desiredEntry.env : undefined;
  const desired = ownedEntryFingerprint(desiredEntry);
  const core = coreCodexMcpEntry(entry, inspected.subtables);
  const entryFp = core === undefined ? null : ownedEntryFingerprint(core);
  const absentServer = entry === undefined || (!inspected.hasOwnHeader && isToleratedSubtablesOnly(entry, inspected.subtables, desiredEnv));
  const mcp: CodexInspection['mcp'] = absentServer ? { state: 'absent' }
    : entryFp === desired ? withStdioMember({ state: 'current' }, entry)
      : typeof (entry as Record<string, unknown>)?.url === 'string' ? { state: 'remote', url: (entry as Record<string, string>).url }
        : prior && [prior.entry_hash, prior.pending_entry_hash].includes(entryFp) ? withStdioMember({ state: 'owned' }, entry)
          : inspected.hasOwnHeader && !prior?.entry_hash && isPlainServeEntryOf(core, { launcher: plan.launcher, gbrainHomeEnv: plan.gbrainHomeEnv }) ? { state: 'adoptable' } : { state: 'unowned' };

  const census = codexHookCensus(paths.hooksPath);
  const groups = desiredGroups(plan);
  const want = hashes(groups);
  const owned = new Set([...values(prior?.hooks.owned), ...values(prior?.hooks.pending), ...values(want)]);
  const edited: Hashes = {};
  for (const event of CODEX_SETUP_EVENTS) {
    const present = census.filter((g) => g.event === event);
    const priorEdit = prior?.hooks.edited[event];
    const recorded = prior?.hooks.owned[event];
    if (priorEdit && present.some((g) => g.hash === priorEdit)) { edited[event] = priorEdit; continue; }
    const candidate = recorded && !present.some((g) => g.hash === recorded)
      ? present.find((g) => !owned.has(g.hash) && isThisInstallsGroup(g.commands, plan.launcher, plan.gbrainHomeEnv)) : undefined;
    if (candidate) edited[event] = candidate.hash;
  }
  let hooksCurrent = true;
  const indexes: Partial<Record<CodexSetupEvent, number>> = {};
  for (const g of census) {
    const target = want[g.event as CodexSetupEvent];
    if (owned.has(g.hash) && g.hash !== target) hooksCurrent = false;
    if (target && g.hash === target) {
      if (indexes[g.event as CodexSetupEvent] !== undefined) hooksCurrent = false;
      indexes[g.event as CodexSetupEvent] = g.index;
    }
  }
  for (const event of plan.events) if (!edited[event] && indexes[event] === undefined) hooksCurrent = false;

  let trustCurrent = hooksCurrent;
  if (trustCurrent) {
    const wanted = desiredTrust(paths.hooksPath, Object.fromEntries(Object.entries(groups).filter(([e]) => !edited[e as CodexSetupEvent])), indexes);
    for (const t of wanted) if (trustFingerprint(t.key, readCodexTomlTable(paths.configPath, trustPath(t.key))) !== t.hash) trustCurrent = false;
    for (const rec of [...Object.values(prior?.trust.owned ?? {}), ...Object.values(prior?.trust.pending ?? {})]) {
      if (!rec || wanted.some((t) => t.key === rec.key && t.hash === rec.hash)) continue;
      if (trustFingerprint(rec.key, readCodexTomlTable(paths.configPath, trustPath(rec.key))) === rec.hash) trustCurrent = false;
    }
  }
  const otherLaneEvents = [...new Set(census.filter((g) => g.lane === 'bootstrap').map((g) => g.event))];
  const graceValue = readCodexTomlTable(paths.configPath, [CODEX_STARTUP_GRACE_KEY]);
  const grace: CodexInspection['grace'] = graceValue === undefined ? { state: 'absent' }
    : graceValue === 0 && (prior?.startup_grace === 'written' || ownedElsewhere(paths.receiptPath, 'startup_grace')) ? { state: 'ours', value: 0 } : { state: 'user', value: graceValue };
  const lazyStart = inspectLazyStart(paths, prior);
  return { ...paths, prior, hostedReceipt: hosted, mcp, otherLaneEvents, edited, hooksCurrent, trustCurrent, grace, lazyStart };
}

export interface CodexApplyResult { steps: CodexSetupStep[]; receipt: CodexSetupReceipt; changed: boolean; preserved: CodexPreserved[]; notes: string[] }

/**
 * Apply the plan under the Codex config-dir lock, in the write order above.
 * `pluginOwner` skips the MCP table (the gbrain Codex plugin serves the name);
 * `beforeMcp` runs after the receipt is prepared (the brain init step);
 * `abortAfter` is the crash-injection test seam.
 */
/** The current text of each file setup may rewrite, read before it writes; absent files have nothing to back up. */
function readOriginals(paths: string[]): Array<{ path: string; text: string }> {
  return paths.filter((path) => existsSync(path)).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
}

/** Keep `<file>.bak.<stamp>` of each file setup changed (the autopilot convention); one note per backup. */
function keepBackups(originals: Array<{ path: string; text: string }>): string[] {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return originals.filter(({ path, text }) => !existsSync(path) || readFileSync(path, 'utf8') !== text).map(({ path, text }) => {
    const bakPath = `${path}.bak.${stamp}`;
    writeFileSync(bakPath, text, { mode: 0o600 });
    return `${path} as it was before setup changed it: ${bakPath}`;
  });
}

export async function applyCodexSetup(
  plan: CodexSetupPlan,
  consent: SetupConsent,
  opts: { pluginOwner: string | null; brainCreated: boolean; beforeMcp?: () => Promise<void>; abortAfter?: string },
): Promise<CodexApplyResult> {
  const paths = codexSetupPaths(plan.name);
  mkdirSync(dirname(paths.configPath), { recursive: true, mode: 0o700 });
  const lock = await acquireBootstrapLock(dirname(paths.configPath));
  const originals = readOriginals([paths.configPath, paths.hooksPath]);
  try {
    // The MCP table and every hook command start gbrain through the launcher, so it goes down before anything names it (#8424, #8426).
    ensureHookLauncher(hookLauncherPath(plan.brainHome));
    const found = inspectCodexSetup(plan);
    const prior = found.prior;
    const now = new Date().toISOString();
    const desired = desiredCodexMcpEntry(plan);
    const desiredHash = ownedEntryFingerprint(desired);
    const groups = desiredGroups(plan);
    const writeGroups = Object.fromEntries(Object.entries(groups).filter(([e]) => !found.edited[e as CodexSetupEvent])) as Partial<Record<CodexSetupEvent, CodexHookGroup>>;
    const want = hashes(writeGroups);
    const steps: CodexSetupStep[] = [];
    const preserved: CodexPreserved[] = Object.keys(found.edited).map((event) => ({ kind: 'hook', event, reason: 'edited' }));
    const notes: string[] = [];
    const mcpDone = opts.pluginOwner !== null || found.mcp.state === 'current';
    const consentSame = prior?.consent !== undefined && consentValues(prior.consent) === consentValues(consent);
    const originSame = prior?.surface_origin === plan.surfaceOrigin;
    const brainSame = (prior?.brain_id ?? null) === (opts.pluginOwner ? null : plan.brainId ?? null);
    if (prior?.status === 'installed' && consentSame && originSame && brainSame && mcpDone && found.hooksCurrent && found.trustCurrent && found.grace.state !== 'absent' && lazyStartSettled(found.lazyStart) && !opts.brainCreated) {
      steps.push({ step: 'receipt', action: 'keep', detail: `${paths.receiptPath} already records this install` });
      steps.push({ step: 'mcp', action: opts.pluginOwner ? 'skip' : 'keep', detail: opts.pluginOwner ? `the '${opts.pluginOwner}' plugin serves '${plan.name}'` : `[mcp_servers.${plan.name}] in ${paths.configPath} is current` });
      steps.push({ step: 'hooks', action: 'keep', detail: plan.events.length ? `${plan.events.join(', ')} in ${paths.hooksPath} are current` : 'no hooks wanted' });
      steps.push({ step: 'trust', action: 'keep', detail: plan.events.length ? `trust entries in ${paths.configPath} are current` : 'no trust entries wanted' });
      for (const p of preserved) steps.push({ step: 'hooks', action: 'preserve', detail: `${p.event} in ${paths.hooksPath} was edited after setup wrote it; kept as is` });
      return { steps, receipt: prior, changed: false, preserved, notes };
    }

    const receipt: CodexSetupReceipt = {
      harness: 'codex', connection: 'local-stdio', setup_receipt_version: CODEX_SETUP_RECEIPT_VERSION, status: 'prepared',
      name: plan.name, gbrain_home: plan.brainHome, ...(plan.gbrainHomeEnv ? { gbrain_home_env: plan.gbrainHomeEnv } : {}),
      launcher: plan.launcher, source_id: plan.sourceId, ...(plan.brainId && !opts.pluginOwner ? { brain_id: plan.brainId } : {}), surface: plan.surface, ...(plan.surfaceOrigin ? { surface_origin: plan.surfaceOrigin } : {}),
      ...(plan.advertise ? { advertise: plan.advertise } : {}),
      config_path: paths.configPath, hooks_path: paths.hooksPath,
      entry_hash: prior?.entry_hash ?? null, pending_entry_hash: opts.pluginOwner ? null : desiredHash,
      ...(prior?.mcp_adopted || found.mcp.state === 'adoptable' ? { mcp_adopted: true } : {}),
      ...(opts.pluginOwner ? { mcp_plugin: opts.pluginOwner } : {}),
      hooks: { owned: prior?.hooks.owned ?? {}, pending: want, edited: found.edited },
      trust: { owned: prior?.trust.owned ?? {}, pending: prior?.trust.pending ?? {}, edited: prior?.trust.edited ?? {} },
      ...(found.grace.state === 'user' ? {} : { startup_grace: 'written' as const }),
      ...(['ours', 'absent', 'stale'].includes(found.lazyStart.state) ? { lazy_start: 'written' as const } : {}),
      consent: { ...consent, recorded_at: now },
      brain_created_by_setup: (prior?.brain_created_by_setup ?? false) || opts.brainCreated,
      native_harness_verified: false,
      created_at: prior?.created_at ?? now, updated_at: now,
    };
    const save = () => writeReceipt(paths.receiptPath, receipt);
    save();
    steps.push({ step: 'receipt', action: 'write', detail: `${paths.receiptPath} (prepared: consent and pending fingerprints recorded)` });
    if (opts.abortAfter === 'receipt') throw new SetupAbortInjected('receipt');
    await opts.beforeMcp?.();

    // 2. MCP table.
    if (opts.pluginOwner) {
      steps.push({ step: 'mcp', action: 'skip', detail: `the '${opts.pluginOwner}' plugin serves '${plan.name}'; no hand-wired table` });
    } else if (found.mcp.state === 'current') {
      if (!prior?.entry_hash && !prior?.pending_entry_hash) receipt.mcp_adopted = true;
      steps.push({ step: 'mcp', action: 'keep', detail: `[mcp_servers.${plan.name}] in ${paths.configPath} is current${receipt.mcp_adopted ? ' (adopted: it was already there, so --remove keeps it)' : ''}` });
    } else {
      const adopt = found.mcp.state === 'adoptable', replace = found.mcp.state === 'owned' || adopt;
      const comment = `gbrain setup (${plan.name}): owned by fingerprint; \`gbrain setup codex --remove\` deletes it while unchanged`;
      const liveTable = inspectCodexTomlTable(paths.configPath, ['mcp_servers', plan.name]);
      const hasEnvSubtable = Boolean(liveTable.subtables && 'env' in liveTable.subtables);
      const desiredEnv = isStringRecord(desired.env) ? desired.env : undefined;
      const writeValue: Record<string, CodexTomlValue> = hasEnvSubtable
        ? Object.fromEntries(Object.entries(desired).filter(([k]) => k !== 'env'))
        : desired;
      const syncSubtable: SubtableSyncSpec | undefined = hasEnvSubtable && !managedEnvMatches(liveTable.subtables?.env, desiredEnv)
        ? { key: 'env', managedKeys: MANAGED_CODEX_ENV_KEYS, values: desiredEnv ?? {} }
        : undefined;
      const tableOpts = { preserveSubtables: TOLERATED_CODEX_SUBTABLES, ...(syncSubtable ? { syncSubtable } : {}) };
      if (replace && replaceCodexTomlTable(paths.configPath, ['mcp_servers', plan.name], writeValue, comment, tableOpts) === 'unlocatable') {
        throw new Error(`[mcp_servers.${plan.name}] in ${paths.configPath} is ${adopt ? 'a plain gbrain serve table' : 'setup\'s'} but was rendered in a shape setup cannot rewrite safely; remove that table by hand, then run setup again.`);
      }
      if (!replace) appendCodexTomlTable(paths.configPath, ['mcp_servers', plan.name], writeValue, comment, tableOpts);
      if (adopt) receipt.mcp_adopted = true; else if (found.mcp.state !== 'owned') delete receipt.mcp_adopted;
      steps.push({ step: 'mcp', action: 'write', detail: `[mcp_servers.${plan.name}] in ${paths.configPath}${adopt ? ' (adopted: it was a plain gbrain serve table of this install, now started through the launcher; --remove keeps it)' : ''}` });
    }
    if (!opts.pluginOwner) receipt.entry_hash = desiredHash;
    receipt.pending_entry_hash = null;
    if (found.grace.state === 'absent') {
      prependCodexTomlTopLevelInt(paths.configPath, CODEX_STARTUP_GRACE_KEY, 0, `gbrain setup (${plan.name}): Codex waits for gbrain to start instead of leaving its tools out of a session; \`gbrain setup codex --remove\` deletes it while it is 0`);
      steps.push({ step: 'mcp', action: 'write', detail: `${CODEX_STARTUP_GRACE_KEY} = 0 in ${paths.configPath}: Codex waits for '${plan.name}' to start (up to its startup_timeout_sec) instead of leaving its tools out of a session after 1 second` });
    } else if (found.grace.state === 'user' && found.grace.value !== 0) {
      steps.push({ step: 'mcp', action: 'preserve', detail: `${paths.configPath} sets ${CODEX_STARTUP_GRACE_KEY} = ${String(found.grace.value)}; kept, so a session where '${plan.name}' starts slower than that runs without its tools (0 makes Codex wait)` });
    }
    if (found.lazyStart.state === 'absent' && setCodexFeatureOff(paths.configPath, CODEX_LAZY_START_KEY, lazyStartComment(plan.name)) === 'written') {
      steps.push({ step: 'mcp', action: 'write', detail: `${CODEX_LAZY_START_KEY} = false under [features] in ${paths.configPath}: Codex starts '${plan.name}' with the session, so its hooks can answer the first prompt` });
    } else if (found.lazyStart.state === 'stale' && removeCodexFeatureOff(paths.configPath, CODEX_LAZY_START_KEY) === 'removed') {
      delete receipt.lazy_start;
      steps.push({ step: 'mcp', action: 'remove', detail: `${CODEX_LAZY_START_KEY} from [features] in ${paths.configPath}: the installed Codex does not know it` });
    } else if (found.lazyStart.state === 'unwritable' || found.lazyStart.value === true) {
      steps.push({ step: 'mcp', action: 'preserve', detail: `${paths.configPath} ${found.lazyStart.value === true ? `sets ${CODEX_LAZY_START_KEY} = true; kept` : `writes its features in a shape setup does not edit; ${CODEX_LAZY_START_KEY} is not set`}, so Codex 0.180 and newer start '${plan.name}' only at its first tool call and its hooks add no context until then (set it to false under features to change that)` });
    }
    save();
    if (opts.abortAfter === 'mcp') throw new SetupAbortInjected('mcp');

    // 3. hooks.json groups (inert until trusted).
    const ownedHooks = new Set([...values(prior?.hooks.owned), ...values(prior?.hooks.pending), ...values(want)]);
    const w = writeCodexSetupHooks(paths.hooksPath, { want: writeGroups, owned: ownedHooks, preserve: new Set(Object.keys(found.edited)) });
    notes.push(...w.notes);
    const written = Object.keys(writeGroups);
    steps.push(w.changed
      ? { step: 'hooks', action: 'write', detail: written.length ? `${written.join(', ')} in ${paths.hooksPath}` : `removed setup's groups from ${paths.hooksPath}` }
      : { step: 'hooks', action: 'keep', detail: written.length ? `${written.join(', ')} in ${paths.hooksPath} are current` : 'no hooks wanted' });
    for (const event of Object.keys(found.edited)) steps.push({ step: 'hooks', action: 'preserve', detail: `${event} in ${paths.hooksPath} was edited after setup wrote it; kept as is (and left untrusted by setup)` });
    receipt.hooks.owned = want;
    receipt.hooks.pending = {};
    const wanted = desiredTrust(paths.hooksPath, writeGroups, w.indexes);
    receipt.trust.pending = Object.fromEntries(wanted.map((t) => [t.event, { key: t.key, hash: t.hash }]));
    save();
    if (opts.abortAfter === 'hooks') throw new SetupAbortInjected('hooks');

    // 4. Trust tables: drop stale owned ones (an index or command change), then add the wanted ones.
    const trustEdited: TrustRecords = { ...receipt.trust.edited };
    const ownedTrust = [...Object.entries(prior?.trust.owned ?? {}), ...Object.entries(prior?.trust.pending ?? {})] as Array<[CodexSetupEvent, TrustRecord]>;
    for (const [event, rec] of ownedTrust) {
      if (wanted.some((t) => t.key === rec.key && t.hash === rec.hash)) continue;
      const table = readCodexTomlTable(paths.configPath, trustPath(rec.key));
      if (table === undefined) continue;
      if (trustFingerprint(rec.key, table) !== rec.hash) {
        trustEdited[event] = { key: rec.key, hash: trustFingerprint(rec.key, table) };
        preserved.push({ kind: 'trust', event, reason: 'edited' });
        steps.push({ step: 'trust', action: 'preserve', detail: `[hooks.state."${rec.key}"] changed after setup wrote it; kept` });
        continue;
      }
      const r = removeCodexTomlTable(paths.configPath, trustPath(rec.key));
      if (r === 'unlocatable') {
        preserved.push({ kind: 'trust', event, reason: 'unlocatable' });
        steps.push({ step: 'trust', action: 'preserve', detail: `[hooks.state."${rec.key}"] could not be located as one table; kept` });
      } else steps.push({ step: 'trust', action: 'remove', detail: `stale [hooks.state."${rec.key}"] (setup's ${event} group moved or changed)` });
    }
    const trusted: TrustRecords = {};
    for (const t of wanted) {
      const table = readCodexTomlTable(paths.configPath, trustPath(t.key));
      if (table !== undefined && trustFingerprint(t.key, table) === t.hash) {
        trusted[t.event] = { key: t.key, hash: t.hash };
        steps.push({ step: 'trust', action: 'keep', detail: `${t.event} is trusted in ${paths.configPath}` });
      } else if (table !== undefined) {
        preserved.push({ kind: 'trust', event: t.event, reason: 'conflict' });
        steps.push({ step: 'trust', action: 'preserve', detail: `${paths.configPath} already has a different [hooks.state."${t.key}"]; kept, so codex will ask before running setup's ${t.event} hook` });
      } else {
        appendCodexTomlTable(paths.configPath, trustPath(t.key), t.table, `gbrain setup (${plan.name}): trusts setup's ${t.event} hook; owned by fingerprint`);
        trusted[t.event] = { key: t.key, hash: t.hash };
        steps.push({ step: 'trust', action: 'write', detail: `${t.event} trust entry in ${paths.configPath}` });
      }
    }
    if (wanted.length === 0 && !steps.some((s) => s.step === 'trust')) steps.push({ step: 'trust', action: 'keep', detail: 'no trust entries wanted' });
    receipt.trust = { owned: trusted, pending: {}, edited: trustEdited };
    save();
    if (opts.abortAfter === 'trust') throw new SetupAbortInjected('trust');
    receipt.status = 'installed';
    save();
    notes.push(...keepBackups(originals));
    return { steps, receipt, changed: true, preserved, notes };
  } catch (e) {
    keepBackups(originals);
    throw e;
  } finally {
    lock.release();
  }
}

export interface CodexRemoveResult { steps: CodexSetupStep[]; preserved: CodexPreserved[]; notes: string[]; receiptRemoved: boolean }

/** Remove exactly what the receipt owns by fingerprint (trust, hooks, MCP, receipt); edited entries survive and are reported. */
export async function removeCodexSetup(receipt: CodexSetupReceipt, receiptPath: string, opts: { dryRun: boolean }): Promise<CodexRemoveResult> {
  const lock = await acquireBootstrapLock(dirname(receipt.config_path));
  const originals = readOriginals([receipt.config_path, receipt.hooks_path]);
  try {
    const steps: CodexSetupStep[] = [];
    const preserved: CodexPreserved[] = [];
    const notes: string[] = [];
    const trustEdited: TrustRecords = {};
    for (const [event, rec] of [...Object.entries(receipt.trust.owned), ...Object.entries(receipt.trust.pending)] as Array<[CodexSetupEvent, TrustRecord]>) {
      const table = readCodexTomlTable(receipt.config_path, trustPath(rec.key));
      if (table === undefined) continue;
      if (trustFingerprint(rec.key, table) !== rec.hash) {
        trustEdited[event] = { key: rec.key, hash: trustFingerprint(rec.key, table) };
        preserved.push({ kind: 'trust', event, reason: 'edited' });
        steps.push({ step: 'trust', action: 'preserve', detail: `[hooks.state."${rec.key}"] changed after setup wrote it; kept` });
      } else if (removeCodexTomlTable(receipt.config_path, trustPath(rec.key), { dryRun: opts.dryRun }) === 'unlocatable') {
        preserved.push({ kind: 'trust', event, reason: 'unlocatable' });
        steps.push({ step: 'trust', action: 'preserve', detail: `[hooks.state."${rec.key}"] could not be located as one table; kept` });
      } else steps.push({ step: 'trust', action: 'remove', detail: `${event} trust entry from ${receipt.config_path}` });
    }

    const owned = new Set([...values(receipt.hooks.owned), ...values(receipt.hooks.pending)]);
    const census = codexHookCensus(receipt.hooks_path);
    const removedGroups = census.filter((g) => owned.has(g.hash));
    const w = writeCodexSetupHooks(receipt.hooks_path, { want: {}, owned, preserve: new Set(), dryRun: opts.dryRun });
    notes.push(...w.notes);
    steps.push(removedGroups.length
      ? { step: 'hooks', action: 'remove', detail: `${removedGroups.map((g) => g.event).join(', ')} from ${receipt.hooks_path}` }
      : { step: 'hooks', action: 'skip', detail: `no owned groups in ${receipt.hooks_path}` });
    const edited: Hashes = {};
    for (const event of CODEX_SETUP_EVENTS) {
      const recorded = receipt.hooks.owned[event] ?? receipt.hooks.pending[event];
      const present = census.filter((g) => g.event === event && !owned.has(g.hash));
      const hit = present.find((g) => g.hash === receipt.hooks.edited[event])
        ?? (recorded && !census.some((g) => g.hash === recorded) ? present.find((g) => isThisInstallsGroup(g.commands, receipt.launcher, receipt.gbrain_home_env)) : undefined);
      if (!hit) continue;
      edited[event] = hit.hash;
      preserved.push({ kind: 'hook', event, reason: 'edited' });
      steps.push({ step: 'hooks', action: 'preserve', detail: `${event} in ${receipt.hooks_path} was edited after setup wrote it; kept` });
    }

    const inspected = inspectCodexTomlTable(receipt.config_path, ['mcp_servers', receipt.name]);
    const entry = inspected.value;
    const core = coreCodexMcpEntry(entry, inspected.subtables);
    const entryFp = core === undefined ? null : ownedEntryFingerprint(core);
    const serverAbsent = entry === undefined || (!inspected.hasOwnHeader && inspected.subtables !== undefined && isRecord(entry) && Object.keys(entry).every((k) => k === 'env' || k === 'tools'));
    const orphanDetail = orphanedSubtableDetail(receipt.name, receipt.config_path, inspected.subtables);
    if (receipt.mcp_plugin) {
      steps.push({ step: 'mcp', action: 'skip', detail: `the '${receipt.mcp_plugin}' plugin serves '${receipt.name}'; setup wrote no table` });
    } else if (serverAbsent) {
      steps.push({ step: 'mcp', action: 'skip', detail: `no [mcp_servers.${receipt.name}] in ${receipt.config_path}` });
    } else if (receipt.mcp_adopted && [receipt.entry_hash, receipt.pending_entry_hash].includes(entryFp)) {
      preserved.push({ kind: 'mcp', reason: 'adopted' });
      steps.push({ step: 'mcp', action: 'preserve', detail: `[mcp_servers.${receipt.name}] existed before setup ran; kept` });
    } else if ([receipt.entry_hash, receipt.pending_entry_hash].includes(entryFp)) {
      if (orphanDetail !== null) {
        // Parity with src/core/harness/install.ts: Codex rejects a server table whose subtables lack command/url.
        preserved.push({ kind: 'mcp', reason: 'conflict' });
        steps.push({ step: 'mcp', action: 'preserve', detail: orphanDetail });
      } else if (removeCodexTomlTable(receipt.config_path, ['mcp_servers', receipt.name], {
        dryRun: opts.dryRun,
        preserveSubtables: TOLERATED_CODEX_SUBTABLES,
        syncSubtable: { key: 'env', managedKeys: MANAGED_CODEX_ENV_KEYS, values: {}, dropIfEmpty: true },
      }) === 'unlocatable') {
        preserved.push({ kind: 'mcp', reason: 'unlocatable' });
        steps.push({ step: 'mcp', action: 'preserve', detail: `[mcp_servers.${receipt.name}] could not be located as one table; kept` });
      } else steps.push({ step: 'mcp', action: 'remove', detail: `[mcp_servers.${receipt.name}] from ${receipt.config_path}` });
    } else {
      preserved.push({ kind: 'mcp', reason: 'edited' });
      steps.push({ step: 'mcp', action: 'preserve', detail: `[mcp_servers.${receipt.name}] in ${receipt.config_path} changed after setup wrote it; kept` });
    }

    const mcpKeptOwned = preserved.some((p) => p.kind === 'mcp' && p.reason === 'conflict');
    if (receipt.startup_grace === 'written' && !mcpKeptOwned) {
      const grace = readCodexTomlTable(receipt.config_path, [CODEX_STARTUP_GRACE_KEY]);
      if (grace === 0 && ownedElsewhere(receiptPath, 'startup_grace')) {
        steps.push({ step: 'mcp', action: 'keep', detail: `${CODEX_STARTUP_GRACE_KEY} in ${receipt.config_path}: another gbrain setup install in this config still uses it` });
      } else if (grace === 0 && removeCodexTomlTopLevelInt(receipt.config_path, CODEX_STARTUP_GRACE_KEY, 0, { dryRun: opts.dryRun }) === 'removed') {
        steps.push({ step: 'mcp', action: 'remove', detail: `${CODEX_STARTUP_GRACE_KEY} from ${receipt.config_path}` });
      } else if (grace !== undefined) {
        steps.push({ step: 'mcp', action: 'preserve', detail: `${CODEX_STARTUP_GRACE_KEY} in ${receipt.config_path} ${grace === 0 ? 'could not be located as one line' : 'changed after setup wrote it'}; kept` });
      }
    }
    if (receipt.lazy_start === 'written' && !mcpKeptOwned) {
      const lazy = readCodexTomlTable(receipt.config_path, ['features', CODEX_LAZY_START_KEY]);
      if (lazy === false && ownedElsewhere(receiptPath, 'lazy_start')) {
        steps.push({ step: 'mcp', action: 'keep', detail: `${CODEX_LAZY_START_KEY} in ${receipt.config_path}: another gbrain setup install in this config still uses it` });
      } else if (lazy === false && removeCodexFeatureOff(receipt.config_path, CODEX_LAZY_START_KEY, { dryRun: opts.dryRun }) === 'removed') {
        steps.push({ step: 'mcp', action: 'remove', detail: `${CODEX_LAZY_START_KEY} from [features] in ${receipt.config_path}` });
      } else if (lazy !== undefined) {
        steps.push({ step: 'mcp', action: 'preserve', detail: `${CODEX_LAZY_START_KEY} in ${receipt.config_path} ${lazy === false ? 'could not be located as one line' : 'changed after setup wrote it'}; kept` });
      }
    }

    let receiptRemoved = false;
    if (!opts.dryRun) {
      if (mcpKeptOwned || preserved.some((p) => p.reason === 'edited')) {
        writeReceipt(receiptPath, { ...receipt, status: mcpKeptOwned ? 'installed' : 'removed',
          entry_hash: mcpKeptOwned ? entryFp : null,
          pending_entry_hash: null,
          startup_grace: mcpKeptOwned ? receipt.startup_grace : undefined,
          lazy_start: mcpKeptOwned ? receipt.lazy_start : undefined,
          hooks: { owned: {}, pending: {}, edited }, trust: { owned: {}, pending: {}, edited: trustEdited }, updated_at: new Date().toISOString() });
        steps.push({ step: 'receipt', action: 'write', detail: `${receiptPath} (${mcpKeptOwned ? 'server still owned; remembers preserved entries so a later setup or --remove still sees them' : 'removed; remembers the edited entries so a later setup leaves them alone'})` });
      } else {
        if (existsSync(receiptPath)) unlinkSync(receiptPath);
        receiptRemoved = true;
        steps.push({ step: 'receipt', action: 'remove', detail: receiptPath });
      }
    }
    notes.push(...keepBackups(originals));
    return { steps, preserved, notes, receiptRemoved };
  } catch (e) {
    keepBackups(originals);
    throw e;
  } finally {
    lock.release();
  }
}
