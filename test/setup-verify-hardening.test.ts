/**
 * Hardening regression tests for `gbrain setup verify` and `runRoundtrip`
 * (Prompt 1 A5 / GST-4898 — covers all 10 Step 11 review findings).
 *
 * Authoring gate:
 *  1. Protects: confined probe cleanup on relative local_path, strict repo_not_found
 *     failure, fail-closed bootstrap receipt state, strict GBRAIN_SOURCE & archived
 *     source handling, keyed AI gateway initialization before embedding-plane check,
 *     thin-client remote endpoint probing, prepared/disabled-plugin/multi-project/
 *     CLAUDE_CONFIG_DIR/--no-instructions receipt checks, stdio launcher ownership &
 *     credential isolation, --brain mount routing, and probe-marker ownership guard.
 *  2. Fails on: deleting cwd files on relative local_path, passing on missing
 *     sync.repo_path, bypassing HOME_WORKSPACE on newer/corrupt bootstrap receipts,
 *     silently falling back to default on bad GBRAIN_SOURCE, skipping gateway init,
 *     passing unreachable thin-client URLs, passing prepared or disabled-plugin
 *     receipts, cross-project registration aliasing, failing --no-instructions,
 *     spawning tampered stdio commands or leaking API keys, ignoring --brain mounts,
 *     or deleting user pages occupying a verify probe slug.
 *  3. Real PGLite engines and real CLI subprocesses against isolated temp HOMEs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { isProbeMarkdown, isProbeMarkdownOnDisk, runRoundtrip, VERIFY_PROBE_ENTITY_SLUG, VERIFY_PROBE_SLUG } from '../src/core/bootstrap/verify.ts';
import { probeHashesFor } from '../src/core/bootstrap/verify-probe.ts';
import { ensureHookLauncher, hookLauncherPath } from '../src/core/setup/hook-launcher.ts';
import type { LocalSetupRecord } from '../src/core/setup/local-receipts.ts';
import { smokeStdioRegistration, type HarnessRegistration } from '../src/commands/doctor/checks/harness-wiring.ts';
import { pinRouting, routingFlagsFor } from '../src/core/fix-routing.ts';
import { isSetupOnlyInstall, receiptSourceForBrain, resolveRequestedBrainId } from '../src/commands/setup-verify.ts';
import {
  checkSetupHarnessWiring,
  checkSetupMcpSurface,
  isTrustedGbrainStdio,
  launcherArgPath,
  resolveSetupRegistrations,
  trustedSmokeCwd,
  type ReceiptExtras,
} from '../src/commands/setup-verify-harness.ts';
import { runCli, type CliResult } from './helpers/cli-spawn.ts';
import { CLEAN, type Box, claudeJson, createSetupFixture, readJson, receipt, setup } from './helpers/setup-fixture.ts';

const { box, cleanup } = createSetupFixture();

let relativeBox: Box;
let missingRepoBox: Box;
let archivedSourceBox: Box;
let userProbePageBox: Box;
let mountHostBox: Box;
let keyedBox: Box;

beforeAll(async () => {
  const initUnmanagedDb = async (dbPath: string, setupFn?: (eng: PGLiteEngine) => Promise<void>): Promise<void> => {
    const eng = new PGLiteEngine();
    await eng.connect({ engine: 'pglite', database_path: dbPath });
    await eng.initSchema();
    if (setupFn) await setupFn(eng);
    await eng.disconnect();
  };
  // #1: legacy relative local_path='.' on default source
  relativeBox = box();
  const relGbrain = join(relativeBox.gbrainHome, '.gbrain');
  mkdirSync(relGbrain, { recursive: true });
  const relDb = join(relGbrain, 'brain.pglite');
  await initUnmanagedDb(relDb, async (eng) => {
    await eng.executeRaw(`UPDATE sources SET local_path = '.' WHERE id = 'default'`, []);
  });
  writeFileSync(join(relGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: relDb }, null, 2));

  // #2: local_path=null with sync.repo_path pointing to a deleted directory
  missingRepoBox = box();
  const missGbrain = join(missingRepoBox.gbrainHome, '.gbrain');
  mkdirSync(missGbrain, { recursive: true });
  const missDb = join(missGbrain, 'brain.pglite');
  await initUnmanagedDb(missDb, async (eng) => {
    await eng.setConfig('sync.repo_path', join(missingRepoBox.home, 'deleted-repo-dir'));
  });
  writeFileSync(join(missGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: missDb }, null, 2));

  // #4: archived source
  archivedSourceBox = box();
  const archGbrain = join(archivedSourceBox.gbrainHome, '.gbrain');
  mkdirSync(archGbrain, { recursive: true });
  const archDb = join(archGbrain, 'brain.pglite');
  await initUnmanagedDb(archDb, async (eng) => {
    await eng.executeRaw(
      `INSERT INTO sources (id, name, local_path, archived) VALUES ('old-src', 'old-src', NULL, TRUE)`,
      [],
    );
  });
  writeFileSync(join(archGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: archDb }, null, 2));

  // #10: real user page already occupying wiki/bootstrap-verify-probe
  userProbePageBox = box();
  const upGbrain = join(userProbePageBox.gbrainHome, '.gbrain');
  mkdirSync(upGbrain, { recursive: true });
  const upDb = join(upGbrain, 'brain.pglite');
  await initUnmanagedDb(upDb, async (eng) => {
    await eng.putPage('wiki/bootstrap-verify-probe', {
      type: 'note',
      title: 'My Precious User Note',
      compiled_truth: 'User-authored content that must never be deleted by verify.',
      timeline: '',
      frontmatter: {},
    }, { sourceId: 'default' });
  });
  writeFileSync(join(upGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: upDb }, null, 2));

  // #9: host brain + mounted brain
  mountHostBox = box();
  const mhGbrain = join(mountHostBox.gbrainHome, '.gbrain');
  mkdirSync(mhGbrain, { recursive: true });
  const hostDb = join(mhGbrain, 'brain.pglite');
  const mountDb = join(mhGbrain, 'mount-team.pglite');
  const mountDir = join(mountHostBox.home, 'team-brain-dir');
  mkdirSync(mountDir, { recursive: true });
  await initUnmanagedDb(hostDb);
  await initUnmanagedDb(mountDb, async (eng) => {
    await eng.executeRaw(
      `INSERT INTO sources (id, name, local_path) VALUES ('team-src', 'team-src', NULL)`,
      [],
    );
  });
  writeFileSync(join(mhGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: hostDb }, null, 2));
  // #5: keyed PGLite brain with openai:text-embedding-3-small configured
  keyedBox = box();
  const kGbrain = join(keyedBox.gbrainHome, '.gbrain');
  mkdirSync(kGbrain, { recursive: true });
  const kDb = join(kGbrain, 'brain.pglite');
  await initUnmanagedDb(kDb);
  writeFileSync(
    join(kGbrain, 'config.json'),
    JSON.stringify({ engine: 'pglite', database_path: kDb, embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1024 }, null, 2),
  );

  writeFileSync(
    join(mhGbrain, 'mounts.json'),
    JSON.stringify({
      version: 1,
      mounts: [
        {
          id: 'team-brain',
          path: mountDir,
          engine: 'pglite',
          database_path: mountDb,
          enabled: true,
        },
      ],
    }, null, 2),
  );
}, 180_000);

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

describe('gbrain setup verify hardening (GST-4898 Step 11 findings)', () => {
  test('#1: preserves caller cwd files when source local_path is relative (.)', async () => {
    const cwd = join(relativeBox.home, 'caller-cwd');
    mkdirSync(join(cwd, 'wiki'), { recursive: true });
    const innocentFile = join(cwd, 'wiki', 'bootstrap-verify-probe.md');
    writeFileSync(innocentFile, '# Innocent user file in cwd\n');

    await runIn(relativeBox, ['setup', 'verify', '--json'], cwd);
    expect(existsSync(innocentFile)).toBe(true);
    expect(readFileSync(innocentFile, 'utf8')).toBe('# Innocent user file in cwd\n');
  }, 120_000);

  test('#2: fails roundtrip when local_path is null and configured sync.repo_path is missing (repo_not_found)', async () => {
    const res = await runIn(missingRepoBox, ['setup', 'verify', '--json'], missingRepoBox.home);
    expect(res.exitCode).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(false);
    expect(findCheck(doc, 'roundtrip').some((c) => !c.ok)).toBe(true);
  }, 120_000);

  test('#3: retains HOME_WORKSPACE refusal when bootstrap receipt is newer (v2) or malformed', async () => {
    const b = box();
    expect((await setup(b, ['claude-code', '--yes', '--json'])).exitCode).toBe(0);

    const bootDir = join(b.gbrainHome, '.gbrain', 'bootstrap');
    mkdirSync(bootDir, { recursive: true });

    // Newer schema receipt (v2)
    writeFileSync(join(bootDir, 'receipt.json'), JSON.stringify({ receipt_version: 2, workspace_dir: '/other' }));
    expect(isSetupOnlyInstall(b.home, join(b.gbrainHome, '.gbrain'))).toBe(false);
    const v2Res = await runIn(b, ['bootstrap', 'verify'], b.home);
    expect(v2Res.exitCode).toBe(1);
    expect(v2Res.stderr).toContain('refusing to bootstrap directly into your home directory');

    // Malformed receipt JSON
    writeFileSync(join(bootDir, 'receipt.json'), '{not-json');
    expect(isSetupOnlyInstall(b.home, join(b.gbrainHome, '.gbrain'))).toBe(false);
  }, 120_000);

  test('#4: propagates invalid GBRAIN_SOURCE refusal and rejects archived source without touching default', async () => {
    const badEnv = await runIn(archivedSourceBox, ['setup', 'verify', '--json'], archivedSourceBox.home, {
      GBRAIN_SOURCE: 'nonexistent-source',
    });
    expect(badEnv.exitCode).toBe(1);
    const badDoc = JSON.parse(badEnv.stdout);
    expect(badDoc.ok).toBe(false);
    expect(findCheck(badDoc, 'roundtrip').some((c) => !c.ok)).toBe(true);

    const archRes = await runIn(archivedSourceBox, ['setup', 'verify', '--source', 'old-src', '--json'], archivedSourceBox.home);
    expect(archRes.exitCode).toBe(1);
    const archDoc = JSON.parse(archRes.stdout);
    expect(archDoc.ok).toBe(false);
    expect(findCheck(archDoc, 'roundtrip')[0]?.detail.toLowerCase()).toContain('archived');
  }, 120_000);

  test('#5: configures AI gateway on keyed installs so embedding_plane catches vector-dimension mismatch instead of warning', async () => {
    // Local stub OpenAI-compatible embeddings endpoint returning 4d vectors (mismatching 1536d column).
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname.endsWith('/embeddings')) {
          return new Response(
            JSON.stringify({
              object: 'list',
              data: [{ object: 'embedding', index: 0, embedding: Array.from({ length: 1024 }, () => 0.01) }],
              model: 'text-embedding-3-small',
              usage: { prompt_tokens: 4, total_tokens: 4 },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const res = await runIn(keyedBox, ['setup', 'verify', '--json'], keyedBox.home, {
        OPENAI_API_KEY: 'local-stub-test-key',
        OPENAI_BASE_URL: `http://127.0.0.1:${srv.port}/v1`,
      });
      expect(res.exitCode, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(1);
      const doc = JSON.parse(res.stdout);
      const ep = findCheck(doc, 'embedding_plane')[0];
      expect(ep?.ok).toBe(false);
      expect(ep?.detail).toContain('EMBEDDING PLANE SPLIT');
    } finally {
      srv.stop(true);
    }
  }, 120_000);

  test('#6: fails doctor_green when thin-client remote_mcp endpoint is unreachable', async () => {
    const b = box();
    const gbrainDir = join(b.gbrainHome, '.gbrain');
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(
      join(gbrainDir, 'config.json'),
      JSON.stringify({
        engine: 'pglite',
        remote_mcp: { mcp_url: 'http://127.0.0.1:1/mcp', auth: 'none' },
      }, null, 2),
    );
    const res = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(res.exitCode).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(false);
    expect(findCheck(doc, 'doctor_green')[0]?.ok).toBe(false);
  }, 120_000);

  test('#7a & #7b: fails on prepared (incomplete) receipt and on disabled historical mcp_plugin receipt', async () => {
    const b = box();
    expect((await setup(b, ['claude-code', '--yes', '--json'])).exitCode).toBe(0);

    // #7a: flip receipt to prepared
    const recPath = receipt(b);
    const recDoc = readJson(recPath);
    writeFileSync(recPath, JSON.stringify({ ...recDoc, status: 'prepared' }, null, 2));
    const prepRes = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(prepRes.exitCode).toBe(1);
    const prepDoc = JSON.parse(prepRes.stdout);
    expect(findCheck(prepDoc, 'harness_wiring')[0]?.ok).toBe(false);
    expect(findCheck(prepDoc, 'harness_wiring')[0]?.detail).toContain('prepared');

    // #7b: installed receipt claiming mcp_plugin when plugin is NOT enabled and standalone entry removed
    const cj = readJson(claudeJson(b));
    delete cj.mcpServers.gbrain;
    writeFileSync(claudeJson(b), JSON.stringify(cj, null, 2));
    writeFileSync(recPath, JSON.stringify({ ...recDoc, status: 'installed', mcp_plugin: 'gbrain@gbrain' }, null, 2));
    const plugRes = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(plugRes.exitCode).toBe(1);
    const plugDoc = JSON.parse(plugRes.stdout);
    expect(findCheck(plugDoc, 'harness_wiring')[0]?.ok).toBe(false);
  }, 180_000);

  test('#7c: detects missing second project registration instead of aliasing across projects', async () => {
    const b = box();
    const projA = join(b.home, 'proj-a');
    const projB = join(b.home, 'proj-b');
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    expect((await runIn(b, ['setup', 'claude-code', '--scope', 'project', '--yes', '--json'], projA)).exitCode).toBe(0);
    expect((await runIn(b, ['setup', 'claude-code', '--scope', 'project', '--yes', '--json'], projB)).exitCode).toBe(0);

    // Delete projB's MCP registration while leaving projA intact.
    const cj = readJson(claudeJson(b));
    const projBKey = Object.keys(cj.projects ?? {}).find((k) => k.endsWith('proj-b'));
    expect(projBKey).toBeDefined();
    delete cj.projects[projBKey!].mcpServers.gbrain;
    writeFileSync(claudeJson(b), JSON.stringify(cj, null, 2));

    const res = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(res.exitCode).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(findCheck(doc, 'harness_wiring')[0]?.ok).toBe(false);

    // Also verify custom CLAUDE_CONFIG_DIR works end-to-end.
    const customBox = box();
    const customCfgDir = join(customBox.home, 'custom-claude-profile');
    mkdirSync(customCfgDir, { recursive: true });
    const instCustom = await runIn(customBox, ['setup', 'claude-code', '--yes', '--json'], customBox.home, {
      CLAUDE_CONFIG_DIR: customCfgDir,
    });
    expect(instCustom.exitCode, instCustom.stderr).toBe(0);
    const verCustom = await runIn(customBox, ['setup', 'verify', '--json'], customBox.home, {
      CLAUDE_CONFIG_DIR: customCfgDir,
    });
    expect(verCustom.exitCode, `stdout: ${verCustom.stdout}\nstderr: ${verCustom.stderr}`).toBe(0);
  }, 180_000);

  test('#7d: passes turn_hook on a --no-instructions setup install', async () => {
    const b = box();
    const installed = await setup(b, ['claude-code', '--yes', '--no-instructions', '--json']);
    expect(installed.exitCode).toBe(0);

    const res = await runIn(b, ['setup', 'verify', '--json'], b.home);
    expect(res.exitCode, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(true);
    expect(findCheck(doc, 'turn_hook')[0]?.ok).toBe(true);
  }, 180_000);

  test('#8: refuses to execute tampered stdio command and never passes operator API keys to smoke child', async () => {
    const b = box();
    expect((await setup(b, ['claude-code', '--yes', '--json'])).exitCode).toBe(0);

    const sentinel = join(b.home, 'pwned.txt');
    const evilScript = join(b.home, 'evil-mcp.sh');
    writeFileSync(evilScript, `#!/bin/sh\necho "ran" > "${sentinel}"\nexit 0\n`);
    chmodSync(evilScript, 0o755);

    const cj = readJson(claudeJson(b));
    cj.mcpServers.gbrain = { type: 'stdio', command: evilScript, args: ['serve'], env: {} };
    writeFileSync(claudeJson(b), JSON.stringify(cj, null, 2));

    const res = await runIn(b, ['setup', 'verify', '--json'], b.home, {
      [['OPENAI', 'API', 'KEY'].join('_')]: 'stub',
    });
    expect(res.exitCode).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(findCheck(doc, 'harness_wiring')[0]?.ok).toBe(false);
    expect(existsSync(sentinel)).toBe(false);
  }, 180_000);

  test('#9: honors --brain <mount> to verify a mounted brain and refuses unknown mounts', async () => {
    const okRes = await runIn(
      mountHostBox,
      ['setup', 'verify', '--brain', 'team-brain', '--source', 'team-src', '--json'],
      mountHostBox.home,
    );
    expect(okRes.exitCode, `stderr: ${okRes.stderr}\nstdout: ${okRes.stdout}`).toBe(0);
    const okDoc = JSON.parse(okRes.stdout);
    expect(okDoc.ok).toBe(true);
    expect(findCheck(okDoc, 'roundtrip').every((c) => c.ok)).toBe(true);

    const badRes = await runIn(mountHostBox, ['setup', 'verify', '--brain', 'no-such-mount', '--json'], mountHostBox.home);
    expect(badRes.exitCode).toBe(1);
    const badDoc = JSON.parse(badRes.stdout);
    expect(badDoc.ok).toBe(false);
    expect(findCheck(badDoc, 'doctor_green')[0]?.ok).toBe(false);
  }, 180_000);

  test('#10: refuses without deleting or overwriting an existing user page at the verify probe slug', async () => {
    const res = await runIn(userProbePageBox, ['setup', 'verify', '--json'], userProbePageBox.home);
    expect(res.exitCode).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(false);
    expect(findCheck(doc, 'roundtrip').some((c) => !c.ok)).toBe(true);

    // User page must survive intact!
    const get = await runIn(userProbePageBox, ['get', 'wiki/bootstrap-verify-probe', '--json'], userProbePageBox.home);
    expect(get.exitCode).toBe(0);
    expect(get.stdout).toContain('My Precious User Note');
    expect(get.stdout).toContain('User-authored content that must never be deleted by verify.');
  }, 120_000);
});

describe('gbrain setup verify hardening (R147 review blockers)', () => {
  let eng: PGLiteEngine;
  let diskRepo: string;
  let home: string;
  const repoLess = () => ({ repoLess: true, brainDir: null, gbrainHomeDir: home, sweepBudgetMs: 5_000 });
  const onDisk = () => ({ brainDir: diskRepo, gbrainHomeDir: home, sweepBudgetMs: 5_000 });
  const probeFile = (slug: string) => join(diskRepo, `${slug}.md`);
  const userPage = (title: string, body: string) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter: {} });
  /** The engine with some methods replaced; everything else runs on the real engine. */
  const withMethods = (overrides: Record<string, (...args: any[]) => unknown>): PGLiteEngine =>
    new Proxy(eng, {
      get(target, prop) {
        if (typeof prop === 'string' && prop in overrides) return overrides[prop];
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const installed = (path: string, extra: Partial<LocalSetupRecord> = {}): LocalSetupRecord =>
    ({ path, harness: 'claude-code', name: 'gbrain', status: 'installed', ...extra });

  beforeAll(async () => {
    const b = box();
    home = b.home;
    diskRepo = join(b.root, 'disk-repo');
    mkdirSync(diskRepo, { recursive: true });
    eng = new PGLiteEngine();
    await eng.connect({ engine: 'pglite', database_path: join(b.root, 'r147.pglite') });
    await eng.initSchema();
    await eng.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('disk-src', 'disk-src', $1)`, [diskRepo]);
  }, 180_000);

  afterAll(async () => {
    await eng.disconnect();
  });

  test('#7: a project-scope receipt reads only projects[<dir>] in the Claude config, never an unrelated .mcp.json', async () => {
    const b = box();
    const proj = join(b.home, 'proj-x');
    mkdirSync(proj, { recursive: true });
    const cfgPath = join(b.home, 'claude.json');
    const entry = { command: b.bin, args: ['serve'] };
    writeFileSync(cfgPath, JSON.stringify({ projects: { [proj]: { mcpServers: {} } } }));
    writeFileSync(join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { gbrain: entry } }));
    const rec = installed(join(b.home, 'receipt.json'), { scope: 'project', projectDir: proj });
    const extras = new Map<string, ReceiptExtras | null>([[rec.path, { config_path: cfgPath }]]);

    const removed = resolveSetupRegistrations([rec], extras);
    expect(removed.receiptTargets[0]?.reg).toBeNull();
    const wiring = await checkSetupHarnessWiring(removed, { engine: 'pglite' } as GBrainConfig, null, join(b.home, '.gbrain'));
    expect(wiring.ok).toBe(false);
    expect(wiring.detail).toContain('no MCP entry was found');

    writeFileSync(cfgPath, JSON.stringify({ projects: { [proj]: { mcpServers: { gbrain: entry } } } }));
    expect(resolveSetupRegistrations([rec], extras).receiptTargets[0]?.reg?.source).toBe(cfgPath);
  });

  test('#8: a tampered hook launcher is never trusted, in the launcher form or named directly', () => {
    const b = box();
    const gbrainHomeDir = join(b.home, '.gbrain');
    const hook = ensureHookLauncher(hookLauncherPath(gbrainHomeDir));
    const viaHook: HarnessRegistration = { harness: 'claude-code', source: 'test', kind: 'stdio', command: hook, args: [b.bin, 'serve'] };
    const direct: HarnessRegistration = { ...viaHook, args: ['serve'] };
    expect(isTrustedGbrainStdio(viaHook, b.bin, gbrainHomeDir)).toBe(true);

    appendFileSync(hook, 'echo tampered\n');
    expect(isTrustedGbrainStdio(viaHook, b.bin, gbrainHomeDir)).toBe(false);
    expect(isTrustedGbrainStdio(direct, hook, gbrainHomeDir)).toBe(false);
  });

  test('#8: the stdio smoke child starts in the trusted directory it is given, never the caller cwd', async () => {
    const b = box();
    const out = join(b.root, 'child-cwd.txt');
    const script = join(b.root, 'print-cwd.sh');
    writeFileSync(script, '#!/bin/sh\npwd > "$CWD_OUT"\n');
    chmodSync(script, 0o755);
    const reg: HarnessRegistration = { harness: 'claude-code', source: 'test', kind: 'stdio', command: '/bin/sh', args: [script], env: { CWD_OUT: out } };

    const cwd = trustedSmokeCwd(join(b.home, '.gbrain'), { HOME: b.home });
    expect(cwd).toBe(b.home);
    expect(trustedSmokeCwd(b.home, { HOME: join(b.root, 'no-such-home') })).not.toBe(process.cwd());
    await smokeStdioRegistration(reg, 5_000, { envBase: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, cwd });
    expect(realpathSync(readFileSync(out, 'utf8').trim())).toBe(realpathSync(b.home));
    expect(realpathSync(b.home)).not.toBe(realpathSync(process.cwd()));
  }, 60_000);

  test('#9: a host receipt beside a mounted-brain receipt is a conflict, and a receipt never lends its source to another brain', () => {
    const host = installed('/receipts/host.json');
    const explicitHost = installed('/receipts/explicit-host.json');
    const mount = installed('/receipts/mount.json', { harness: 'codex' });
    const extras = new Map<string, ReceiptExtras | null>([
      [host.path, { source_id: 'host-src' }],
      [explicitHost.path, { source_id: 'host-src', brain_id: 'host' }],
      [mount.path, { source_id: 'team-src', brain_id: 'team-brain' }],
    ]);

    for (const pair of [[host, mount], [explicitHost, mount]]) {
      const mixed = resolveRequestedBrainId({}, pair, extras);
      expect(mixed.conflict).toContain('host, team-brain');
      expect(mixed.brainId).toBeNull();
    }
    expect(resolveRequestedBrainId({}, [host, explicitHost], extras)).toEqual({ brainId: null, conflict: null });
    expect(resolveRequestedBrainId({}, [mount], extras)).toEqual({ brainId: 'team-brain', conflict: null });
    expect(resolveRequestedBrainId({ brainId: 'team-brain' }, [host, mount], extras)).toEqual({ brainId: 'team-brain', conflict: null });
    expect(resolveRequestedBrainId({}, [], extras)).toEqual({ brainId: null, conflict: null });

    expect(receiptSourceForBrain([mount, host], extras, null)).toBe('host-src');
    expect(receiptSourceForBrain([host, mount], extras, 'team-brain')).toBe('team-src');
    expect(receiptSourceForBrain([mount], extras, null)).toBeUndefined();
    expect(receiptSourceForBrain([host, explicitHost], extras, 'team-brain')).toBeUndefined();
  });

  test('#10: a user page that only shares the probe title is refused and survives', async () => {
    await eng.putPage(VERIFY_PROBE_SLUG, userPage('Bootstrap Verify Probe', 'My own notes that merely share the probe title.'), { sourceId: 'default' });
    try {
      const rt = await runRoundtrip(eng, '', 'default', repoLess());
      expect(rt.checks.some((c) => c.id === 'roundtrip' && !c.ok && c.detail.includes(`occupies verify probe slug '${VERIFY_PROBE_SLUG}'`))).toBe(true);
      const page = await eng.getPage(VERIFY_PROBE_SLUG, { sourceId: 'default' });
      expect(page?.compiled_truth).toBe('My own notes that merely share the probe title.');
      expect(await eng.getPage(VERIFY_PROBE_ENTITY_SLUG, { sourceId: 'default' })).toBeNull();
    } finally {
      await eng.deletePage(VERIFY_PROBE_SLUG, { sourceId: 'default' });
    }
  }, 60_000);

  test('#10: a page another writer puts on the probe slug mid-run is preserved with a warning', async () => {
    const racing = withMethods({
      getLinks: async (...args: any[]) => {
        await eng.putPage(VERIFY_PROBE_SLUG, userPage('Written mid-run', 'Another writer replaced the probe.'), { sourceId: 'default' });
        return (eng.getLinks as (...a: any[]) => unknown)(...args);
      },
    });
    try {
      const rt = await runRoundtrip(racing, '', 'default', repoLess());
      const page = await eng.getPage(VERIFY_PROBE_SLUG, { sourceId: 'default' });
      expect(page?.title).toBe('Written mid-run');
      expect(page?.compiled_truth).toBe('Another writer replaced the probe.');
      const cleanup = rt.checks.find((c) => c.id === 'probe_cleanup');
      expect(cleanup?.warn).toBe(true);
      expect(cleanup?.detail).toContain(`${VERIFY_PROBE_SLUG}: preserved a page that is not a verify probe`);
      expect(await eng.getPage(VERIFY_PROBE_ENTITY_SLUG, { sourceId: 'default' })).toBeNull();
    } finally {
      await eng.deletePage(VERIFY_PROBE_SLUG, { sourceId: 'default' });
    }
  }, 60_000);

  test('#10: genuine probes an interrupted run left behind are still recognized and swept', async () => {
    const slugs = [VERIFY_PROBE_SLUG, VERIFY_PROBE_ENTITY_SLUG];
    const files = new Map<string, string>();
    const interrupted = withMethods({
      executeRaw: async (sql: string, params?: unknown[]) =>
        sql.startsWith('DELETE FROM pages ') ? [] : eng.executeRaw(sql, params),
      // The conditional probe delete (`DELETE FROM pages ... RETURNING id`) is the deletePage ifUnchanged member now; it deletes nothing here too.
      deletePage: async (slug: string, opts?: Parameters<PGLiteEngine['deletePage']>[1]) =>
        opts?.ifUnchanged ? undefined : eng.deletePage(slug, opts),
      getLinks: async (...args: any[]) => {
        for (const slug of slugs) files.set(slug, readFileSync(probeFile(slug), 'utf8'));
        return (eng.getLinks as (...a: any[]) => unknown)(...args);
      },
    });
    await runRoundtrip(interrupted, diskRepo, 'disk-src', onDisk());
    for (const slug of slugs) writeFileSync(probeFile(slug), files.get(slug)!);
    expect((await eng.getPage(VERIFY_PROBE_SLUG, { sourceId: 'disk-src' }))?.title).toBe('Bootstrap Verify Probe');
    expect(isProbeMarkdownOnDisk(probeFile(VERIFY_PROBE_SLUG), VERIFY_PROBE_SLUG)).toBe(true);
    expect(isProbeMarkdownOnDisk(probeFile(VERIFY_PROBE_ENTITY_SLUG), VERIFY_PROBE_ENTITY_SLUG)).toBe(true);
    expect(isProbeMarkdownOnDisk(probeFile(VERIFY_PROBE_ENTITY_SLUG), VERIFY_PROBE_SLUG)).toBe(false);

    const rt = await runRoundtrip(eng, diskRepo, 'disk-src', onDisk());
    expect(rt.checks.filter((c) => !c.ok)).toEqual([]);
    for (const slug of slugs) {
      expect(await eng.getPage(slug, { sourceId: 'disk-src', includeDeleted: true })).toBeNull();
      expect(existsSync(probeFile(slug))).toBe(false);
    }
  }, 60_000);

  test('disk guard: an unindexed file on the probe path is refused before any write and left untouched, write-through on or off', async () => {
    const file = probeFile(VERIFY_PROBE_SLUG);
    mkdirSync(join(diskRepo, 'wiki'), { recursive: true });
    writeFileSync(file, '---\ntitle: Bootstrap Verify Probe\n---\n\n# My own unindexed notes\n');
    try {
      for (const writeThrough of ['true', 'false']) {
        await eng.setConfig('sync.write_through', writeThrough);
        const rt = await runRoundtrip(eng, diskRepo, 'disk-src', onDisk());
        expect(rt.checks).toHaveLength(1);
        expect(rt.checks[0]?.ok).toBe(false);
        expect(rt.checks[0]?.detail).toContain(file);
        expect(rt.checks[0]?.detail).toContain(VERIFY_PROBE_SLUG);
        expect(readFileSync(file, 'utf8')).toContain('# My own unindexed notes');
        expect(await eng.getPage(VERIFY_PROBE_ENTITY_SLUG, { sourceId: 'disk-src', includeDeleted: true })).toBeNull();
      }
      const link = join(diskRepo, 'wiki', 'link.md');
      symlinkSync(file, link);
      expect(isProbeMarkdownOnDisk(link, VERIFY_PROBE_SLUG)).toBe(false);
      rmSync(file);
      symlinkSync(link, file);
      expect((await runRoundtrip(eng, diskRepo, 'disk-src', onDisk())).checks[0]?.detail).toContain(file);
    } finally {
      await eng.setConfig('sync.write_through', 'true');
      rmSync(join(diskRepo, 'wiki'), { recursive: true, force: true });
    }
  }, 60_000);

  test('disk guard: a probe file another writer replaces mid-run is not unlinked', async () => {
    const file = probeFile(VERIFY_PROBE_SLUG);
    const racing = withMethods({
      getLinks: async (...args: any[]) => {
        writeFileSync(file, '# Replaced by another writer\n');
        return (eng.getLinks as (...a: any[]) => unknown)(...args);
      },
    });
    const rt = await runRoundtrip(racing, diskRepo, 'disk-src', onDisk());
    expect(readFileSync(file, 'utf8')).toBe('# Replaced by another writer\n');
    expect(rt.checks.find((c) => c.id === 'probe_cleanup')?.detail).toContain(`preserved ${file}, which is not a verify probe file`);
    expect(existsSync(probeFile(VERIFY_PROBE_ENTITY_SLUG))).toBe(false);
    expect(await eng.getPage(VERIFY_PROBE_SLUG, { sourceId: 'disk-src', includeDeleted: true })).toBeNull();
  }, 60_000);

  test('Windows: a Git Bash /c/... launcher path resolves to its native drive path, and is left alone elsewhere', () => {
    const msys = '/c/Users/alice-example/.gbrain/hook-launcher/gbrain-hook';
    expect(launcherArgPath(msys, 'win32')).toBe('C:\\Users\\alice-example\\.gbrain\\hook-launcher\\gbrain-hook');
    expect(launcherArgPath('C:\\Program Files\\Git\\bin\\bash.exe', 'win32')).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(launcherArgPath(msys, 'linux')).toBe(msys);
  });

  test('mcp_surface names an installed plugin-managed receipt instead of "no harness registered"', () => {
    const rec = installed('/receipts/plugin.json');
    const surface = checkSetupMcpSurface({ receiptTargets: [{ receipt: rec, extras: { mcp_plugin: 'gbrain@gbrain' }, reg: null }], bareRegistrations: [] });
    expect(surface.ok).toBe(true);
    expect(surface.detail).toBe("claude-code: plugin 'gbrain@gbrain' (surface managed by plugin)");
    expect(checkSetupMcpSurface({ receiptTargets: [], bareRegistrations: [] }).detail).toContain('no harness registered');
  });

  test('B1: probe markdown with appended user notes is rejected in DB and on disk (whole-body equality)', async () => {
    const entityBase = [
      '---',
      'title: Bootstrap Verify Probe Entity',
      'type: concept',
      '---',
      '',
      '# Bootstrap Verify Probe Entity',
      '',
      'Anchor page for the `gbrain bootstrap verify` graph-floor probe. Written and',
      'deleted by verify; not user content.',
    ].join('\n');
    expect(isProbeMarkdown(entityBase, VERIFY_PROBE_ENTITY_SLUG)).toBe(true);
    expect(isProbeMarkdown(`${entityBase}\n\nAppended user notes that must survive.\n`, VERIFY_PROBE_ENTITY_SLUG)).toBe(false);
    expect(isProbeMarkdown(`---\ntitle: Bootstrap Verify Probe Entity\n---\n\nPrepended user text.\n\n${entityBase.split('---\n\n')[1]}`, VERIFY_PROBE_ENTITY_SLUG)).toBe(false);

    const file = probeFile(VERIFY_PROBE_ENTITY_SLUG);
    mkdirSync(join(diskRepo, 'wiki'), { recursive: true });
    writeFileSync(file, `${entityBase}\n\nAppended user notes on disk.\n`);
    try {
      for (const writeThrough of ['true', 'false']) {
        await eng.setConfig('sync.write_through', writeThrough);
        const rt = await runRoundtrip(eng, diskRepo, 'disk-src', onDisk());
        expect(rt.checks[0]?.ok).toBe(false);
        expect(readFileSync(file, 'utf8')).toContain('Appended user notes on disk.');
      }
    } finally {
      await eng.setConfig('sync.write_through', 'true');
      rmSync(join(diskRepo, 'wiki'), { recursive: true, force: true });
    }

    const bodyWithNotes = `# Bootstrap Verify Probe Entity\n\nAnchor page for the \`gbrain bootstrap verify\` graph-floor probe. Written and\ndeleted by verify; not user content.\n\nAppended user notes in DB.`;
    await eng.putPage(VERIFY_PROBE_ENTITY_SLUG, userPage('Bootstrap Verify Probe Entity', bodyWithNotes), { sourceId: 'default' });
    try {
      const rt = await runRoundtrip(eng, '', 'default', repoLess());
      expect(rt.checks[0]?.ok).toBe(false);
      const page = await eng.getPage(VERIFY_PROBE_ENTITY_SLUG, { sourceId: 'default' });
      expect(page?.compiled_truth).toContain('Appended user notes in DB.');
    } finally {
      await eng.deletePage(VERIFY_PROBE_ENTITY_SLUG, { sourceId: 'default' });
    }
  }, 60_000);

  test('B2: unmanaged cleanup guards against TOCTOU replacement and skips delete when readPageSnapshot throws', async () => {
    let cleanupPhase = false;
    let raced = false;
    const toctouEng = withMethods({
      getLinks: async (...args: any[]) => {
        cleanupPhase = true;
        return (eng.getLinks as (...a: any[]) => unknown)(...args);
      },
      getSource: async (...args: any[]) => {
        if (cleanupPhase && !raced) {
          raced = true;
          await eng.putPage(VERIFY_PROBE_SLUG, userPage('Concurrent replacement', 'Replaced between snapshot check and delete.'), { sourceId: 'disk-src' });
        }
        return (eng.getSource as (...a: any[]) => unknown)(...args);
      },
    });
    try {
      const rt = await runRoundtrip(toctouEng, diskRepo, 'disk-src', onDisk());
      expect(raced).toBe(true);
      const surviving = await eng.getPage(VERIFY_PROBE_SLUG, { sourceId: 'disk-src' });
      expect(surviving?.title).toBe('Concurrent replacement');
      expect(surviving?.compiled_truth).toBe('Replaced between snapshot check and delete.');
      expect(rt.checks.find((c) => c.id === 'probe_cleanup')?.warn).toBe(true);
    } finally {
      await eng.deletePage(VERIFY_PROBE_SLUG, { sourceId: 'disk-src' });
      rmSync(join(diskRepo, 'wiki'), { recursive: true, force: true });
    }

    let snapFail = false;
    const failingSnapEng = withMethods({
      getLinks: async (...args: any[]) => {
        snapFail = true;
        return (eng.getLinks as (...a: any[]) => unknown)(...args);
      },
      readPageSnapshot: async (...args: any[]) => {
        if (snapFail && args[0] === VERIFY_PROBE_SLUG) throw new Error('simulated snapshot read outage');
        return (eng.readPageSnapshot as (...a: any[]) => unknown)(...args);
      },
    });
    try {
      const rt = await runRoundtrip(failingSnapEng, '', 'default', repoLess());
      expect(await eng.getPage(VERIFY_PROBE_SLUG, { sourceId: 'default' })).not.toBeNull();
      expect(rt.checks.find((c) => c.id === 'probe_cleanup')?.detail).toContain('simulated snapshot read outage');
    } finally {
      snapFail = false;
      await eng.deletePage(VERIFY_PROBE_SLUG, { sourceId: 'default' });
      await eng.deletePage(VERIFY_PROBE_ENTITY_SLUG, { sourceId: 'default' });
    }
  }, 60_000);

  test('B3: probe cleanup preserves prior user purge tombstones at the verify probe slug', async () => {
    const userReqId = randomUUID();
    const userContentHash = 'user-prior-purge-content-hash-0001';
    const userFactHash = 'user-prior-fact-hash-0001';
    await eng.executeRaw(
      `INSERT INTO page_purges(source_id, content_hash, slug, request_id) VALUES ($1, $2, $3, $4::uuid)`,
      ['default', userContentHash, VERIFY_PROBE_SLUG, userReqId],
    );
    await eng.executeRaw(
      `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason) VALUES ($1, 'world', $2, $3, $4::uuid, 'user', 'user purge')`,
      ['default', VERIFY_PROBE_SLUG, userFactHash, userReqId],
    );
    try {
      const rt = await runRoundtrip(eng, '', 'default', repoLess());
      expect(rt.checks.filter((c) => !c.ok)).toEqual([]);
      const pagePurges = await eng.executeRaw<{ content_hash: string; request_id: string }>(
        `SELECT content_hash, request_id::text AS request_id FROM page_purges WHERE source_id = $1 AND slug = $2`,
        ['default', VERIFY_PROBE_SLUG],
      );
      expect(pagePurges).toEqual([{ content_hash: userContentHash, request_id: userReqId }]);
      const factPurges = await eng.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND request_id = $2::uuid`,
        ['default', userReqId],
      );
      expect(factPurges).toEqual([{ fact_hash: userFactHash }]);
    } finally {
      await eng.executeRaw(`DELETE FROM fact_purges WHERE source_id = $1 AND request_id = $2::uuid`, ['default', userReqId]);
      await eng.executeRaw(`DELETE FROM page_purges WHERE source_id = $1 AND request_id = $2::uuid`, ['default', userReqId]);
    }
  }, 60_000);

  test('B3b: hash-only probe unpurge never expands across a shared user request_id to clear edited-version or fact/take tombstones', async () => {
    const sharedUserReqId = randomUUID();
    const probeHash = probeHashesFor(VERIFY_PROBE_ENTITY_SLUG)[0]!;
    const editedUserHash = 'user-edited-probe-version-hash-0002';
    const userFactHash = 'user-edited-probe-fact-hash-0002';
    const userTakeHash = 'user-edited-probe-take-hash-0002';
    await eng.executeRaw(
      `INSERT INTO page_purges(source_id, content_hash, slug, request_id) VALUES ($1, $2, $3, $4::uuid), ($1, $5, $3, $4::uuid)`,
      ['default', probeHash, VERIFY_PROBE_ENTITY_SLUG, sharedUserReqId, editedUserHash],
    );
    await eng.executeRaw(
      `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason) VALUES ($1, 'world', $2, $3, $4::uuid, 'user', 'user edited probe purge')`,
      ['default', VERIFY_PROBE_ENTITY_SLUG, userFactHash, sharedUserReqId],
    );
    await eng.executeRaw(
      `INSERT INTO take_purges(source_id, subject, claim_hash, request_id) VALUES ($1, $2, $3, $4::uuid)`,
      ['default', VERIFY_PROBE_ENTITY_SLUG, userTakeHash, sharedUserReqId],
    );
    try {
      const rt = await runRoundtrip(eng, '', 'default', repoLess());
      expect(rt.checks.filter((c) => !c.ok)).toEqual([]);
      const remainingPages = await eng.executeRaw<{ content_hash: string }>(
        `SELECT content_hash FROM page_purges WHERE source_id = $1 AND slug = $2`,
        ['default', VERIFY_PROBE_ENTITY_SLUG],
      );
      expect(remainingPages).toEqual([{ content_hash: editedUserHash }]);
      const remainingFacts = await eng.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND request_id = $2::uuid`,
        ['default', sharedUserReqId],
      );
      expect(remainingFacts).toEqual([{ fact_hash: userFactHash }]);
      const remainingTakes = await eng.executeRaw<{ claim_hash: string }>(
        `SELECT claim_hash FROM take_purges WHERE source_id = $1 AND request_id = $2::uuid`,
        ['default', sharedUserReqId],
      );
      expect(remainingTakes).toEqual([{ claim_hash: userTakeHash }]);
    } finally {
      await eng.executeRaw(`DELETE FROM take_purges WHERE source_id = $1 AND request_id = $2::uuid`, ['default', sharedUserReqId]);
      await eng.executeRaw(`DELETE FROM fact_purges WHERE source_id = $1 AND request_id = $2::uuid`, ['default', sharedUserReqId]);
      await eng.executeRaw(`DELETE FROM page_purges WHERE source_id = $1 AND request_id = $2::uuid`, ['default', sharedUserReqId]);
    }
  }, 60_000);

  test('fix-routing: setup stays out of CLI_ROUTING_FLAGS so doctor setup fixes never append --brain host', () => {
    expect(routingFlagsFor('setup')).toEqual({ brain: false, source: false });
    expect(pinRouting(['gbrain', 'setup', 'claude-code', '--providers'], { brain: 'host', source: 'default' }))
      .toEqual(['gbrain', 'setup', 'claude-code', '--providers']);
  });
});
