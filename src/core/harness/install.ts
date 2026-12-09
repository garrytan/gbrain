import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, lstatSync, statSync, unlinkSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { acquireBootstrapLock } from '../bootstrap/lock.ts';
import { claudeUserMcpConfigPath, codexConfigPath, opencodeGlobalConfigPath, opencodeGlobalSiblingPath, CODEX_TOML_BLOCK_BEGIN } from '../bootstrap/host-specs.ts';
import { writeCodexHttpServerBlock, removeCodexHttpServerBlock, codexToolPolicy, codexToolsOutsideBlock } from '../bootstrap/codex-toml.ts';
import { writeOpencodeMcpEntry, removeOpencodeMcpEntry, parseOpencodeConfig } from '../bootstrap/opencode-json.ts';
import { renderAgentLauncher } from '../agent-install/launcher.ts';
import { isValidName, shellQuote } from '../mcp-registration.ts';
import { GBRAIN_MCP_INSTRUCTIONS } from '../../mcp/instructions.ts';
import { harnessAdapter } from './registry.ts';
import { GIT_ENV } from '../git-remote.ts';
import { credentialAccessToken, credentialReceipt, type HarnessCredentials } from './credentials.ts';
import { assertNoSymlinks, checkedRoot, confinedPath, sha256, privateWrite } from '../agent-install/state.ts';
import { installSharedSkillsConnection } from './shared-skills.ts';
import type { SharedSkillsLocalReceipt, SharedSkillsToolCaller } from '../shared-skills/adapter.ts';
import { resultBodyText } from '../connect-probe.ts';
import { clearRecallCursorsAt } from '../recall-cursor-state.ts';
import { tokenCacheKey } from '../remote-token-cache.ts';
import { harnessSharedSkillsRoot } from './status.ts';
import { gitChildEnv } from '../git-env.ts';
import { installerTurnHook, turnHookFix } from '../setup/turn-hook-check.ts';
import type { TurnHookPaths } from '../setup/turn-hook.ts';
import { resolveGbrainBin } from '../gbrain-bin.ts';
import { brainFirstTargetAt, codexInstructionFile, installerBrainFirst, readBrainFirstLedger, renderBrainFirstSnippet, resolveBrainFirstDecision, type BrainFirstHarness } from '../setup/brain-first.ts';
import { indexLauncher, inspectSkillsBlock, installerSkillsBlock, isSkillLoading, renderSkillsSnippet, resolveSkillLoading, skillsOutcomeFailed, type SkillLoading, type SkillsBlockOutcome } from '../setup/skills-block.ts';

export interface ThinClientVerification {
  status: 'passed' | 'failed' | 'skipped';
  via?: 'launcher_whoami';
  transport?: string;
  scopes?: string[];
  read_sources?: string[];
  write_source?: string | null;
  available_operations_count?: number | null;
  reason?: string;
  message?: string;
}

export interface ThinClientReplaceReceipt {
  prior_client_id: string;
  prior_mcp_url: string;
  recall_cursors_cleared: number;
  shared_skills_cleaned: boolean;
  revoke_prior_client: string;
}

export interface InstallOptions { harness: string; name?: string; root?: string; configPath?: string; remove?: boolean;
  /** Replace an existing managed thin-client connection with a new client_id or mcp_url. */
  replace?: boolean;
  /** Verify candidate credentials (on --replace) and installed launcher via `whoami --json` (CLI default true; --no-verify sets false). */
  verify?: boolean;
  /** Timeout in milliseconds for candidate and launcher whoami verification (default: 15000). */
  verifyTimeoutMs?: number;
  sharedSkills?: HarnessCredentials['shared_skills']; toolCaller?: SharedSkillsToolCaller; nativeSkillsDir?: string; credentialsFile?: string; freshToken?: boolean;
  /** false: opt out of the brain-first instruction block (removes an existing one); true: opt back in. */
  instructions?: boolean;
  /** The spring-loaded skills index beside the brain-first block (off by default; GBRAIN_SKILL_LOADING and the recorded choice apply). */
  skillLoading?: SkillLoading;
  /** The absolute gbrain the native-config index names (default: this gbrain, else the one on PATH). */
  gbrainBin?: string }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const readJson = (path: string): Record<string, any> => {
  assertNoSymlinks(path);
  if (!existsSync(path)) return {};
  if (lstatSync(path).isSymbolicLink()) throw new Error('configuration_conflict: refusing a symbolic-link configuration');
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('configuration_conflict: existing configuration is not a JSON object'); }
};

