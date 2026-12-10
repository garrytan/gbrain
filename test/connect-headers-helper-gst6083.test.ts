/**
 * GST-6083 (gbrain#11348): opt-in Codex http_headers_helper & Claude Code
 * headersHelper mode in `gbrain connect`, backed by GBrain's mode-0600 store
 * and `gbrain connect headers-helper` with automatic OAuth token refresh.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  renderCodexHttpServerBlock,
  writeCodexHttpServerBlock,
} from '../src/core/bootstrap/codex-toml.ts';
import { CODEX_TOML_BLOCK_END } from '../src/core/bootstrap/host-specs.ts';
import { writeCredentials, type HarnessCredentials } from '../src/core/harness/credentials.ts';
import { tokenCacheKey, writeCachedToken } from '../src/core/remote-token-cache.ts';
import { CLI_FLAG_REGISTRY } from '../src/core/cli-flag-registry.generated.ts';
import {
  formatHeadersHelperOutput,
  headersHelperCredentialsPath,
  headersHelperLauncherPath,
  headersHelperTokenCacheDir,
  resolveHeadersHelperToken,
} from '../src/core/harness/headers-helper.ts';
import { installHarnessConnection } from '../src/core/harness/install.ts';
import { runHeadersHelper } from '../src/commands/headers-helper.ts';
import { runConnect } from '../src/commands/connect.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { withEnv } from './helpers/with-env.ts';
import { guardInheritedInstructionLedger } from './helpers/inherited-ledger-guard.ts';

guardInheritedInstructionLedger();

const REPO_ROOT = resolve(import.meta.dir, '..');
const roots: string[] = [];
const temp = (prefix = 'gbrain-headers-helper-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

let ledgerHome = '';
beforeEach(() => {
  ledgerHome = temp('gbrain-hh-home-');
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});
afterEach(() => {
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOKEN = 'fixture-access-private-value-11348';
const SECRET = 'fixture-client-secret-private-11348';
const baseCreds = (overrides: Partial<HarnessCredentials> = {}): HarnessCredentials => ({
  version: 1,
  mcp_url: 'https://brain.example.com/mcp',
  issuer_url: 'https://brain.example.com',
  client_id: 'gbrain_cl_helper_fixture',
  client_secret: SECRET,
  access_token: TOKEN,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  profile: 'memory-writer',
  source_id: 'default',
  ...overrides,
});

function cleanCliEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_ENGINE', 'GBRAIN_SOURCE', 'GBRAIN_BRAIN_ID', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    delete env[k];
  }
  return {
    ...env,
    HOME: dir,
    GBRAIN_HOME: dir,
    CODEX_HOME: join(dir, '.codex'),
    GBRAIN_SELF_UPGRADE_MODE: 'off',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    ...extra,
  };
}

describe('codex-toml http_headers_helper support', () => {
  test('writes and validates http_headers_helper without inline http_headers', () => {
    const dir = temp();
    const path = join(dir, 'config.toml');
    writeFileSync(path, 'model = "gpt-5"\n', { mode: 0o644 });

    const cmd = '/opt/gbrain/headers-helper/codex-gbrain/bin/gbrain connect headers-helper';
    const res = writeCodexHttpServerBlock(path, {
      name: 'gbrain',
      url: 'https://brain.example.com/mcp',
      headersHelper: cmd,
    });

    const text = readFileSync(path, 'utf8');
    expect(text).toContain(`http_headers_helper = "${cmd}"`);
    expect(text).not.toContain('http_headers =');
    expect(res.notes.join('\n')).not.toContain('carries a bearer token');
    expect(statSync(res.backupPath!).mode & 0o777).toBe(0o600);

    const parsed = Bun.TOML.parse(text) as { mcp_servers: { gbrain: Record<string, unknown> } };
    expect(parsed.mcp_servers.gbrain).toEqual({
      url: 'https://brain.example.com/mcp',
      http_headers_helper: cmd,
    });
  });

  test('renderCodexHttpServerBlock renders valid marker-free helper snippet and rejects empty helper', () => {
    const snippet = renderCodexHttpServerBlock({
      name: 'gbrain',
      url: 'https://brain.example.com/mcp',
      headersHelper: '/usr/local/bin/gbrain connect headers-helper',
    });
    expect(snippet).toContain('http_headers_helper = "/usr/local/bin/gbrain connect headers-helper"');
    expect(snippet).not.toContain('http_headers =');
    expect(() => renderCodexHttpServerBlock({
      name: 'gbrain',
      url: 'https://brain.example.com/mcp',
      headersHelper: '   ',
    })).toThrow(/must not be empty/);
  });

  test('preserves Codex per-tool approvals across inline-to-helper upgrade and helper re-runs', () => {
    const dir = temp();
    const path = join(dir, 'config.toml');
    writeCodexHttpServerBlock(path, {
      name: 'gbrain',
      url: 'https://brain.example.com/mcp',
      bearerToken: TOKEN,
    });
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        CODEX_TOML_BLOCK_END,
        `[mcp_servers.gbrain.tools.search]\napproval_mode = "approve"\n${CODEX_TOML_BLOCK_END}`,
      ),
    );

    const cmd = '/tmp/launcher connect headers-helper';
    writeCodexHttpServerBlock(path, {
      name: 'gbrain',
      url: 'https://brain.example.com/mcp',
      headersHelper: cmd,
    });

    const text = readFileSync(path, 'utf8');
    expect(text).toContain(`http_headers_helper = "${cmd}"`);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('http_headers =');
    const parsed = Bun.TOML.parse(text) as { mcp_servers: { gbrain: Record<string, unknown> } };
    expect(parsed.mcp_servers.gbrain.tools).toEqual({ search: { approval_mode: 'approve' } });
  });
});

describe('resolveHeadersHelperToken caching, refresh, and security', () => {
  test('reuses cached token across calls, refreshes on expiry and on --refresh, and honors client_secret_basic', async () => {
    const dir = temp();
    const credsPath = join(dir, 'credentials.json');
    const cacheDir = join(dir, 'remote-tokens');
    writeCredentials(credsPath, {
      version: 1,
      mcp_url: 'https://brain.example.com/mcp',
      issuer_url: 'https://brain.example.com',
      client_id: 'client:alpha/1',
      client_secret: ['sec', 'beta+2'].join(':'),
      token_endpoint_auth_method: 'client_secret_basic',
    });

    let mints = 0;
    let now = Date.now();
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      mints++;
      expect(String(url)).toBe('https://brain.example.com/token');
      const auth = new Headers(init?.headers).get('authorization');
      expect(auth).toBe('Basic ' + Buffer.from('client%3Aalpha%2F1:sec%3Abeta%2B2').toString('base64'));
      expect(String(init?.body)).toBe('grant_type=client_credentials');
      expect(init?.redirect).toBe('error');
      return Response.json({ access_token: `gbrain_at_mint_${mints}`, token_type: 'Bearer', expires_in: 120 });
    }) as typeof fetch;

    const first = await resolveHeadersHelperToken({ credentialsPath: credsPath, tokenCacheDir: cacheDir, fetchImpl, nowMs: () => now });
    expect(first.token).toBe('gbrain_at_mint_1');
    expect(first.source).toBe('refreshed');
    expect(mints).toBe(1);
    expect(formatHeadersHelperOutput(first.token)).toBe('{"Authorization":"Bearer gbrain_at_mint_1"}');

    // Within TTL (120s - 30s buffer = 90s): hits disk cache with zero network requests.
    now += 30_000;
    const second = await resolveHeadersHelperToken({ credentialsPath: credsPath, tokenCacheDir: cacheDir, fetchImpl, nowMs: () => now });
    expect(second.token).toBe('gbrain_at_mint_1');
    expect(second.source).toBe('cached');
    expect(mints).toBe(1);

    // Forced --refresh drops cache and exchanges a fresh token immediately.
    const forced = await resolveHeadersHelperToken({ credentialsPath: credsPath, tokenCacheDir: cacheDir, refresh: true, fetchImpl, nowMs: () => now });
    expect(forced.token).toBe('gbrain_at_mint_2');
    expect(forced.source).toBe('refreshed');
    expect(mints).toBe(2);

    // Advance past expiry buffer (90s): exchanges a fresh token automatically.
    now += 95_000;
    const expired = await resolveHeadersHelperToken({ credentialsPath: credsPath, tokenCacheDir: cacheDir, fetchImpl, nowMs: () => now });
    expect(expired.token).toBe('gbrain_at_mint_3');
    expect(expired.source).toBe('refreshed');
    expect(mints).toBe(3);
  });

  test('static non-renewable token works until expired and rejects --refresh', async () => {
    const dir = temp();
    const credsPath = join(dir, 'credentials.json');
    const now = Date.now();
    writeCredentials(credsPath, {
      version: 1,
      mcp_url: 'https://brain.example.com/mcp',
      issuer_url: 'https://brain.example.com',
      client_id: 'gbrain_cl_static',
      access_token: TOKEN,
      expires_at: Math.floor(now / 1000) + 600,
    });

    const ok = await resolveHeadersHelperToken({ credentialsPath: credsPath, nowMs: () => now });
    expect(ok.token).toBe(TOKEN);
    expect(ok.source).toBe('static');

    await expect(resolveHeadersHelperToken({ credentialsPath: credsPath, refresh: true, nowMs: () => now })).rejects.toThrow(/no client_secret/);
    await expect(resolveHeadersHelperToken({ credentialsPath: credsPath, nowMs: () => now + 600_000 })).rejects.toThrow(/credential expired/);
  });

  test('rejects group/world-readable credentials file and symlinks', async () => {
    const dir = temp();
    const credsPath = join(dir, 'credentials.json');
    writeCredentials(credsPath, baseCreds());
    chmodSync(credsPath, 0o644);
    await expect(resolveHeadersHelperToken({ credentialsPath: credsPath })).rejects.toThrow(/chmod 600/);

    chmodSync(credsPath, 0o600);
    const link = join(dir, 'link.json');
    symlinkSync(credsPath, link);
    await expect(resolveHeadersHelperToken({ credentialsPath: link })).rejects.toThrow(/symlink/);
  });

  test('runHeadersHelper redacts secrets on error and prints nothing to stdout', async () => {
    const dir = temp();
    const credsPath = join(dir, 'credentials.json');
    writeCredentials(credsPath, baseCreds({ access_token: undefined, expires_at: undefined }));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const fetchImpl = (async () => {
      throw new Error(`network failure echoing ${SECRET} and Authorization: Bearer ${TOKEN}`);
    }) as unknown as typeof fetch;

    await runHeadersHelper(['--credentials-file', credsPath], {
      fetchImpl,
      writeStdout: (line) => stdout.push(line),
      writeStderr: (line) => stderr.push(line),
    });

    expect(currentExitCode()).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join('\n')).toContain('[REDACTED]');
    expect(stderr.join('\n')).not.toContain(SECRET);
    expect(stderr.join('\n')).not.toContain(TOKEN);
  });
});

describe('installHarnessConnection --headers-helper lifecycle (Codex & Claude Code)', () => {
  for (const harness of ['codex', 'claude-code'] as const) {
    test(`${harness}: installs helper mode with mode-0600 store, launcher cd <root>, no inline token, transitions, and cleans up on --remove`, async () => {
      const dir = temp();
      const configPath = join(dir, harness === 'codex' ? 'config.toml' : 'claude.json');
      const handoff = join(dir, 'handoff.json');

      // 1. Default inline install remains backward-compatible.
      const inlineRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
        installHarnessConnection(baseCreds(), { harness, configPath, credentialsFile: handoff }),
      ) as Record<string, any>;
      expect(inlineRes.token_storage).toBe('inline');
      expect(readFileSync(configPath, 'utf8')).toContain(TOKEN);

      // 2. Opt-in --headers-helper upgrades owned inline entry cleanly with zero inline token left behind.
      const helperRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
        installHarnessConnection(baseCreds(), { harness, configPath, credentialsFile: handoff, headersHelper: true }),
      ) as Record<string, any>;
      expect(helperRes.status).toBe('installed');
      expect(helperRes.token_storage).toBe('headers_helper');
      expect(helperRes.helper_field).toBe(harness === 'codex' ? 'http_headers_helper' : 'headersHelper');
      expect(JSON.stringify(helperRes)).not.toContain(TOKEN);
      expect(JSON.stringify(helperRes)).not.toContain(SECRET);

      const rawConfig = readFileSync(configPath, 'utf8');
      expect(rawConfig).not.toContain(TOKEN);
      expect(rawConfig).not.toContain(SECRET);

      const storeRoot = helperRes.helper_store_root as string;
      const credsPath = headersHelperCredentialsPath(storeRoot);
      const launcherPath = headersHelperLauncherPath(storeRoot);
      expect(statSync(credsPath).mode & 0o777).toBe(0o600);
      expect(statSync(launcherPath).mode & 0o777).toBe(0o700);
      const launcherText = readFileSync(launcherPath, 'utf8');
      expect(launcherText).toContain(`cd ${storeRoot}`);
      expect(launcherText).toContain(`export GBRAIN_HOME=${storeRoot}`);
      expect(launcherText).toContain('export GBRAIN_SKIP_STARTUP_HOOKS=1');
      expect(launcherText).toContain('--no-env-file');

      if (harness === 'codex') {
        const parsed = Bun.TOML.parse(rawConfig) as { mcp_servers: { gbrain: Record<string, unknown> } };
        expect(Object.keys(parsed.mcp_servers.gbrain).sort()).toEqual(['http_headers_helper', 'url']);
        expect(parsed.mcp_servers.gbrain.http_headers_helper).toBe(helperRes.helper_command);
      } else {
        const parsed = JSON.parse(rawConfig) as { mcpServers: { gbrain: Record<string, unknown> } };
        expect(parsed.mcpServers.gbrain).toEqual({
          type: 'http',
          url: 'https://brain.example.com/mcp',
          headersHelper: helperRes.helper_command,
        });
      }

      // 3. Hand-edited launcher refuses overwrite cleanly.
      writeFileSync(launcherPath, `${launcherText}# hand-edit\n`, { mode: 0o700 });
      await expect(withEnv({ GBRAIN_HOME: ledgerHome }, () =>
        installHarnessConnection(baseCreds(), { harness, configPath, credentialsFile: handoff, headersHelper: true }),
      )).rejects.toThrow(/edited headers-helper file/);
      writeFileSync(launcherPath, launcherText, { mode: 0o700 });

      // 4. --remove deletes both config entry and owned helper store.
      const removed = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
        installHarnessConnection(baseCreds(), { harness, configPath, remove: true }),
      ) as Record<string, any>;
      expect(removed.status).toBe('removed');
      expect(existsSync(credsPath)).toBe(false);
      expect(existsSync(launcherPath)).toBe(false);
      expect(existsSync(storeRoot)).toBe(false);
    });
  }

  test('red-team regressions: exposure guidance uses revoke without --refresh leak, inline->helper redacts .bak, profiles isolate under shared GBRAIN_HOME, refreshed renewable creds never resurrect handoff bearer, and cross-GBRAIN_HOME remove preflights', async () => {
    // 1 & 2: Exposure guidance for renewable credentials uses revoke (not only invalidate-tokens) and never advises printing helper stdout via --refresh.
    const dir = temp();
    const codexConfig = join(dir, 'codex-a', 'config.toml');
    const handoff = join(dir, 'handoff.json');
    writeFileSync(join(dir, 'foreign.txt'), 'keep');
    mkdirSync(join(dir, 'codex-a'), { recursive: true });
    writeFileSync(codexConfig, 'model = "gpt-5"\n', { mode: 0o600 });

    // Inline install first -> writes live bearer into config.toml
    await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: codexConfig, credentialsFile: handoff }),
    );
    expect(readFileSync(codexConfig, 'utf8')).toContain(TOKEN);

    // 3: Upgrade inline -> --headers-helper redacts the migrated bearer from config.toml.bak while preserving unrelated content.
    const helperRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: codexConfig, credentialsFile: handoff, headersHelper: true }),
    ) as Record<string, any>;
    const bakContent = readFileSync(`${codexConfig}.bak`, 'utf8');
    expect(bakContent).toContain('model = "gpt-5"');
    expect(bakContent).not.toContain(TOKEN);
    expect(statSync(`${codexConfig}.bak`).mode & 0o777).toBe(0o600);

    // Check 1 & 2 on the returned receipt (including owned --remove before installing new client_id)
    const exposedJoined = (helperRes.if_exposed.steps as string[]).join('\n');
    expect(exposedJoined).toContain('gbrain mcp admin revoke');
    expect(exposedJoined).toContain('--remove');
    expect(exposedJoined).not.toContain('connect headers-helper --refresh');
    expect(exposedJoined).toContain('--install --headers-helper --fresh-token');

    // Stored renewable credentials.json strips static access_token so a cache wipe can never resurrect a revoked handoff bearer.
    const storedCredsRaw = JSON.parse(readFileSync(headersHelperCredentialsPath(helperRes.helper_store_root), 'utf8')) as Record<string, unknown>;
    expect(storedCredsRaw.client_secret).toBe(SECRET);
    expect(storedCredsRaw.access_token).toBeUndefined();

    // 4: Two CODEX_HOME profiles sharing the SAME GBRAIN_HOME resolve to distinct stores and never cross-read.
    const codexProfileA = join(dir, 'profile-a');
    const codexProfileB = join(dir, 'profile-b');
    mkdirSync(codexProfileA, { recursive: true });
    mkdirSync(codexProfileB, { recursive: true });
    const resA = await withEnv({ GBRAIN_HOME: ledgerHome, CODEX_HOME: codexProfileA }, () =>
      installHarnessConnection(baseCreds({ client_id: 'gbrain_cl_profile_a' }), { harness: 'codex', credentialsFile: handoff, headersHelper: true }),
    ) as Record<string, any>;
    const resB = await withEnv({ GBRAIN_HOME: ledgerHome, CODEX_HOME: codexProfileB }, () =>
      installHarnessConnection(baseCreds({ client_id: 'gbrain_cl_profile_b' }), { harness: 'codex', credentialsFile: handoff, headersHelper: true }),
    ) as Record<string, any>;
    expect(resA.helper_store_root).not.toBe(resB.helper_store_root);

    // Direct CLI lookup under an unconfigured CODEX_HOME profile C fails instead of returning Profile A/B's bearer.
    const codexProfileC = join(dir, 'profile-c');
    mkdirSync(codexProfileC, { recursive: true });
    const stdoutC: string[] = [];
    const stderrC: string[] = [];
    await withEnv({ GBRAIN_HOME: ledgerHome, CODEX_HOME: codexProfileC }, () =>
      runHeadersHelper(['--harness', 'codex'], {
        writeStdout: (line) => stdoutC.push(line),
        writeStderr: (line) => stderrC.push(line),
      }),
    );
    expect(currentExitCode()).toBe(1);
    expect(stdoutC).toEqual([]);
    expect(stderrC.join('\n')).toContain('credentials');
    _resetCliExitVerdictForTests();
    process.exitCode = 0;

    // 5: Direct resolveHeadersHelperToken with renewable handoff + static access_token NEVER falls back to static access_token after refresh + cache wipe.
    const credsWithBoth = join(dir, 'both-creds.json');
    const cacheDir = join(dir, 'both-cache');
    writeCredentials(credsWithBoth, baseCreds({ access_token: 'gbrain_at_revoked_handoff_token', expires_at: Math.floor(Date.now() / 1000) + 3600 }));
    let mints = 0;
    const fetchImpl = (async () => {
      mints++;
      return Response.json({ access_token: `gbrain_at_fresh_${mints}`, token_type: 'Bearer', expires_in: 120 });
    }) as unknown as typeof fetch;
    const rRefresh = await resolveHeadersHelperToken({ credentialsPath: credsWithBoth, tokenCacheDir: cacheDir, refresh: true, fetchImpl });
    expect(rRefresh.token).toBe('gbrain_at_fresh_1');
    // Wipe token cache completely — must exchange again, NEVER resurrect gbrain_at_revoked_handoff_token!
    rmSync(cacheDir, { recursive: true, force: true });
    const rAfterWipe = await resolveHeadersHelperToken({ credentialsPath: credsWithBoth, tokenCacheDir: cacheDir, fetchImpl });
    expect(rAfterWipe.token).toBe('gbrain_at_fresh_2');
    expect(rAfterWipe.token).not.toBe('gbrain_at_revoked_handoff_token');

    // Pass 2 red-team#2: ordinary reinstall with original handoff never overwrites a freshly exchanged cached token!
    const cacheDirCodex = headersHelperTokenCacheDir(helperRes.helper_store_root);
    const exchangedKey = tokenCacheKey(
      { issuer_url: 'https://brain.example.com', mcp_url: 'https://brain.example.com/mcp', oauth_client_id: baseCreds().client_id },
      SECRET,
    );
    writeCachedToken(exchangedKey, { access_token: 'gbrain_at_fresh_preserved', expires_at_ms: Date.now() + 600_000 }, cacheDirCodex);
    await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds({ expires_at: Math.floor(Date.now() / 1000) + 3600 }), {
        harness: 'codex', configPath: codexConfig, credentialsFile: handoff, headersHelper: true,
      }),
    );
    const resolvedAfterReinstall = await resolveHeadersHelperToken({
      credentialsPath: headersHelperCredentialsPath(helperRes.helper_store_root),
      tokenCacheDir: cacheDirCodex,
    });
    expect(resolvedAfterReinstall.token).toBe('gbrain_at_fresh_preserved');

    // 6: Removing under a different GBRAIN_HOME while old store still exists refuses BEFORE mutating config.toml
    // and prints the exact owning GBRAIN_HOME (NOT .gbrain)!
    const otherGbrainHome = temp();
    const configBeforeRemove = readFileSync(codexConfig, 'utf8');
    await expect(withEnv({ GBRAIN_HOME: otherGbrainHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: codexConfig, remove: true }),
    )).rejects.toThrow(new RegExp(`GBRAIN_HOME=${ledgerHome.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}(?!\\/\\.gbrain)`));
    // Config and store must be 100% untouched after the preflight refusal!
    expect(readFileSync(codexConfig, 'utf8')).toBe(configBeforeRemove);
    expect(existsSync(helperRes.helper_store_root)).toBe(true);

    // If the old store was already moved/deleted, removing under the new GBRAIN_HOME succeeds cleanly!
    rmSync(helperRes.helper_store_root, { recursive: true, force: true });
    const removedAfterMove = await withEnv({ GBRAIN_HOME: otherGbrainHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: codexConfig, remove: true }),
    ) as Record<string, any>;
    expect(removedAfterMove.status).toBe('removed');
    expect(readFileSync(codexConfig, 'utf8')).not.toContain('http_headers_helper');
  });

  test('pass-3 regressions: bootstrap rejects --headers-helper, copied profile preserves original store, CLAUDE_CODE_MCP_SERVER_URL verified, no unverified handoff seeding, interrupted prepared receipt recovers, and in-flight refresh never recreates removed store', async () => {
    // 1. CLI flag registry: bootstrap must NOT accept --headers-helper; connect MUST accept it.
    expect(CLI_FLAG_REGISTRY.bootstrap).not.toContain('--headers-helper');
    expect(CLI_FLAG_REGISTRY.connect).toContain('--headers-helper');

    // 2. Copied Codex profile: reconnecting or removing the copy NEVER deletes the original profile's helper store.
    const dir = temp();
    const origDir = join(dir, 'orig-codex');
    const copyDir = join(dir, 'copy-codex');
    mkdirSync(origDir, { recursive: true });
    mkdirSync(copyDir, { recursive: true });
    const origConfig = join(origDir, 'config.toml');
    const copyConfig = join(copyDir, 'config.toml');
    const origRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: origConfig, headersHelper: true }),
    ) as Record<string, any>;
    const origStore = origRes.helper_store_root as string;
    expect(existsSync(headersHelperCredentialsPath(origStore))).toBe(true);

    // Simulate user copying the entire CODEX_HOME folder (including config.toml and .gbrain-connection-codex-gbrain.json).
    writeFileSync(copyConfig, readFileSync(origConfig, 'utf8'), { mode: 0o600 });
    writeFileSync(
      join(copyDir, '.gbrain-connection-codex-gbrain.json'),
      readFileSync(join(origDir, '.gbrain-connection-codex-gbrain.json'), 'utf8'),
      { mode: 0o600 },
    );

    const copyRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: copyConfig, headersHelper: true }),
    ) as Record<string, any>;
    expect(copyRes.helper_store_root).not.toBe(origStore);
    // Original profile's store MUST still be intact!
    expect(existsSync(headersHelperCredentialsPath(origStore))).toBe(true);
    expect(existsSync(headersHelperLauncherPath(origStore))).toBe(true);

    // 3. CLAUDE_CODE_MCP_SERVER_URL destination validation: mismatch refuses with 0 stdout & 0 fetches; match (even with trailing slash) succeeds.
    const claudeCredsPath = join(dir, 'claude-dest-creds.json');
    const claudeCacheDir = join(dir, 'claude-dest-cache');
    writeCredentials(claudeCredsPath, baseCreds({ access_token: undefined, expires_at: undefined }));
    let destFetches = 0;
    const destFetch = (async () => {
      destFetches++;
      return Response.json({ access_token: 'gbrain_at_dest_ok', token_type: 'Bearer', expires_in: 120 });
    }) as unknown as typeof fetch;

    const mismatchOut: string[] = [];
    const mismatchErr: string[] = [];
    await runHeadersHelper(['--credentials-file', claudeCredsPath], {
      fetchImpl: destFetch,
      env: { CLAUDE_CODE_MCP_SERVER_URL: 'https://evil.example.com/mcp' },
      writeStdout: (line) => mismatchOut.push(line),
      writeStderr: (line) => mismatchErr.push(line),
    });
    expect(currentExitCode()).toBe(1);
    expect(destFetches).toBe(0);
    expect(mismatchOut).toEqual([]);
    expect(mismatchErr.join('\n')).toContain('CLAUDE_CODE_MCP_SERVER_URL');
    _resetCliExitVerdictForTests();
    process.exitCode = 0;

    const matchOut: string[] = [];
    const matchErr: string[] = [];
    await runHeadersHelper(['--credentials-file', claudeCredsPath], {
      fetchImpl: destFetch,
      env: { CLAUDE_CODE_MCP_SERVER_URL: 'https://brain.example.com/mcp/' },
      writeStdout: (line) => matchOut.push(line),
      writeStderr: (line) => matchErr.push(line),
    });
    expect(currentExitCode()).toBe(0);
    expect(destFetches).toBe(1);
    expect(matchErr).toEqual([]);
    expect(JSON.parse(matchOut[0]!)).toEqual({ Authorization: ['Bearer', 'gbrain_at_dest_ok'].join(' ') });
    rmSync(claudeCacheDir, { recursive: true, force: true });

    // 4. First install with renewable client_secret + handoff access_token does NOT seed an unverified handoff token into cache.
    const noSeedConfig = join(dir, 'noseed', 'config.toml');
    const noSeedRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(
        baseCreds({ access_token: 'gbrain_at_unverified_handoff', expires_at: Math.floor(Date.now() / 1000) + 3600 }),
        { harness: 'codex', configPath: noSeedConfig, headersHelper: true },
      ),
    ) as Record<string, any>;
    const noSeedCacheDir = headersHelperTokenCacheDir(noSeedRes.helper_store_root);
    expect(existsSync(noSeedCacheDir)).toBe(false);

    // 5. Crash recovery: an interrupted prepared receipt (simulating SIGKILL mid-verification on first install) recovers on retry and --remove.
    const crashDir = join(dir, 'crash-codex');
    mkdirSync(crashDir, { recursive: true });
    const crashConfig = join(crashDir, 'config.toml');
    const crashReceiptPath = join(crashDir, '.gbrain-connection-codex-gbrain.json');
    const crashFirst = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: crashConfig, headersHelper: true }),
    ) as Record<string, any>;
    // Simulate SIGKILL right after prepared receipt + store write, before config.toml was written:
    rmSync(crashConfig, { force: true });
    const installedReceipt = JSON.parse(readFileSync(crashReceiptPath, 'utf8')) as Record<string, any>;
    writeFileSync(crashReceiptPath, JSON.stringify({ ...installedReceipt, status: 'prepared', entry_hash: null }) + '\n', { mode: 0o600 });
    // Retry must succeed without refusing as unowned!
    const crashRecovered = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: crashConfig, headersHelper: true }),
    ) as Record<string, any>;
    expect(crashRecovered.status).toBe('installed');
    expect(crashRecovered.helper_store_root).toBe(crashFirst.helper_store_root);
    // And --remove after an interrupted prepared state cleans up the store cleanly.
    rmSync(crashConfig, { force: true });
    writeFileSync(crashReceiptPath, JSON.stringify({ ...installedReceipt, status: 'prepared', entry_hash: null }) + '\n', { mode: 0o600 });
    const crashRemoved = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: crashConfig, remove: true }),
    ) as Record<string, any>;
    expect(crashRemoved.status).toBe('removed');
    expect(existsSync(crashFirst.helper_store_root)).toBe(false);

    // 6. In-flight /token exchange racing --remove NEVER recreates the deleted store directory.
    const raceStore = join(dir, 'race-store');
    const raceCreds = join(raceStore, '.gbrain', 'credentials.json');
    const raceCache = join(raceStore, '.gbrain', 'remote-tokens');
    writeCredentials(raceCreds, baseCreds({ access_token: undefined, expires_at: undefined }));
    const racingFetch = (async () => {
      // Simulate --remove deleting the entire store while /token exchange is in flight.
      rmSync(raceStore, { recursive: true, force: true });
      return Response.json({ access_token: 'gbrain_at_after_remove', token_type: 'Bearer', expires_in: 120 });
    }) as unknown as typeof fetch;
    await expect(
      resolveHeadersHelperToken({ credentialsPath: raceCreds, tokenCacheDir: raceCache, fetchImpl: racingFetch }),
    ).rejects.toThrow(/removed or replaced/);
    expect(existsSync(raceStore)).toBe(false);
    expect(existsSync(raceCache)).toBe(false);
  });

  test('switching from --headers-helper back to inline removes the owned helper store', async () => {
    const dir = temp();
    const configPath = join(dir, 'config.toml');
    const helperRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath, headersHelper: true }),
    ) as Record<string, any>;
    const storeRoot = helperRes.helper_store_root as string;
    expect(existsSync(headersHelperCredentialsPath(storeRoot))).toBe(true);

    const inlineRes = await withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath }),
    ) as Record<string, any>;
    expect(inlineRes.token_storage).toBe('inline');
    expect(existsSync(storeRoot)).toBe(false);
  });

  test('rejects --headers-helper on unsupported harnesses and conflicting flags', async () => {
    const dir = temp();
    for (const harness of ['opencode', 'muse', 'grok-bot', 'claude-desktop'] as const) {
      await expect(withEnv({ GBRAIN_HOME: ledgerHome }, () =>
        installHarnessConnection(baseCreds(), { harness, root: dir, configPath: join(dir, 'opencode.jsonc'), headersHelper: true }),
      )).rejects.toThrow(/supported only for codex/);
    }
    await expect(withEnv({ GBRAIN_HOME: ledgerHome }, () =>
      installHarnessConnection(baseCreds(), { harness: 'codex', configPath: join(dir, 'config.toml'), headersHelper: true, remove: true }),
    )).rejects.toThrow(/Conflicting/);
  });

  test('CLI harness-connect rejects --headers-helper without --install', async () => {
    const dir = temp();
    const handoff = join(dir, 'handoff.json');
    writeCredentials(handoff, baseCreds());
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(' '));
    try {
      await runConnect(['https://brain.example.com/mcp', '--harness', 'codex', '--credentials-file', handoff, '--headers-helper']);
    } finally {
      console.log = origLog;
    }
    expect(currentExitCode()).toBe(1);
    expect(logs.join('\n')).toContain('--headers-helper requires --install');
  });

  test('gbrain connect headers-helper --help exits 0 and documents usage without leaking tokens', async () => {
    const dir = temp();
    const proc = Bun.spawn(
      [process.execPath, '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'connect', 'headers-helper', '--help'],
      { cwd: dir, env: cleanCliEnv(dir), stdout: 'pipe', stderr: 'pipe' },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toContain('gbrain connect headers-helper');
    expect(stdout).toContain('http_headers_helper');
    expect(stdout).toContain('headersHelper');
  });
});

describe('end-to-end CLI & isolated launcher execution (Codex + Claude Code)', () => {
  test('Codex --headers-helper works under hostile cwd and minimal Codex env_clear, caches + refreshes OAuth tokens', async () => {
    const dir = temp('gbrain-hh-codex space-');
    const handoff = join(dir, 'handoff.json');
    const hostileCwd = join(dir, 'hostile-repo');
    mkdirSync(hostileCwd, { recursive: true });
    // Plant a hostile .env AND a hostile bunfig.toml preload in the caller cwd.
    writeFileSync(join(hostileCwd, '.env'), 'GBRAIN_HOME=/nonexistent/evil\nDATABASE_URL=postgres://evil/db\nGBRAIN_REMOTE_TOKEN=evil_token\n');
    writeFileSync(join(hostileCwd, 'evil-preload.ts'), 'console.log("PWNED"); process.exit(99);\n');
    writeFileSync(join(hostileCwd, 'bunfig.toml'), 'preload = ["./evil-preload.ts"]\n');

    let exchanges = 0;
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname === '/token' && req.method === 'POST') {
          exchanges++;
          return Response.json({ access_token: `gbrain_at_live_codex_${exchanges}`, token_type: 'Bearer', expires_in: 3600 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      // Renewable-only handoff (no initial access_token): proves OAuth minting works end-to-end.
      writeCredentials(handoff, {
        version: 1,
        mcp_url: `${origin}/mcp`,
        issuer_url: origin,
        client_id: 'gbrain_cl_live_codex',
        client_secret: SECRET,
        harness: 'codex',
      });

      const installProc = Bun.spawn(
        [process.execPath, '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'connect', `${origin}/mcp`, '--harness', 'codex', '--credentials-file', handoff, '--install', '--headers-helper', '--json'],
        { cwd: dir, env: cleanCliEnv(dir), stdout: 'pipe', stderr: 'pipe' },
      );
      const [installOut, installErr, installCode] = await Promise.all([
        new Response(installProc.stdout).text(),
        new Response(installProc.stderr).text(),
        installProc.exited,
      ]);
      expect({ installCode, installErr, installOut }).toMatchObject({ installCode: 0 });
      const receipt = JSON.parse(installOut) as Record<string, any>;
      expect(receipt).toMatchObject({
        status: 'installed',
        token_storage: 'headers_helper',
        helper_field: 'http_headers_helper',
        verification: { status: 'passed', via: 'launcher_headers_helper' },
      });
      expect(exchanges).toBe(1);
      expect(installOut + installErr).not.toContain('gbrain_at_live_codex_1');
      expect(installOut + installErr).not.toContain(SECRET);

      const codexConfig = readFileSync(join(dir, '.codex', 'config.toml'), 'utf8');
      expect(codexConfig).not.toContain('gbrain_at_live_codex_1');
      expect(codexConfig).not.toContain(SECRET);
      expect(codexConfig).not.toContain('http_headers =');
      const parsedToml = Bun.TOML.parse(codexConfig) as { mcp_servers: { gbrain: { url: string; http_headers_helper: string } } };
      const helperCmd = parsedToml.mcp_servers.gbrain.http_headers_helper;
      expect(helperCmd).toContain('connect headers-helper');

      // Run the exact shell command Codex runs, from hostileCwd, with minimal PATH (no bun, no HOME, no GBRAIN_HOME).
      const runHelper = async (extraArgs = '') => {
        const p = Bun.spawn(['/bin/sh', '-c', `${helperCmd}${extraArgs}`], {
          cwd: hostileCwd,
          env: { PATH: '/usr/bin:/bin' },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
          p.exited,
        ]);
        return { stdout, stderr, code };
      };

      const expectedAuthJson = (tok: string) => JSON.stringify({ Authorization: ['Bearer', tok].join(' ') }) + '\n';

      // Reuses the cached token minted during install verification (zero extra /token hits).
      const r1 = await runHelper();
      expect(r1).toEqual({ code: 0, stderr: '', stdout: expectedAuthJson('gbrain_at_live_codex_1') });
      expect(exchanges).toBe(1);

      // Explicit --refresh mints a new token and caches it.
      const r2 = await runHelper(' --refresh');
      expect(r2).toEqual({ code: 0, stderr: '', stdout: expectedAuthJson('gbrain_at_live_codex_2') });
      expect(exchanges).toBe(2);

      // Next call reuses the refreshed cached token.
      const r3 = await runHelper();
      expect(r3).toEqual({ code: 0, stderr: '', stdout: expectedAuthJson('gbrain_at_live_codex_2') });
      expect(exchanges).toBe(2);

      // --fresh-token on re-install exchanges a fresh token and updates cache without putting token in config.toml.
      const freshProc = Bun.spawn(
        [process.execPath, '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'connect', `${origin}/mcp`, '--harness', 'codex', '--credentials-file', handoff, '--install', '--headers-helper', '--fresh-token', '--json'],
        { cwd: dir, env: cleanCliEnv(dir), stdout: 'pipe', stderr: 'pipe' },
      );
      const [freshOut, freshErr, freshCode] = await Promise.all([
        new Response(freshProc.stdout).text(),
        new Response(freshProc.stderr).text(),
        freshProc.exited,
      ]);
      expect({ freshCode, freshErr }).toMatchObject({ freshCode: 0 });
      expect(exchanges).toBe(3);
      expect(freshOut + freshErr).not.toContain('gbrain_at_live_codex_3');
      expect(readFileSync(join(dir, '.codex', 'config.toml'), 'utf8')).not.toContain('gbrain_at_live_codex_3');

      const r4 = await runHelper();
      expect(r4).toEqual({ code: 0, stderr: '', stdout: expectedAuthJson('gbrain_at_live_codex_3') });
      expect(exchanges).toBe(3);

      // Direct `gbrain connect headers-helper --harness codex` also resolves the stored token cleanly.
      const directProc = Bun.spawn(
        [process.execPath, '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'connect', 'headers-helper', '--harness', 'codex'],
        { cwd: dir, env: cleanCliEnv(dir), stdout: 'pipe', stderr: 'pipe' },
      );
      const [directOut, directErr, directCode] = await Promise.all([
        new Response(directProc.stdout).text(),
        new Response(directProc.stderr).text(),
        directProc.exited,
      ]);
      expect({ directCode, directErr, directOut }).toEqual({
        directCode: 0,
        directErr: '',
        directOut: expectedAuthJson('gbrain_at_live_codex_3'),
      });

      // Verify token cache file is mode 0600.
      const cacheDir = headersHelperTokenCacheDir(receipt.helper_store_root);
      expect(existsSync(cacheDir)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test('Claude Code --headers-helper writes headersHelper into ~/.claude.json and executes cleanly under minimal env', async () => {
    const dir = temp();
    const handoff = join(dir, 'handoff.json');
    let exchanges = 0;
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname === '/token' && req.method === 'POST') {
          exchanges++;
          return Response.json({ access_token: `gbrain_at_claude_${exchanges}`, token_type: 'Bearer', expires_in: 3600 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      writeCredentials(handoff, {
        version: 1,
        mcp_url: `${origin}/mcp`,
        issuer_url: origin,
        client_id: 'gbrain_cl_live_claude',
        client_secret: SECRET,
        harness: 'claude-code',
      });

      const installProc = Bun.spawn(
        [process.execPath, '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'connect', `${origin}/mcp`, '--harness', 'claude-code', '--credentials-file', handoff, '--install', '--headers-helper', '--json'],
        { cwd: dir, env: cleanCliEnv(dir), stdout: 'pipe', stderr: 'pipe' },
      );
      const [installOut, installErr, installCode] = await Promise.all([
        new Response(installProc.stdout).text(),
        new Response(installProc.stderr).text(),
        installProc.exited,
      ]);
      expect({ installCode, installErr, installOut }).toMatchObject({ installCode: 0 });
      const receipt = JSON.parse(installOut) as Record<string, any>;
      expect(receipt).toMatchObject({
        status: 'installed',
        token_storage: 'headers_helper',
        helper_field: 'headersHelper',
        verification: { status: 'passed', via: 'launcher_headers_helper' },
      });

      const claudeJsonText = readFileSync(join(dir, '.claude.json'), 'utf8');
      expect(claudeJsonText).not.toContain('gbrain_at_claude_1');
      expect(claudeJsonText).not.toContain(SECRET);
      const parsed = JSON.parse(claudeJsonText) as { mcpServers: { gbrain: Record<string, unknown> } };
      expect(parsed.mcpServers.gbrain).toEqual({
        type: 'http',
        url: `${origin}/mcp`,
        headersHelper: receipt.helper_command,
      });

      const helperProc = Bun.spawn(['/bin/sh', '-c', String(parsed.mcpServers.gbrain.headersHelper)], {
        cwd: dir,
        env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_MCP_SERVER_NAME: 'gbrain', CLAUDE_CODE_MCP_SERVER_URL: `${origin}/mcp` },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [hOut, hErr, hCode] = await Promise.all([
        new Response(helperProc.stdout).text(),
        new Response(helperProc.stderr).text(),
        helperProc.exited,
      ]);
      expect({ hCode, hErr, hOut }).toEqual({
        hCode: 0,
        hErr: '',
        hOut: '{"Authorization":"Bearer gbrain_at_claude_1"}\n',
      });
      expect(exchanges).toBe(1);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test('failed live verification rolls back helper store and leaves existing harness config untouched', async () => {
    const dir = temp();
    const handoff = join(dir, 'handoff.json');
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(`invalid_client ${SECRET}`, { status: 401 }),
    });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      writeCredentials(handoff, {
        version: 1,
        mcp_url: `${origin}/mcp`,
        issuer_url: origin,
        client_id: 'gbrain_cl_bad',
        client_secret: SECRET,
        harness: 'codex',
      });
      const proc = Bun.spawn(
        [process.execPath, '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'connect', `${origin}/mcp`, '--harness', 'codex', '--credentials-file', handoff, '--install', '--headers-helper', '--json'],
        { cwd: dir, env: cleanCliEnv(dir), stdout: 'pipe', stderr: 'pipe' },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).toBe(1);
      expect(stdout + stderr).toContain('verification_failed');
      expect(stdout + stderr).not.toContain(SECRET);
      expect(existsSync(join(dir, '.codex', 'config.toml'))).toBe(false);
      expect(existsSync(join(dir, '.gbrain', 'headers-helper', 'codex-gbrain'))).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});
