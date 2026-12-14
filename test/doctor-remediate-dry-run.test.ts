import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite/vector';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { run } from '../src/cli/commands/doctor.ts';
import { remediationPlanHash } from '../src/commands/doctor/remediate-consent.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { hasPendingMigrations, LATEST_VERSION } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkpointPath, computePlanHash, saveRemediationCheckpoint } from '../src/core/remediation-checkpoint.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { makeDoctorHome, runGbrain, type DoctorHome } from './helpers/doctor-json-golden.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { diffCatalogSnapshots, snapshotCatalog } from './helpers/schema-diff.ts';
import { withEnv } from './helpers/with-env.ts';

const SKIP = process.env.GBRAIN_TEST_SKIP_SUBPROCESS === '1';
const PENDING = String(LATEST_VERSION - 1);
const NONINTERACTIVE = {
  GBRAIN_NON_INTERACTIVE: '1',
  GBRAIN_BRAIN_ID: 'host',
  DATABASE_URL: undefined,
  GBRAIN_DATABASE_URL: undefined,
  GBRAIN_SKILLS_DIR: undefined,
  OPENCLAW_WORKSPACE: undefined,
};

async function withHome(fn: (h: DoctorHome, dataDir: string) => Promise<void>) {
  const h = makeDoctorHome('remediate-preview');
  try {
    const dataDir = join(h.home, '.gbrain', 'brain.pglite');
    mkdirSync(dirname(dataDir), { recursive: true });
    await withEnv({ HOME: h.home, GBRAIN_HOME: h.home, ...NONINTERACTIVE }, () => fn(h, dataDir));
  } finally {
    h.cleanup();
  }
}

