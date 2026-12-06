/**
 * On an MCP-only machine (no local ~/.gbrain/config.json, but an agent harness
 * reaches gbrain over remote HTTP MCP), noBrainError() must omit the automatic
 * `gbrain init` fix so an agent does not initialize an empty local shadow brain
 * beside the real remote brain (#10975).
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noBrainError } from '../src/core/engine-connect.ts';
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

      // Codex project config at repo root is detected from subdirectory, not from parent outside repo.
      rmSync(join(home, '.claude.json'));
      mkdirSync(join(repo, '.codex'), { recursive: true });
      writeFileSync(
        join(repo, '.codex', 'config.toml'),
        '[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\n',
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
