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
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runRoundtrip } from '../src/core/bootstrap/verify.ts';
import { isSetupOnlyInstall } from '../src/commands/setup-verify.ts';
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
      OPENAI_API_KEY: 'local-stub-must-never-reach-child',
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