async function withRawDb<T>(dataDir: string, fn: (db: PGlite) => Promise<T>): Promise<T> {
  const db = await PGlite.create({ dataDir, extensions: { vector, pg_trgm } });
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

async function seedEngine(engine: PGLiteEngine) {
  await engine.putPage('notes/sample-history', { type: 'note', title: 'Sample history', compiled_truth: 'Body with history.', timeline: '' });
  await engine.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail)
    SELECT id,'2026-07-01','legacy','A database-only event','' FROM pages WHERE slug='notes/sample-history'`);
  await engine.executeRaw("INSERT INTO links(from_page_id,to_page_id) SELECT id,id FROM pages WHERE slug='notes/sample-history'");
}

describe('doctor startup boundary (#11523)', () => {
  let sharedEngine: PGLiteEngine;

  beforeAll(async () => {
    sharedEngine = new PGLiteEngine();
    await sharedEngine.connect({});
    await sharedEngine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await sharedEngine.disconnect();
  });

  beforeEach(async () => {
    _resetCliExitVerdictForTests();
    await resetPgliteState(sharedEngine);
  });

  afterEach(() => {
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
  });

  test.each([
    { name: 'remediation dry run', args: ['--remediate', '--dry-run', '--json'], probeOnly: true, startup: false },
    { name: 'remediation plan', args: ['--remediation-plan', '--json'], probeOnly: true, startup: false },
    { name: 'approved remediation', args: ['--remediate', '--yes', '--include-repairs', '--no-embed', '--max-usd', '1', '--json'], probeOnly: true, startup: true },
    { name: 'ordinary doctor', args: ['--json'], probeOnly: false, startup: false },
    { name: 'preview local fixes', args: ['--dry-run', '--fix'], probeOnly: true, startup: false },
    { name: 'apply local fixes', args: ['--fix'], probeOnly: false, startup: false },
  ])('$name', async ({ args, probeOnly, startup }) => {
    await withHome(async h => {
      await seedEngine(sharedEngine);
      const keepAlive = new Proxy(sharedEngine, {
        get(target, key) {
          if (key === 'disconnect') return async () => {};
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as BrainEngine;
      const connectEngine = mock(async () => keepAlive);
      const completeStartup = mock(async () => {});
      const ctx = { connectEngine, completeStartup, dbMarkerBrainId: () => 'host', SELECTED_CONFIG_BY_ENGINE: new WeakMap(), cliModuleUrl: import.meta.url };
      const log = spyOn(console, 'log').mockImplementation(() => {});
      const error = spyOn(console, 'error').mockImplementation(() => {});
      const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const argv: string[] = [...args];
        if (!args.includes('--remediate') && !args.includes('--remediation-plan')) argv.push('--skills-dir', h.skillsDir);
        if (startup) argv.push('--expect', await remediationPlanHash(keepAlive, args));
        await run(argv, ctx);
        expect(connectEngine).toHaveBeenCalledTimes(1);
        expect(connectEngine).toHaveBeenCalledWith({ probeOnly });
        expect(completeStartup).toHaveBeenCalledTimes(startup ? 1 : 0);
        if (startup) expect(completeStartup).toHaveBeenCalledWith(keepAlive);
      } finally {
        stderr.mockRestore();
        error.mockRestore();
        log.mockRestore();
      }
    });
  }, 120_000);
});

async function seedFiles(engine: PGLiteEngine, home: string) {
  const { brain_id } = await resolveRepairScope(engine);
  const plan_hash = computePlanHash(['repair:timeline', `brain:${brain_id}`]);
  saveRemediationCheckpoint({
    schema_version: 1, plan_hash, brain_id, doctor_run_id: randomUUID(), target_score: 90,
    started_at: '2026-07-01T00:00:00Z', aborted_at: '2026-07-01T00:01:00Z', abort_reason: 'manual',
    completed: [], include_repairs: true, manifest: { job_ids: [], repair_kinds: ['timeline'] },
  });
  const root = join(home, 'retired');
  const marker = join(root, '.gbrain-managed');
  mkdirSync(root);
  writeFileSync(marker, JSON.stringify({ version: 1, managed: true, brain_id }));
  await engine.executeRaw(`INSERT INTO persistence_topology_changes(principal_id,request_id,digest,operation,source_id,state,outcome)
    VALUES(gen_random_uuid(),gen_random_uuid(),'sample','writer_deactivate','default','committed',$1::text::jsonb)`,
  [JSON.stringify({ brain_id, worktrees: [{ id: randomUUID(), roots: [root] }] })]);
  return { checkpoint: checkpointPath(plan_hash), marker };
}

async function pendingState(db: PGlite) {
  const versionRow = (await db.query<{ value: string }>("SELECT value FROM config WHERE key='version'")).rows[0];
  expect(versionRow?.value).toBe(PENDING);
  expect(Number(versionRow?.value)).toBeLessThan(LATEST_VERSION);
  const rows = {
    pages: (await db.query('SELECT * FROM pages ORDER BY id')).rows,
    timeline: (await db.query('SELECT * FROM timeline_entries ORDER BY id')).rows,
    jobs: (await db.query('SELECT * FROM minion_jobs ORDER BY id')).rows,
    facts: (await db.query('SELECT * FROM facts ORDER BY id')).rows,
    config: (await db.query('SELECT * FROM config ORDER BY key')).rows,
  };
  const catalog = await snapshotCatalog(async <T>(sql: string) => (await db.query<T>(sql)).rows);
  return { rows, catalog };
}

function doctor(h: DoctorHome, dataDir: string) {
  const config = { engine: 'pglite', database_path: dataDir, embedding_disabled: true, ...LEGACY_EMBEDDING_CONFIG };
  writeFileSync(join(h.home, '.gbrain', 'config.json'), JSON.stringify(config));
  return (...args: string[]) => runGbrain(h, ['doctor', ...args, '--json'], NONINTERACTIVE);
}

describe.skipIf(SKIP)('doctor --remediate --dry-run CLI on PGLite (#11523)', () => {
  let home: DoctorHome | undefined;
  let dataDir = '';
  let checkpoint = '';
  let marker = '';
  let seedHandle: PGLiteEngine | undefined;

  beforeAll(async () => {
    home = makeDoctorHome('remediate-preview-cli');
    dataDir = join(home.home, '.gbrain', 'brain.pglite');
    mkdirSync(dirname(dataDir), { recursive: true });
    await withEnv({ HOME: home.home, GBRAIN_HOME: home.home, ...NONINTERACTIVE }, async () => {
      seedHandle = new PGLiteEngine();
      try {
        await seedHandle.connect({ database_path: dataDir });
        await seedHandle.initSchema();
        await seedEngine(seedHandle);
        const files = await seedFiles(seedHandle, home!.home);
        checkpoint = files.checkpoint;
        marker = files.marker;
        await seedHandle.setConfig('version', PENDING);
        expect(await hasPendingMigrations(seedHandle)).toBe(true);
      } finally {
        await seedHandle.disconnect();
      }
    });
  }, 120_000);

  afterAll(async () => {
    if (seedHandle) await seedHandle.disconnect().catch(() => {});
    home?.cleanup();
  });

  test('only approved remediation migrates, cleans up retired markers and materializes the timeline on PGLite', async () => {
    const h = home!;
    const invoke = doctor(h, dataDir);
    const before = await withRawDb(dataDir, pendingState);
    const contents = readFileSync(checkpoint);
    const files = readdirSync(dirname(checkpoint));
    const expectUnchanged = async () => {
      const after = await withRawDb(dataDir, pendingState);
      expect(after.rows).toEqual(before.rows);
      expect(diffCatalogSnapshots(before.catalog, after.catalog, { compareOrdinals: true })).toEqual([]);
      expect(readdirSync(dirname(checkpoint))).toEqual(files);
      expect(readFileSync(checkpoint)).toEqual(contents);
      expect(existsSync(marker)).toBe(true);
    };

    for (const extra of [[], ['--yes', '--include-repairs'], ['--resume']]) {
      const preview = await invoke('--remediate', '--dry-run', ...extra);
      expect(preview.exitCode).toBe(0);
      const step = extra.length ? 'repair:timeline' : 'extract.stale';
      expect(preview.json).toMatchObject({ repairs_completed: 0, submitted: expect.arrayContaining([
        expect.objectContaining({ id: step, status: 'dry_run', job_id: null }),
      ]) });
      await expectUnchanged();
    }

    const refused = await invoke('--remediate', '--include-repairs');
    expect(refused.exitCode).toBe(3);
    expect(refused.json).toMatchObject({ code: 'confirmation_required' });
    await expectUnchanged();

    const plan = await invoke('--remediation-plan', '--no-embed');
    expect(plan.exitCode).toBe(0);
    const { plan_hash } = plan.json as { plan_hash: string };
    expect(plan_hash).toBeString();
    await expectUnchanged();

    const applied = await invoke('--remediate', '--yes', '--include-repairs', '--no-embed', '--expect', plan_hash, '--max-usd', '1');
    expect(applied.exitCode).toBe(0);
    expect(applied.json).toMatchObject({ repairs: expect.arrayContaining([
      expect.objectContaining({ kind: 'timeline', status: 'completed', applied: 1 }),
    ]) });
    await withRawDb(dataDir, async db => {
      const versionRow = (await db.query<{ value: string }>("SELECT value FROM config WHERE key='version'")).rows[0];
      expect(versionRow?.value).toBe(String(LATEST_VERSION));
      const [page] = (await db.query<{ timeline: string }>("SELECT timeline FROM pages WHERE slug='notes/sample-history'")).rows;
      expect(page!.timeline).toContain('A database-only event');
    });
    expect(existsSync(marker)).toBe(false);
  }, 300_000);
});

describe.skipIf(SKIP)('doctor --fix on PGLite (#11592)', () => {
  let home: DoctorHome;
  let dataDir: string;
  let marker: string;

  beforeAll(async () => {
    home = makeDoctorHome('fix-preview');
    dataDir = join(home.home, '.gbrain', 'brain.pglite');
    mkdirSync(dirname(dataDir), { recursive: true });
    await withEnv({ HOME: home.home, GBRAIN_HOME: home.home, ...NONINTERACTIVE }, async () => {
      const engine = new PGLiteEngine();
      try {
        await engine.connect({ database_path: dataDir });
        await engine.initSchema();
        await seedEngine(engine);
        marker = (await seedFiles(engine, home.home)).marker;
        await engine.setConfig('version', PENDING);
        expect(await hasPendingMigrations(engine)).toBe(true);
      } finally {
        await engine.disconnect();
      }
    });
  }, 120_000);

  afterAll(() => home?.cleanup());

  test('doctor previews local fixes against the pending schema, then runs startup for --fix', async () => {
    const invoke = doctor(home, dataDir);
    const before = await withRawDb(dataDir, pendingState);
    const preview = await invoke('--fix', '--dry-run');
    const after = await withRawDb(dataDir, pendingState);
    expect(preview.json).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ name: 'connection', status: 'ok' }),
      expect.objectContaining({ name: 'schema_version', status: 'warn', message: expect.stringContaining(`Version ${PENDING},`) }),
    ]) });
    expect(after.rows).toEqual(before.rows);
    expect(diffCatalogSnapshots(before.catalog, after.catalog, { compareOrdinals: true })).toEqual([]);
    expect(existsSync(marker)).toBe(true);

    const applied = await invoke('--fix');
    expect(applied.json).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ name: 'schema_version', status: 'ok' }),
    ]) });
    await withRawDb(dataDir, async db => {
      const { rows } = await db.query("SELECT value FROM config WHERE key = 'version'");
      expect(rows).toEqual([{ value: String(LATEST_VERSION) }]);
    });
    expect(existsSync(marker)).toBe(false);
  }, 180_000);
});

async function schema(dataDir: string) {
  return withRawDb(dataDir, async db =>
    (await db.query("SELECT to_regclass('public.pages')::text AS pages, to_regclass('public.config')::text AS config")).rows[0]);
}

test.skipIf(SKIP)('a dry run leaves uninitialized PGLite pgdata empty, but ordinary doctor creates the schema', async () => {
  await withHome(async (h, dataDir) => {
    const invoke = doctor(h, dataDir);
    const empty = { pages: null, config: null };
    expect(await schema(dataDir)).toEqual(empty);
    const preview = await invoke('--remediate', '--dry-run');
    expect(preview.exitCode).not.toBe(0);
    expect(preview.stdout + preview.stderr).not.toMatch(/unknown flag|brain_missing/i);
    expect(await schema(dataDir)).toEqual(empty);
    await invoke();
    expect(await schema(dataDir)).toEqual({ pages: 'pages', config: 'config' });
  });
}, 300_000);
