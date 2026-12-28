/**
 * GST-7094 Track 1 regression suite:
 * 1. Explicit audited `oneShotRead` allowlist vs authorization scope (`op.scope`) separation.
 * 2. Startup config snapshot correctness, pending migrations, mounted brains, live-serve delegation,
 *    and `capacity-shared-cache.ts` gating on read vs write CLI paths.
 * 3. Per-op audit partition over every non-`read`-scope `mutating: false` operation (no blanket reclassification).
 * 4. Thin op-loader isolation (`ops/stats.ts`, `ops/list-pages.ts`) with zero duplicate definitions and lazy on-demand paths.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AUDITED_ONESHOT_READ_NON_READ_SCOPE_OPS, isOneShotReadOperation } from '../src/cli/one-shot-read.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { operations } from '../src/core/operations.ts';
import { statsOperations, diagnosticScope } from '../src/core/ops/stats.ts';
import { listPagesOperations } from '../src/core/ops/list-pages.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { connectEngineForServe, takeStartupConfigSnapshot, type EngineConnectHooks } from '../src/core/engine-connect.ts';
import { withoutRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_ENTRY = join(REPO_ROOT, 'src/cli.ts');

const NOOP_LOGGER: OperationContext['logger'] = {
  info() {},
  warn() {},
  error() {},
};

/** Non-read-scope mutating:false ops explicitly kept on full connect after per-op audit. */
const EXCLUDED_NON_READ_SCOPE_NON_MUTATING_OPS = new Set([
  'get_page_upload',
  'get_write_request',
  'list_write_requests',
  'list_watches',
  'run_doctor',
  'get_status_snapshot',
  'get_skill_retention',
  'quarantine_list',
  'file_verify',
  'wait_job',
  'reload_schema_pack',
]);

let sharedEngine: PGLiteEngine;

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect();
  resetGateway();
});

beforeEach(async () => {
  await resetPgliteState(sharedEngine);
});

function cliEnv(home: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
  return keylessBrainEnv(process.env, home, {
    DATABASE_URL: undefined,
    GBRAIN_DATABASE_URL: undefined,
    GBRAIN_DIRECT_DATABASE_URL: undefined,
    GBRAIN_NO_SKILL_NAG: '1',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    GBRAIN_SWEEP: '0',
    ...extra,
  });
}

async function runCli(args: string[], home: string, cwd = home, extraEnv: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd,
    env: cliEnv(home, extraEnv),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function loadedRepoModules(code: string, home = '/nonexistent-gbrain-home'): Promise<string[]> {
  const proc = Bun.spawn([process.execPath, '-e', `${code}\nconsole.log(JSON.stringify(Object.keys(require.cache)));`], {
    cwd: REPO_ROOT,
    env: cliEnv(home),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`probe failed (${exitCode}): ${stderr}`);
  const prefix = `${REPO_ROOT}/`;
  const lines = stdout.trim().split('\n');
  const lastLine = lines[lines.length - 1]!;
  return (JSON.parse(lastLine) as string[])
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length));
}

async function seedFileBrain(
  home: string,
  pages: Array<{ slug: string; title: string; type?: string; body?: string }>,
  dbPath = join(home, 'brain.pglite'),
): Promise<string> {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(
    join(home, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', database_path: dbPath, embedding_provider: 'none' }),
  );
  await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const hooks: EngineConnectHooks = {
      SELECTED_CONFIG_BY_ENGINE: new WeakMap<BrainEngine, GBrainConfig>(),
      async completeStartup(eng) {
        await eng.initSchema();
      },
    };
    const eng = await connectEngineForServe(hooks);
    try {
      for (const p of pages) {
        await eng.putPage(p.slug, {
          title: p.title,
          type: p.type ?? 'note',
          compiled_truth: p.body ?? `Body for ${p.title}.`,
        });
      }
    } finally {
      await eng.disconnect();
    }
  });
  return dbPath;
}

