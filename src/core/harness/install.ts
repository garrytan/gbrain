import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, lstatSync, statSync, unlinkSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { credentialAccessToken, credentialReceipt, exchangeCredentialAccessToken, redactCredentialSecrets, validateCredentials, writeCredentials, type ExchangedAccessToken, type HarnessCredentials } from './credentials.ts';
import {
  headersHelperCommand,
  headersHelperCredentialsPath,
  headersHelperKeyForHarness,
  headersHelperLauncherPath,
  headersHelperStoreRoot,
  headersHelperTokenCacheDir,
  isHeadersHelperHarness,
  preflightRemoveHeadersHelperStore,
  removeHeadersHelperStore,
  renderHeadersHelperLauncher,
  verifyHeadersHelperLauncher,
  type HeadersHelperHarness,
  type HeadersHelperVerification,
} from './headers-helper.ts';
export { redactCredentialSecrets };
import { assertNoSymlinks, checkedRoot, confinedPath, sha256, privateWrite } from '../agent-install/state.ts';
import { installSharedSkillsConnection } from './shared-skills.ts';
import type { SharedSkillsLocalReceipt, SharedSkillsToolCaller } from '../shared-skills/adapter.ts';
import { acquireNativeLock } from '../persistence/native-lock.ts';
import { clearRecallCursorsAt, preflightRecallCursorsAt } from '../recall-cursor-state.ts';
import { dropCachedToken, tokenCacheKey, writeCachedToken } from '../remote-token-cache.ts';
import { evaluateRemoteWhoami } from '../doctor-remote.ts';
import { splitDotenvLines } from '../env-trust.ts';
import { harnessSharedSkillsRoot } from './status.ts';
import { gitChildEnv } from '../git-env.ts';
import { installerTurnHook, turnHookFix } from '../setup/turn-hook-check.ts';
import type { TurnHookPaths } from '../setup/turn-hook.ts';
import { resolveGbrainBin } from '../gbrain-bin.ts';
import { brainFirstTargetAt, codexInstructionFile, installerBrainFirst, instructionFileRefusal, readBrainFirstLedger, renderBrainFirstSnippet, resolveBrainFirstDecision, type BrainFirstHarness } from '../setup/brain-first.ts';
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
  gbrainBin?: string;
  /** Opt-in helper-based auth: emit Codex http_headers_helper / Claude Code headersHelper instead of an inline bearer token (#11348). */
  headersHelper?: boolean;
  /** Caller environment forwarded (allowlist-filtered) to live helper verification. */
  verifyEnv?: Readonly<Record<string, string | undefined>> }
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

export interface InlineTokenReceipt {
  token_storage: 'inline';
  config_path: string;
  renew_command: string;
  if_exposed: { steps: string[]; docs_url: string };
  token_warning?: string;
}

export interface HeadersHelperTokenReceipt {
  token_storage: 'headers_helper';
  config_path: string;
  helper_field: 'http_headers_helper' | 'headersHelper';
  helper_command: string;
  helper_store_root: string;
  helper_credentials_path: string;
  renew_command: string;
  if_exposed: { steps: string[]; docs_url: string };
  token_warning?: string;
}

function exposedGuidance(
  c: HarnessCredentials,
  replace: string,
  reload: string,
  action: 'invalidate-tokens' | 'revoke' = 'invalidate-tokens',
  extraSteps: string[] = [],
): { steps: string[]; docs_url: string } {
  const adminCmd = (apply: string) => `gbrain mcp admin ${action} ${shellQuote(c.client_id)}${apply} --url ${shellQuote(c.mcp_url)} --admin-token-file <owner-admin-token-file> --json`;
  return {
    steps: [
      `On the brain host, preview: ${adminCmd('')}`,
      `Apply with the previewed revision: ${adminCmd(' --yes --if-version <revision>')}`,
      replace,
      reload,
      ...extraSteps,
    ],
    docs_url: 'docs/mcp/ADMIN.md#invalidate-tokens-revoke-or-delete',
  };
}

/** Where an installed bearer token lives and how to replace it, never the token itself (#5775). */
export function inlineTokenReceipt(c: HarnessCredentials, harness: string, name: string, configPath: string, reload: string, credentialsFile?: string): InlineTokenReceipt {
  const renew = ['gbrain connect', shellQuote(c.mcp_url), '--harness', shellQuote(harness), '--credentials-file',
    credentialsFile ? shellQuote(credentialsFile) : '<private-handoff-file>', ...(name === 'gbrain' ? [] : ['--name', shellQuote(name)]), '--install', ...(c.client_secret ? ['--fresh-token'] : [])].join(' ');
  const tree = committingGitTree(configPath);
  // A cached unexpired handoff token may be the invalidated one, so renewal always exchanges a new token.
  const replace = c.client_secret ? `Write a freshly exchanged token here: ${renew}`
    : `This handoff cannot exchange a new token; get a new private handoff from the brain owner (gbrain mcp grant on the brain host), then run: ${renew}`;
  return {
    token_storage: 'inline' as const, config_path: configPath, renew_command: renew,
    if_exposed: exposedGuidance(c, replace, reload),
    ...(tree ? { token_warning: `${configPath} is inside the Git working tree ${tree}, so committing there would publish this bearer token. `
      + `Add ${relative(tree, configPath).split('\\').join('/')} to that repository's .gitignore or move the configuration; if it was already committed, follow if_exposed.` } : {}),
  };
}

/** Receipt for opt-in helper-based auth (Codex http_headers_helper / Claude Code headersHelper, #11348). */
export function headersHelperReceipt(
  c: HarnessCredentials,
  harness: HeadersHelperHarness,
  name: string,
  configPath: string,
  reload: string,
  storeRoot: string,
  helperCommand: string,
  credentialsFile?: string,
): HeadersHelperTokenReceipt {
  const renew = ['gbrain connect', shellQuote(c.mcp_url), '--harness', shellQuote(harness), '--credentials-file',
    credentialsFile ? shellQuote(credentialsFile) : '<private-handoff-file>', ...(name === 'gbrain' ? [] : ['--name', shellQuote(name)]),
    '--install', '--headers-helper', ...(c.client_secret ? ['--fresh-token'] : [])].join(' ');
  const credentialsPath = headersHelperCredentialsPath(storeRoot);
  const tree = committingGitTree(credentialsPath);
  const removeOld = ['gbrain connect', shellQuote(c.mcp_url), '--harness', shellQuote(harness), '--credentials-file',
    credentialsFile ? shellQuote(credentialsFile) : '<old-private-handoff-file>', ...(name === 'gbrain' ? [] : ['--name', shellQuote(name)]), '--remove'].join(' ');
  const reinstallNewHandoff = ['gbrain connect', shellQuote(c.mcp_url), '--harness', shellQuote(harness), '--credentials-file',
    '<new-private-handoff-file>', ...(name === 'gbrain' ? [] : ['--name', shellQuote(name)]), '--install', '--headers-helper'].join(' ');
  // When credentials.json holds a renewable client_secret, invalidating tokens alone leaves
  // the client able to mint new tokens — revoke the client, remove the old owned connection
  // (keeping the client-ID guard), and install a new private handoff. Never advise printing helper stdout.
  const replace = c.client_secret
    ? `If ${credentialsPath} (client_secret) was exposed, remove the old connection (${removeOld}), provision a new private handoff from the brain owner (gbrain mcp grant on the brain host), then run: ${reinstallNewHandoff}`
    : `This handoff cannot renew tokens automatically; remove the old connection (${removeOld}), get a new private handoff from the brain owner (gbrain mcp grant on the brain host), then run: ${reinstallNewHandoff}`;
  const bearerOnlyNote = c.client_secret
    ? [`If only a short-lived bearer token (not ${credentialsPath}) was exposed, invalidate-tokens plus re-running without printing the token rotates it: ${renew}`]
    : [];
  return {
    token_storage: 'headers_helper' as const,
    config_path: configPath,
    helper_field: headersHelperKeyForHarness(harness),
    helper_command: helperCommand,
    helper_store_root: storeRoot,
    helper_credentials_path: credentialsPath,
    renew_command: renew,
    if_exposed: exposedGuidance(c, replace, reload, c.client_secret ? 'revoke' : 'invalidate-tokens', bearerOnlyNote),
    ...(tree ? { token_warning: `${credentialsPath} is inside the Git working tree ${tree}, so committing there would publish stored credentials. `
      + `Move GBRAIN_HOME outside that repository; if it was already committed, follow if_exposed.` } : {}),
  };
}

