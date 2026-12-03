/**
 * `gbrain setup verify` and setup-install delegation from `gbrain bootstrap verify`
 * (Prompt 1 A5 / GST-4898).
 *
 * Authoring gate:
 *  1. Protects: a standard keyless `gbrain setup claude-code` or `gbrain setup codex`
 *     install (and a bare `gbrain init --pglite --no-embedding`) has a verify command
 *     that works from `$HOME`, runs a real DB write/sweep/graph/search/magic-moment
 *     round-trip with probe cleanup, truthfully reports the registered MCP surface,
 *     and proves MCP stdio wiring and the per-turn hook. Also protects `gbrain bootstrap
 *     verify` delegating setup-only installs instead of refusing `$HOME` or failing on
 *     missing bootstrap workspace files, without weakening explicit `--workspace $HOME`.
 *  2. Fails on: refusing `$HOME` on a setup install, demanding `brain/` write-through
 *     on a repo-less setup source, reporting `mcp_surface: full` on a Claude Code
 *     starter/verbs registration, leaving probe rows or bootstrap snapshots behind,
 *     or passing when no brain is configured or the MCP registration is broken.
 *  3. Real CLI subprocesses against fresh hermetic `HOME`s via `createSetupFixture`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCli, type CliResult } from './helpers/cli-spawn.ts';
import { CLEAN, type Box, claudeJson, createSetupFixture, readJson, setup } from './helpers/setup-fixture.ts';

const { box, cleanup } = createSetupFixture();
let unmanagedBox: Box;
let unmanagedRepoDir: string;

beforeAll(async () => {
  unmanagedBox = box();
  const gbrainDir = join(unmanagedBox.gbrainHome, '.gbrain');
  unmanagedRepoDir = join(unmanagedBox.home, 'unmanaged-repo');
  mkdirSync(gbrainDir, { recursive: true });
  mkdirSync(unmanagedRepoDir, { recursive: true });
  const dbPath = join(gbrainDir, 'brain.pglite');
  const eng = new PGLiteEngine();
  await eng.connect({ engine: 'pglite', database_path: dbPath });
  await eng.initSchema();
  await eng.setConfig('sync.repo_path', unmanagedRepoDir);
  await eng.disconnect();
  writeFileSync(
    join(gbrainDir, 'config.json'),
    JSON.stringify({ engine: 'pglite', database_path: dbPath }, null, 2),
  );
}, 120_000);

afterAll(cleanup);

function runIn(b: Box, args: string[], cwd: string, env: Record<string, string | undefined> = {}): Promise<CliResult> {
  return runCli(args, {
    cwd,
    timeoutMs: 120_000,
    env: {
      ...CLEAN,
      HOME: b.home,
      GBRAIN_HOME: b.gbrainHome,
      PATH: `${join(b.root, 'bin')}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
      ...env,
    },
  });
}

function findCheck(doc: { checks: Array<{ id: string; ok: boolean; warn?: boolean; detail: string }> }, id: string) {
  return doc.checks.filter((c) => c.id === id);
}

describe('gbrain setup verify (Prompt 1 A5)', () => {
  test('passes from $HOME on a standard keyless setup claude-code install with truthful mcp_surface and clean probes', async () => {
    const b = box();
    const installed = await setup(b, ['claude-code', '--yes', '--json']);
    expect(installed.exitCode).toBe(0);

    // Run gbrain setup verify --json directly from $HOME (where SSH/default shells land).
    const res = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(res.exitCode, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.mode).toBe('setup');
    expect(findCheck(doc, 'doctor_green')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'embedding_plane')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'roundtrip').every((c) => c.ok)).toBe(true);
    expect(findCheck(doc, 'graph_floor')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'magic_moment')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'capability_report')[0]?.detail).toContain('keyless');

    // Truthful MCP surface: Claude Code setup registers starter + advertises verbs, never full.
    const surface = findCheck(doc, 'mcp_surface')[0];
    expect(surface?.ok).toBe(true);
    expect(surface?.detail).toContain('starter');
    expect(surface?.detail).toContain('verbs');
    expect(surface?.detail).not.toContain('full (default)');

    // Real MCP stdio smoke and per-turn hook check both ran and passed.
    const wiring = findCheck(doc, 'harness_wiring')[0];
    expect(wiring?.ok).toBe(true);
    expect(wiring?.detail).toContain('claude-code');
    expect(wiring?.detail).toContain('recall answered');

    const hook = findCheck(doc, 'turn_hook')[0];
    expect(hook?.ok).toBe(true);
    expect(hook?.detail).toContain('claude-code');

    // Setup verify must not pollute ~/.gbrain/bootstrap/ (which activates bootstrapDoctorChecks).
    expect(existsSync(join(b.gbrainHome, '.gbrain', 'bootstrap'))).toBe(false);

    // Probe cleanup: zero probe pages remain in the brain.
    const stats = await runIn(b, ['stats', '--json'], b.home);
    expect(stats.exitCode).toBe(0);
    const statsDoc = JSON.parse(stats.stdout);
    expect(typeof statsDoc.page_count).toBe('number');
    expect(statsDoc.page_count).toBe(0);
  }, 180_000);

  test('gbrain bootstrap verify delegates cleanly on a setup-only install from $HOME and from a subdir, while explicit --workspace $HOME still refuses', async () => {
    const b = box();
    const installed = await setup(b, ['claude-code', '--yes', '--json']);
    expect(installed.exitCode).toBe(0);

    // 1. From $HOME: text mode passes and tells the user it ran gbrain setup verify.
    const fromHome = await runIn(b, ['bootstrap', 'verify'], b.home);
    expect(fromHome.exitCode, `stderr: ${fromHome.stderr}\nstdout: ${fromHome.stdout}`).toBe(0);
    expect(fromHome.stdout).toContain('gbrain setup verify');
    expect(fromHome.stdout).toContain('PASS');
    expect(fromHome.stderr).not.toContain('refusing to bootstrap directly into your home directory');

    // 2. From a non-home subdir: --json emits one clean JSON document, ok: true, truthful mcp_surface.
    const subdir = join(b.home, 'work');
    mkdirSync(subdir, { recursive: true });
    const fromSubdir = await runIn(b, ['bootstrap', 'verify', '--json'], subdir);
    expect(fromSubdir.exitCode, `stderr: ${fromSubdir.stderr}\nstdout: ${fromSubdir.stdout}`).toBe(0);
    const doc = JSON.parse(fromSubdir.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.mode).toBe('setup');
    expect(findCheck(doc, 'roundtrip').every((c) => c.ok)).toBe(true);
    expect(findCheck(doc, 'mcp_surface')[0]?.detail).toContain('starter');
    expect(findCheck(doc, 'mcp_surface')[0]?.detail).not.toContain('full (default)');

    // 3. Explicit --workspace pointing at $HOME still triggers HOME_WORKSPACE refusal.
    const explicitHome = await runIn(b, ['bootstrap', 'verify', '--workspace', b.home], subdir);
    expect(explicitHome.exitCode).toBe(1);
    expect(explicitHome.stderr).toContain('refusing to bootstrap directly into your home directory');

    // 4. Once a bootstrap receipt exists anywhere under GBRAIN_HOME, bootstrap verify
    // must NOT delegate — it keeps the HOME_WORKSPACE refusal so workspace safety checks
    // are never bypassed for dual-install users.
    const bootDir = join(b.gbrainHome, '.gbrain', 'bootstrap');
    mkdirSync(bootDir, { recursive: true });
    writeFileSync(
      join(bootDir, 'receipt.json'),
      JSON.stringify({
        receipt_version: 1,
        workspace_dir: join(b.home, 'other-agent-ws'),
        source_id: 'default',
        agent_name: 'agent-example',
      }),
    );
    const withReceipt = await runIn(b, ['bootstrap', 'verify'], b.home);
    expect(withReceipt.exitCode).toBe(1);
    expect(withReceipt.stderr).toContain('refusing to bootstrap directly into your home directory');
  }, 180_000);

  test('removes materialized probe files on an unmanaged brain whose default source has local_path=null and sync.repo_path set', async () => {
    const res = await runIn(unmanagedBox, ['setup', 'verify', '--json'], unmanagedBox.home);
    expect(res.exitCode, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(true);
    expect(findCheck(doc, 'roundtrip')[0]?.detail).toContain('file materialized at');

    const remainingMd = readdirSync(unmanagedRepoDir, { recursive: true }).filter((f) => String(f).endsWith('.md'));
    expect(remainingMd).toEqual([]);

    const stats = await runIn(unmanagedBox, ['stats', '--json'], unmanagedBox.home);
    expect(stats.exitCode).toBe(0);
    const statsDoc = JSON.parse(stats.stdout);
    expect(typeof statsDoc.page_count).toBe('number');
    expect(statsDoc.page_count).toBe(0);
  }, 180_000);

  test('passes from $HOME on a standard keyless setup codex install and reports codex: core truthfully', async () => {
    const b = box();
    const installed = await setup(b, ['codex', '--yes', '--json']);
    expect(installed.exitCode).toBe(0);

    const res = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(res.exitCode, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(true);
    expect(findCheck(doc, 'roundtrip').every((c) => c.ok)).toBe(true);
    expect(findCheck(doc, 'graph_floor')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'magic_moment')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'mcp_surface')[0]?.detail).toContain('codex: core');
    expect(findCheck(doc, 'harness_wiring')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'turn_hook')[0]?.ok).toBe(true);
  }, 180_000);

  test('passes on a bare keyless gbrain init --pglite --no-embedding install without any harness wired', async () => {
    const b = box();
    const init = await runIn(b, ['init', '--pglite', '--no-embedding', '--json'], b.home);
    expect(init.exitCode, init.stderr).toBe(0);

    const res = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(res.exitCode, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(true);
    expect(findCheck(doc, 'roundtrip').every((c) => c.ok)).toBe(true);
    expect(findCheck(doc, 'graph_floor')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'magic_moment')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'harness_wiring')[0]?.ok).toBe(true);
    expect(findCheck(doc, 'harness_wiring')[0]?.detail).toContain('no harness wired');
  }, 180_000);

  test('fails honestly when no brain is configured, when MCP wiring is broken, and exits 2 on unknown flags', async () => {
    const empty = box();
    const noBrain = await runIn(empty, ['setup', 'verify', '--json'], empty.home);
    expect(noBrain.exitCode).toBe(1);
    const noBrainDoc = JSON.parse(noBrain.stdout);
    expect(noBrainDoc.ok).toBe(false);
    expect(findCheck(noBrainDoc, 'doctor_green')[0]?.ok).toBe(false);

    const badFlag = await runIn(empty, ['setup', 'verify', '--bogus'], empty.home);
    expect(badFlag.exitCode).toBe(2);

    // Break the registered MCP entry after a real setup claude-code install: verify must fail.
    const broken = box();
    expect((await setup(broken, ['claude-code', '--yes', '--json'])).exitCode).toBe(0);
    const cfg = readJson(claudeJson(broken));
    delete cfg.mcpServers.gbrain;
    writeFileSync(claudeJson(broken), JSON.stringify(cfg, null, 2));

    const brokenRes = await runIn(broken, ['setup', 'verify', '--json'], broken.home);
    expect(brokenRes.exitCode).toBe(1);
    const brokenDoc = JSON.parse(brokenRes.stdout);
    expect(brokenDoc.ok).toBe(false);
    expect(findCheck(brokenDoc, 'harness_wiring')[0]?.ok).toBe(false);
  }, 180_000);

  test('docs/INSTALL.md points verifying the install at gbrain setup verify', () => {
    const doc = readFileSync(join(import.meta.dir, '..', 'docs', 'INSTALL.md'), 'utf8');
    const section = doc.slice(doc.indexOf('## Verifying the install'));
    expect(section).toContain('gbrain setup verify');
  });
});
