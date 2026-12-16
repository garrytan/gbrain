/**
 * Dec-14 outside small-fix wave (hermetic CLI, help, skill-resolver, registry, and wave-classification regressions):
 *   - #11532: unreadable config.json warns skill_resolver_config_unreadable even in an empty home
 *   - #11639: doctor --no-embed help surfaces disclose that effect repairs still re-embed
 *   - #11671: gbrain skills share refuses mutually exclusive proposal actions before reading proposals
 *   - #11673: expired doctor budget reports text_projection_readiness once when an engine is connected
 *   - #11663: waveRepairKind / classifyWaveFindings / bannerFindingLine route fence-only Git holds to fences
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { skillResolverCheck, skillResolverView } from '../src/commands/doctor/checks/skill-resolver.ts';
import { help as doctorHelp } from '../src/cli/help/doctor.ts';
import { classifyWaveFindings, REMEDIATE_HELP } from '../src/commands/doctor/remediate.ts';
import { REPAIR_REGISTRY, repairMayEmbed } from '../src/core/repair/registry.ts';
import { DOCTOR_CHECK_REGISTRY, runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { projectionResidentEntry } from '../src/commands/doctor/checks/projection-readiness.ts';
import { pgvectorEntry } from '../src/commands/doctor/checks/schema-health.ts';
import { WAVE_CHECKS, waveRepairKind, type WaveFinding } from '../src/commands/doctor/wave-checks.ts';
import { bannerFindingLine } from '../src/commands/doctor/upgrade-banner.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = resolve(import.meta.dir, '..');
const scratchDirs: string[] = [];
const mkScratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

describe('#11532 skill_resolver unreadable config in an empty home', () => {
  const isolatedHarnessEnv = (dir: string) => ({
    HOME: dir,
    CLAUDE_CONFIG_DIR: join(dir, '.claude'),
    CODEX_HOME: join(dir, '.codex'),
    HERMES_HOME: join(dir, '.hermes'),
    OPENCLAW_HOME: join(dir, '.openclaw'),
    OPENCLAW_STATE_DIR: undefined,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_WORKSPACE_DIR: undefined,
    OPENCLAW_PROFILE: undefined,
    PI_CODING_AGENT_DIR: join(dir, '.pi'),
  });

  test('invalid JSON config.json warns skill_resolver_config_unreadable', async () => {
    const home = mkScratch('gbrain-11532-badjson-');
    writeFileSync(join(home, 'config.json'), '{');
    await withEnv(isolatedHarnessEnv(home), async () => {
      const check = skillResolverCheck(await skillResolverView(home));
      expect(check?.status).toBe('warn');
      expect((check?.details as { code?: string } | undefined)?.code).toBe('skill_resolver_config_unreadable');
    });
  });

  test('non-object JSON config.json warns skill_resolver_config_unreadable', async () => {
    const home = mkScratch('gbrain-11532-array-');
    writeFileSync(join(home, 'config.json'), '[]');
    await withEnv(isolatedHarnessEnv(home), async () => {
      const check = skillResolverCheck(await skillResolverView(home));
      expect(check?.status).toBe('warn');
      expect((check?.details as { code?: string } | undefined)?.code).toBe('skill_resolver_config_unreadable');
    });
  });

  test('empty home without config.json still returns null', async () => {
    const home = mkScratch('gbrain-11532-empty-');
    await withEnv(isolatedHarnessEnv(home), async () => {
      expect(skillResolverCheck(await skillResolverView(home))).toBeNull();
    });
  });
});

describe('#11639 doctor --no-embed help accuracy', () => {
  test('effect repairs remain embed-capable under --no-embed while inline repairs do not', () => {
    const effect = REPAIR_REGISTRY.filter(spec => spec.embeds === 'effect');
    const inline = REPAIR_REGISTRY.filter(spec => spec.embeds === 'inline');
    expect(effect.map(s => s.kind)).toContain('timeline');
    expect(effect.every(spec => repairMayEmbed(spec, true))).toBe(true);
    expect(inline.some(spec => repairMayEmbed(spec, true))).toBe(false);
  });

  test('both doctor help surfaces disclose that effect repairs still re-embed', () => {
    const flagDesc = doctorHelp.flags?.find(f => f.name === '--no-embed')?.desc ?? '';
    const remStart = REMEDIATE_HELP.indexOf('\n  --no-embed  ');
    expect(remStart).toBeGreaterThan(-1);
    const remLine = REMEDIATE_HELP.slice(remStart + 1).split('\n  --')[0]!.replace(/\s+/g, ' ');
    for (const text of [flagDesc, remLine]) {
      expect(text).not.toContain('no paid embeddings');
      expect(text).toContain('timeline');
      expect(text).toContain('re-embed');
    }
  });
});

describe('#11671 skills share refuses mutually exclusive proposal actions', () => {
  function runShare(args: string[]) {
    const root = mkScratch('gbrain-11671-');
    const gbrainHome = join(root, 'gbrain-home');
    const home = join(root, 'home');
    mkdirSync(gbrainHome, { recursive: true });
    mkdirSync(home, { recursive: true });
    const proc = Bun.spawnSync(
      [process.execPath, join(ROOT, 'src/cli.ts'), 'skills', 'share', ...args, '--json'],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          GBRAIN_HOME: gbrainHome,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, '.claude'),
          CLAUDECODE: '',
          CLAUDE_CODE_ENTRYPOINT: '',
          CODEX_HOME: '',
          CODEX_SANDBOX: '',
          CODEX_CI: '',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  }

  for (const { args, got } of [
    { args: ['--list', '--reject', 'prop-1'], got: '(got --list and --reject)' },
    { args: ['--reject', 'prop-1', '--list'], got: '(got --list and --reject)' },
    { args: ['--approve', 'prop-1', '--reject', 'prop-1', '--yes'], got: '(got --approve and --reject)' },
    { args: ['--show', 'prop-1', '--approve', 'prop-1'], got: '(got --show and --approve)' },
    { args: ['--approve', 'prop-1', '--approve', 'prop-2'], got: '(got --approve and --approve)' },
  ]) {
    test(`${args.join(' ')} exits 2 with invalid_params`, () => {
      const res = runShare(args);
      expect(res.code).toBe(2);
      const body = JSON.parse(res.stdout) as { code?: string; message?: string };
      expect(body.code).toBe('invalid_params');
      expect(body.message).toContain(got);
    });
  }

  test('--list alone is not rejected as a flag conflict', () => {
    const res = runShare(['--list']);
    expect(res.stdout).not.toContain('Pass only one of');
  });
});

describe('#11673 expired doctor budget counts text_projection_readiness once', () => {
  const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];
  const stubEngine = {
    kind: 'pglite',
    async executeRaw() { return []; },
    async getConfig() { return null; },
  } as unknown as BrainEngine;

  function expiredCtx(opts: { withEngine: boolean; fastMode?: boolean; only?: ReadonlySet<string> | null }): DoctorContext {
    const now = Date.now();
    return {
      engine: opts.withEngine ? stubEngine : null,
      args: ['--json'],
      jsonOutput: true,
      fastMode: opts.fastMode ?? false,
      doFix: false,
      dryRun: false,
      scope: 'brain',
      orphanRatioSourceId: undefined,
      progress: noProgress,
      skillsDirResolution: { dir: null, source: 'none' },
      skillsDir: null,
      autoFixReport: null,
      schemaVersion: 0,
      connectionFailed: false,
      only: opts.only ?? null,
      tier: 'standard',
      deadline: { startedAt: now - 5_000, budgetMs: 1_000, deadlineAt: now - 4_000, explicit: true },
    } as unknown as DoctorContext;
  }

  test('with an open engine, only one text_projection_readiness warning is emitted', async () => {
    const checks = await runDoctorRegistry(expiredCtx({ withEngine: true }), [projectionResidentEntry, pgvectorEntry]);
    const proj = checks.filter(c => c.name === 'text_projection_readiness');
    expect(proj).toHaveLength(1);
    expect(proj[0]).toMatchObject({ status: 'warn', details: { health: 'unknown', reason: 'budget' } });
  });

  test('full registry with --only text_projection_readiness and open engine emits once', async () => {
    const checks = await runDoctorRegistry(
      expiredCtx({ withEngine: true, only: new Set(['text_projection_readiness']) }),
      DOCTOR_CHECK_REGISTRY,
    );
    const proj = checks.filter(c => c.name === 'text_projection_readiness');
    expect(proj).toHaveLength(1);
    expect(proj[0]).toMatchObject({ status: 'warn', details: { health: 'unknown', reason: 'budget' } });
  });

  test('with no open engine, resident fallback still emits its budget warning', async () => {
    const checks = await runDoctorRegistry(expiredCtx({ withEngine: false }), [projectionResidentEntry]);
    const proj = checks.filter(c => c.name === 'text_projection_readiness');
    expect(proj).toHaveLength(1);
    expect(proj[0]).toMatchObject({ status: 'warn', details: { health: 'unknown', reason: 'budget' } });
  });

  test('with fastMode enabled, resident fallback does not emit a budget warning', async () => {
    const checks = await runDoctorRegistry(expiredCtx({ withEngine: false, fastMode: true }), [projectionResidentEntry]);
    expect(checks.filter(c => c.name === 'text_projection_readiness')).toHaveLength(0);
  });

  test('normal non-expired traversal still invokes inapplicable resident entry run() and returns [] without clearing --only unrun', async () => {
    let calls = 0;
    const wrapped: typeof projectionResidentEntry = {
      ...projectionResidentEntry,
      run: async (ctx) => {
        calls++;
        return projectionResidentEntry.run(ctx);
      },
    };
    const ctx = {
      ...expiredCtx({ withEngine: true, only: new Set(['text_projection_readiness']) }),
      deadline: undefined,
    } as unknown as DoctorContext;
    const checks = await runDoctorRegistry(ctx, [wrapped]);
    expect(calls).toBe(1);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ name: 'text_projection_readiness', status: 'warn', details: { health: 'unknown', exact: false } });
    expect(checks[0]?.message).toContain('Not run');
  });
});

describe('#11663 fence-only Git hold wave repair kind and classification', () => {
  const gitHeldSpec = WAVE_CHECKS.find(item => item.id === 'git_held_files')!;
  const makeFinding = (state: 'finding' | 'ok', details: Record<string, unknown>): WaveFinding => ({
    spec: gitHeldSpec,
    state,
    check: { name: gitHeldSpec.id, status: state === 'ok' ? 'ok' : 'warn', message: 'held', details },
  });

  test('fence-only hold resolves to fences repair kind', () => {
    const f = makeFinding('finding', { held: 1, fences: 1, source_ids: ['grove'] });
    expect(waveRepairKind(gitHeldSpec, f.check)).toBe('fences');
    const [pending] = classifyWaveFindings([f], [f], { repairs: [], repairs_skipped: [] });
    expect(pending).toMatchObject({ check_id: 'git_held_files', class: 'pending', repair_kind: 'fences' });
    const [consent] = classifyWaveFindings([f], [f], {
      repairs: [],
      repairs_skipped: [{ step: 1, id: 'repair:fences', kind: 'fences', affected: 1, command: 'gbrain repair fences --apply', requires_user_agreement: true, protected: true, paid: true, embeds: 'effect', est_usd_cost: 0, lifetime_ids: 1, checks: ['fence_integrity'], rationale: '1 item' }],
    });
    expect(consent).toMatchObject({ check_id: 'git_held_files', class: 'consent_required', repair_kind: 'fences', command: 'gbrain repair fences --apply' });
  });

  test('header-only and mixed holds keep frontmatter explicit_kind_required with scoped preview', () => {
    for (const details of [{ held: 1, fences: 0, source_ids: ['grove'] }, { held: 2, fences: 1, source_ids: ['grove'] }]) {
      const f = makeFinding('finding', details);
      expect(waveRepairKind(gitHeldSpec, f.check)).toBe('frontmatter');
      const [out] = classifyWaveFindings([f], [f], { repairs: [], repairs_skipped: [] });
      expect(out).toMatchObject({
        check_id: 'git_held_files',
        class: 'explicit_kind_required',
        repair_kind: 'frontmatter',
        command: 'gbrain repair frontmatter --source grove',
      });
    }
  });

  test('cleared fence-only hold preserves repair_kind=fences and banner stays consistent', () => {
    const before = makeFinding('finding', { held: 1, fences: 1, source_ids: ['grove'], auto_repair: { enabled: true, active: false } });
    const after = makeFinding('ok', { held: 0, fences: 0 });
    const [cleared] = classifyWaveFindings([before], [after], { repairs: [], repairs_skipped: [] });
    expect(cleared).toMatchObject({ check_id: 'git_held_files', class: 'cleared', repair_kind: 'fences' });
    expect(bannerFindingLine(before)).toContain('preview with: gbrain repair content --source grove');
  });
});