interface PreparedHelperStore {
  storeRoot: string;
  helperCommand: string;
  ownedFiles: Record<string, string>;
  verification?: HeadersHelperVerification;
  rollback: () => void;
}

function allowedHelperOwnedDigests(prior: Record<string, any>, storeRoot: string): Record<string, string[]> | undefined {
  const owned = prior.helper_owned_files as Record<string, string> | undefined;
  if (!owned || typeof owned !== 'object') return undefined;
  const fallback = prior.status === 'prepared'
    && (prior.prior_helper_store_root === undefined || prior.prior_helper_store_root === storeRoot)
    && prior.prior_helper_owned_files && typeof prior.prior_helper_owned_files === 'object'
    ? prior.prior_helper_owned_files as Record<string, string>
    : undefined;
  const merged: Record<string, string[]> = {};
  for (const [rel, digest] of Object.entries(owned)) {
    const list = [digest];
    if (fallback?.[rel] && fallback[rel] !== digest) list.push(fallback[rel]);
    merged[rel] = list;
  }
  return merged;
}

function assertHelperStoreOwned(storeRoot: string, prior: Record<string, any>): void {
  assertNoSymlinks(storeRoot);
  if (!existsSync(storeRoot)) return;
  if (!prior.client_id || prior.helper_store_root !== storeRoot) {
    if (readdirSync(storeRoot).length > 0) {
      throw new Error('configuration_conflict: existing headers-helper store has no matching connection receipt; remove it or choose another --name');
    }
    return;
  }
  const allowed = allowedHelperOwnedDigests(prior, storeRoot);
  if (!allowed) return;
  for (const [rel, expectedDigests] of Object.entries(allowed)) {
    const abs = confinedPath(storeRoot, rel);
    if (!existsSync(abs)) continue;
    assertNoSymlinks(abs);
    if (!lstatSync(abs).isFile() || !expectedDigests.includes(sha256(readFileSync(abs)))) {
      throw new Error(`configuration_conflict: refusing to overwrite edited headers-helper file (${rel})`);
    }
  }
}