function nativeEntry(path: string, format: string, name: string): unknown {
  assertNoSymlinks(path);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  const parsed = (format === 'codex-toml' ? Bun.TOML.parse(text) : format === 'opencode-json' ? parseOpencodeConfig(text, path) : readJson(path)) as Record<string, unknown>;
  const entries = parsed[format === 'codex-toml' ? 'mcp_servers' : format === 'opencode-json' ? 'mcp' : 'mcpServers'] as Record<string, unknown> | undefined;
  if (format === 'codex-toml' && text.includes(CODEX_TOML_BLOCK_BEGIN) && entries?.[name] === undefined) throw new Error('configuration_conflict: managed Codex block belongs to another connection');
  return entries?.[name];
}

/** The Git working tree whose next commit would include `path`, or null when it is ignored or outside every tree. */
function committingGitTree(path: string): string | null {
  const git = (args: string[]) => execFileSync('git', ['-C', dirname(path), ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }) }).trim();
  let tree: string;
  try { tree = git(['rev-parse', '--show-toplevel']); } catch { return null; }
  try { git(['check-ignore', '-q', '--', path]); return null; } catch { return tree; }
}

/** Where an installed bearer token lives and how to replace it, never the token itself (#5775). */
export function inlineTokenReceipt(c: HarnessCredentials, harness: string, name: string, configPath: string, reload: string, credentialsFile?: string) {
  const renew = ['gbrain connect', shellQuote(c.mcp_url), '--harness', shellQuote(harness), '--credentials-file',
    credentialsFile ? shellQuote(credentialsFile) : '<private-handoff-file>', ...(name === 'gbrain' ? [] : ['--name', shellQuote(name)]), '--install', ...(c.client_secret ? ['--fresh-token'] : [])].join(' ');
  const invalidate = (apply: string) => `gbrain mcp admin invalidate-tokens ${shellQuote(c.client_id)}${apply} --url ${shellQuote(c.mcp_url)} --admin-token-file <owner-admin-token-file> --json`;
  const tree = committingGitTree(configPath);
  // A cached unexpired handoff token may be the invalidated one, so renewal always exchanges a new token.
  const replace = c.client_secret ? `Write a freshly exchanged token here: ${renew}`
    : `This handoff cannot exchange a new token; get a new private handoff from the brain owner (gbrain mcp grant on the brain host), then run: ${renew}`;
  return {
    token_storage: 'inline' as const, config_path: configPath, renew_command: renew,
    if_exposed: {
      steps: [`On the brain host, preview: ${invalidate('')}`, `Apply with the previewed revision: ${invalidate(' --yes --if-version <revision>')}`,
        replace, reload],
      docs_url: 'docs/mcp/ADMIN.md#invalidate-tokens-revoke-or-delete',
    },
    ...(tree ? { token_warning: `${configPath} is inside the Git working tree ${tree}, so committing there would publish this bearer token. `
      + `Add ${relative(tree, configPath).split('\\').join('/')} to that repository's .gitignore or move the configuration; if it was already committed, follow if_exposed.` } : {}),
  };
}

/**
 * #6799: the hash gbrain owns a native entry by. A Codex entry's `tools` table
 * holds Codex's own per-tool settings ("always allow"), so it is left out;
 * every other key, including any unexpected one, stays covered.
 */
function ownedEntryHash(entry: unknown, connection: string): string {
  if (connection !== 'codex-toml' || !entry || typeof entry !== 'object' || codexToolPolicy((entry as Record<string, unknown>).tools) === null) return hash(entry);
  const { tools: _tools, ...owned } = entry as Record<string, unknown>;
  return hash(owned);
}

/** Owned when the receipt recorded either hash: the current one or the whole-entry hash older installs wrote. */
function assertEntryOwned(entry: unknown, prior: Record<string, any>, connection: string) {
  if (entry === undefined) return;
  const recorded = [prior.entry_hash, prior.pending_entry_hash];
  if (!prior.client_id || ![hash(entry), ownedEntryHash(entry, connection)].some(h => recorded.includes(h))) throw new Error('configuration_conflict: refusing to replace an unowned or edited MCP entry');
}

/** The harness's own instruction file, next to the config this install writes. */
function instructionFileBeside(connection: string, configPath: string): { harness: BrainFirstHarness; path: string } {
  const dir = dirname(configPath);
  if (connection === 'codex-toml') return { harness: 'codex', path: codexInstructionFile(join(dir, 'AGENTS.override.md'), join(dir, 'AGENTS.md')) };
  if (connection === 'opencode-json') return { harness: 'opencode', path: join(dir, 'AGENTS.md') };
  return { harness: 'claude-code', path: process.env.CLAUDE_CONFIG_DIR?.trim() === dir ? join(dir, 'CLAUDE.md') : join(dir, '.claude', 'CLAUDE.md') };
}

