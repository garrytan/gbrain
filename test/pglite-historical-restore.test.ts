/**
 * Historical PGLite backup restore compatibility (Astra W3a group I1):
 * proves older PGLite archives restore safely when idle (or when all needed
 * columns exist, including pre-v268 archives without persistence_effects.claim_owner)
 * and refuse fail-closed before publication or database mutation when a
 * required quarantine, true-up, recovery, or purge-replay step cannot safely run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBackupCli } from '../src/commands/backup.ts';
import { AgentInstallError } from '../src/core/agent-install/state.ts';
import { hashFile } from '../src/core/backup/archive.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { DEFAULT_CLI_OPTIONS, _resetCliOptionsForTest, setCliOptions } from '../src/core/cli-options.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  UPGRADE_FIXTURE_MANIFEST,
  UPGRADE_FIXTURE_TARBALL,
  type UpgradeFixtureManifest,
  fixtureDataStats,
} from './helpers/pglite-upgrade-fixture.ts';
import { CATALOG_CONFIGS, withCatalogConfig } from './helpers/schema-catalog.ts';
import { schemaHistorySql } from './helpers/schema-history.ts';

const tempDirs: string[] = [];
const openEngines = new Set<PGLiteEngine>();
let createEngine!: () => PGLiteEngine;

beforeAll(() => {
  createEngine = () => {
    const engine = new PGLiteEngine();
    openEngines.add(engine);
    return engine;
  };
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  for (const engine of [...openEngines]) {
    openEngines.delete(engine);
    await engine.disconnect();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function withPglite<T>(
  databasePath: string,
  fn: (engine: PGLiteEngine) => Promise<T>,
  opts: { forRestore?: boolean } = {},
): Promise<T> {
  const engine = createEngine();
  if (opts.forRestore) {
    await engine.connectForRestore({ engine: 'pglite', database_path: databasePath });
  } else {
    await engine.connect({ engine: 'pglite', database_path: databasePath });
  }
  try {
    return await fn(engine);
  } finally {
    openEngines.delete(engine);
    await engine.disconnect();
  }
}

function writePgliteConfig(root: string): string {
  const gbrainDir = join(root, '.gbrain');
  const dbPath = join(gbrainDir, 'brain.pglite');
  mkdirSync(gbrainDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }) + '\n', { mode: 0o600 });
  return dbPath;
}

function extractV178Root(prefix = 'gbrain-hist-v178-'): { root: string; dbPath: string } {
  const root = makeTempDir(prefix);
  const dbPath = writePgliteConfig(root);
  mkdirSync(dbPath, { recursive: true, mode: 0o700 });
  const tar = Bun.spawnSync(['tar', '-xzf', UPGRADE_FIXTURE_TARBALL, '--strip-components=1', '-C', dbPath], { stderr: 'pipe' });
  if (tar.exitCode !== 0) {
    throw new Error(`extracting ${UPGRADE_FIXTURE_TARBALL} failed: ${tar.stderr.toString()}`);
  }
  return { root, dbPath };
}

async function createSchemaHistoryRoot(version: number): Promise<{ root: string; dbPath: string }> {
  const root = makeTempDir(`gbrain-hist-v${version}-`);
  const dbPath = writePgliteConfig(root);
  await withPglite(dbPath, async engine => {
    await engine.db.exec(schemaHistorySql('pglite', version));
    const current = await engine.getConfig('version');
    if (current !== String(version)) {
      await engine.setConfig('version', String(version));
    }
  });
  return { root, dbPath };
}

async function seedSyntheticContent(engine: PGLiteEngine, sourceId = 'acme-example'): Promise<void> {
  await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $2, NULL)', [sourceId, 'Acme Example']);
  await engine.executeRaw(
    'INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, $2, $3, $4, $5)',
    [sourceId, 'companies/acme-example', 'company', 'Acme Example', 'Alice Example leads engineering at Acme Example.'],
  );
}

async function hasColumn(engine: PGLiteEngine, table: string, column: string): Promise<boolean> {
  const rows = await engine.executeRaw<{ present: boolean }>(
    `SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2
    ) AS present`,
    [table, column],
  );
  return rows[0]?.present === true;
}

async function seedPersistenceRequest(
  engine: PGLiteEngine,
  opts: {
    state: 'queued' | 'committed' | 'recovering';
    recovery?: Record<string, unknown> | null;
    terminalReservation?: number;
    principalId?: string;
  },
): Promise<{ id: string; requestId: string; incarnation: string }> {
  const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
    "SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'",
  );
  const requestId = randomUUID();
  const id = randomUUID();
  const principalId = opts.principalId ?? 'alice-example';
  const terminalReservation = opts.terminalReservation ?? 4096;
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw(
      `INSERT INTO persistence_requests (
        id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
        slug, digest, intent, authority, state, recovery, recovery_bytes, intent_bytes, terminal_reservation
      ) VALUES (
        $1::uuid, 'local_cli', $2, $3::uuid, 'put_page', 'default', $4::uuid,
        'companies/acme-example', 'synthetic-digest', '{"slug":"companies/acme-example"}'::jsonb,
        '{"version":1}'::jsonb, $5, $6::text::jsonb, $7, 1024, $8
      )`,
      [
        id,
        principalId,
        requestId,
        incarnation,
        opts.state,
        opts.recovery ? JSON.stringify(opts.recovery) : null,
        opts.recovery ? 128 : 0,
        terminalReservation,
      ],
    );
  });
  return { id, requestId, incarnation };
}

function readPrivateReceipt(into: string): Record<string, unknown> {
  const receiptPath = join(into, 'restore-receipt.json');
  expect(existsSync(receiptPath)).toBe(true);
  expect(statSync(receiptPath).mode & 0o777).toBe(0o600);
  return JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
}

function findStagedDbPath(into: string): string {
  const stage = readdirSync(into).find(entry => entry.startsWith('.restore-'));
  expect(stage).toBeDefined();
  const dbPath = join(into, stage!, 'restored', '.gbrain', 'brain.pglite');
  expect(existsSync(dbPath)).toBe(true);
  return dbPath;
}

async function runBackupRestoreCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const fd1: string[] = [];
  const logLines: string[] = [];
  const stderrChunks: string[] = [];
  const realWriteSync = fs.writeSync;
  const fdSpy = spyOn(fs, 'writeSync').mockImplementation(((fd: number, buf: Buffer, off = 0, len?: number) => {
    if (fd !== 1) return (realWriteSync as (...a: unknown[]) => number)(fd, buf, off, len);
    const end = len === undefined ? buf.length : off + len;
    fd1.push(Buffer.from(buf).subarray(off, end).toString('utf8'));
    return end - off;
  }) as never);
  const origLog = console.log;
  const origError = console.error;
  const origStderr = process.stderr.write;
  console.log = (...items: unknown[]) => { logLines.push(items.map(String).join(' ') + '\n'); };
  console.error = (...items: unknown[]) => { stderrChunks.push(items.map(String).join(' ') + '\n'); };
  (process.stderr as { write: unknown }).write = (chunk: unknown) => { stderrChunks.push(String(chunk)); return true; };
  setCliOptions({ ...DEFAULT_CLI_OPTIONS, brain: 'host' });
  try {
    const { exitCode } = await runBackupCli(args, async () => { throw new Error('restore never opens an engine'); });
    return { exitCode, stdout: `${logLines.join('')}${fd1.join('')}`, stderr: stderrChunks.join('') };
  } finally {
    _resetCliOptionsForTest();
    console.log = origLog;
    console.error = origError;
    (process.stderr as { write: unknown }).write = origStderr;
    fdSpy.mockRestore();
  }
}

async function expectUnsupportedPreflightRefusal(opts: {
  archive: string;
  into: string;
  archiveSha: string;
  expectedReason: string;
  expectedMissing: string[];
  purgeMirror?: string;
}): Promise<void> {
  let caught: unknown;
  try {
    await restorePgliteBackup({ archive: opts.archive, into: opts.into, purgeMirror: opts.purgeMirror });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OperationError);
  const err = caught as OperationError;
  expect(err.code).toBe('pglite_restore_step_unsupported');
  expect(err.reason).toBe(opts.expectedReason);
  for (const token of opts.expectedMissing) {
    expect(err.message).toContain(token);
  }
  expect(hashFile(opts.archive).sha256).toBe(opts.archiveSha);
  expect(existsSync(join(opts.into, '.gbrain'))).toBe(false);
  expect(readPrivateReceipt(opts.into)).toMatchObject({
    format_version: 1,
    state: 'failed',
    mode: 'new_brain',
    reason: 'pglite_restore_step_unsupported',
    refusal_reason: opts.expectedReason,
    original_preserved: true,
  });

  let retryErr: unknown;
  try {
    await restorePgliteBackup({ archive: opts.archive, into: opts.into, purgeMirror: opts.purgeMirror });
  } catch (error) {
    retryErr = error;
  }
  expect(retryErr).toBeInstanceOf(AgentInstallError);
  expect((retryErr as AgentInstallError).code).toBe('restore_target_exists');
  expect(hashFile(opts.archive).sha256).toBe(opts.archiveSha);
}

describe('PGLite historical backup restore compatibility (I1)', () => {
  test('real v178 golden fixture idle restore succeeds, preserves archive & upgrades with exact fingerprint', async () => {
    const manifest = JSON.parse(readFileSync(UPGRADE_FIXTURE_MANIFEST, 'utf8')) as UpgradeFixtureManifest;
    const { root } = extractV178Root();
    const outDir = makeTempDir('gbrain-hist-v178-out-');
    const archive = join(outDir, 'v178.gbrain-backup');
    const into = join(outDir, 'restored');

    await createPgliteBackup({ root, output: archive });
    const archiveSha = hashFile(archive).sha256;

    const result = await restorePgliteBackup({ archive, into });
    expect(result.root).toBe(into);
    expect(result.purge_replay).toEqual({ state: 'none', replays: [], ledger: 'absent' });
    expect(hashFile(archive).sha256).toBe(archiveSha);
    expect(readPrivateReceipt(into)).toMatchObject({
      format_version: 1,
      state: 'ready',
      launcher_ready: false,
      setup_required: true,
      native_automation_started: false,
    });

    await withCatalogConfig(CATALOG_CONFIGS[0], () =>
      withPglite(join(into, '.gbrain', 'brain.pglite'), async engine => {
        expect(await engine.getConfig('version')).toBe(String(manifest.schema_version));
        await engine.initSchema();
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
        expect(await fixtureDataStats(engine)).toEqual(manifest.data);
      }),
    );
  }, 180_000);

  for (const version of [260, 267, 268] as const) {
    test(`real v${version} historical schema fixture restores (new_brain), upgrades to v${LATEST_VERSION}, and keeps synthetic page intact`, async () => {
      const { root, dbPath } = await createSchemaHistoryRoot(version);
      await withPglite(dbPath, async engine => {
        expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(version >= 268);
        await seedSyntheticContent(engine);
      });

      const outDir = makeTempDir(`gbrain-hist-v${version}-out-`);
      const archive = join(outDir, `v${version}.gbrain-backup`);
      const into = join(outDir, 'restored');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;

      const result = await restorePgliteBackup({ archive, into, mode: 'new_brain' });
      expect(result.root).toBe(into);
      expect(hashFile(archive).sha256).toBe(archiveSha);
      expect(readPrivateReceipt(into)).toMatchObject({ format_version: 1, state: 'ready', launcher_ready: false });

      await withCatalogConfig(CATALOG_CONFIGS[0], () =>
        withPglite(join(into, '.gbrain', 'brain.pglite'), async engine => {
          expect(await engine.getConfig('version')).toBe(String(version));
          expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(version >= 268);
          await engine.initSchema();
          expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
          expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(true);
          const pages = await engine.executeRaw<{ source_id: string; slug: string; title: string; compiled_truth: string }>(
            "SELECT source_id, slug, title, compiled_truth FROM pages WHERE source_id = 'acme-example' AND slug = 'companies/acme-example'",
          );
          expect(pages).toEqual([{
            source_id: 'acme-example',
            slug: 'companies/acme-example',
            title: 'Acme Example',
            compiled_truth: 'Alice Example leads engineering at Acme Example.',
          }]);
        }),
      );
    }, 180_000);
  }

  test(`LATEST_VERSION (v${LATEST_VERSION}) control restores (new_brain) and preserves synthetic page`, async () => {
    const root = makeTempDir('gbrain-hist-latest-');
    const dbPath = writePgliteConfig(root);
    await withCatalogConfig(CATALOG_CONFIGS[0], () =>
      withPglite(dbPath, async engine => {
        await engine.initSchema();
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
        expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(true);
        await seedSyntheticContent(engine);
      }),
    );

    const outDir = makeTempDir('gbrain-hist-latest-out-');
    const archive = join(outDir, 'latest.gbrain-backup');
    const into = join(outDir, 'restored');
    await createPgliteBackup({ root, output: archive });
    const archiveSha = hashFile(archive).sha256;

    const result = await restorePgliteBackup({ archive, into, mode: 'new_brain' });
    expect(result.root).toBe(into);
    expect(hashFile(archive).sha256).toBe(archiveSha);
    expect(readPrivateReceipt(into)).toMatchObject({ format_version: 1, state: 'ready', launcher_ready: false });

    await withCatalogConfig(CATALOG_CONFIGS[0], () =>
      withPglite(join(into, '.gbrain', 'brain.pglite'), async engine => {
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
        await engine.initSchema();
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
        const pages = await engine.executeRaw<{ source_id: string; slug: string; title: string; compiled_truth: string }>(
          "SELECT source_id, slug, title, compiled_truth FROM pages WHERE source_id = 'acme-example' AND slug = 'companies/acme-example'",
        );
        expect(pages).toEqual([{
          source_id: 'acme-example',
          slug: 'companies/acme-example',
          title: 'Acme Example',
          compiled_truth: 'Alice Example leads engineering at Acme Example.',
        }]);
      }),
    );
  }, 180_000);

  test('real v267 with queued persistence_effects succeeds without claim_owner, fails the effect, and runs trueUpRequests', async () => {
    const { root, dbPath } = await createSchemaHistoryRoot(267);
    const initialReservation = 65536;
    const principalId = 'alice-example';
    let requestRowId = '';

    await withPglite(dbPath, async engine => {
      expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(false);
      const seeded = await seedPersistenceRequest(engine, {
        state: 'committed',
        terminalReservation: initialReservation,
        principalId,
      });
      requestRowId = seeded.id;
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_counters (key, terminal_bytes) VALUES ('brain', $1), ($2, $1)`,
          [initialReservation, `principal:local_cli:${principalId}`],
        );
        await tx.executeRaw(
          `INSERT INTO persistence_effects (request_id, kind, data, state, execution_token, claim_expires_at)
           VALUES ($1::uuid, 'embedding', '{}'::jsonb, 'queued', $2::uuid, now() + interval '5 minutes')`,
          [requestRowId, randomUUID()],
        );
      });
    });

    const outDir = makeTempDir('gbrain-hist-v267-effect-out-');
    const archive = join(outDir, 'v267-effect.gbrain-backup');
    const into = join(outDir, 'restored');
    await createPgliteBackup({ root, output: archive });
    const archiveSha = hashFile(archive).sha256;

    const result = await restorePgliteBackup({ archive, into, mode: 'new_brain' });
    expect(result.root).toBe(into);
    expect(hashFile(archive).sha256).toBe(archiveSha);
    expect(readPrivateReceipt(into)).toMatchObject({ format_version: 1, state: 'ready', launcher_ready: false });

    await withCatalogConfig(CATALOG_CONFIGS[0], () =>
      withPglite(join(into, '.gbrain', 'brain.pglite'), async engine => {
        expect(await engine.getConfig('version')).toBe('267');
        expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(false);

        const effects = await engine.executeRaw<{
          state: string;
          error_code: string | null;
          execution_token: string | null;
          claim_expires_at: string | null;
        }>('SELECT state, error_code, execution_token::text, claim_expires_at::text FROM persistence_effects WHERE request_id = $1::uuid', [requestRowId]);
        expect(effects).toEqual([{
          state: 'failed',
          error_code: 'restore_new_brain',
          execution_token: null,
          claim_expires_at: null,
        }]);

        const [req] = await engine.executeRaw<{ terminal_reservation: string }>(
          'SELECT terminal_reservation::text FROM persistence_requests WHERE id = $1::uuid',
          [requestRowId],
        );
        const kept = Number(req!.terminal_reservation);
        expect(kept).toBeGreaterThan(0);
        expect(kept).toBeLessThan(initialReservation);

        const counters = await engine.executeRaw<{ key: string; terminal_bytes: string }>(
          'SELECT key, terminal_bytes::text FROM persistence_counters ORDER BY key',
        );
        expect(counters).toEqual([
          { key: 'brain', terminal_bytes: String(kept) },
          { key: `principal:local_cli:${principalId}`, terminal_bytes: String(kept) },
        ]);

        await engine.initSchema();
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
        expect(await hasColumn(engine, 'persistence_effects', 'claim_owner')).toBe(true);
      }),
    );
  }, 180_000);

  describe('preflight refusals fail closed before publication or DB mutation', () => {
    test('schema_below_floor refuses programmatically and through runBackupCli (--json and human) and blocks same-target retry', async () => {
      const { root, dbPath } = extractV178Root('gbrain-hist-floor-');
      let originalBrainId = '';
      await withPglite(dbPath, async engine => {
        [{ brain_id: originalBrainId }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        await engine.executeRaw('DROP TABLE minion_jobs CASCADE');
      }, { forRestore: true });

      const outDir = makeTempDir('gbrain-hist-floor-out-');
      const archive = join(outDir, 'below-floor.gbrain-backup');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;

      // Programmatic refusal + same-target retry
      const intoProg = join(outDir, 'restored-prog');
      await expectUnsupportedPreflightRefusal({
        archive,
        into: intoProg,
        archiveSha,
        expectedReason: 'schema_below_floor',
        expectedMissing: ['minion_jobs'],
      });
      await withPglite(findStagedDbPath(intoProg), async engine => {
        const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        expect(brain_id).toBe(originalBrainId);
      }, { forRestore: true });

      // CLI --json refusal + same-target retry
      const intoJson = join(outDir, 'restored-cli-json');
      const cliJson = await runBackupRestoreCli(['restore', archive, '--into', intoJson, '--json']);
      expect(cliJson.exitCode).toBe(1);
      const doc = JSON.parse(cliJson.stdout.trim()) as Record<string, unknown>;
      expect(doc).toMatchObject({
        ok: false,
        code: 'pglite_restore_step_unsupported',
        reason: 'pglite_restore_step_unsupported',
        refusal_reason: 'schema_below_floor',
      });
      expect(String(doc.message)).toContain('minion_jobs');
      expect(hashFile(archive).sha256).toBe(archiveSha);
      expect(existsSync(join(intoJson, '.gbrain'))).toBe(false);
      expect(readPrivateReceipt(intoJson)).toMatchObject({
        state: 'failed',
        reason: 'pglite_restore_step_unsupported',
        refusal_reason: 'schema_below_floor',
        original_preserved: true,
      });

      const cliJsonRetry = await runBackupRestoreCli(['restore', archive, '--into', intoJson, '--json']);
      expect(cliJsonRetry.exitCode).toBe(1);
      expect(JSON.parse(cliJsonRetry.stdout.trim())).toMatchObject({ ok: false, reason: 'restore_target_exists' });
      expect(hashFile(archive).sha256).toBe(archiveSha);

      // CLI human refusal + same-target retry
      const intoHuman = join(outDir, 'restored-cli-human');
      const cliHuman = await runBackupRestoreCli(['restore', archive, '--into', intoHuman]);
      expect(cliHuman.exitCode).toBe(1);
      expect(cliHuman.stderr).toContain('Error [pglite_restore_step_unsupported]');
      expect(cliHuman.stderr).toContain('minion_jobs');
      expect(hashFile(archive).sha256).toBe(archiveSha);
      expect(existsSync(join(intoHuman, '.gbrain'))).toBe(false);
      expect(readPrivateReceipt(intoHuman)).toMatchObject({
        state: 'failed',
        reason: 'pglite_restore_step_unsupported',
        refusal_reason: 'schema_below_floor',
        original_preserved: true,
      });

      const cliHumanRetry = await runBackupRestoreCli(['restore', archive, '--into', intoHuman]);
      expect(cliHumanRetry.exitCode).toBe(1);
      expect(cliHumanRetry.stderr).toContain('never overwritten');
      expect(hashFile(archive).sha256).toBe(archiveSha);
    }, 180_000);

    test('pending_requests_schema_incompatible refuses on v178 with a queued request without mutating staged DB', async () => {
      const { root, dbPath } = extractV178Root('gbrain-hist-req-');
      let requestId = '';
      let originalBrainId = '';
      await withPglite(dbPath, async engine => {
        [{ brain_id: originalBrainId }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        ({ id: requestId } = await seedPersistenceRequest(engine, { state: 'queued' }));
      }, { forRestore: true });

      const outDir = makeTempDir('gbrain-hist-req-out-');
      const archive = join(outDir, 'v178-pending-req.gbrain-backup');
      const into = join(outDir, 'restored');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;

      await expectUnsupportedPreflightRefusal({
        archive,
        into,
        archiveSha,
        expectedReason: 'pending_requests_schema_incompatible',
        expectedMissing: [
          'fact_purges',
          'page_purges',
          'persistence_requests.error_detail',
          'persistence_requests.preparation_attempts',
          'persistence_requests.consumer_segment_reader',
        ],
      });

      await withPglite(findStagedDbPath(into), async engine => {
        const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        expect(brain_id).toBe(originalBrainId);
        const [{ state }] = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE id = $1::uuid', [requestId]);
        expect(state).toBe('queued');
      }, { forRestore: true });
    }, 180_000);

    test('pending_effects_true_up_incompatible refuses on v178 with a queued effect without mutating staged DB', async () => {
      const { root, dbPath } = extractV178Root('gbrain-hist-eff-');
      let requestId = '';
      let originalBrainId = '';
      await withPglite(dbPath, async engine => {
        [{ brain_id: originalBrainId }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        ({ id: requestId } = await seedPersistenceRequest(engine, { state: 'committed' }));
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            "INSERT INTO persistence_effects (request_id, kind, data, state) VALUES ($1::uuid, 'embedding', '{}'::jsonb, 'queued')",
            [requestId],
          );
        });
      }, { forRestore: true });

      const outDir = makeTempDir('gbrain-hist-eff-out-');
      const archive = join(outDir, 'v178-pending-eff.gbrain-backup');
      const into = join(outDir, 'restored');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;

      await expectUnsupportedPreflightRefusal({
        archive,
        into,
        archiveSha,
        expectedReason: 'pending_effects_true_up_incompatible',
        expectedMissing: ['persistence_requests.error_detail', 'persistence_requests.client_request_id'],
      });

      await withPglite(findStagedDbPath(into), async engine => {
        const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        expect(brain_id).toBe(originalBrainId);
        const [{ state, error_code }] = await engine.executeRaw<{ state: string; error_code: string | null }>(
          'SELECT state, error_code FROM persistence_effects WHERE request_id = $1::uuid',
          [requestId],
        );
        expect(state).toBe('queued');
        expect(error_code).toBeNull();
      }, { forRestore: true });
    }, 180_000);

    test('purge_replay_schema_incompatible refuses when purge/segment tables are absent AND when sources.incarnation is absent', async () => {
      // Case 1: real v178 archive (has sources.incarnation, lacks fact_purges / page_body_manifest / etc.)
      const { root, dbPath } = extractV178Root('gbrain-hist-purge-');
      let incarnation = '';
      let originalBrainId = '';
      await withPglite(dbPath, async engine => {
        [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
        [{ brain_id: originalBrainId }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
      }, { forRestore: true });

      const outDir = makeTempDir('gbrain-hist-purge-out-');
      const archive = join(outDir, 'v178-purge.gbrain-backup');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;

      const purgeMirror = join(outDir, 'purge-events.jsonl');
      const purgeReq = randomUUID();
      const afterArchive = new Date(Date.now() + 60_000).toISOString();
      const committedAt = new Date(Date.now() + 61_000).toISOString();
      writeFileSync(
        purgeMirror,
        [
          JSON.stringify({
            kind: 'intent',
            request: purgeReq,
            request_id: randomUUID(),
            source_id: 'default',
            source_incarnation: incarnation,
            scope: 'fact',
            recorded_at: afterArchive,
            purge_epoch: 1,
            facts: [{ fact_hash: 'synthetic-fact-hash', visibility: 'world', subject: 'companies/acme-example' }],
            takes: [],
            lifetimes: [],
          }),
          JSON.stringify({ kind: 'committed', request: purgeReq, recorded_at: committedAt }),
        ].join('\n') + '\n',
        { mode: 0o600 },
      );

      const intoMissingTables = join(outDir, 'restored-missing-tables');
      await expectUnsupportedPreflightRefusal({
        archive,
        into: intoMissingTables,
        archiveSha,
        purgeMirror,
        expectedReason: 'purge_replay_schema_incompatible',
        expectedMissing: [
          'fact_purges',
          'take_purges',
          'page_purges',
          'page_body_manifest',
          'page_body_staging_parts',
          'page_view_digests',
        ],
      });
      await withPglite(findStagedDbPath(intoMissingTables), async engine => {
        const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        expect(brain_id).toBe(originalBrainId);
      }, { forRestore: true });

      // Case 2: archive where sources.incarnation itself is absent
      const { root: noIncRoot, dbPath: noIncDb } = extractV178Root('gbrain-hist-noinc-');
      await withPglite(noIncDb, async engine => {
        await engine.executeRaw('ALTER TABLE sources DROP COLUMN incarnation CASCADE');
      }, { forRestore: true });

      const noIncArchive = join(outDir, 'no-incarnation.gbrain-backup');
      await createPgliteBackup({ root: noIncRoot, output: noIncArchive });
      const noIncArchiveSha = hashFile(noIncArchive).sha256;

      const intoNoInc = join(outDir, 'restored-no-incarnation');
      await expectUnsupportedPreflightRefusal({
        archive: noIncArchive,
        into: intoNoInc,
        archiveSha: noIncArchiveSha,
        purgeMirror,
        expectedReason: 'purge_replay_schema_incompatible',
        expectedMissing: ['sources.incarnation'],
      });
    }, 180_000);

    test('restore_recovery_required refuses on v178 (state=recovering) and v267 (recovery IS NOT NULL) without mutating archive or publishing', async () => {
      // Sub-case A: v178 with state='recovering'
      const { root: root178, dbPath: db178 } = extractV178Root('gbrain-hist-rec178-');
      let brainId178 = '';
      await withPglite(db178, async engine => {
        [{ brain_id: brainId178 }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        await seedPersistenceRequest(engine, { state: 'recovering' });
      }, { forRestore: true });

      const outDir = makeTempDir('gbrain-hist-rec-out-');
      const arch178 = join(outDir, 'v178-recovering.gbrain-backup');
      await createPgliteBackup({ root: root178, output: arch178 });
      const sha178 = hashFile(arch178).sha256;
      const into178 = join(outDir, 'restored-v178');

      let err178: unknown;
      try {
        await restorePgliteBackup({ archive: arch178, into: into178 });
      } catch (error) {
        err178 = error;
      }
      expect(err178).toBeInstanceOf(AgentInstallError);
      expect((err178 as AgentInstallError).code).toBe('restore_recovery_required');
      expect(hashFile(arch178).sha256).toBe(sha178);
      expect(existsSync(join(into178, '.gbrain'))).toBe(false);
      expect(readPrivateReceipt(into178)).toMatchObject({
        format_version: 1,
        state: 'failed',
        mode: 'new_brain',
        reason: 'restore_recovery_required',
        original_preserved: true,
      });
      await withPglite(findStagedDbPath(into178), async engine => {
        const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        expect(brain_id).toBe(brainId178);
      }, { forRestore: true });
      await expect(restorePgliteBackup({ archive: arch178, into: into178 })).rejects.toMatchObject({ code: 'restore_target_exists' });

      // Sub-case B: v267 with recovery IS NOT NULL
      const { root: root267, dbPath: db267 } = await createSchemaHistoryRoot(267);
      let brainId267 = '';
      await withPglite(db267, async engine => {
        [{ brain_id: brainId267 }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        await seedPersistenceRequest(engine, { state: 'committed', recovery: { version: 1, step: 'restore_check_example' } });
      });

      const arch267 = join(outDir, 'v267-recovery.gbrain-backup');
      await createPgliteBackup({ root: root267, output: arch267 });
      const sha267 = hashFile(arch267).sha256;
      const into267 = join(outDir, 'restored-v267');

      let err267: unknown;
      try {
        await restorePgliteBackup({ archive: arch267, into: into267 });
      } catch (error) {
        err267 = error;
      }
      expect(err267).toBeInstanceOf(AgentInstallError);
      expect((err267 as AgentInstallError).code).toBe('restore_recovery_required');
      expect(hashFile(arch267).sha256).toBe(sha267);
      expect(existsSync(join(into267, '.gbrain'))).toBe(false);
      expect(readPrivateReceipt(into267)).toMatchObject({
        format_version: 1,
        state: 'failed',
        mode: 'new_brain',
        reason: 'restore_recovery_required',
        original_preserved: true,
      });
      await withPglite(findStagedDbPath(into267), async engine => {
        const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text FROM persistence_brain WHERE singleton = 1');
        expect(brain_id).toBe(brainId267);
      }, { forRestore: true });
      await expect(restorePgliteBackup({ archive: arch267, into: into267 })).rejects.toMatchObject({ code: 'restore_target_exists' });
    }, 180_000);

    test('purge_replay_schema_incompatible refuses uncommitted newer purge intent when sources.incarnation is missing', async () => {
      const { root, dbPath } = await createSchemaHistoryRoot(267);
      await withPglite(dbPath, async engine => {
        await engine.executeRaw('ALTER TABLE sources DROP COLUMN incarnation CASCADE');
      });
      const outDir = makeTempDir('gbrain-i1-uncommitted-inc-');
      const archive = join(outDir, 'no-incarnation.gbrain-backup');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;
      const mirrorPath = join(outDir, 'purge-mirror.jsonl');
      // Only an intent line (no committed marker) recorded after the archive.
      writeFileSync(
        mirrorPath,
        JSON.stringify({
          kind: 'intent',
          request: randomUUID(),
          request_id: randomUUID(),
          scope: 'fact',
          source_id: 'acme-example',
          source_incarnation: randomUUID(),
          recorded_at: '2099-01-01T00:00:00.000Z',
        }) + '\n',
        { mode: 0o600 },
      );

      const into = join(outDir, 'restored');
      let caught: unknown;
      try {
        await restorePgliteBackup({ archive, into, purgeMirror: mirrorPath });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('pglite_restore_step_unsupported');
      expect((caught as OperationError).reason).toBe('purge_replay_schema_incompatible');
      expect((caught as OperationError).message).toContain('sources.incarnation');
      expect(hashFile(archive).sha256).toBe(archiveSha);
      expect(existsSync(join(into, '.gbrain'))).toBe(false);
    }, 120_000);

    test('refuses archive with persistence_brain but without shared_skill_state (v151-163) so brain_id and bindings are never leaked', async () => {
      const { root, dbPath } = await createSchemaHistoryRoot(267);
      await withPglite(dbPath, async engine => {
        await engine.executeRaw('DROP TABLE shared_skill_state CASCADE');
      });
      const outDir = makeTempDir('gbrain-i1-v151-refuse-');
      const archive = join(outDir, 'v151-like.gbrain-backup');
      await createPgliteBackup({ root, output: archive });
      const archiveSha = hashFile(archive).sha256;
      const into = join(outDir, 'restored');

      let caught: unknown;
      try {
        await restorePgliteBackup({ archive, into });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('pglite_restore_step_unsupported');
      expect((caught as OperationError).reason).toBe('schema_below_floor');
      expect((caught as OperationError).message).toContain('shared_skill_state');
      expect(hashFile(archive).sha256).toBe(archiveSha);
      expect(existsSync(join(into, '.gbrain'))).toBe(false);
    }, 120_000);
  });
});