async function prepareHeadersHelperStore(p: {
  c: HarnessCredentials;
  harness: HeadersHelperHarness;
  name: string;
  configPath: string;
  prior: Record<string, any>;
  opts: InstallOptions;
  freshExchanged?: ExchangedAccessToken;
  onBeforeStoreWrite?: (plan: { storeRoot: string; helperCommand: string; ownedFiles: Record<string, string> }) => void;
}): Promise<PreparedHelperStore> {
  const storeRoot = headersHelperStoreRoot(p.harness, p.name, p.configPath);
  assertHelperStoreOwned(storeRoot, p.prior);
  const credsPath = headersHelperCredentialsPath(storeRoot);
  const launcherPath = headersHelperLauncherPath(storeRoot);
  const tokenCacheDir = headersHelperTokenCacheDir(storeRoot);
  const existedBefore = existsSync(storeRoot);
  const snapshots = snapshotFiles([
    { target: credsPath, defaultMode: 0o600 },
    { target: launcherPath, defaultMode: 0o700 },
  ]);
  const rollback = () => {
    if (!existedBefore) {
      try { removeHeadersHelperStore(storeRoot); } catch { // silent-read-ok: best-effort cleanup of newly created helper store on rollback
      }
      return;
    }
    restoreSnapshot(snapshots);
  };
  const sourceCli = fileURLToPath(new URL('../../cli.ts', import.meta.url));
  const sourceTree = dirname(dirname(sourceCli));
  const launcherText = renderHeadersHelperLauncher({
    storeRoot, harness: p.harness, mcpUrl: p.c.mcp_url, name: p.name, sourceCli, sourceTree,
  });
  // For renewable OAuth handoffs, never persist a static access_token in credentials.json
  // and never seed an unverified handoff bearer into the cache — exchange fresh via client_credentials.
  let storedCreds: HarnessCredentials = p.c;
  if (p.c.client_secret) {
    const { access_token: _handoffAccess, expires_at: _handoffExpiry, ...renewable } = p.c;
    storedCreds = renewable;
  }
  const validatedStoredCreds = validateCredentials(storedCreds);
  const plannedOwnedFiles: Record<string, string> = {
    'bin/gbrain': sha256(launcherText),
    '.gbrain/credentials.json': sha256(`${JSON.stringify(validatedStoredCreds, null, 2)}\n`),
  };
  const helperCommand = headersHelperCommand(launcherPath);
  let priorStoredCreds: HarnessCredentials | undefined;
  if (existsSync(credsPath)) {
    try { priorStoredCreds = JSON.parse(readFileSync(credsPath, 'utf8')) as HarnessCredentials; } catch { // silent-read-ok: writeCredentials below validates or rejects an unreadable existing file
    }
  }
  try {
    // Persist recoverable ownership in the prepared receipt BEFORE writing any secret/launcher
    // so an interrupted install (e.g. SIGKILL mid-verification) can always retry or --remove cleanly.
    p.onBeforeStoreWrite?.({ storeRoot, helperCommand, ownedFiles: plannedOwnedFiles });
    mkdirSync(storeRoot, { recursive: true, mode: 0o700 });
    writeCredentials(credsPath, validatedStoredCreds);
    privateWrite(launcherPath, launcherText, 0o700);
    if (priorStoredCreds?.client_secret) {
      const priorKey = tokenCacheKey(
        { issuer_url: priorStoredCreds.issuer_url, mcp_url: priorStoredCreds.mcp_url, oauth_client_id: priorStoredCreds.client_id },
        priorStoredCreds.client_secret,
      );
      if (priorStoredCreds.client_secret !== validatedStoredCreds.client_secret || priorStoredCreds.client_id !== validatedStoredCreds.client_id) {
        dropCachedToken(priorKey, tokenCacheDir);
      }
    }
    if (p.c.client_secret && p.opts.freshToken && p.freshExchanged) {
      const key = tokenCacheKey(
        { issuer_url: p.c.issuer_url, mcp_url: p.c.mcp_url, oauth_client_id: p.c.client_id },
        p.c.client_secret,
      );
      dropCachedToken(key, tokenCacheDir);
      const ttlSec = p.freshExchanged.expires_in ?? 3600;
      const expiresAtMs = Date.now() + Math.max(0, ttlSec * 1000 - 30_000);
      if (expiresAtMs > Date.now()) {
        writeCachedToken(key, { access_token: p.freshExchanged.access_token, expires_at_ms: expiresAtMs }, tokenCacheDir);
      }
    }
    let verification: HeadersHelperVerification | undefined;
    if (p.opts.verify === true) {
      verification = await verifyHeadersHelperLauncher(
        launcherPath,
        p.c,
        p.opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
        tokenCacheDir,
        p.opts.verifyEnv,
      );
      if (verification.status !== 'passed') {
        rollback();
        throw new Error(
          `verification_failed: headers-helper verification failed (${verification.message ?? verification.reason ?? 'unknown'}); harness config left untouched (pass --no-verify to skip live verification)`,
        );
      }
    } else if (p.opts.verify === false) {
      verification = { status: 'skipped', reason: 'no_verify' };
    }
    const ownedFiles: Record<string, string> = {
      'bin/gbrain': sha256(readFileSync(launcherPath)),
      '.gbrain/credentials.json': sha256(readFileSync(credsPath)),
    };
    return { storeRoot, helperCommand, ownedFiles, verification, rollback };
  } catch (error) {
    rollback();
    throw error;
  }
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

function nativeConfigPath(connection: string, opts: InstallOptions): string {
  return opts.configPath ?? (connection === 'codex-toml' ? codexConfigPath() : connection === 'claude-json' ? claudeUserMcpConfigPath() : opencodeGlobalConfigPath());
}

/** Install only in the current environment. Foreign entries are never adopted. */
export async function installHarnessConnection(c: HarnessCredentials, opts: InstallOptions): Promise<{ status: string; [key: string]: any }> {
  const adapter = harnessAdapter(opts.harness);
  const name = opts.name ?? 'gbrain';
  if (!isValidName(name)) throw new Error('Invalid connection name');
  if (opts.headersHelper && opts.remove) throw new Error('Conflicting setup arguments: --headers-helper and --remove');
  if (opts.headersHelper && !isHeadersHelperHarness(adapter.id)) {
    throw new Error('--headers-helper is supported only for codex (http_headers_helper) and claude-code (headersHelper) harnesses');
  }
  if (opts.replace && adapter.connection !== 'thin-cli') {
    throw new Error('--replace is supported for thin-CLI adapters (grok-bot, openclaw, muse); for native MCP configs, run --remove first or choose a new --name');
  }
  if (adapter.connection !== 'manual' && adapter.connection !== 'thin-cli') {
    const unreadable = instructionFileRefusal(instructionFileBeside(adapter.connection, nativeConfigPath(adapter.connection, opts)), opts);
    if (unreadable) throw new Error(`${unreadable.message} Nothing was changed.`);
  }
  // A cached unexpired token may be the invalidated one; every later step (config and shared skills) uses the new token.
  let freshExchanged: ExchangedAccessToken | undefined;
  if (opts.freshToken && !opts.remove) {
    freshExchanged = await exchangeCredentialAccessToken({ ...c, access_token: undefined });
    c = { ...c, access_token: freshExchanged.access_token, expires_at: undefined };
  }
  const common = { ...credentialReceipt(c), harness: adapter.id, native_harness_verified: false, next_action: adapter.reload };
  let deactivated: Awaited<ReturnType<typeof installSharedSkillsConnection>> | undefined;
  const deferThinClientDeactivation = Boolean(!opts.remove && adapter.connection === 'thin-cli');
  if (!deferThinClientDeactivation && (opts.remove || (opts.sharedSkills ?? c.shared_skills)?.follow === false)) {
    const root = harnessSharedSkillsRoot(opts);
    if (root) {
      const prior = readJson(adapter.connection === 'thin-cli' ? join(root, 'harness-connection.json')
        : join(dirname(root), `.gbrain-connection-${adapter.id}-${name}.json`));
      if (prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url)) throw new Error('configuration_conflict: connection name belongs to another client');
      const preLockConfigPath = nativeConfigPath(adapter.connection, opts);
      const preLockConfigMatches = typeof prior.config_path !== 'string' || resolve(prior.config_path) === resolve(preLockConfigPath);
      if (adapter.connection !== 'thin-cli' && opts.remove && preLockConfigMatches && typeof prior.helper_store_root === 'string') {
        const preflight = preflightRemoveHeadersHelperStore(prior.helper_store_root);
        if (preflight.action === 'remove') assertHelperStoreOwned(prior.helper_store_root, prior);
      }
      deactivated = await installSharedSkillsConnection(c, { ...opts, root });
    }
  }
  if (adapter.connection === 'manual') return { ...common, status: 'pending', reason: 'manual_configuration_required', documentation: adapter.guide,
    shared_skills: { status: 'pending', reason: 'native_installation_authority_unverified', native: 'unverified' } };
  if (adapter.connection === 'thin-cli') {
    const installed = await installThinClient(c, opts, common);
    if ('verification' in installed && installed.verification?.status === 'failed') {
      const shared_skills = deactivated ?? { status: 'pending', reason: 'verification_failed', native: 'unverified' };
      return { ...installed, native_harness_verified: false,
        shared_skills,
        remote_membership_pending: 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true };
    }
    const shared_skills = deactivated ?? await installSharedSkillsConnection(c, { ...opts, root: join(opts.root!, '.gbrain'), launcher: join(opts.root!, 'bin', 'gbrain') });
    return { ...installed, native_harness_verified: false, shared_skills,
      remote_membership_pending: 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true };
  }
  const configPath = nativeConfigPath(adapter.connection, opts);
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
    // Only treat prior.helper_store_root as belonging to this config when the receipt's
    // recorded config_path matches the current profile, so reconnecting or removing a copied
    // Codex/Claude profile never deletes the original profile's working credential store.
    const priorConfigMatches = typeof prior.config_path !== 'string' || resolve(prior.config_path) === resolve(configPath);
    const priorHelperRoot = priorConfigMatches && typeof prior.helper_store_root === 'string' ? prior.helper_store_root : undefined;
    const priorHelperOwned = priorConfigMatches && prior.helper_owned_files && typeof prior.helper_owned_files === 'object'
      ? prior.helper_owned_files as Record<string, string>
      : undefined;
    const orphanedPriorHelperRoot = priorConfigMatches && typeof prior.prior_helper_store_root === 'string'
      ? prior.prior_helper_store_root
      : undefined;
    const orphanedPriorHelperOwned = priorConfigMatches && prior.prior_helper_owned_files && typeof prior.prior_helper_owned_files === 'object'
      ? prior.prior_helper_owned_files as Record<string, string>
      : undefined;
    const nextHelperRoot = !opts.remove && opts.headersHelper
      ? headersHelperStoreRoot(adapter.id as HeadersHelperHarness, name, configPath)
      : undefined;
    const helperStoresToRemove: Array<{ root: string; owned?: Record<string, string | readonly string[]> }> = [];
    if (priorHelperRoot && (opts.remove || !opts.headersHelper || priorHelperRoot !== nextHelperRoot)) {
      const preflight = preflightRemoveHeadersHelperStore(priorHelperRoot);
      if (preflight.action === 'remove') {
        assertHelperStoreOwned(priorHelperRoot, prior);
        helperStoresToRemove.push({ root: priorHelperRoot, owned: allowedHelperOwnedDigests(prior, priorHelperRoot) ?? priorHelperOwned });
      }
    }
    if (orphanedPriorHelperRoot && orphanedPriorHelperRoot !== priorHelperRoot && orphanedPriorHelperRoot !== nextHelperRoot) {
      const preflight = preflightRemoveHeadersHelperStore(orphanedPriorHelperRoot);
      if (preflight.action === 'remove') {
        assertHelperStoreOwned(orphanedPriorHelperRoot, { ...prior, helper_store_root: orphanedPriorHelperRoot, helper_owned_files: orphanedPriorHelperOwned });
        helperStoresToRemove.push({ root: orphanedPriorHelperRoot, owned: orphanedPriorHelperOwned });
      }
    }
    const priorReceiptRaw = existsSync(receiptPath) ? readFileSync(receiptPath, 'utf8') : undefined;
    let wrotePreparedReceipt = false;
    let helperStore: PreparedHelperStore | undefined;
    let entry: Record<string, unknown>;
    try {
      helperStore = !opts.remove && opts.headersHelper
        ? await prepareHeadersHelperStore({
          c,
          harness: adapter.id as HeadersHelperHarness,
          name,
          configPath,
          prior: priorConfigMatches ? prior : {},
          opts,
          freshExchanged,
          onBeforeStoreWrite: (plan) => {
            const pendingEntry = adapter.connection === 'codex-toml'
              ? { url: c.mcp_url, http_headers_helper: plan.helperCommand }
              : { type: 'http', url: c.mcp_url, headersHelper: plan.helperCommand };
            const journaledPrior = priorHelperRoot
              ? { prior_helper_store_root: priorHelperRoot, prior_helper_owned_files: priorHelperOwned }
              : {};
            atomicWriteTextFile(receiptPath, `${JSON.stringify({
              ...prior,
              ...common,
              status: 'prepared',
              entry_hash: before === undefined ? null : ownedEntryHash(before, adapter.connection),
              pending_entry_hash: hash(pendingEntry),
              config_path: configPath,
              helper_store_root: plan.storeRoot,
              helper_owned_files: plan.ownedFiles,
              ...journaledPrior,
            })}\n`, { forceMode: 0o600 });
            wrotePreparedReceipt = true;
          },
        })
        : undefined;
      const token = opts.remove || helperStore ? '' : await credentialAccessToken(c);
      entry = helperStore
        ? (adapter.connection === 'codex-toml'
          ? { url: c.mcp_url, http_headers_helper: helperStore.helperCommand }
          : { type: 'http', url: c.mcp_url, headersHelper: helperStore.helperCommand })
        : (adapter.connection === 'codex-toml' ? { url: c.mcp_url, http_headers: { Authorization: `Bearer ${token}` } }
          : adapter.connection === 'opencode-json' ? { type: 'remote', url: c.mcp_url, headers: { Authorization: `Bearer ${token}` }, enabled: true }
            : { type: 'http', url: c.mcp_url, headers: { Authorization: `Bearer ${token}` } });
      if (!opts.remove && !wrotePreparedReceipt) {
        atomicWriteTextFile(receiptPath, `${JSON.stringify({
          ...prior,
          ...common,
          status: 'prepared',
          entry_hash: before === undefined ? null : ownedEntryHash(before, adapter.connection),
          pending_entry_hash: hash(entry),
          config_path: configPath,
        })}\n`, { forceMode: 0o600 });
        wrotePreparedReceipt = true;
      }
      if (adapter.connection === 'codex-toml') {
        if (opts.remove) removeCodexHttpServerBlock(configPath, name);
        else if (helperStore) writeCodexHttpServerBlock(configPath, { name, url: c.mcp_url, headersHelper: helperStore.helperCommand });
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
    } catch (error) {
      helperStore?.rollback();
      if (wrotePreparedReceipt) {
        if (priorReceiptRaw !== undefined) atomicWriteTextFile(receiptPath, priorReceiptRaw, { forceMode: 0o600 });
        else if (existsSync(receiptPath)) unlinkSync(receiptPath);
      }
      throw error;
    }
    for (const stale of helperStoresToRemove) {
      removeHeadersHelperStore(stale.root, stale.owned);
    }
    const beside = instructionFileBeside(adapter.connection, configPath);
    const instructions = installerBrainFirst({ target: brainFirstTargetAt(beside.harness, beside.path), access: { kind: 'mcp', server: name },
      writer: `gbrain connect --harness ${adapter.id} --install`, instructions: opts.instructions, remove: opts.remove });
    const keptForOther = opts.remove && readBrainFirstLedger().some((b) => b.harness === beside.harness && b.path === beside.path && b.status === 'installed' && b.access.kind === 'mcp' && b.access.server !== name);
    const skills = keptForOther
      ? { harness: beside.harness, path: beside.path, decision: { value: 'off', source: 'flag' }, action: 'skip', state_before: inspectSkillsBlock(beside.path).state, detail: `the skills index in ${beside.path} sits beside another connection's brain-first block, so removing \`${name}\` leaves it` } satisfies SkillsBlockOutcome
      : installerSkillsBlock({ target: brainFirstTargetAt(beside.harness, beside.path), launcher: opts.gbrainBin ?? indexLauncher() ?? 'gbrain',
      writer: `gbrain connect --harness ${adapter.id} --install`, brainFirstDeclined: instructions.decision.value === 'declined', skillLoading: opts.skillLoading, audience: 'downstream', remove: opts.remove });
    const blocksFailed = { ...(skillsOutcomeFailed(skills) ? { skills_failed: true } : {}), ...(instructions.reason ? { instructions_failed: true } : {}) };
    const turn = installerTurnHook({ harness: beside.harness, accepted: !opts.remove && instructions.decision.value === 'accepted' && instructions.action !== 'preserve',
      gbrainBin: resolveGbrainBin(), gbrainHome: process.env.GBRAIN_HOME?.trim() || undefined, paths: opts.configPath ? turnHookPathsBeside(adapter.connection, configPath) : undefined,
      rerun: `gbrain setup ${beside.harness} --instructions-only` });
    const turn_hook = { ...turn.outcome, ...(turn.verdict ? { check: turn.verdict } : {}),
      ...(turn.verdict && !turn.verdict.ok ? { error: { code: 'turn_hook_not_loaded', reason: turn.verdict.reason, message: turn.verdict.message, fix: turnHookFix(beside.harness, ['gbrain', 'setup', beside.harness, '--instructions-only']) } } : {}) };
    if (opts.remove) {
      if (existsSync(receiptPath)) unlinkSync(receiptPath);
      const shared_skills = deactivated ?? await installSharedSkillsConnection(c, { ...opts, root: join(dirname(configPath), `.gbrain-${adapter.id}-${name}`) });
      const pending = 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true;
      return { ...common, status: 'removed', config_path: configPath, shared_skills, remote_membership_pending: pending, instructions, skills, turn_hook, ...blocksFailed,
        next_action: pending ? 'Local configuration and unchanged owned skills were removed. Remote membership deactivation remains pending; retry when host authority is available.'
          : 'The client configuration was removed. Revoke the grant on the brain host if access should end.' };
    }
    const entryHash = ownedEntryHash(nativeEntry(configPath, adapter.connection, name), adapter.connection);
    const nextReceipt: { status: string; [key: string]: unknown } = helperStore
      ? {
        ...common,
        entry_hash: entryHash,
        status: 'installed',
        helper_owned_files: helperStore.ownedFiles,
        ...headersHelperReceipt(c, adapter.id as HeadersHelperHarness, name, configPath, adapter.reload, helperStore.storeRoot, helperStore.helperCommand, opts.credentialsFile),
        ...(helperStore.verification ? { verification: helperStore.verification } : {}),
      }
      : {
        ...common,
        entry_hash: entryHash,
        status: 'installed',
        ...inlineTokenReceipt(c, adapter.id, name, configPath, adapter.reload, opts.credentialsFile),
      };
    atomicWriteTextFile(receiptPath, `${JSON.stringify(nextReceipt, null, 2)}\n`, { forceMode: 0o600 });
    const shared_skills = deactivated ?? await installSharedSkillsConnection(c, { ...opts, root: join(dirname(configPath), `.gbrain-${adapter.id}-${name}`) });
    return { ...nextReceipt, shared_skills, instructions, skills, turn_hook, remote_membership_pending: 'remote_membership_pending' in shared_skills && shared_skills.remote_membership_pending === true, ...blocksFailed };
  } finally { lock.release(); }
}