/** The per-turn hook files next to a config this install was pointed at (tests, a non-default config). */
function turnHookPathsBeside(connection: string, configPath: string): TurnHookPaths {
  const dir = dirname(configPath);
  if (connection === 'codex-toml') return { codexHooks: join(dir, 'hooks.json'), codexConfig: configPath };
  return { claudeSettings: process.env.CLAUDE_CONFIG_DIR?.trim() === dir ? join(dir, 'settings.json') : join(dir, '.claude', 'settings.json') };
}

/** Install only in the current environment. Foreign entries are never adopted. */
export async function installHarnessConnection(c: HarnessCredentials, opts: InstallOptions) {
  // A cached unexpired token may be the invalidated one; every later step (config and shared skills) uses the new token.
  if (opts.freshToken && !opts.remove) c = { ...c, access_token: await credentialAccessToken({ ...c, access_token: undefined }), expires_at: undefined };
  const adapter = harnessAdapter(opts.harness);
  const name = opts.name ?? 'gbrain';
  if (!isValidName(name)) throw new Error('Invalid connection name');
  if (opts.replace && adapter.connection !== 'thin-cli') {
    throw new Error('--replace is supported for thin-CLI adapters (grok-bot, openclaw, muse); for native MCP configs, run --remove first or choose a new --name');
  }
  const common = { ...credentialReceipt(c), harness: adapter.id, native_harness_verified: false, next_action: adapter.reload };
  let deactivated: Awaited<ReturnType<typeof installSharedSkillsConnection>> | undefined;
  const deferThinReplaceCleanup = Boolean(opts.replace && !opts.remove && adapter.connection === 'thin-cli');
  if (!deferThinReplaceCleanup && (opts.remove || (opts.sharedSkills ?? c.shared_skills)?.follow === false)) {
    const root = harnessSharedSkillsRoot(opts);
    if (root) {
      const prior = readJson(adapter.connection === 'thin-cli' ? join(root, 'harness-connection.json')
        : join(dirname(root), `.gbrain-connection-${adapter.id}-${name}.json`));
      if (prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url)) throw new Error('configuration_conflict: connection name belongs to another client');
      deactivated = await installSharedSkillsConnection(c, { ...opts, root });
    }
  }
  if (adapter.connection === 'manual') return { ...common, status: 'pending', reason: 'manual_configuration_required', documentation: adapter.guide,
    shared_skills: { status: 'pending', reason: 'native_installation_authority_unverified', native: 'unverified' } };
  if (adapter.connection === 'thin-cli') {
    const installed = await installThinClient(c, opts, common);
    if ('verification' in installed && installed.verification?.status === 'failed') {
      return { ...installed, native_harness_verified: false,
        shared_skills: { status: 'pending', reason: 'verification_failed', native: 'unverified' },
        remote_membership_pending: false };
    }
    const shared_skills = deactivated ?? await installSharedSkillsConnection(c, { ...opts, root: join(opts.root!, '.gbrain'), launcher: join(opts.root!, 'bin', 'gbrain') });
    return { ...installed, native_harness_verified: false, shared_skills,
      remote_membership_pending: 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true };
  }
  const configPath = opts.configPath ?? (adapter.connection === 'codex-toml' ? codexConfigPath()
    : adapter.connection === 'claude-json' ? claudeUserMcpConfigPath() : opencodeGlobalConfigPath());
  assertNoSymlinks(configPath);
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const lock = await acquireBootstrapLock(dirname(configPath));
  try {
    const receiptPath = join(dirname(configPath), `.gbrain-connection-${adapter.id}-${name}.json`);
    const prior = readJson(receiptPath);
    if (prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url)) throw new Error('configuration_conflict: connection name belongs to another client');
    const before = nativeEntry(configPath, adapter.connection, name);
    assertEntryOwned(before, prior, adapter.connection);
    if (opts.remove && adapter.connection === 'codex-toml' && existsSync(configPath)) {
      const orphaned = codexToolsOutsideBlock(readFileSync(configPath, 'utf8'), name);
      if (orphaned.length) throw new Error(`configuration_conflict: Codex tool settings for ${orphaned.join(', ')} ([mcp_servers.${name}.tools.*]) sit outside the gbrain-managed block; removing the server would leave them without one. Delete those tables in ${configPath}, then re-run.`);
    }
    if (adapter.connection === 'opencode-json') {
      const sibling = opencodeGlobalSiblingPath(configPath);
      if (sibling && nativeEntry(sibling, adapter.connection, name) !== undefined) throw new Error('configuration_conflict: same-name entry in sibling opencode config; preserve it and choose one explicit configuration before installing');
    }
    const token = opts.remove ? '' : await credentialAccessToken(c);
    const entry = adapter.connection === 'codex-toml' ? { url: c.mcp_url, http_headers: { Authorization: `Bearer ${token}` } }
      : adapter.connection === 'opencode-json' ? { type: 'remote', url: c.mcp_url, headers: { Authorization: `Bearer ${token}` }, enabled: true }
        : { type: 'http', url: c.mcp_url, headers: { Authorization: `Bearer ${token}` } };
    if (!opts.remove) atomicWriteTextFile(receiptPath, `${JSON.stringify({ ...prior, ...common, status: 'prepared', entry_hash: before === undefined ? null : ownedEntryHash(before, adapter.connection), pending_entry_hash: hash(entry), config_path: configPath })}\n`, { forceMode: 0o600 });
    if (adapter.connection === 'codex-toml') {
      if (opts.remove) removeCodexHttpServerBlock(configPath, name);
      else writeCodexHttpServerBlock(configPath, { name, url: c.mcp_url, bearerToken: token });
    } else if (adapter.connection === 'opencode-json') {
      if (opts.remove) removeOpencodeMcpEntry(configPath, name, { url: c.mcp_url });
      else {
        writeOpencodeMcpEntry(configPath, { kind: 'remote', name, url: c.mcp_url, tokenMode: 'inline', bearerToken: token }, { expect: { url: c.mcp_url } });
      }
    } else {
      const config = readJson(configPath);
      if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers))) throw new Error('configuration_conflict: mcpServers is not an object');
      const servers = config.mcpServers ?? {};
      if (opts.remove) delete servers[name];
      else {
        servers[name] = entry;
      }
      config.mcpServers = servers;
      atomicWriteTextFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { forceMode: 0o600 });
    }
    const beside = instructionFileBeside(adapter.connection, configPath);
    const instructions = installerBrainFirst({ target: brainFirstTargetAt(beside.harness, beside.path), access: { kind: 'mcp', server: name },
      writer: `gbrain connect --harness ${adapter.id} --install`, instructions: opts.instructions, remove: opts.remove });
    const keptForOther = opts.remove && readBrainFirstLedger().some((b) => b.harness === beside.harness && b.path === beside.path && b.status === 'installed' && b.access.kind === 'mcp' && b.access.server !== name);
    const skills = keptForOther
      ? { harness: beside.harness, path: beside.path, decision: { value: 'off', source: 'flag' }, action: 'skip', state_before: inspectSkillsBlock(beside.path).state, detail: `the skills index in ${beside.path} sits beside another connection's brain-first block, so removing \`${name}\` leaves it` } satisfies SkillsBlockOutcome
      : installerSkillsBlock({ target: brainFirstTargetAt(beside.harness, beside.path), launcher: opts.gbrainBin ?? indexLauncher() ?? 'gbrain',
      writer: `gbrain connect --harness ${adapter.id} --install`, brainFirstDeclined: instructions.decision.value === 'declined', skillLoading: opts.skillLoading, audience: 'downstream', remove: opts.remove });
    const skillsFailed = skillsOutcomeFailed(skills) ? { skills_failed: true } : {};
    const turn = installerTurnHook({ harness: beside.harness, accepted: !opts.remove && instructions.decision.value === 'accepted' && instructions.action !== 'preserve',
      gbrainBin: resolveGbrainBin(), gbrainHome: process.env.GBRAIN_HOME?.trim() || undefined, paths: opts.configPath ? turnHookPathsBeside(adapter.connection, configPath) : undefined,
      rerun: `gbrain setup ${beside.harness} --instructions-only` });
    const turn_hook = { ...turn.outcome, ...(turn.verdict ? { check: turn.verdict } : {}),
      ...(turn.verdict && !turn.verdict.ok ? { error: { code: 'turn_hook_not_loaded', reason: turn.verdict.reason, message: turn.verdict.message, fix: turnHookFix(beside.harness, ['gbrain', 'setup', beside.harness, '--instructions-only']) } } : {}) };
    if (opts.remove) {
      if (existsSync(receiptPath)) unlinkSync(receiptPath);
      const shared_skills = deactivated ?? await installSharedSkillsConnection(c, { ...opts, root: join(dirname(configPath), `.gbrain-${adapter.id}-${name}`) });
      const pending = 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true;
      return { ...common, status: 'removed', config_path: configPath, shared_skills, remote_membership_pending: pending, instructions, skills, turn_hook, ...skillsFailed,
        next_action: pending ? 'Local configuration and unchanged owned skills were removed. Remote membership deactivation remains pending; retry when host authority is available.'
          : 'The client configuration was removed. Revoke the grant on the brain host if access should end.' };
    }
    const nextReceipt = { ...common, entry_hash: ownedEntryHash(nativeEntry(configPath, adapter.connection, name), adapter.connection), status: 'installed',
      ...inlineTokenReceipt(c, adapter.id, name, configPath, adapter.reload, opts.credentialsFile) };
    atomicWriteTextFile(receiptPath, `${JSON.stringify(nextReceipt, null, 2)}\n`, { forceMode: 0o600 });
    const shared_skills = deactivated ?? await installSharedSkillsConnection(c, { ...opts, root: join(dirname(configPath), `.gbrain-${adapter.id}-${name}`) });
    return { ...nextReceipt, shared_skills, instructions, skills, turn_hook, remote_membership_pending: 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true, ...skillsFailed };
  } finally { lock.release(); }
}