describe('GST-7094 Track 1: explicit audited oneShotRead allowlist & auth separation', () => {
  test('every read-scope op is oneShotRead, every mutating op requires dry_run, and non-read mutating:false ops are explicitly audited without blanket reclassification', () => {
    const nonReadNonMutating = operations.filter((op) => op.scope !== 'read' && op.mutating === false);
    const nonReadNonMutatingNames = new Set(nonReadNonMutating.map((op) => op.name));

    for (const op of operations) {
      if (op.scope === 'read') {
        expect(isOneShotReadOperation(op, {})).toBe(true);
      } else if (op.mutating === true) {
        expect(isOneShotReadOperation(op, {})).toBe(false);
        expect(isOneShotReadOperation(op, { dry_run: false })).toBe(false);
        expect(isOneShotReadOperation(op, { dry_run: true })).toBe(true);
      }
    }

    // Every allowlisted op must exist in operations and remain mutating === false.
    for (const name of AUDITED_ONESHOT_READ_NON_READ_SCOPE_OPS) {
      const op = operations.find((o) => o.name === name);
      expect(op).toBeDefined();
      expect(op!.mutating).toBe(false);
      expect(op!.scope).not.toBe('read');
      expect(isOneShotReadOperation(op!, {})).toBe(true);
    }

    // Every excluded non-read mutating:false op must stay off oneShotRead.
    for (const name of EXCLUDED_NON_READ_SCOPE_NON_MUTATING_OPS) {
      const op = operations.find((o) => o.name === name);
      expect(op).toBeDefined();
      expect(op!.mutating).toBe(false);
      expect(isOneShotReadOperation(op!, {})).toBe(false);
    }

    // Complete disjoint partition: new non-read mutating:false ops fail closed until explicitly audited.
    for (const name of AUDITED_ONESHOT_READ_NON_READ_SCOPE_OPS) {
      expect(EXCLUDED_NON_READ_SCOPE_NON_MUTATING_OPS.has(name)).toBe(false);
    }
    const accounted = new Set([...AUDITED_ONESHOT_READ_NON_READ_SCOPE_OPS, ...EXCLUDED_NON_READ_SCOPE_NON_MUTATING_OPS]);
    expect([...nonReadNonMutatingNames].sort()).toEqual([...accounted].sort());

    // Unknown future admin/write mutating:false ops fail closed.
    expect(isOneShotReadOperation({ name: 'future_unreviewed_admin_op', scope: 'admin', mutating: false }, {})).toBe(false);
    expect(isOneShotReadOperation({ name: 'future_unreviewed_write_op', scope: 'write', mutating: false }, {})).toBe(false);
  });

  test('get_stats preserves admin scope and enforces diagnosticScope source-grant confinement on plain and grouped reads', async () => {
    const getStatsOp = operations.find((o) => o.name === 'get_stats')!;
    expect(getStatsOp).toBe(statsOperations[0]);
    expect(getStatsOp.scope).toBe('admin');
    expect(getStatsOp.mutating).toBe(false);

    await sharedEngine.executeRaw("INSERT INTO sources (id, name) VALUES ('src-a', 'src-a'), ('src-b', 'src-b') ON CONFLICT (id) DO NOTHING");
    await sharedEngine.putPage('people/alice-example', { title: 'Alice Example', type: 'person', compiled_truth: 'Member of src-a.' }, { sourceId: 'src-a' });
    await sharedEngine.putPage('companies/acme-example', { title: 'Acme Example', type: 'company', compiled_truth: 'Member of src-b.' }, { sourceId: 'src-b' });
    await sharedEngine.putPage('notes/beta-example', { title: 'Beta Example', type: 'note', compiled_truth: 'Second page in src-b.' }, { sourceId: 'src-b' });

    const makeCtx = (overrides: Partial<OperationContext>): OperationContext => ({
      engine: sharedEngine,
      config: { engine: 'pglite' } as GBrainConfig,
      logger: NOOP_LOGGER,
      dryRun: false,
      remote: false,
      sourceId: 'default',
      ...overrides,
    });

    // Local trusted CLI sees whole brain (empty diagnosticScope).
    const localCtx = makeCtx({ remote: false });
    expect(diagnosticScope(localCtx)).toEqual({});
    const localStats = await getStatsOp.handler(localCtx, {}) as { page_count: number };
    expect(localStats.page_count).toBe(3);

    // Remote caller with scalar source grant sees only src-a.
    const remoteScalarCtx = makeCtx({ remote: true, sourceId: 'src-a' });
    expect(diagnosticScope(remoteScalarCtx)).toEqual({ sourceId: 'src-a' });
    const scalarStats = await getStatsOp.handler(remoteScalarCtx, {}) as { page_count: number };
    expect(scalarStats.page_count).toBe(1);
    const scalarGrouped = await getStatsOp.handler(remoteScalarCtx, { by: 'source' }) as { total_pages: number; groups: Array<{ source_id: string; pages: number }> };
    expect(scalarGrouped.total_pages).toBe(1);
    expect(scalarGrouped.groups).toEqual([{ source_id: 'src-a', pages: 1 }]);

    // Remote caller with federated grant sees only granted sources.
    const remoteFedCtx = makeCtx({ remote: true, auth: { allowedSources: ['src-b'] } as OperationContext['auth'] });
    expect(diagnosticScope(remoteFedCtx)).toEqual({ sourceIds: ['src-b'] });
    const fedStats = await getStatsOp.handler(remoteFedCtx, {}) as { page_count: number };
    expect(fedStats.page_count).toBe(2);

    // Remote caller with __all__ sentinel fail-closes (never widens past grant).
    const remoteAllSentinelCtx = makeCtx({ remote: true, sourceId: '__all__' });
    expect(diagnosticScope(remoteAllSentinelCtx)).toEqual({ sourceId: '__all__' });
    const sentinelStats = await getStatsOp.handler(remoteAllSentinelCtx, {}) as { page_count: number };
    expect(sentinelStats.page_count).toBe(0);
  }, 60_000);
});