const DEFAULT_VERIFY_TIMEOUT_MS = 15_000;



function validateWhoamiPayload(payload: unknown, expectedClientId: string): ThinClientVerification {
  const checked = evaluateRemoteWhoami(payload, { requireOAuth: true, expectedClientId });
  if (checked.status === 'fail') {
    return {
      status: 'failed',
      via: 'launcher_whoami',
      reason: checked.reason ?? 'invalid_response',
      message: checked.message,
    };
  }
  return {
    status: 'passed',
    via: 'launcher_whoami',
    ...(checked.transport ? { transport: checked.transport } : {}),
    ...(checked.scopes ? { scopes: checked.scopes } : {}),
    ...(checked.read_sources ? { read_sources: checked.read_sources } : {}),
    write_source: checked.write_source,
    available_operations_count: checked.available_operations_count,
  };
}

function readCachedTokensAt(tokenCacheDir: string | undefined): string[] {
  if (!tokenCacheDir || !existsSync(tokenCacheDir)) return [];
  const found: string[] = [];
  try {
    assertNoSymlinks(tokenCacheDir);
    if (!lstatSync(tokenCacheDir).isDirectory()) return [];
    for (const entry of readdirSync(tokenCacheDir)) {
      if (!entry.endsWith('.json')) continue;
      const target = join(tokenCacheDir, entry);
      assertNoSymlinks(target);
      if (!lstatSync(target).isFile()) continue;
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as { access_token?: unknown };
      if (typeof parsed?.access_token === 'string' && parsed.access_token.length > 0) {
        found.push(parsed.access_token);
      }
    }
  } catch { // silent-read-ok: best-effort extraction of freshly cached tokens for error redaction
  }
  return found;
}

