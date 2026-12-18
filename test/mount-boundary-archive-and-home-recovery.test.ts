/**
 * Regression suite for mount boundary privacy guards and non-destructive
 * existing-install recovery:
 *   1. Personal transcript archiving defaults off on mounted/non-host brains
 *      and fresh company/mounted init does not auto-stamp personal audience.
 *   2. Rejecting unsafe home/config/ancestor mount paths on add AND failing
 *      closed on pre-existing unsafe mounts.json entries without silent
 *      fallback or data moves.
 *   3. Scheduled upkeep wrapper pins --brain host.
 *   4. Working inspection & recovery (mounts list, mounts remove, doctor)
 *      on affected installations with zero data deletion or relocation.
 *   5. Normal team writes still route cleanly to company mounts while
 *      personal notes and personal conversation archives stay personal.
 *
 * Synthetic labeled fixtures only (alice-example, acme-example).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolveBrainId } from '../src/core/brain-resolver.ts';
import { HOST_BRAIN_ID, type MountEntry } from '../src/core/brain-registry.ts';
import { resolveArchiveEnabled } from '../src/core/transcripts/archive-default.ts';
import { runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { ensureSoloDeclaredAudience } from '../src/core/facts/writeback-audience.ts';
import { renderScheduleWrapper, SCHEDULED_RUN_ARGS, windowsScheduleCommand } from '../src/commands/maintain-schedule.ts';
import { conversation, staticReader } from './helpers/transcript-archive.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import type { GBrainConfig } from '../src/core/config.ts';

const CLI_ENTRY = join(process.cwd(), 'src/cli.ts');

function runCli(args: string[], opts: { home: string; gbrainHome?: string; cwd?: string; env?: Record<string, string>; input?: string }) {
  const env: Record<string, string> = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: opts.home,
    GBRAIN_HOME: opts.gbrainHome ?? opts.home,
    GBRAIN_NO_UPDATE_CHECK: '1',
    GBRAIN_TELEMETRY: 'off',
    NO_COLOR: '1',
    ...(opts.env || {}),
  };
  const r = spawnSync('bun', ['run', CLI_ENTRY, ...args], {
    cwd: opts.cwd || opts.home,
    env,
    input: opts.input,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

for (const backend of testBackends()) {
  describe(`[${backend}] mount boundary archive & audience defaults`, () => {
    let engine: BrainEngine;
    let disposePg: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        disposePg = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
    });

    afterAll(async () => {
      if (disposePg) await disposePg();
      else if (engine) await engine.disconnect();
    });

    beforeEach(async () => {
      if (backend === 'pglite') await resetPgliteState(engine as PGLiteEngine);
      else {
        await engine.executeRaw('DELETE FROM pages');
        await engine.executeRaw('DELETE FROM config');
      }
    });

    test('resolveArchiveEnabled defaults OFF on mounted brains even when brain.audience=personal', async () => {
      await engine.setConfig('brain.audience', 'personal');
      const onMount = await resolveArchiveEnabled(engine, { config: null, brainId: 'acme-example' });
      expect(onMount.enabled).toBe(false);
      expect(onMount.source).toBe('mount');
      expect(onMount.offered).toBe(false);

      // Remote callers stay disabled regardless of brainId
      const remoteRes = await resolveArchiveEnabled(engine, { config: null, remote: true, brainId: HOST_BRAIN_ID });
      expect(remoteRes.enabled).toBe(false);
      expect(remoteRes.source).toBe('remote');

      // Personal host brain remains enabled by default
      const onHost = await resolveArchiveEnabled(engine, { config: null, brainId: HOST_BRAIN_ID });
      expect(onHost.enabled).toBe(true);
      expect(onHost.source).toBe('default');

      // Explicit per-brain authorization still works when intentionally set
      await engine.setConfig('transcripts.archive.enabled', 'true');
      const explicitMount = await resolveArchiveEnabled(engine, { config: null, brainId: 'acme-example' });
      expect(explicitMount.enabled).toBe(true);
      expect(explicitMount.source).toBe('explicit');
    });

    test('runArchiveMaintenance skips mounted brain and writes 0 personal transcript pages', async () => {
      await engine.setConfig('brain.audience', 'personal');
      await withEnv({ GBRAIN_BRAIN_ID: 'acme-example' }, async () => {
        const outcome = await runArchiveMaintenance(engine, {
          runner: 'serve',
          now: new Date('2026-12-18T12:00:00Z'),
          readers: [staticReader('claude-code', [
            conversation('claude-code', 'synth-personal-sess', [
              ['user', '2026-12-18T11:00:00.000Z', 'SYNTH-PERSONAL-NOTE for alice-example'],
            ]),
          ])],
        });
        expect(outcome.status).toBe('skipped');
        expect(outcome.code).toBe('archive_off');
        const rows = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages');
        expect(rows).toEqual([]);
      });
    });

    test('ensureSoloDeclaredAudience does not auto-stamp personal on company-brain schema pack or mounted brain', async () => {
      const cfgCompany = { engine: 'pglite' } as GBrainConfig;
      const stampedCompany = await ensureSoloDeclaredAudience(engine, cfgCompany, { fresh: true, schemaPack: 'company-brain' });
      expect(stampedCompany).toBe(false);
      expect(await engine.getConfig('brain.audience')).toBeNull();

      const cfgMount = { engine: 'pglite' } as GBrainConfig;
      const stampedMount = await ensureSoloDeclaredAudience(engine, cfgMount, { fresh: true, brainId: 'acme-example' });
      expect(stampedMount).toBe(false);
      expect(await engine.getConfig('brain.audience')).toBeNull();

      const cfgPersonal = { engine: 'pglite' } as GBrainConfig;
      const stampedPersonal = await ensureSoloDeclaredAudience(engine, cfgPersonal, { fresh: true, brainId: HOST_BRAIN_ID });
      expect(stampedPersonal).toBe(true);
      expect(await engine.getConfig('brain.audience')).toBe('personal');
    });
  });
}

describe('scheduled maintenance wrapper pins --brain host', () => {
  test('SCHEDULED_RUN_ARGS, renderScheduleWrapper, and windowsScheduleCommand explicitly pass --brain host', () => {
    expect(SCHEDULED_RUN_ARGS.slice(0, 2)).toEqual(['--brain', 'host']);
    const wrapper = renderScheduleWrapper({
      gbrainCommand: ['/usr/local/bin/gbrain'],
      gbrainEnvFile: '/tmp/home/.gbrain/env',
    });
    expect(wrapper).toContain('exec "$_gbrain" --brain host maintain --unattended --runner schedule');
    const win = windowsScheduleCommand(['C:\\gbrain\\gbrain.exe']);
    expect(win).toContain('--brain host maintain --unattended --runner schedule');
  });
});

describe('pre-existing unsafe home/ancestor mount fail-closed & safe non-destructive recovery', () => {
  const dirs: string[] = [];
  let root: string;
  let templateHome: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-boundary-e2e-'));
    dirs.push(root);
    templateHome = join(root, '_template');
    mkdirSync(templateHome, { recursive: true });
    const init = runCli(['init', '--pglite', '--no-embedding'], { home: templateHome, cwd: templateHome });
    if (init.status !== 0) throw new Error(`template init failed: ${init.stderr}`);
  }, 60_000);

  afterAll(() => {
    for (const d of dirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  function cloneBrain(targetHome: string): string {
    mkdirSync(targetHome, { recursive: true });
    cpSync(join(templateHome, '.gbrain'), join(targetHome, '.gbrain'), { recursive: true });
    const cfgPath = join(targetHome, '.gbrain', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const dbPath = join(targetHome, '.gbrain', 'brain.pglite');
    cfg.database_path = dbPath;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
    return dbPath;
  }

  test('resolveBrainId fails closed on pre-existing $HOME, configDir, and ancestor mounts without silent fallback', async () => {
    const fakeHome = join(root, 'unit-fake-home');
    const fakePersonal = join(fakeHome, 'notes');
    const fakeConfigDir = join(fakeHome, '.gbrain');
    mkdirSync(fakePersonal, { recursive: true });
    mkdirSync(fakeConfigDir, { recursive: true });
    await withEnv({ HOME: fakeHome, GBRAIN_HOME: fakeHome }, () => {
      const homeMount: MountEntry[] = [
        { id: 'acme-example', path: fakeHome, engine: 'pglite', database_path: '/tmp/acme.pglite', enabled: true },
      ];
      expect(() => resolveBrainId(null, fakePersonal, () => homeMount)).toThrow(/unsafe path|mounts remove acme-example/i);

      const ancestorMount: MountEntry[] = [
        { id: 'acme-parent', path: dirname(fakeHome), engine: 'pglite', database_path: '/tmp/acme.pglite', enabled: true },
      ];
      expect(() => resolveBrainId(null, fakePersonal, () => ancestorMount)).toThrow(/unsafe path|mounts remove acme-parent/i);

      // Explicit --brain host still works for controlled recovery
      expect(resolveBrainId('host', fakePersonal, () => homeMount)).toBe('host');
    });
  });

  test('end-to-end CLI: rejects home add, fails closed on pre-existing home mount, recovers cleanly without moving data, keeps personal personal and team writes working', () => {
    const home = join(root, 'e2e-user');
    const personalNotes = join(home, 'personal-notes');
    const acmeRepo = join(home, 'work/acme-example');
    const acmeHome = join(root, 'e2e-acme-home');
    const claudeDir = join(home, '.claude/projects/-tmp-personal-diary');
    mkdirSync(personalNotes, { recursive: true });
    mkdirSync(acmeRepo, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const nowIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    writeFileSync(join(claudeDir, 'synth-personal.jsonl'), [
      JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'synth-personal-e2e', timestamp: nowIso, cwd: personalNotes, message: { role: 'user', content: 'SYNTH-PERSONAL-NOTE private diary entry for alice-example.' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: 'synth-personal-e2e', timestamp: nowIso, cwd: personalNotes, message: { role: 'assistant', content: [{ type: 'text', text: 'Saved personal reminder.' }] } }),
    ].join('\n') + '\n');

    cloneBrain(home);
    const acmeDb = cloneBrain(acmeHome);

    // Seed one personal page and one team page to verify ZERO silent data moves/deletes
    expect(runCli(['put', 'personal/seed', '--content-origin', 'user_said'], {
      home, cwd: home, input: '---\ntitle: Personal Seed\n---\nAlice personal seed.\n',
    }).status).toBe(0);
    expect(runCli(['put', 'team/handbook', '--content-origin', 'user_said'], {
      home, gbrainHome: acmeHome, cwd: acmeHome, input: '---\ntitle: Acme Handbook\n---\nAcme team handbook.\n',
    }).status).toBe(0);

    // 1. New home mount add is rejected
    const badAdd = runCli(['mounts', 'add', 'acme-example', '--path', home, '--engine', 'pglite', '--db-path', acmeDb], { home, cwd: home });
    expect(badAdd.status).not.toBe(0);
    expect(badAdd.stderr + badAdd.stdout).toMatch(/home|dedicated|unsafe/i);

    // 2. Simulate pre-existing affected mounts.json pointing at $HOME
    writeFileSync(join(home, '.gbrain/mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'acme-example', path: home, engine: 'pglite', database_path: acmeDb, enabled: true }],
    }, null, 2) + '\n');

    // Ambient write from ~/personal-notes MUST fail closed (neither leaks to acme nor silently writes)
    const blockedPut = runCli(['put', 'notes/synth-blocked', '--content-origin', 'user_said'], {
      home, cwd: personalNotes, input: '---\ntitle: Blocked Personal Note\n---\nMust not leak to acme.\n',
    });
    expect(blockedPut.status).not.toBe(0);
    expect(blockedPut.stderr + blockedPut.stdout).toMatch(/mounts remove acme-example/i);

    // 3. Inspection and recovery commands MUST stay working on the affected install
    const listHuman = runCli(['mounts', 'list'], { home, cwd: home });
    expect(listHuman.status).toBe(0);
    expect(listHuman.stdout).toContain('acme-example');
    expect(listHuman.stdout).toMatch(/UNSAFE|unsafe/i);

    const listJson = runCli(['mounts', 'list', '--json'], { home, cwd: home });
    expect(listJson.status).toBe(0);
    const parsedList = JSON.parse(listJson.stdout);
    expect(parsedList.mounts[0].boundary_warning).toBeTruthy();

    const docOnly = runCli(['doctor', '--only', 'mount_path_boundary', '--json'], { home, cwd: home });
    const parsedDocOnly = JSON.parse(docOnly.stdout);
    const boundaryCheck = (parsedDocOnly.checks || []).find((c: { name: string }) => c.name === 'mount_path_boundary');
    expect(boundaryCheck?.status).toBe('fail');
    expect(boundaryCheck?.message).toContain('acme-example');

    // Plain doctor from $HOME also runs without crashing and reports mount_path_boundary
    const docFull = runCli(['doctor', '--fast', '--json'], { home, cwd: home });
    const parsedDocFull = JSON.parse(docFull.stdout);
    expect((parsedDocFull.checks || []).some((c: { name: string; status: string }) => c.name === 'mount_path_boundary' && c.status === 'fail')).toBe(true);

    // 4. Safe non-destructive removal leaves all original data untouched
    const rmRes = runCli(['mounts', 'remove', 'acme-example'], { home, cwd: home });
    expect(rmRes.status).toBe(0);
    expect(existsSync(acmeDb)).toBe(true);

    // Verify original seed pages are completely untouched in their original DBs (zero silent moves)
    expect(runCli(['get', 'personal/seed', '--json'], { home, cwd: home }).status).toBe(0);
    expect(runCli(['get', 'team/handbook', '--json'], { home, gbrainHome: acmeHome, cwd: acmeHome }).status).toBe(0);
    expect(runCli(['get', 'notes/synth-blocked', '--json'], { home, gbrainHome: acmeHome, cwd: acmeHome }).status).not.toBe(0);

    // 5. Re-add at dedicated directory: team writes work cleanly, personal notes stay personal,
    //    and personal transcripts NEVER leak into acme-example!
    expect(runCli(['mounts', 'add', 'acme-example', '--path', acmeRepo, '--engine', 'pglite', '--db-path', acmeDb], { home, cwd: home }).status).toBe(0);

    expect(runCli(['put', 'notes/synth-team-write', '--content-origin', 'user_said'], {
      home, cwd: acmeRepo, input: '---\ntitle: SYNTH-TEAM-WRITE\n---\nTeam launch checklist.\n',
    }).status).toBe(0);
    expect(runCli(['put', 'notes/synth-personal-note', '--content-origin', 'user_said'], {
      home, cwd: personalNotes, input: '---\ntitle: SYNTH-PERSONAL-NOTE\n---\nAlice private note.\n',
    }).status).toBe(0);

    // Team write is in acme-example ONLY
    expect(runCli(['--brain', 'acme-example', 'get', 'notes/synth-team-write', '--json'], { home, cwd: home }).status).toBe(0);
    expect(runCli(['--brain', 'host', 'get', 'notes/synth-team-write', '--json'], { home, cwd: home }).status).not.toBe(0);

    // Personal note is in host ONLY
    expect(runCli(['--brain', 'host', 'get', 'notes/synth-personal-note', '--json'], { home, cwd: home }).status).toBe(0);
    expect(runCli(['--brain', 'acme-example', 'get', 'notes/synth-personal-note', '--json'], { home, cwd: home }).status).not.toBe(0);

    // Personal transcripts archive run inside acmeRepo MUST NOT write to acme-example
    const archInAcme = runCli(['transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'], { home, cwd: acmeRepo });
    expect(archInAcme.status).toBe(0);
    expect(JSON.parse(archInAcme.stdout).enabled).toBe(false);
    expect(JSON.parse(archInAcme.stdout).written).toBe(0);

    // Personal transcripts archive run inside personalNotes STILL archives cleanly into host
    const archInHost = runCli(['transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'], { home, cwd: personalNotes });
    expect(archInHost.status).toBe(0);
    expect(JSON.parse(archInHost.stdout).enabled).toBe(true);
    expect(JSON.parse(archInHost.stdout).written).toBe(1);
  }, 120_000);
});
