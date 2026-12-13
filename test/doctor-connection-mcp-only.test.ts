/**
 * Doctor's offline `connection` check when no database URL is configured.
 * When an agent harness on the machine already reaches gbrain over remote HTTP
 * MCP, the check must not hand an agent `gbrain init --pglite` (actor agent, no
 * consent): that writes a PGLite config and creates an empty local brain beside
 * the remote one, the trap #10975 closed for the CLI's `no_brain` error.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { offlineConnectionEntry } from '../src/commands/doctor/checks/db-connection.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { createProgress } from '../src/core/progress.ts';
import { withEnv } from './helpers/with-env.ts';

function offlineCtx(fastMode: boolean): DoctorContext {
  return {
    engine: null, args: fastMode ? ['--fast'] : [], jsonOutput: true, fastMode, doFix: false, dryRun: false,
    scope: 'all', orphanRatioSourceId: undefined, progress: createProgress({ mode: 'quiet' }),
    skillsDirResolution: { dir: null, source: 'none' }, skillsDir: null, autoFixReport: null,
    schemaVersion: 0, connectionFailed: false, tier: 'standard',
  } as DoctorContext;
}

/** The `connection` check on a fresh machine: optional URL-less config, optional Claude Code HTTP gbrain entry. */
async function connectionCheck(opts: { config: boolean; claudeMcp: boolean; fastMode?: boolean }): Promise<Check> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-doctor-mcp-only-'));
  const home = join(root, 'home');
  const cwd = join(root, 'workspace');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // A Postgres config with no URL: the CLI is installed, but the brain is reached over MCP.
  if (opts.config) writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres' }));
  if (opts.claudeMcp) {
    writeFileSync(join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.com/mcp' } } }));
  }
  const prevCwd = process.cwd();
  try {
    // The harness scan also reads project-scope configs from the working directory up.
    process.chdir(cwd);
    return await withEnv({
      HOME: home, GBRAIN_HOME: home, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined,
      DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
    }, async () => {
      const checks = await offlineConnectionEntry.run(offlineCtx(opts.fastMode ?? false));
      if (!Array.isArray(checks)) throw new Error('expected checks');
      const conn = checks.filter((c) => c.name === 'connection');
      expect(conn).toHaveLength(1);
      return conn[0]!;
    });
  } finally {
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  }
}

function expectNoInitFix(check: Check): void {
  expect(check.status).toBe('warn');
  expect(check.fix).toBeUndefined();
  expect(check.fix_unavailable_reason).toBe('operator_judgement');
  expect(check.message).toContain('Claude Code is configured to reach gbrain over remote MCP');
  expect(check.message).toContain('Do not run `gbrain init`');
  expect(check.message).not.toContain('brain.example.com');
}

describe('doctor connection check on an MCP-only machine (#10975 follow-up)', () => {
  test('a URL-less config with a Claude Code HTTP gbrain entry gets no gbrain init fix', async () => {
    expectNoInitFix(await connectionCheck({ config: true, claudeMcp: true }));
  });

  test('doctor --fast with no config and a Claude Code HTTP gbrain entry gets no gbrain init fix', async () => {
    expectNoInitFix(await connectionCheck({ config: false, claudeMcp: true, fastMode: true }));
  });

  test('without a remote MCP registration the local-init fix is unchanged', async () => {
    const check = await connectionCheck({ config: true, claudeMcp: false });
    expect(check.fix?.argv).toEqual(['gbrain', 'init', '--pglite']);
    expect(check.fix_unavailable_reason).toBeUndefined();
    expect(check.message).toEndWith('Set GBRAIN_DATABASE_URL or run `gbrain init`.');
  });
});