async function verifyInstalledLauncher(
  launcher: string,
  c: HarnessCredentials,
  timeoutMs: number,
  tokenCacheDir?: string,
): Promise<ThinClientVerification> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([launcher, 'whoami', '--json'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return {
      status: 'failed',
      via: 'launcher_whoami',
      reason: 'spawn_error',
      message: redactCredentialSecrets(raw, c).slice(0, 400),
    };
  }
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelStreams = () => {
    try {
      // silent-read-ok: cancelling stream readers on timeout or exit grace avoids hanging on grandchild descriptors
      if (proc.stdout && typeof proc.stdout !== 'number') void proc.stdout.cancel().catch(() => {});
    } catch {
      // silent-read-ok: stdout stream already closed or locked
    }
    try {
      // silent-read-ok: cancelling stream readers on timeout or exit grace avoids hanging on grandchild descriptors
      if (proc.stderr && typeof proc.stderr !== 'number') void proc.stderr.cancel().catch(() => {});
    } catch {
      // silent-read-ok: stderr stream already closed or locked
    }
  };
  const timeoutPromise = new Promise<'timeout'>((resolvePromise) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch {
        // silent-read-ok: launcher process may have already exited
      }
      cancelStreams();
      resolvePromise('timeout');
    }, timeoutMs);
  });
  const stdoutPromise = proc.stdout && typeof proc.stdout !== 'number'
    ? new Response(proc.stdout).text().catch(() => '') // silent-read-ok: stream cancelled on timeout
    : Promise.resolve('');
  const stderrPromise = proc.stderr && typeof proc.stderr !== 'number'
    ? new Response(proc.stderr).text().catch(() => '') // silent-read-ok: stream cancelled on timeout
    : Promise.resolve('');
  try {
    const outcome = await Promise.race([
      proc.exited.then(code => ({ kind: 'exited' as const, code })),
      timeoutPromise.then(() => ({ kind: 'timeout' as const, code: -1 })),
    ]);
    if (outcome.kind === 'timeout' || timedOut) {
      return { status: 'failed', via: 'launcher_whoami', reason: 'timeout', message: `launcher whoami timed out after ${timeoutMs}ms` };
    }
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drainGraceMs = Math.min(1000, Math.max(100, timeoutMs));
    const [stdout, stderr] = await Promise.race([
      Promise.all([stdoutPromise, stderrPromise]),
      new Promise<[string, string]>((resolvePromise) => {
        drainTimer = setTimeout(() => {
          cancelStreams();
          resolvePromise(['', '']);
        }, drainGraceMs);
      }),
    ]);
    if (drainTimer) clearTimeout(drainTimer);
    const extraSecrets = readCachedTokensAt(tokenCacheDir);
    if (outcome.code !== 0) {
      const fullDetail = stderr.trim() || stdout.trim() || `exit code ${outcome.code}`;
      return {
        status: 'failed',
        via: 'launcher_whoami',
        reason: 'nonzero_exit',
        message: redactCredentialSecrets(fullDetail, c, extraSecrets).slice(0, 400),
      };
    }
    let parsed: unknown;
    try { parsed = JSON.parse(stdout.trim()); } catch {
      return { status: 'failed', via: 'launcher_whoami', reason: 'invalid_json', message: 'launcher whoami did not return valid JSON' };
    }
    return validateWhoamiPayload(parsed, c.client_id);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface PriorSharedSkillsPlan {
  exists: boolean;
  receiptPath: string;
  files: string[];
  dirs: string[];
}

function collectVerifiedSharedSkills(ssDir: string): PriorSharedSkillsPlan {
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

async function withSharedSkillsLock<T>(stateDir: string, fn: (ssDir: string) => T): Promise<T | null> {
  const ssDir = join(stateDir, 'shared-skills');
  assertNoSymlinks(ssDir);
  if (!existsSync(ssDir)) return null;
  const dirStat = lstatSync(ssDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('configuration_conflict: shared-skills path is not a regular directory');
  }
  const lock = await acquireNativeLock(join(ssDir, 'adapter.lock'), { timeoutMs: 5000 });
  if (!lock) {
    throw new Error('configuration_conflict: another shared-skills update is in progress; retry after it finishes');
  }
  try {
    return fn(ssDir);
  } finally {
    await lock.release();
  }
}

async function preflightPriorSharedSkillsLocked(stateDir: string): Promise<boolean> {
  const plan = await withSharedSkillsLock(stateDir, ssDir => collectVerifiedSharedSkills(ssDir));
  return Boolean(plan?.exists);
}

function removeVerifiedSharedSkillsUnderLock(ssDir: string): boolean {
  const plan = collectVerifiedSharedSkills(ssDir);
  if (!plan.exists) return false;
  for (const file of plan.files) {
    if (existsSync(file)) unlinkSync(file);
  }
  if (existsSync(plan.receiptPath)) unlinkSync(plan.receiptPath);
  for (const dir of [...plan.dirs].reverse()) {
    try { rmdirSync(dir); } catch {
      // silent-read-ok: directory may be non-empty or already removed
    }
  }
  return true;
}

const REMOTE_DOTENV_OVERRIDE_KEYS = new Set([
  'GBRAIN_REMOTE_CLIENT_SECRET',
  'GBRAIN_REMOTE_CLIENT_ID',
  'GBRAIN_REMOTE_MCP_URL',
  'GBRAIN_REMOTE_ISSUER_URL',
  'GBRAIN_REMOTE_TOKEN',
]);

function assertNoConflictingLiveDotenv(stateDir: string): void {
  const envPath = join(stateDir, '.env');
  assertNoSymlinks(envPath);
  if (!existsSync(envPath)) return;
  const st = lstatSync(envPath);
  if (!st.isFile()) return;
  const content = readFileSync(envPath, 'utf8');
  const conflicts: string[] = [];
  for (const rawLine of splitDotenvLines(content)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match && REMOTE_DOTENV_OVERRIDE_KEYS.has(match[1]!)) conflicts.push(match[1]!);
  }
  if (conflicts.length > 0) {
    const unique = [...new Set(conflicts)].sort().join(', ');
    throw new Error(`configuration_conflict: ${envPath} overrides remote credentials (${unique}), which would shadow .gbrain/config.json in the live launcher; remove those keys before installing or replacing`);
  }
}

function computeRemoteTokenCacheKey(priorRemote: Record<string, unknown> | undefined): string | null {
  if (!priorRemote || typeof priorRemote.issuer_url !== 'string' || typeof priorRemote.mcp_url !== 'string'
    || typeof priorRemote.oauth_client_id !== 'string' || typeof priorRemote.oauth_client_secret !== 'string') return null;
  return tokenCacheKey(
    { issuer_url: priorRemote.issuer_url, mcp_url: priorRemote.mcp_url, oauth_client_id: priorRemote.oauth_client_id },
    priorRemote.oauth_client_secret,
  );
}

const TOKEN_CACHE_KEY_HEX = /^[0-9a-f]{64}$/;

function dropCachedTokenByKey(stateDir: string, key: string | null | undefined): void {
  if (typeof key !== 'string' || !TOKEN_CACHE_KEY_HEX.test(key)) return;
  const tokensDir = join(stateDir, 'remote-tokens');
  if (!existsSync(tokensDir)) return;
  try {
    assertNoSymlinks(tokensDir);
    const path = confinedPath(tokensDir, `${key}.json`);
    assertNoSymlinks(path);
    if (existsSync(path) && lstatSync(path).isFile()) unlinkSync(path);
  } catch { // silent-read-ok: best-effort cleanup of replaced principal's cached token file
  }
}

interface PendingPrincipalCleanup {
  prior_client_id: string;
  prior_mcp_url: string;
  prior_token_cache_key: string | null;
  started_at: string;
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
      try { unlinkSync(snap.target); } catch {
        // silent-read-ok: best-effort rollback removal of newly created file
      }
    }
  }
}