describe('GST-7094 Track 1: thin op-loader isolation and zero duplicate definitions', () => {
  test('operations registry preserves single canonical instances for get_stats and list_pages', () => {
    const names = operations.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
    expect(operations.find((o) => o.name === 'get_stats')).toBe(statsOperations[0]);
    expect(operations.find((o) => o.name === 'list_pages')).toBe(listPagesOperations[0]);
  });

  test('loadOperation(get_stats) and loadOperation(list_pages) skip heavy admin/pages/stats-by/transcript-quote modules', async () => {
    const [statsLoaded, listLoaded] = await Promise.all([
      loadedRepoModules(`await (await import('./src/core/operation-load.ts')).loadOperation('get_stats');`),
      loadedRepoModules(`await (await import('./src/core/operation-load.ts')).loadOperation('list_pages');`),
    ]);

    expect(statsLoaded).toContain('src/core/ops/stats.ts');
    expect(statsLoaded).not.toContain('src/core/ops/admin.ts');
    expect(statsLoaded).not.toContain('src/core/ops/stats-by.ts');
    expect(statsLoaded).not.toContain('src/core/ops/pages.ts');

    expect(listLoaded).toContain('src/core/ops/list-pages.ts');
    expect(listLoaded).not.toContain('src/core/ops/pages.ts');
    expect(listLoaded).not.toContain('src/core/ops/admin.ts');
    expect(listLoaded).not.toContain('src/core/search/transcript-quote.ts');
  }, 60_000);

  test('list_pages lazy-loads transcript-quote on remote transcript reads', async () => {
    const listOp = operations.find((o) => o.name === 'list_pages')!;
    await sharedEngine.putPage('transcripts/2026-01-01-alice-example', {
      title: 'Alice Example Session',
      type: 'transcript',
      compiled_truth: 'Discussed roadmap.',
    });
    const res = await listOp.handler(
      { engine: sharedEngine, config: { engine: 'pglite' } as GBrainConfig, logger: NOOP_LOGGER, dryRun: false, remote: true, sourceId: 'default' },
      { type: 'transcript', limit: 10 },
    ) as Array<{ slug: string; title: string }>;
    expect(res.length).toBe(1);
    expect(res[0]!.slug).toBe('transcripts/2026-01-01-alice-example');
    expect(res[0]!.title).toContain('Alice Example Session');
  }, 60_000);
});