const DEFAULT_VERIFY_TIMEOUT_MS = 15_000;

export function redactCredentialSecrets(text: string, c?: Pick<HarnessCredentials, 'client_secret' | 'access_token'>): string {
  let out = text;
  for (const secret of [c?.client_secret, c?.access_token]) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/\bBearer\s+(?!key\b|token\b)[A-Za-z0-9._~+\/-]{6,}=*/g, 'Bearer [REDACTED]')
    .replace(/(authorization\s*:\s*bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/client_secret=[^&\s"']+/gi, 'client_secret=[REDACTED]');
}

function validateWhoamiPayload(payload: unknown): ThinClientVerification {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 'failed', via: 'launcher_whoami', reason: 'invalid_response', message: 'whoami returned a non-object JSON payload' };
  }
  const p = payload as Record<string, unknown>;
  const transport = typeof p.transport === 'string' ? p.transport : null;
  if (transport !== 'oauth' && transport !== 'legacy') {
    return { status: 'failed', via: 'launcher_whoami', reason: 'unexpected_transport', message: `whoami returned transport=${transport ?? 'missing'} (expected oauth or legacy)` };
  }
  const reqScope = (p.access as { requester_scope?: { state?: unknown } } | undefined)?.requester_scope;
  if (reqScope?.state === 'refused') {
    return { status: 'failed', via: 'launcher_whoami', reason: 'requester_scope_required', message: 'whoami reported requester_scope_required: bind this connection to a member on the brain host' };
  }
  const readSources = Array.isArray(p.read_sources) ? p.read_sources.filter((s): s is string => typeof s === 'string') : undefined;
  if (readSources !== undefined && readSources.length === 0 && p.read_shared !== true) {
    return { status: 'failed', via: 'launcher_whoami', reason: 'empty_read_sources', message: 'whoami reported empty read_sources with read_shared disabled' };
  }
  const scopes = Array.isArray(p.scopes) ? p.scopes.filter((s): s is string => typeof s === 'string') : undefined;
  const writeSource = typeof p.write_source === 'string' ? p.write_source : null;
  const availableOpsCount = Array.isArray(p.available_operations) ? p.available_operations.length : null;
  return {
    status: 'passed',
    via: 'launcher_whoami',
    transport,
    ...(scopes ? { scopes } : {}),
    ...(readSources ? { read_sources: readSources } : {}),
    write_source: writeSource,
    available_operations_count: availableOpsCount,
  };
}