function assertOwnedFilesUnmodified(
  root: string,
  files: ReadonlyArray<{ path: string }>,
  owned: Record<string, string>,
  pending: Record<string, { before: string | null; after: string }>,
): void {
  for (const file of files) {
    const target = confinedPath(root, file.path);
    if (existsSync(target) && ![owned[file.path], pending[file.path]?.before, pending[file.path]?.after].includes(sha256(readFileSync(target)))) {
      throw new Error('configuration_conflict: refusing to replace or remove an unowned or edited thin-client file');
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
  const hasLocalDb = existsSync(join(state, 'brain.pglite')) || Boolean(existing.database_path) || Boolean(existing.database_url);
  if (hasLocalDb) {
    throw new Error('configuration_conflict: choose a fresh root; this command never converts an existing brain');
  }
  // Recover a journaled interrupted replacement where status === 'prepared' recorded
  // pending_principal_cleanup while config.json still held the prior or target principal.
  const pendingCleanup = prior.pending_principal_cleanup as PendingPrincipalCleanup | undefined;
  const existingMatchesPrior = !Object.keys(existing).length
    || (Boolean(existing.remote_mcp) && existing.remote_mcp.oauth_client_id === prior.client_id && existing.remote_mcp.mcp_url === prior.mcp_url);
  const existingMatchesPendingPrior = Boolean(
    prior.status === 'prepared'
    && pendingCleanup
    && existing.remote_mcp
    && existing.remote_mcp.oauth_client_id === pendingCleanup.prior_client_id
    && existing.remote_mcp.mcp_url === pendingCleanup.prior_mcp_url,
  );
  const existingMatchesCandidate = Boolean(
    prior.status === 'prepared'
    && existing.remote_mcp
    && existing.remote_mcp.oauth_client_id === c.client_id
    && existing.remote_mcp.mcp_url === c.mcp_url,
  );
  const isPrincipalChange = Boolean(prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url));
  const allowReplace = Boolean(opts.replace && !opts.remove && prior.client_id);
  if (allowReplace) {
    if (!existingMatchesPrior && !existingMatchesPendingPrior && !existingMatchesCandidate) {
      throw new Error('configuration_conflict: choose a fresh root; this command never converts an existing brain');
    }
    return { isPrincipalChange };
  }
  if (prior.client_id && (prior.client_id !== c.client_id || prior.mcp_url !== c.mcp_url)) {
    throw new Error('configuration_conflict: receipt belongs to another connection or root');
  }
  if (Object.keys(existing).length && (!prior.client_id || (!existingMatchesCandidate && !existingMatchesPendingPrior && (existing.remote_mcp?.oauth_client_id !== c.client_id || existing.remote_mcp?.mcp_url !== c.mcp_url)))) {
    throw new Error('configuration_conflict: choose a fresh root; this command never converts an existing brain');
  }
  return { isPrincipalChange: false };
}

function renderThinClientFiles(p: {
  root: string;
  config: Record<string, unknown>;
  c: HarnessCredentials;
  opts: InstallOptions;
  sourceCli: string;
  sourceTree: string;
  brainFirst: string;
  skillLoading: SkillLoading;
}): Array<{ path: string; text: string; mode: number }> {
  const launcher = join(p.root, 'bin', 'gbrain');
  const rerun = `gbrain connect ${shellQuote(p.c.mcp_url)} --harness ${shellQuote(p.opts.harness)} --credentials-file <private-handoff-file> --root ${shellQuote(p.root)} --install`;
  const skillsIndex = p.skillLoading === 'spring' ? renderSkillsSnippet(p.opts.harness, launcher, 'downstream', { refresh: rerun, optOut: `${rerun} --skill-loading off` }) : '';
  const instructionsHead = `${p.brainFirst === 'declined' ? '' : renderBrainFirstSnippet(p.opts.harness, { kind: 'cli', launcher }, 're-run gbrain connect with --no-instructions')}${skillsIndex}`;
  return [
    { path: '.gbrain/config.json', text: `${JSON.stringify(p.config, null, 2)}\n`, mode: 0o600 },
    { path: 'bin/gbrain', text: renderAgentLauncher({ root: p.root, bunPath: process.execPath, cliPath: p.sourceCli.includes('$bunfs') ? undefined : p.sourceCli, mode: 'thin-client',
      dependencies: !p.sourceCli.includes('$bunfs') && existsSync(join(p.sourceTree, 'bun.lock')) && existsSync(join(p.sourceTree, 'node_modules')) ? p.sourceTree : undefined,
      repairHint: `Reinstall GBrain in this environment, then repeat: gbrain connect ${shellQuote(p.c.mcp_url)} --harness ${shellQuote(p.opts.harness)} --credentials-file <private-handoff-file> --root ${shellQuote(p.root)} --install` }), mode: 0o700 },
    { path: 'GBRAIN-INSTRUCTIONS.md', text: `${instructionsHead ? `${instructionsHead}\n` : ''}${GBRAIN_MCP_INSTRUCTIONS}\n\nRun commands with the absolute launcher: ${launcher}\nThis is a hosted connection. The host grant controls sources and permissions.\n`, mode: 0o600 },
  ];
}

async function verifyCandidateInStaging(p: {
  state: string;
  config: Record<string, unknown>;
  c: HarnessCredentials;
  opts: InstallOptions;
  sourceCli: string;
  sourceTree: string;
  brainFirst: string;
  skillLoading: SkillLoading;
  timeoutMs: number;
}): Promise<ThinClientVerification> {
  assertNoSymlinks(p.state);
  mkdirSync(p.state, { recursive: true, mode: 0o700 });
  const stageRoot = join(p.state, `.verify-staging-${process.pid}-${randomBytes(4).toString('hex')}`);
  mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
  try {
    const stagedFiles = renderThinClientFiles({
      root: stageRoot,
      config: p.config,
      c: p.c,
      opts: p.opts,
      sourceCli: p.sourceCli,
      sourceTree: p.sourceTree,
      brainFirst: p.brainFirst,
      skillLoading: p.skillLoading,
    });
    for (const file of stagedFiles) {
      privateWrite(confinedPath(stageRoot, file.path), file.text, file.mode);
    }
    return await verifyInstalledLauncher(
      join(stageRoot, 'bin', 'gbrain'),
      p.c,
      p.timeoutMs,
      join(stageRoot, '.gbrain', 'remote-tokens'),
    );
  } finally {
    try { rmSync(stageRoot, { recursive: true, force: true }); } catch {
      // silent-read-ok: best-effort cleanup of ephemeral verification staging directory
    }
  }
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
    const hasExistingInstall = Boolean(prior.client_id);
    const priorPendingCleanup = prior.pending_principal_cleanup as PendingPrincipalCleanup | undefined;
    const needsPrincipalCleanup = Boolean((opts.replace && isPrincipalChange) || priorPendingCleanup);
    const config = { engine: 'postgres', remote_mcp: { issuer_url: c.issuer_url, mcp_url: c.mcp_url,
      oauth_client_id: c.client_id, oauth_client_secret: c.client_secret } };
    const sourceCli = fileURLToPath(new URL('../../cli.ts', import.meta.url));
    const sourceTree = dirname(dirname(sourceCli));
    const launcher = join(root, 'bin', 'gbrain');
    const brainFirst = resolveBrainFirstDecision(opts.instructions, prior.brain_first_instructions === 'declined' ? { status: 'declined' } : undefined).value;
    const skillLoading = opts.remove || brainFirst === 'declined' ? 'off' : resolveSkillLoading(opts.skillLoading, isSkillLoading(prior.skill_loading) ? { mode: prior.skill_loading } : undefined).value;
    const files = renderThinClientFiles({ root, config, c, opts, sourceCli, sourceTree, brainFirst, skillLoading });
    const owned: Record<string, string> = { ...(prior.owned_files ?? {}) };
    const pending: Record<string, { before: string | null; after: string }> = { ...(prior.pending_files ?? {}) };
    // Preflight EVERY owned file and live .env overrides before any network call or file mutation.
    assertOwnedFilesUnmodified(root, files, owned, pending);
    if (!opts.remove) {
      assertNoConflictingLiveDotenv(state);
    }
    if (needsPrincipalCleanup) {
      preflightRecallCursorsAt(state);
      await preflightPriorSharedSkillsLocked(state);
    }
    if (opts.remove) {
      for (const file of files) { const path = confinedPath(root, file.path); if (existsSync(path)) unlinkSync(path); }
      privateWrite(receiptPath, `${JSON.stringify({ ...common, root, status: 'removed', owned_files: {} }, null, 2)}\n`);
      return { ...common, status: 'removed', root, next_action: 'Disable the native skill and routine. Revoke the client on the host to end access; separately protect or remove retained handoff files.' };
    }
    const shouldVerify = opts.verify === true || (opts.replace === true && opts.verify !== false);
    const timeoutMs = opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    let verification: ThinClientVerification;
    // For any existing install (--replace OR same-client secret rotation), verify the
    // candidate inside an isolated staging root BEFORE touching any live file so
    // concurrent launcher calls never see unverified config and failed candidates
    // never pollute the live token cache.
    if (shouldVerify && hasExistingInstall) {
      verification = await verifyCandidateInStaging({
        state, config, c, opts, sourceCli, sourceTree, brainFirst, skillLoading, timeoutMs,
      });
      if (verification.status !== 'passed') {
        throw new Error(`verification_failed: candidate launcher verification failed (${verification.message ?? verification.reason ?? 'unknown'}); previous installation preserved (pass --no-verify to skip live host verification during offline repair)`);
      }
    } else if (!shouldVerify) {
      verification = { status: 'skipped', reason: 'no_verify' };
    } else {
      verification = { status: 'skipped', reason: 'pending_fresh_verify' };
    }

    // Re-validate owned files and .env overrides after network verification so any
    // operator edit made while staged verification ran is never silently overwritten.
    assertOwnedFilesUnmodified(root, files, owned, pending);
    assertNoConflictingLiveDotenv(state);

    // On a fresh principal switch (even if a prior cleanup never finished), always
    // record the CURRENT prior client as the replaced client and stamp a fresh
    // replaced_at so revoke guidance never names the newly active client.
    const stalePriorTokenKey = isPrincipalChange && priorPendingCleanup
      ? priorPendingCleanup.prior_token_cache_key
      : null;
    const pendingCleanupRecord: PendingPrincipalCleanup | undefined = needsPrincipalCleanup
      ? (isPrincipalChange
          ? {
              prior_client_id: String(prior.client_id),
              prior_mcp_url: String(prior.mcp_url),
              prior_token_cache_key: computeRemoteTokenCacheKey(existing.remote_mcp),
              started_at: new Date().toISOString(),
            }
          : priorPendingCleanup)
      : undefined;

    // When cleaning up prior-principal shared-skills, acquire adapter.lock BEFORE
    // committing the live file swap so lock contention or concurrent user edits fail
    // cleanly before live config switches.
    const ssDir = join(state, 'shared-skills');
    let ssLock: Awaited<ReturnType<typeof acquireNativeLock>> = null;
    if (pendingCleanupRecord) {
      preflightRecallCursorsAt(state);
      assertNoSymlinks(ssDir);
      if (existsSync(ssDir)) {
        const st = lstatSync(ssDir);
        if (!st.isDirectory() || st.isSymbolicLink()) {
          throw new Error('configuration_conflict: shared-skills path is not a regular directory');
        }
        ssLock = await acquireNativeLock(join(ssDir, 'adapter.lock'), { timeoutMs: 5000 });
        if (!ssLock) {
          throw new Error('configuration_conflict: another shared-skills update is in progress; retry after it finishes');
        }
        collectVerifiedSharedSkills(ssDir);
      }
    }

    try {
      const snapshots = snapshotFiles([
        ...files.map(file => ({ target: confinedPath(root, file.path), defaultMode: file.mode })),
        { target: receiptPath, defaultMode: 0o600 },
      ]);
      // Keep the committed prior identity in the 'prepared' journal until
      // .gbrain/config.json is atomically on disk, so an interruption before
      // the config write never leaves receipt=B paired with config=A.
      const receipt: {
        [key: string]: unknown;
        root: string;
        launcher: string;
        config_path: string;
        status: string;
        native_instructions: string;
        brain_first_instructions: string;
        skill_loading: SkillLoading;
        owned_files: Record<string, string>;
        pending_files: Record<string, { before: string | null; after: string }>;
        pending_principal_cleanup?: PendingPrincipalCleanup;
        replaced_at?: string;
      } = {
        ...common,
        ...(hasExistingInstall && isPrincipalChange ? { client_id: prior.client_id, mcp_url: prior.mcp_url } : {}),
        root, launcher, config_path: configPath, status: 'prepared',
        native_instructions: 'pending', brain_first_instructions: brainFirst, skill_loading: skillLoading,
        owned_files: owned, pending_files: pending,
        ...(pendingCleanupRecord ? { pending_principal_cleanup: pendingCleanupRecord, replaced_at: pendingCleanupRecord.started_at } : {}),
        ...(!pendingCleanupRecord && typeof prior.replaced_at === 'string' ? { replaced_at: prior.replaced_at } : {}),
      };
      const save = () => privateWrite(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      try {
        save();
        for (const file of files) {
          const target = confinedPath(root, file.path);
          pending[file.path] = { before: existsSync(target) ? sha256(readFileSync(target)) : null, after: sha256(file.text) }; save();
          privateWrite(target, file.text, file.mode);
          if (file.path === '.gbrain/config.json') {
            receipt.client_id = c.client_id;
            receipt.mcp_url = c.mcp_url;
          }
          owned[file.path] = pending[file.path].after; delete pending[file.path]; save();
        }
        receipt.status = 'installed'; save();
      } catch (error) {
        restoreSnapshot(snapshots);
        throw error;
      }

      // Fresh installs verify through the newly installed live launcher so enrollment
      // (status: 'installed') and connectivity (verification.status) stay distinct.
      if (shouldVerify && !hasExistingInstall) {
        verification = await verifyInstalledLauncher(launcher, c, timeoutMs, join(state, 'remote-tokens'));
      }

      let replaced: ThinClientReplaceReceipt | undefined;
      if (pendingCleanupRecord && verification.status !== 'failed') {
        const recallCursorsCleared = clearRecallCursorsAt(state);
        const sharedSkillsCleaned = ssLock ? removeVerifiedSharedSkillsUnderLock(ssDir) : false;
        dropCachedTokenByKey(state, stalePriorTokenKey);
        dropCachedTokenByKey(state, pendingCleanupRecord.prior_token_cache_key);
        delete receipt.pending_principal_cleanup;
        save();
        const revokePrior = `gbrain mcp admin revoke ${shellQuote(pendingCleanupRecord.prior_client_id)} --url ${shellQuote(pendingCleanupRecord.prior_mcp_url)} --admin-token-file <owner-admin-token-file>`;
        replaced = {
          prior_client_id: pendingCleanupRecord.prior_client_id,
          prior_mcp_url: pendingCleanupRecord.prior_mcp_url,
          recall_cursors_cleared: recallCursorsCleared,
          shared_skills_cleaned: sharedSkillsCleaned,
          revoke_prior_client: revokePrior,
        };
      }
      return { ...receipt, verification, ...(replaced ? { replaced } : {}) };
    } finally {
      if (ssLock) await ssLock.release();
    }
  } finally { lock.release(); }
}
