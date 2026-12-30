/**
 * GST-4709: regression tests for the 9 deferred follow-ups from #10810
 * (doctor --priority audit).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { DOCTOR_CHECK_REGISTRY, runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { checkPriority, priorityLine } from '../src/commands/doctor/priority.ts';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { rankIssues } from '../src/core/doctor-cause-rank.ts';
import { runScopedRemoteDoctor } from '../src/core/doctor-remote-tier.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { derivedVisibilityCheck } from '../src/commands/doctor/checks/derived-visibility.ts';
import { privacyClass } from '../src/core/persistence/git-declared.ts';
import {
  __resetPrivateVisibilityCacheForTests,
  HONOR_ALIASES_KEY,
  privatePagesFilterFragment,
  readHonorAliases,
  remotePrivacyRelaxed,
} from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});

afterAll(async () => {
  try {
    await engine.disconnect();
  } finally {
    __resetPrivateVisibilityCacheForTests();
  }
});

beforeEach(async () => {
  await resetPgliteState(engine);
  __resetPrivateVisibilityCacheForTests();
});

afterEach(() => {
  __resetPrivateVisibilityCacheForTests();
});

const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];

async function seedPage(
  slug: string,
  frontmatter: Record<string, unknown>,
  opts: { sourceId?: string; type?: string } = {},
): Promise<void> {
  const sourceId = opts.sourceId ?? 'default';
  const type = opts.type ?? 'note';
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
     VALUES ($1, $2, $3, $1, '', $4::jsonb, $1, now(), now())`,
    [slug, sourceId, type, JSON.stringify(frontmatter)],
  );
}

describe('1. searchModeEntry separates p0 and hygiene checks', () => {
  test('search_mode entry emits only hygiene checks, while wedged_queue and google_oauth sit in p0-only entries', () => {
    const searchEntry = DOCTOR_CHECK_REGISTRY.find((e) => e.name === 'search_mode')!;
    const wedgedEntry = DOCTOR_CHECK_REGISTRY.find((e) => e.emits.includes('wedged_queue'))!;
    const googleEntry = DOCTOR_CHECK_REGISTRY.find((e) => e.emits.includes('google_oauth'))!;
    expect(searchEntry.emits.every((n) => checkPriority(n) === 'hygiene')).toBe(true);
    expect(wedgedEntry.emits.every((n) => checkPriority(n) === 'p0')).toBe(true);
    expect(googleEntry.emits.every((n) => checkPriority(n) === 'p0')).toBe(true);
    expect(wedgedEntry.name).not.toBe('search_mode');
    expect(googleEntry.name).not.toBe('search_mode');
  });

  test('--priority p0 skips search_mode hygiene siblings; --priority hygiene skips wedged_queue and google_oauth', async () => {
    const tailStart = DOCTOR_CHECK_REGISTRY.findIndex((e) => e.name === 'search_mode');
    const tailEntries = DOCTOR_CHECK_REGISTRY.slice(tailStart);
    const ran: string[] = [];
    const stubbed = tailEntries.map((e) => ({
      ...e,
      run: async () => {
        ran.push(e.name);
        return e.emits.map((name): Check => ({ name, status: 'ok', message: 'ok' }));
      },
    }));
    const ctxBase: DoctorContext = {
      engine: null,
      args: ['--json'],
      jsonOutput: true,
      fastMode: false,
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
      only: null,
      tier: 'standard',
    };

    const p0Checks = await runDoctorRegistry({ ...ctxBase, priority: 'p0' }, stubbed);
    expect(ran).not.toContain('search_mode');
    expect(p0Checks.map((c) => c.name).sort()).toEqual(['google_oauth', 'wedged_queue']);

    ran.length = 0;
    const hygieneChecks = await runDoctorRegistry({ ...ctxBase, priority: 'hygiene' }, stubbed);
    expect(ran).toContain('search_mode');
    expect(hygieneChecks.some((c) => c.name === 'wedged_queue' || c.name === 'google_oauth')).toBe(false);
  });
});

describe('3. readHonorAliases does not mask config read errors', () => {
  const brokenConfigEngine = (): BrainEngine =>
    new Proxy(engine, {
      get(target, key) {
        if (key === 'getConfig') {
          return async (k: string) => {
            if (k === HONOR_ALIASES_KEY) throw new Error('config table unreadable');
            return target.getConfig(k);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as BrainEngine;

  test('readHonorAliases rejects on config read failure while remotePrivacyRelaxed stays fail-closed', async () => {
    const broken = brokenConfigEngine();
    await expect(readHonorAliases(broken)).rejects.toThrow('config table unreadable');
    expect(await remotePrivacyRelaxed(broken)).toBe(false);
  });

  test('fail_closed config-read error resets a previously opted-out engine back to honoring aliases', async () => {
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    expect(await readHonorAliases(engine)).toBe(false);
    const broken = brokenConfigEngine();
    expect(await readHonorAliases(broken, { onError: 'fail_closed' })).toBe(true);
    expect(await remotePrivacyRelaxed(broken)).toBe(false);
    expect(privatePagesFilterFragment('p')).toContain('confidentiality');
  });

  test('derivedVisibilityCheck reports unknown instead of silently assuming honor_aliases=true', async () => {
    await seedPage('notes/alias-only', { access: 'private' });
    const broken = brokenConfigEngine();

    const derived = await derivedVisibilityCheck(broken);
    expect(derived.status).toBe('warn');
    expect(derived.details?.health).toBe('unknown');
  });
});

describe('4. thin-client handoff suggests the requested flag instead of --tier ops', () => {
  let out = '';
  const restore: Array<() => void> = [];
  const config = (): GBrainConfig =>
    ({
      engine: 'postgres',
      remote_mcp: {
        issuer_url: 'http://127.0.0.1:1',
        mcp_url: 'http://127.0.0.1:1/mcp',
        oauth_client_id: 'client-example',
        oauth_client_secret: 'secret-example',
      },
    }) as GBrainConfig;

  beforeEach(() => {
    out = '';
    _resetCliExitVerdictForTests();
    const so = process.stdout.write.bind(process.stdout);
    const se = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((s: string) => { out += s; return true; }) as typeof process.stdout.write;
    process.stderr.write = ((s: string) => { out += s; return true; }) as typeof process.stderr.write;
    restore.push(() => {
      process.stdout.write = so;
      process.stderr.write = se;
    });
  });

  afterEach(() => {
    while (restore.length) restore.pop()!();
    _resetCliExitVerdictForTests();
  });

  test('--priority p0 handoff suggests gbrain doctor --priority p0 --json (not --tier ops)', async () => {
    await runScopedRemoteDoctor(config(), { priority: 'p0', only: null, json: true, label: '--priority p0' });
    expect(currentExitCode()).not.toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.code).toBe('doctor_tier_unavailable');
    expect(parsed.suggestion).toContain('gbrain doctor --priority p0 --json');
    expect(parsed.suggestion).not.toContain('--tier ops');
    expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--priority', 'p0', '--json']);
  });

  test('--tier quick --priority hygiene handoff carries both flags (not --tier ops)', async () => {
    await runScopedRemoteDoctor(config(), {
      priority: 'hygiene',
      tier: 'quick',
      only: null,
      json: true,
      label: '--tier quick --priority hygiene',
    });
    const parsed = JSON.parse(out);
    expect(parsed.code).toBe('doctor_tier_unavailable');
    expect(parsed.suggestion).toContain('--priority hygiene');
    expect(parsed.suggestion).toContain('--tier quick');
    expect(parsed.suggestion).not.toContain('--tier ops');
    expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--priority', 'hygiene', '--tier', 'quick', '--json']);
  });

  test('--tier deep handoff suggests --tier deep (not --tier ops)', async () => {
    await runScopedRemoteDoctor(config(), { tier: 'deep', only: null, json: true, label: '--tier deep' });
    const parsed = JSON.parse(out);
    expect(parsed.code).toBe('doctor_tier_unavailable');
    expect(parsed.suggestion).toContain('gbrain doctor --tier deep --json');
    expect(parsed.suggestion).not.toContain('--tier ops');
    expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--tier', 'deep', '--json']);
  });

  test('unknown --tier with shell metacharacters is refused with invalid_params and --only values are shell-quoted in suggestion', async () => {
    await runScopedRemoteDoctor(config(), { tier: 'ops; rm -rf /', only: null, json: true, label: '--tier ops; rm -rf /' });
    const invalid = JSON.parse(out);
    expect(invalid.code).toBe('invalid_params');

    out = '';
    await runScopedRemoteDoctor(config(), {
      priority: 'p0',
      only: new Set(['rls; id']),
      json: true,
      label: '--priority p0 --only rls; id',
    });
    const quoted = JSON.parse(out);
    expect(quoted.code).toBe('doctor_tier_unavailable');
    expect(quoted.suggestion).toContain("'rls; id'");
    expect(quoted.suggestion).not.toContain('--only rls; id');
  });
});

describe('5. hygiene Priority line surfaces failed/unknown connection', () => {
  test('surfaces P0 connection failure on --priority hygiene instead of hiding it', () => {
    const line = priorityLine(
      { p0_failures: 1, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 0, hygiene_unknown: 0 },
      'hygiene',
    );
    expect(line).toContain('P0 1 failed');
    expect(line).toContain('connection');
    expect(line).not.toContain('hygiene only: 0 failed, 0 warning(s)');
  });

  test('surfaces P0 connection unknown on --priority hygiene while keeping clean hygiene-only line when P0 is 0', () => {
    const unknownConn = priorityLine(
      { p0_failures: 0, p0_warnings: 0, p0_unknown: 1, hygiene_failures: 0, hygiene_warnings: 2, hygiene_unknown: 0 },
      'hygiene',
    );
    expect(unknownConn).toContain('1 unknown');
    expect(unknownConn).toContain('connection');

    const cleanConn = priorityLine(
      { p0_failures: 0, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 2, hygiene_unknown: 0 },
      'hygiene',
    );
    expect(cleanConn).toBe('Priority:      hygiene only: 0 failed, 2 warning(s) (--priority hygiene; the other checks did not run)');
  });
});

describe('9. top_issues rows carry priority', () => {
  test('rankIssues includes priority matching each check', () => {
    const ranked = rankIssues([
      { name: 'connection', status: 'fail', message: 'down' },
      { name: 'secret_store', status: 'warn', message: 'store unreadable' },
      { name: 'orphan_ratio', status: 'warn', message: 'high orphan ratio' },
    ]);
    expect(ranked.find((i) => i.name === 'connection')?.priority).toBe('p0');
    expect(ranked.find((i) => i.name === 'secret_store')?.priority).toBe('p0');
    expect(ranked.find((i) => i.name === 'orphan_ratio')?.priority).toBe('hygiene');
  });

  test('computeDoctorReport propagates reportedPriority (including doctor_last_known) onto top_issues[]', () => {
    const p0Report = computeDoctorReport([
      {
        name: 'doctor_last_known',
        status: 'warn',
        message: '2 check(s) not measured',
        details: { health: 'unknown', unknown_checks: ['rls', 'orphan_ratio'] },
      },
      { name: 'orphan_ratio', status: 'warn', message: 'orphans' },
    ]);
    expect(p0Report.top_issues?.find((i) => i.name === 'doctor_last_known')?.priority).toBe('p0');
    expect(p0Report.top_issues?.find((i) => i.name === 'orphan_ratio')?.priority).toBe('hygiene');

    const hygieneReport = computeDoctorReport([
      {
        name: 'doctor_last_known',
        status: 'warn',
        message: '1 check(s) not measured',
        details: { health: 'unknown', unknown_checks: ['orphan_ratio'] },
      },
    ]);
    expect(hygieneReport.top_issues?.find((i) => i.name === 'doctor_last_known')?.priority).toBe('hygiene');
  });
});

describe('privacyClass', () => {
  test('propagates getConfig read error fail-closed instead of using a stale cached alias opt-out', async () => {
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await readHonorAliases(engine);
    const proxy = Object.create(engine) as BrainEngine;
    proxy.getConfig = async () => {
      throw new Error('db_config_unavailable');
    };
    await expect(
      privacyClass(proxy, 'default', { slug: 'notes/fail-closed', type: 'note', frontmatter: { access: 'private' } }),
    ).rejects.toThrow('db_config_unavailable');
  });
});