describe('GST-7094 Track 1: snapshot correctness, pending migrations, mounts, live serve, and capacity-cache gating', () => {
  test('oneShotRead startup config snapshot drops stale rows after pending migrations write config', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-gst7094-mig-'));
    try {
      await seedFileBrain(home, [
        { slug: 'notes/mig-a', title: 'Mig A', type: 'note' },
        { slug: 'notes/mig-b', title: 'Mig B', type: 'note' },
      ]);

      // Verify snapshot invalidation when a startup migration writes to config under withoutRequestConfigSnapshot.
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const hooks: EngineConnectHooks = {
          SELECTED_CONFIG_BY_ENGINE: new WeakMap<BrainEngine, GBrainConfig>(),
          async completeStartup(eng) {
            await eng.getConfig('version');
            await withoutRequestConfigSnapshot(async () => {
              await eng.setConfig('gst7094_post_migration_marker', 'fresh-value');
            });
          },
        };
        const eng = await connectEngineForServe(hooks, { oneShotRead: true });
        try {
          const snapshot = takeStartupConfigSnapshot(eng);
          expect(snapshot).toBeDefined();
          const val = await snapshot!.run(() => eng.getConfig('gst7094_post_migration_marker'));
          snapshot!.close();
          expect(val).toBe('fresh-value');
          // Mark version behind so the real CLI stats invocation below exercises pending migration execution.
          await eng.setConfig('version', String(LATEST_SCHEMA_VERSION - 1));
        } finally {
          await eng.disconnect();
        }
      });

      const statsRes = await runCli(['stats', '--json'], home);
      expect(statsRes.exitCode).toBe(0);
      expect(JSON.parse(statsRes.stdout).page_count).toBe(2);

      // Verify pending migration ran and restored schema version to LATEST_SCHEMA_VERSION.
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const eng = await connectEngineForServe({
          SELECTED_CONFIG_BY_ENGINE: new WeakMap<BrainEngine, GBrainConfig>(),
          async completeStartup() {},
        });
        try {
          expect(Number(await eng.getConfig('version'))).toBe(LATEST_SCHEMA_VERSION);
        } finally {
          await eng.disconnect();
        }
      });

      const listRes = await runCli(['list', '--json'], home);
      expect(listRes.exitCode).toBe(0);
      expect((JSON.parse(listRes.stdout) as unknown[]).length).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('mounted brain stats --json and list --json read mount data cleanly under oneShotRead', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-gst7094-mount-'));
    const home = join(root, 'home');
    const mountHome = join(root, 'mount-seed');
    const mountDir = join(root, 'team-dir');
    const mountDb = join(root, 'team.pglite');
    mkdirSync(home, { recursive: true });
    mkdirSync(mountHome, { recursive: true });
    mkdirSync(mountDir, { recursive: true });
    try {
      await seedFileBrain(home, [{ slug: 'notes/host-only', title: 'Host Only' }]);
      await seedFileBrain(mountHome, [
        { slug: 'notes/mount-1', title: 'Mount 1', type: 'note', body: 'm1' },
        { slug: 'notes/mount-2', title: 'Mount 2', type: 'note', body: 'm2' },
        { slug: 'notes/mount-3', title: 'Mount 3', type: 'note', body: 'm3' },
      ], mountDb);

      writeFileSync(
        join(home, '.gbrain', 'mounts.json'),
        JSON.stringify({ version: 1, mounts: [{ id: 'team', path: mountDir, engine: 'pglite', database_path: mountDb }] }),
      );

      const [mountStats, mountList, hostStats] = await Promise.all([
        runCli(['--brain', 'team', 'stats', '--json'], home),
        runCli(['--brain', 'team', 'list', '--json'], home),
        runCli(['--brain', 'host', 'stats', '--json'], home),
      ]);
      expect(mountStats.exitCode).toBe(0);
      expect(JSON.parse(mountStats.stdout).page_count).toBe(3);
      expect(mountList.exitCode).toBe(0);
      expect((JSON.parse(mountList.stdout) as Array<{ slug: string }>).map((p) => p.slug).sort()).toEqual([
        'notes/mount-1',
        'notes/mount-2',
        'notes/mount-3',
      ]);
      expect(hostStats.exitCode).toBe(0);
      expect(JSON.parse(hostStats.stdout).page_count).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('live gbrain serve contention: stats --json and list --json delegate cleanly over the owner socket without lock failure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-gst7094-serve-'));
    let serveChild: ChildProcess | null = null;
    try {
      await seedFileBrain(home, [
        { slug: 'notes/live-1', title: 'Live 1', type: 'note' },
        { slug: 'notes/live-2', title: 'Live 2', type: 'note' },
      ]);

      serveChild = spawn(process.execPath, [CLI_ENTRY, 'serve'], {
        cwd: REPO_ROOT,
        env: cliEnv(home),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      let stderrBuf = '';
      serveChild.stderr!.on('data', (d: Buffer) => { stderrBuf += d.toString('utf8'); });

      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error(`serve initialize timed out; stderr: ${stderrBuf}`)), 30_000);
        serveChild!.on('exit', (code) => { clearTimeout(timer); rejectReady(new Error(`serve exited early (${code}): ${stderrBuf}`)); });
        serveChild!.stdout!.on('data', (d: Buffer) => {
          stdoutBuf += d.toString('utf8');
          for (const line of stdoutBuf.split('\n')) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line) as { id?: number; result?: unknown };
              if (msg.id === 1 && msg.result) { clearTimeout(timer); resolveReady(); }
            } catch { /* partial line */ }
          }
        });
        serveChild!.stdin!.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gst7094-test', version: '1.0.0' } },
        }) + '\n');
      });

      const [statsRes, listRes] = await Promise.all([
        runCli(['stats', '--json'], home),
        runCli(['list', '--json'], home),
      ]);
      expect(statsRes.exitCode).toBe(0);
      expect(JSON.parse(statsRes.stdout).page_count).toBe(2);
      expect(listRes.exitCode).toBe(0);
      expect((JSON.parse(listRes.stdout) as unknown[]).length).toBe(2);
    } finally {
      if (serveChild && serveChild.exitCode === null) {
        serveChild.stdin?.end();
        serveChild.kill('SIGTERM');
        await new Promise<void>((r) => {
          const t = setTimeout(() => { serveChild?.kill('SIGKILL'); r(); }, 5_000);
          serveChild!.once('exit', () => { clearTimeout(t); r(); });
        });
      }
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('CLI stats/list skip capacity-shared-cache.ts while excluded admin and mutating ops still enable it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-gst7094-capcache-'));
    try {
      await seedFileBrain(home, [{ slug: 'notes/one', title: 'One', type: 'note' }]);

      const preloadPath = join(home, 'record-loaded.ts');
      writeFileSync(preloadPath, `
        import { writeFileSync } from 'node:fs';
        const out = process.env.GST7094_MODS_OUT!;
        const origExit = process.exit.bind(process);
        process.exit = ((code?: number) => {
          writeFileSync(out, JSON.stringify(Object.keys(require.cache)));
          return origExit(code);
        }) as typeof process.exit;
      `);
      const runLoadedCheck = async (cliArgs: string[]) => {
        const outFile = join(home, `mods-${Math.random().toString(36).slice(2)}.json`);
        const proc = Bun.spawn([process.execPath, '--preload', preloadPath, CLI_ENTRY, ...cliArgs], {
          cwd: REPO_ROOT,
          env: cliEnv(home, { GST7094_MODS_OUT: outFile }),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0) throw new Error(`CLI ${cliArgs.join(' ')} failed (${exitCode}): ${stderr}\n${stdout}`);
        const prefix = `${REPO_ROOT}/`;
        return (JSON.parse(readFileSync(outFile, 'utf8')) as string[])
          .filter((k) => k.startsWith(prefix))
          .map((k) => k.slice(prefix.length));
      };

      const statsMods = await runLoadedCheck(['stats', '--json']);
      expect(statsMods).not.toContain('src/cli/capacity-shared-cache.ts');
      expect(statsMods).toContain('src/core/ops/stats.ts');
      expect(statsMods).not.toContain('src/core/ops/admin.ts');

      const listMods = await runLoadedCheck(['list', '--json']);
      expect(listMods).not.toContain('src/cli/capacity-shared-cache.ts');
      expect(listMods).toContain('src/core/ops/list-pages.ts');
      expect(listMods).not.toContain('src/core/ops/pages.ts');

      // Excluded non-read mutating:false op keeps full connect (including capacity-shared-cache.ts).
      const excludedMods = await runLoadedCheck(['skill-retention', '--json']);
      expect(excludedMods).toContain('src/cli/capacity-shared-cache.ts');

      const putMods = await runLoadedCheck(['put', 'notes/two', '--content', '# Two\n\nHello', '--json']);
      expect(putMods).toContain('src/cli/capacity-shared-cache.ts');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
