/**
 * On an MCP-only machine (no local ~/.gbrain/config.json, but an agent harness
 * reaches gbrain over remote HTTP MCP), noBrainError() must omit the automatic
 * `gbrain init` fix so an agent does not initialize an empty local shadow brain
 * beside the real remote brain (#10975).
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noBrainError } from '../src/core/engine-connect.ts';
import { planGraduation } from '../src/core/persistence/engine-graduation.ts';
import { withEnv } from './helpers/with-env.ts';
import { runCli } from './helpers/cli-spawn.ts';

function withIsolatedMachine<T>(fn: (dirs: { home: string; cwd: string }) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-no-brain-mcp-'));
  const home = join(root, 'home');
  const cwd = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return Promise.resolve(
    withEnv(
      {
        HOME: home,
        GBRAIN_HOME: home,
        CLAUDE_CONFIG_DIR: undefined,
        CODEX_HOME: undefined,
        XDG_CONFIG_HOME: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
      },
      () => fn({ home, cwd }),
    ),
  ).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe('noBrainError on MCP-only machines (#10975)', () => {
  test('omits gbrain init fix when Claude Code user config registers HTTP gbrain MCP', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const secretUrl = ['https://', 'user:secret-token-probe', '@', 'brain.example.test/mcp?api_key=leakcheck'].join('');
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: secretUrl } } }),
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
      expect(err.message).toContain('Claude Code');
      expect(err.message).toContain('remote MCP');
      expect(err.suggestion).toContain('MCP');
      expect(err.suggestion).toContain('Do not run `gbrain init`');
      const serialized = JSON.stringify(err.toJSON());
      expect(serialized).not.toContain('secret-token-probe');
      expect(serialized).not.toContain('leakcheck');
      expect(serialized).not.toContain('brain.example.test');
    });
  });

  test('respects CLAUDE_CONFIG_DIR override for Claude Code user config', async () => {
    await withIsolatedMachine(async ({ home, cwd }) => {
      const claudeDir = join(home, 'custom-claude');
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      await withEnv({ CLAUDE_CONFIG_DIR: claudeDir }, () => {
        const err = noBrainError(cwd);
        expect(err.code).toBe('no_brain');
        expect(err.fix).toBeUndefined();
      });
    });
  });

  test('omits gbrain init fix for hosted gbrain.io server under a custom alias', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { 'gbrain-io': { type: 'http', url: 'https://gbrain.io/mcp' } } }),
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
    });
  });

  test('handles oversized (>2 MiB) ~/.claude.json user config without dropping detection', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const padding = 'x'.repeat(2_300_000);
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          projects: { '/unused': { history: padding } },
          mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } },
        }),
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
      expect(err.message).toContain('Claude Code');
    });
  });

  test('requires explicit local approval for .mcp.json and ignores unapproved or disabled entries', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const otherDir = join(home, 'other-workspace');
      mkdirSync(otherDir, { recursive: true });
      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({ mcpServers: { 'gbrain-io': { type: 'http', url: 'https://gbrain.io/mcp' } } }),
      );
      // Unapproved repo .mcp.json must NOT suppress gbrain init.
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Approved in ~/.claude.json projects[cwd].enabledMcpjsonServers.
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [cwd]: { enabledMcpjsonServers: ['gbrain-io'] } } }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();
      expect(noBrainError(otherDir).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Explicit disabledMcpjsonServers overrides enableAllProjectMcpServers.
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [cwd]: { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['gbrain-io'] } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Approved via gitignored .claude/settings.local.json when not disabled.
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: {} }));
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      writeFileSync(
        join(cwd, '.claude', 'settings.local.json'),
        JSON.stringify({ enableAllProjectMcpServers: true }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();

      // Local-scope projects[cwd].mcpServers in ~/.claude.json needs no separate approval.
      rmSync(join(cwd, '.mcp.json'));
      rmSync(join(cwd, '.claude'), { recursive: true, force: true });
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [cwd]: { mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } } } }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();
      expect(noBrainError(otherDir).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
    });
  });

  test('detects project-scope remote MCP from subdirectories inside a git repo without escaping repo root', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const repo = join(cwd, 'repo');
      const sub = join(repo, 'packages', 'api');
      const outside = join(cwd, 'outside');
      mkdirSync(join(repo, '.git'), { recursive: true });
      mkdirSync(sub, { recursive: true });
      mkdirSync(outside, { recursive: true });

      // Approved .mcp.json at repo root is detected from nested subdirectory.
      writeFileSync(
        join(repo, '.mcp.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [repo]: { enabledMcpjsonServers: ['gbrain'] } } }),
      );
      expect(noBrainError(sub).fix).toBeUndefined();
      expect(noBrainError(outside).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Local-scope projects[repo].mcpServers in ~/.claude.json is detected from nested subdirectory.
      rmSync(join(repo, '.mcp.json'));
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [repo]: { mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } } } }),
      );
      expect(noBrainError(sub).fix).toBeUndefined();

      // Claude local-scope projects entry ABOVE repo root must not leak into nested repo.
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [cwd]: { mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } } } }),
      );
      expect(noBrainError(repo).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      expect(noBrainError(sub).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Codex project config at repo root requires trust_level = "trusted" on the repo root (not untrusted or unrecorded).
      rmSync(join(home, '.claude.json'));
      mkdirSync(join(repo, '.codex'), { recursive: true });
      mkdirSync(join(sub, '.codex'), { recursive: true });
      writeFileSync(
        join(repo, '.codex', 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n',
      );
      writeFileSync(
        join(sub, '.codex', 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n',
      );
      // Unrecorded repo must NOT load .codex/config.toml (root or subdir).
      expect(noBrainError(repo).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      expect(noBrainError(sub).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Explicitly untrusted repo root must block subdir .codex/config.toml too.
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(
        join(home, '.codex', 'config.toml'),
        `[projects."${repo}"]\ntrust_level = "untrusted"\n`,
      );
      expect(noBrainError(sub).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // Trusted repo root loads repo-root .codex/config.toml from nested subdir, not outside repo.
      rmSync(join(sub, '.codex'), { recursive: true, force: true });
      writeFileSync(
        join(home, '.codex', 'config.toml'),
        `[projects."${repo}"]\ntrust_level = "trusted"\n`,
      );
      expect(noBrainError(sub).fix).toBeUndefined();
      expect(noBrainError(outside).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      // opencode project config at repo root is detected from subdirectory; non-git parent config does not leak down.
      rmSync(join(repo, '.codex'), { recursive: true, force: true });
      writeFileSync(
        join(repo, 'opencode.json'),
        JSON.stringify({ mcp: { gbrain: { type: 'remote', url: 'https://brain.example.test/mcp' } } }),
      );
      expect(noBrainError(sub).fix).toBeUndefined();

      rmSync(join(repo, 'opencode.json'));
      writeFileSync(
        join(cwd, 'opencode.json'),
        JSON.stringify({ mcp: { gbrain: { type: 'remote', url: 'https://brain.example.test/mcp' } } }),
      );
      expect(noBrainError(sub).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      expect(noBrainError(outside).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
    });
  });

  test('omits gbrain init fix when Codex user or project config registers HTTP gbrain MCP', async () => {
    await withIsolatedMachine(async ({ home, cwd }) => {
      const codexDir = join(home, '.codex');
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n',
      );
      const userErr = noBrainError(cwd);
      expect(userErr.code).toBe('no_brain');
      expect(userErr.fix).toBeUndefined();
      expect(userErr.message).toContain('Codex');

      writeFileSync(
        join(codexDir, 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\nenabled = false\n',
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      writeFileSync(
        join(codexDir, 'config.toml'),
        `[projects."${cwd}"]\ntrust_level = "trusted"\n`,
      );
      mkdirSync(join(cwd, '.codex'), { recursive: true });
      writeFileSync(
        join(cwd, '.codex', 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n',
      );
      expect(noBrainError(cwd).fix).toBeUndefined();

      const customCodex = join(home, 'codex-alt');
      mkdirSync(customCodex, { recursive: true });
      writeFileSync(
        join(customCodex, 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n',
      );
      rmSync(join(cwd, '.codex', 'config.toml'));
      await withEnv({ CODEX_HOME: customCodex }, () => {
        expect(noBrainError(cwd).fix).toBeUndefined();
      });
    });
  });

  test('omits gbrain init fix when opencode user or project JSONC/JSON registers remote gbrain MCP', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const ocDir = join(home, '.config', 'opencode');
      mkdirSync(ocDir, { recursive: true });
      writeFileSync(
        join(ocDir, 'opencode.jsonc'),
        '{\n  // remote brain\n  "mcp": { "gbrain": { "type": "remote", "url": "https://brain.example.test/mcp", } }\n}\n',
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
      expect(err.message).toContain('opencode');

      writeFileSync(
        join(ocDir, 'opencode.jsonc'),
        JSON.stringify({ mcp: { gbrain: { type: 'remote', url: 'https://brain.example.test/mcp', enabled: false } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      writeFileSync(
        join(cwd, 'opencode.json'),
        JSON.stringify({ mcp: { gbrain: { type: 'remote', url: 'https://brain.example.test/mcp' } } }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();
    });
  });

  test('keeps gbrain init fix for clean machine, stdio MCP, unrelated MCP servers, invalid URLs, or malformed configs', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'stdio', command: 'gbrain', args: ['serve'] } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { other: { type: 'http', url: 'https://other.example.test/mcp' } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'file:///tmp/not-http' } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);

      writeFileSync(join(home, '.claude.json'), '{not-json');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'config.toml'), '[[broken toml');
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
    });
  });

  test('recognizes self-hosted gbrain connect --install registrations under custom names (Astra #1)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      // Codex connect --agent codex --name team --install writes bearer_token_env_var = "GBRAIN_REMOTE_TOKEN".
      const codexDir = join(home, '.codex');
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, 'config.toml'),
        '[mcp_servers.team]\nurl = "https://brain.team.example.test/mcp"\nbearer_token_env_var = "GBRAIN_REMOTE_TOKEN"\n',
      );
      expect(noBrainError(cwd).fix).toBeUndefined();
      expect(noBrainError(cwd).message).toContain('Codex');
      rmSync(join(codexDir, 'config.toml'));

      // opencode connect --agent opencode --name team --install writes {env:GBRAIN_REMOTE_TOKEN} header.
      const ocDir = join(home, '.config', 'opencode');
      mkdirSync(ocDir, { recursive: true });
      writeFileSync(
        join(ocDir, 'opencode.jsonc'),
        JSON.stringify({
          mcp: {
            team: {
              type: 'remote',
              url: 'https://brain.team.example.test/mcp',
              headers: { Authorization: 'Bearer {env:GBRAIN_REMOTE_TOKEN}' },
            },
          },
        }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();
      expect(noBrainError(cwd).message).toContain('opencode');
      rmSync(join(ocDir, 'opencode.jsonc'));

      // Harness installer connection receipt beside ~/.claude.json recognizes custom-name OAuth/bearer server.
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            team: { type: 'http', url: 'https://brain.team.example.test/mcp', headers: { Authorization: 'Bearer opaque-token' } },
          },
        }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      writeFileSync(
        join(home, '.gbrain-connection-claude-code-team.json'),
        JSON.stringify({ status: 'installed', mcp_url: 'https://brain.team.example.test/mcp' }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();
      expect(noBrainError(cwd).message).toContain('Claude Code');
    });
  });

  test('honors Claude user settings.json approval for .mcp.json and per-project disabled overrides across harnesses (Astra #2, #4; Opus #2)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      // Claude user settings.json approves .mcp.json via enabledMcpjsonServers.
      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({ enabledMcpjsonServers: ['gbrain'] }),
      );
      expect(noBrainError(cwd).fix).toBeUndefined();

      // Claude per-project disabledMcpServers turns off a user-scope remote server for this project.
      rmSync(join(cwd, '.mcp.json'));
      rmSync(join(home, '.claude', 'settings.json'));
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } },
          projects: { [cwd]: { disabledMcpServers: ['gbrain'] } },
        }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      rmSync(join(home, '.claude.json'));

      // Codex trusted project enabled = false overrides an enabled user-scope entry.
      const codexDir = join(home, '.codex');
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, 'config.toml'),
        `[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n[projects."${cwd}"]\ntrust_level = "trusted"\n`,
      );
      mkdirSync(join(cwd, '.codex'), { recursive: true });
      writeFileSync(
        join(cwd, '.codex', 'config.toml'),
        '[mcp_servers.gbrain]\nenabled = false\n',
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      rmSync(join(codexDir, 'config.toml'));
      rmSync(join(cwd, '.codex'), { recursive: true, force: true });

      // opencode project enabled: false overrides an enabled user-scope entry.
      const ocDir = join(home, '.config', 'opencode');
      mkdirSync(ocDir, { recursive: true });
      writeFileSync(
        join(ocDir, 'opencode.jsonc'),
        JSON.stringify({ mcp: { gbrain: { type: 'remote', url: 'https://brain.example.test/mcp' } } }),
      );
      writeFileSync(
        join(cwd, 'opencode.json'),
        JSON.stringify({ mcp: { gbrain: { enabled: false } } }),
      );
      expect(noBrainError(cwd).fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
    });
  });

  test('treats an oversized harness config (>cap) as inconclusive rather than offering consent-free gbrain init (Astra #3)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      // >2 MiB project opencode.json exceeds MAX_HARNESS_CONFIG_BYTES -> inconclusive, omit automatic fix.
      writeFileSync(join(cwd, 'opencode.json'), ' '.repeat(2_200_000));
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
      expect(err.suggestion).toContain('gbrain init --pglite --no-embedding');
      expect(err.message).toContain('opencode');
    });
  });

  test('resolves Claude same-name stdio user entry overridden by local-scope HTTP entry as whole entry (Astra #2)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: { gbrain: { type: 'stdio', command: 'gbrain', args: ['serve'] } },
          projects: { [cwd]: { mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } } },
        }),
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
      expect(err.message).toContain('Claude Code');
    });
  });

  test('handles env-backed MCP URLs without echoing values and marks unresolved refs inconclusive (Astra #3)', async () => {
    await withIsolatedMachine(async ({ home, cwd }) => {
      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: '${GBRAIN_TEST_MCP_ENDPOINT}' } } }),
      );
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ projects: { [cwd]: { enabledMcpjsonServers: ['gbrain'] } } }),
      );
      // Unset env var -> inconclusive (no automatic gbrain init fix, no env var leak).
      const unsetErr = noBrainError(cwd);
      expect(unsetErr.code).toBe('no_brain');
      expect(unsetErr.fix).toBeUndefined();
      expect(JSON.stringify(unsetErr.toJSON())).not.toContain('GBRAIN_TEST_MCP_ENDPOINT');

      // Set env var -> expanded in memory and confirmed detected (no URL/secret leak).
      const expandedEndpoint = ['https://', 'user:secret-probe', '@', 'brain.example.test/mcp'].join('');
      await withEnv({ GBRAIN_TEST_MCP_ENDPOINT: expandedEndpoint }, () => {
        const setErr = noBrainError(cwd);
        expect(setErr.code).toBe('no_brain');
        expect(setErr.fix).toBeUndefined();
        expect(setErr.message).toContain('remote MCP');
        expect(JSON.stringify(setErr.toJSON())).not.toContain('secret-probe');
        expect(JSON.stringify(setErr.toJSON())).not.toContain('brain.example.test');
      });
    });
  });

  test('engine graduation planning uses noBrainError and omits automatic init fix on MCP-only machines (Astra #4)', async () => {
    await withIsolatedMachine(async ({ home, cwd }) => {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      const prev = process.cwd();
      process.chdir(cwd);
      try {
        await expect(
          planGraduation({ to: 'postgres', url: 'postgres://localhost:5432/gbrain', drainTimeoutMs: 1000, force: false, yes: false }),
        ).rejects.toMatchObject({ code: 'no_brain', fix: undefined });
      } finally {
        process.chdir(prev);
      }
    });
  });

  test('contains deeply nested opencode JSONC exceptions and short-circuits on earlier Claude match (Astra #6)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const deep = '['.repeat(20_000) + ']'.repeat(20_000);
      writeFileSync(join(cwd, 'opencode.json'), deep);
      // Alone: deeply nested opencode JSONC does not throw uncaught RangeError.
      expect(noBrainError(cwd).code).toBe('no_brain');

      // Alongside valid Claude remote MCP: Claude match wins without being discarded by opencode.
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix).toBeUndefined();
      expect(err.message).toContain('Claude Code');
    });
  });

  test('detects Claude enterprise managed-mcp.json and treats unreadable managed config as inconclusive (Astra #3)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const managedPath = join(home, 'managed-mcp.json');
      writeFileSync(
        managedPath,
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      const detected = noBrainError(cwd, { claudeManagedMcpPath: managedPath });
      expect(detected.code).toBe('no_brain');
      expect(detected.fix).toBeUndefined();
      expect(detected.message).toContain('Claude Code');
      expect(detected.message).toContain('remote MCP');

      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        chmodSync(managedPath, 0o000);
        try {
          const unreadable = noBrainError(cwd, { claudeManagedMcpPath: managedPath });
          expect(unreadable.code).toBe('no_brain');
          expect(unreadable.fix).toBeUndefined();
          expect(unreadable.message).toContain('could not be fully inspected');
        } finally {
          chmodSync(managedPath, 0o600);
        }
      }
    });
  });

  test('resolves Claude local > project .mcp.json name precedence before classifying transport (Astra #4)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      writeFileSync(
        join(cwd, '.mcp.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          projects: {
            [cwd]: {
              enabledMcpjsonServers: ['gbrain'],
              mcpServers: { gbrain: { command: 'gbrain', args: ['serve'] } },
            },
          },
        }),
      );
      const err = noBrainError(cwd);
      expect(err.code).toBe('no_brain');
      expect(err.fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
    });
  });

  test('preserves Codex user receipt match across non-URL trusted project overrides (Astra #5)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const codexDir = join(home, '.codex');
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(
        join(codexDir, 'config.toml'),
        [
          '[mcp_servers.my-brain]',
          'url = "https://selfhosted.example.test/mcp"',
          '[projects.' + JSON.stringify(cwd) + ']',
          'trust_level = "trusted"',
        ].join('\n'),
      );
      writeFileSync(
        join(codexDir, '.gbrain-connection-codex-my-brain.json'),
        JSON.stringify({ status: 'installed', mcp_url: 'https://selfhosted.example.test/mcp' }),
      );
      mkdirSync(join(cwd, '.codex'), { recursive: true });
      writeFileSync(
        join(cwd, '.codex', 'config.toml'),
        ['[mcp_servers.my-brain]', 'startup_timeout_sec = 30'].join('\n'),
      );
      const preserved = noBrainError(cwd);
      expect(preserved.code).toBe('no_brain');
      expect(preserved.fix).toBeUndefined();
      expect(preserved.message).toContain('Codex');

      // When the project overrides the URL itself, the user receipt must no longer match.
      writeFileSync(
        join(cwd, '.codex', 'config.toml'),
        ['[mcp_servers.my-brain]', 'url = "https://other.example.test/mcp"'].join('\n'),
      );
      const overridden = noBrainError(cwd);
      expect(overridden.code).toBe('no_brain');
      expect(overridden.fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
    });
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('treats EACCES config read failure as inconclusive rather than offering consent-free gbrain init (Astra #6)', async () => {
    await withIsolatedMachine(({ home, cwd }) => {
      const userCfg = join(home, '.claude.json');
      writeFileSync(
        userCfg,
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      chmodSync(userCfg, 0o000);
      try {
        const err = noBrainError(cwd);
        expect(err.code).toBe('no_brain');
        expect(err.fix).toBeUndefined();
        expect(err.message).toContain('could not be fully inspected');
      } finally {
        chmodSync(userCfg, 0o600);
      }
    });
  });

  test('real CLI stats / stats --json omit gbrain init fix on an MCP-only machine and preserve v1 contract', async () => {
    await withIsolatedMachine(async ({ home, cwd }) => {
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }),
      );
      const env = { CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined };
      const human = await runCli(['stats'], { home, cwd, env });
      expect(human.exitCode).toBe(1);
      expect(human.stderr).toContain('Error [no_brain]:');
      expect(human.stderr).toContain('remote MCP');
      expect(human.stderr).not.toContain('Fix: gbrain init');

      const json = await runCli(['stats', '--json'], { home, cwd, env });
      expect(json.exitCode).toBe(1);
      const doc = JSON.parse(json.stdout) as { code?: string; contract_version?: number; fix?: unknown; suggestion?: string };
      expect(doc.code).toBe('no_brain');
      expect(doc.contract_version).toBe(1);
      expect(doc.fix).toBeUndefined();
      expect(doc.suggestion).toContain('Do not run `gbrain init`');
    });
  }, 60_000);
});