async function verifyCandidateCredential(c: HarnessCredentials, timeoutMs: number): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs);
  let client: Client | undefined;
  try {
    const token = await credentialAccessToken({ ...c, access_token: undefined }, signal);
    client = new Client({ name: 'gbrain-connect-verify', version: '1' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(c.mcp_url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` }, signal },
    });
    await client.connect(transport);
    const result = await client.callTool({ name: 'whoami', arguments: {} }, undefined, { timeout: timeoutMs });
    const text = resultBodyText(result.content);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {
      throw new Error('whoami returned non-JSON output');
    }
    if (result.isError) {
      const errMsg = typeof (parsed as { message?: unknown })?.message === 'string' ? (parsed as { message: string }).message : text;
      throw new Error(`whoami tool error: ${errMsg}`);
    }
    const checked = validateWhoamiPayload(parsed);
    if (checked.status !== 'passed') throw new Error(checked.message ?? checked.reason ?? 'whoami validation failed');
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new Error(`verification_failed: candidate credential verification failed (${redactCredentialSecrets(raw, c)}); previous installation preserved`);
  } finally {
    // silent-read-ok: best-effort close of ephemeral verification MCP client
    if (client) await client.close().catch(() => {});
  }
}

async function verifyInstalledLauncher(launcher: string, c: HarnessCredentials, timeoutMs: number): Promise<ThinClientVerification> {
  const proc = Bun.spawn([launcher, 'whoami', '--json'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill('SIGKILL'); } catch { /* exited */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return { status: 'failed', via: 'launcher_whoami', reason: 'timeout', message: `launcher whoami timed out after ${timeoutMs}ms` };
    }
    if (exitCode !== 0) {
      const detail = (stderr.trim() || stdout.trim() || `exit code ${exitCode}`).slice(0, 400);
      return { status: 'failed', via: 'launcher_whoami', reason: 'nonzero_exit', message: redactCredentialSecrets(detail, c) };
    }
    let parsed: unknown;
    try { parsed = JSON.parse(stdout.trim()); } catch {
      return { status: 'failed', via: 'launcher_whoami', reason: 'invalid_json', message: 'launcher whoami did not return valid JSON' };
    }
    return validateWhoamiPayload(parsed);
  } finally {
    clearTimeout(timer);
  }
}

interface PriorSharedSkillsPlan {
  exists: boolean;
  receiptPath: string;
  files: string[];
  dirs: string[];
}

function preflightPriorSharedSkills(stateDir: string): PriorSharedSkillsPlan {
  const ssDir = join(stateDir, 'shared-skills');
  assertNoSymlinks(ssDir);
  if (!existsSync(ssDir)) return { exists: false, receiptPath: '', files: [], dirs: [] };
  const dirStat = lstatSync(ssDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('configuration_conflict: shared-skills path is not a regular directory');
  }
  const receiptPath = join(ssDir, 'receipt.json');
  const topEntries = readdirSync(ssDir).filter(e => e !== 'adapter.lock');
  if (!existsSync(receiptPath)) {
    if (topEntries.length > 0) {
      throw new Error('configuration_conflict: refusing to clear an unowned shared-skills directory; preserve or remove it manually before replacing');
    }
    return { exists: false, receiptPath: '', files: [], dirs: [] };
  }
  assertNoSymlinks(receiptPath);
  let receipt: SharedSkillsLocalReceipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as SharedSkillsLocalReceipt;
    if (!receipt || receipt.format_version !== 1 || typeof receipt.owned_files !== 'object') throw new Error();
  } catch {
    throw new Error('configuration_conflict: existing shared-skills receipt is invalid; inspect or remove it manually before replacing');
  }
  const owned = receipt.owned_files ?? {};
  const pending = receipt.pending_files ?? {};
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of readdirSync(absDir)) {
      if (relPrefix === '' && (entry === 'adapter.lock' || entry === 'receipt.json')) continue;
      const abs = join(absDir, entry);
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      assertNoSymlinks(abs);
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        dirs.push(abs);
        walk(abs, rel);
      } else if (st.isFile()) {
        const digest = sha256(readFileSync(abs));
        if (![owned[rel], pending[rel]?.before, pending[rel]?.after].includes(digest)) {
          throw new Error(`configuration_conflict: refusing to clear edited or unowned shared-skills file (${rel}); preserve or remove it manually before replacing`);
        }
        files.push(abs);
      } else {
        throw new Error(`configuration_conflict: refusing to clear non-regular shared-skills entry (${rel})`);
      }
    }
  };
  walk(ssDir, '');
  return { exists: true, receiptPath, files, dirs };
}

function cleanPriorSharedSkills(plan: PriorSharedSkillsPlan): void {
  if (!plan.exists) return;
  for (const file of plan.files) {
    if (existsSync(file)) unlinkSync(file);
  }
  if (existsSync(plan.receiptPath)) unlinkSync(plan.receiptPath);
  for (const dir of [...plan.dirs].reverse()) {
    try { rmdirSync(dir); } catch { /* ignore non-empty or already removed */ }
  }
}

function dropPriorCachedToken(stateDir: string, priorRemote: Record<string, unknown> | undefined): void {
  if (!priorRemote || typeof priorRemote.issuer_url !== 'string' || typeof priorRemote.mcp_url !== 'string'
    || typeof priorRemote.oauth_client_id !== 'string' || typeof priorRemote.oauth_client_secret !== 'string') return;
  const key = tokenCacheKey(
    { issuer_url: priorRemote.issuer_url, mcp_url: priorRemote.mcp_url, oauth_client_id: priorRemote.oauth_client_id },
    priorRemote.oauth_client_secret,
  );
  const path = join(stateDir, 'remote-tokens', `${key}.json`);
  try {
    assertNoSymlinks(path);
    if (existsSync(path) && lstatSync(path).isFile()) unlinkSync(path);
  } catch { // silent-read-ok: best-effort cleanup of replaced principal's cached token file
  }
}

interface FileSnapshot { target: string; existed: boolean; content?: string; mode: number }

function snapshotFiles(targets: Array<{ target: string; defaultMode: number }>): FileSnapshot[] {
  return targets.map(({ target, defaultMode }) => {
    if (!existsSync(target)) return { target, existed: false, mode: defaultMode };
    const st = statSync(target);
    return { target, existed: true, content: readFileSync(target, 'utf8'), mode: (st.mode & 0o777) || defaultMode };
  });
}

function restoreSnapshot(snapshots: FileSnapshot[]): void {
  for (const snap of snapshots) {
    if (snap.existed && snap.content !== undefined) {
      privateWrite(snap.target, snap.content, snap.mode);
    } else if (!snap.existed && existsSync(snap.target)) {
      try { unlinkSync(snap.target); } catch { /* best-effort cleanup */ }
    }
  }
}

function assertThinClientIdentity(
  c: HarnessCredentials,
  opts: InstallOptions,
  root: string,
  state: string,
  existing: Record<string, any>,
  prior: Record<string, any>,
): { isPrincipalChange: boolean } {
  if (!prior.client_id && readdirSync(root).some(p => p !== '.gbrain-bootstrap.lock')) {
    throw new Error('configuration_conflict: existing state has no connection receipt; choose a fresh root');
  }
  if (prior.client_id && prior.root !== root) {
    throw new Error('configuration_conflict: receipt belongs to another connection or root');
  }
  const isPrincipalChange = Boolean(prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url));
  const allowReplace = Boolean(opts.replace && !opts.remove && prior.client_id);
  if (allowReplace) {
    if (existsSync(join(state, 'brain.pglite')) || existing.database_path || existing.database_url) {
      throw new Error('configuration_conflict: choose a fresh root; this command never converts an existing brain');
    }
    if (Object.keys(existing).length && (!existing.remote_mcp || existing.remote_mcp.oauth_client_id !== prior.client_id || existing.remote_mcp.mcp_url !== prior.mcp_url)) {
      throw new Error('configuration_conflict: choose a fresh root; this command never converts an existing brain');
    }
    return { isPrincipalChange };
  }
  if (prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url)) {
    throw new Error('configuration_conflict: receipt belongs to another connection or root');
  }
  if (Object.keys(existing).length && (!prior.client_id || prior.client_id !== c.client_id || existing.remote_mcp?.oauth_client_id !== c.client_id || existing.remote_mcp?.mcp_url !== c.mcp_url)) {
    throw new Error('configuration_conflict: choose a fresh root; this command never converts an existing brain');
  }
  return { isPrincipalChange: false };
}

async function installThinClient(c: HarnessCredentials, opts: InstallOptions, common: Record<string, unknown>) {
  if (!opts.root) throw new Error('storage_root_unverified: pass --root with a verified absolute persistent directory');
  const root = checkedRoot(opts.root);
  if (!opts.remove && !c.client_secret) throw new Error('Thin CLI installation requires a renewable client credential');
  if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
  const lock = await acquireBootstrapLock(root);
  try {
    const state = join(root, '.gbrain');
    const configPath = join(state, 'config.json');
    const receiptPath = join(state, 'harness-connection.json');
    const existing = readJson(configPath);
    const prior = readJson(receiptPath);
    const { isPrincipalChange } = assertThinClientIdentity(c, opts, root, state, existing, prior);
    const config = { engine: 'postgres', remote_mcp: { issuer_url: c.issuer_url, mcp_url: c.mcp_url,
      oauth_client_id: c.client_id, oauth_client_secret: c.client_secret } };
    const sourceCli = fileURLToPath(new URL('../../cli.ts', import.meta.url));
    const sourceTree = dirname(dirname(sourceCli));
    const launcher = join(root, 'bin', 'gbrain');
    const brainFirst = resolveBrainFirstDecision(opts.instructions, prior.brain_first_instructions === 'declined' ? { status: 'declined' } : undefined).value;
    const skillLoading = opts.remove || brainFirst === 'declined' ? 'off' : resolveSkillLoading(opts.skillLoading, isSkillLoading(prior.skill_loading) ? { mode: prior.skill_loading } : undefined).value;
    const rerun = `gbrain connect ${shellQuote(c.mcp_url)} --harness ${shellQuote(opts.harness)} --credentials-file <private-handoff-file> --root ${shellQuote(root)} --install`;
    const skillsIndex = skillLoading === 'spring' ? renderSkillsSnippet(opts.harness, launcher, 'downstream', { refresh: rerun, optOut: `${rerun} --skill-loading off` }) : '';
    const instructionsHead = `${brainFirst === 'declined' ? '' : renderBrainFirstSnippet(opts.harness, { kind: 'cli', launcher }, 're-run gbrain connect with --no-instructions')}${skillsIndex}`;
    const files = [
      { path: '.gbrain/config.json', text: `${JSON.stringify(config, null, 2)}\n`, mode: 0o600 },
      { path: 'bin/gbrain', text: renderAgentLauncher({ root, bunPath: process.execPath, cliPath: sourceCli.includes('$bunfs') ? undefined : sourceCli, mode: 'thin-client',
        dependencies: !sourceCli.includes('$bunfs') && existsSync(join(sourceTree, 'bun.lock')) && existsSync(join(sourceTree, 'node_modules')) ? sourceTree : undefined,
        repairHint: `Reinstall GBrain in this environment, then repeat: gbrain connect ${shellQuote(c.mcp_url)} --harness ${shellQuote(opts.harness)} --credentials-file <private-handoff-file> --root ${shellQuote(root)} --install` }), mode: 0o700 },
      { path: 'GBRAIN-INSTRUCTIONS.md', text: `${instructionsHead ? `${instructionsHead}\n` : ''}${GBRAIN_MCP_INSTRUCTIONS}\n\nRun commands with the absolute launcher: ${launcher}\nThis is a hosted connection. The host grant controls sources and permissions.\n`, mode: 0o600 },
    ];
    const owned: Record<string, string> = { ...(prior.owned_files ?? {}) };
    const pending: Record<string, { before: string | null; after: string }> = { ...(prior.pending_files ?? {}) };
    // Preflight EVERY owned file before any network call or file mutation.
    for (const file of files) {
      const target = confinedPath(root, file.path);
      if (existsSync(target) && ![owned[file.path], pending[file.path]?.before, pending[file.path]?.after].includes(sha256(readFileSync(target)))) {
        throw new Error('configuration_conflict: refusing to replace or remove an unowned or edited thin-client file');
      }
    }
    const priorSharedSkills = opts.replace && isPrincipalChange
      ? preflightPriorSharedSkills(state)
      : { exists: false, receiptPath: '', files: [], dirs: [] };
    if (opts.remove) {
      for (const file of files) { const path = confinedPath(root, file.path); if (existsSync(path)) unlinkSync(path); }
      privateWrite(receiptPath, `${JSON.stringify({ ...common, root, status: 'removed', owned_files: {} }, null, 2)}\n`);
      return { ...common, status: 'removed', root, next_action: 'Disable the native skill and routine. Revoke the client on the host to end access; separately protect or remove retained handoff files.' };
    }
    const shouldVerify = opts.verify === true || (opts.replace === true && opts.verify !== false);
    const timeoutMs = opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    if (opts.replace && shouldVerify) {
      await verifyCandidateCredential(c, timeoutMs);
    }
    const snapshots = snapshotFiles([
      ...files.map(file => ({ target: confinedPath(root, file.path), defaultMode: file.mode })),
      { target: receiptPath, defaultMode: 0o600 },
    ]);
    const receipt = {
      ...common, root, launcher, config_path: configPath, status: 'prepared' as string,
      native_instructions: 'pending', brain_first_instructions: brainFirst, skill_loading: skillLoading,
      owned_files: owned, pending_files: pending,
    };
    const save = () => privateWrite(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    try {
      save();
      for (const file of files) {
        const target = confinedPath(root, file.path);
        pending[file.path] = { before: existsSync(target) ? sha256(readFileSync(target)) : null, after: sha256(file.text) }; save();
        privateWrite(target, file.text, file.mode);
        owned[file.path] = pending[file.path].after; delete pending[file.path]; save();
      }
      receipt.status = 'installed'; save();
    } catch (error) {
      restoreSnapshot(snapshots);
      throw error;
    }
    let verification: ThinClientVerification;
    if (shouldVerify) {
      verification = await verifyInstalledLauncher(launcher, c, timeoutMs);
      if (verification.status === 'failed' && opts.replace) {
        restoreSnapshot(snapshots);
        throw new Error(`verification_failed: installed launcher verification failed (${verification.message ?? verification.reason ?? 'unknown'}); previous installation restored`);
      }
    } else {
      verification = { status: 'skipped', reason: 'no_verify' };
    }
    let replaced: ThinClientReplaceReceipt | undefined;
    if (opts.replace && isPrincipalChange && verification.status !== 'failed') {
      const recallCursorsCleared = clearRecallCursorsAt(state);
      let sharedSkillsCleaned = false;
      if (priorSharedSkills.exists) {
        cleanPriorSharedSkills(priorSharedSkills);
        sharedSkillsCleaned = true;
      }
      dropPriorCachedToken(state, existing.remote_mcp);
      const revokePrior = `gbrain mcp admin revoke ${shellQuote(String(prior.client_id))} --url ${shellQuote(String(prior.mcp_url))} --admin-token-file <owner-admin-token-file>`;
      replaced = {
        prior_client_id: String(prior.client_id),
        prior_mcp_url: String(prior.mcp_url),
        recall_cursors_cleared: recallCursorsCleared,
        shared_skills_cleaned: sharedSkillsCleaned,
        revoke_prior_client: revokePrior,
      };
    }
    return { ...receipt, verification, ...(replaced ? { replaced } : {}) };
  } finally { lock.release(); }
}
