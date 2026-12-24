/**
 * A PGLite backup keeps the schema of the GBrain that made it. Restoring one
 * made before v268 failed: the quarantine named persistence_effects.claim_owner,
 * which those schemas don't have, and the purge replay named later columns.
 * The restore now upgrades its private copy first. The oldest fixtures are
 * restored here with unfinished work and later purges, and neither the archive,
 * the original brain nor this machine's list of managed folders may change.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { configDir } from '../src/core/config.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { fixtureDataStats, UPGRADE_FIXTURE_MANIFEST, UPGRADE_FIXTURE_TARBALL, type UpgradeFixtureManifest } from './helpers/pglite-upgrade-fixture.ts';
import { CATALOG_CONFIGS, withCatalogConfig } from './helpers/schema-catalog.ts';
import { FIRST_SCHEMA_HISTORY_VERSION, schemaHistorySql } from './helpers/schema-history.ts';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function brainRoot(): { root: string; out: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), 'gbrain-older-backup-'));
  dirs.push(base);
  const root = join(base, 'brain');
  const out = join(base, 'out');
  const dbPath = join(root, '.gbrain', 'brain.pglite');
  mkdirSync(dbPath, { recursive: true, mode: 0o700 });
  mkdirSync(out);
  writeFileSync(join(root, '.gbrain', 'config.json'), `${JSON.stringify({ engine: 'pglite', database_path: dbPath })}\n`, { mode: 0o600 });
  return { root, out, dbPath };
}

async function open<T>(dbPath: string, fn: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: dbPath });
  try { return await fn(engine); } finally { await engine.disconnect(); }
}

/** Every file below `dir` with its content hash, so any change to it shows. */
function fingerprint(dir: string): string {
  const hash = createHash('sha256');
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) hash.update(`${child}\0`).update(readFileSync(child));
    }
  };
  if (existsSync(dir)) walk(dir);
  return hash.digest('hex');
}

async function restoreUnchanged(root: string, out: string, afterBackup = async () => {}): Promise<string> {
  const archive = join(out, 'old.gbrain-backup');
  const into = join(out, 'restored');
  await createPgliteBackup({ root, output: archive });
  await afterBackup();
  const state = () => ({ archive: fingerprintFile(archive), brain: fingerprint(root), machine: fingerprint(join(configDir(), 'persistence', 'managed-roots')) });
  const before = state();
  await restorePgliteBackup({ archive, into });
  expect(state()).toEqual(before);
  expect(existsSync(join(into, '.gbrain', 'brain.pglite'))).toBe(true);
  return join(into, '.gbrain', 'brain.pglite');
}
const fingerprintFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

async function seed(engine: PGLiteEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, content_hash)
    VALUES ('default', 'companies/acme-example', 'company', 'Acme Example', 'Alice Example leads engineering.', 'synthetic-hash')`);
  const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
  const request = (state: string) => engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    const id = randomUUID();
    await tx.executeRaw(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
        slug, digest, intent, authority, state, intent_bytes, terminal_reservation)
      VALUES ($1::uuid, 'local_cli', 'alice-example', $2::uuid, 'put_page', 'default', $3::uuid,
        'companies/acme-example', 'synthetic', '{"slug":"companies/acme-example"}'::jsonb, '{"version":1}'::jsonb, $4, 1024, 65536)`,
      [id, randomUUID(), source!.incarnation, state]);
    return id;
  });
  await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
  await request('queued');
  const committed = await request('committed');
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw(`INSERT INTO persistence_counters (key, outstanding_count, intent_bytes, terminal_bytes)
        SELECT key, 1, 1024, 131072 FROM unnest(ARRAY['brain', 'principal:local_cli:alice-example']) AS key
      ON CONFLICT (key) DO UPDATE SET outstanding_count = 1, intent_bytes = 1024, terminal_bytes = 131072`);
    await tx.executeRaw(`INSERT INTO persistence_effects (request_id, kind, data, state, execution_token, claim_expires_at)
      VALUES ($1::uuid, 'embedding', '{}'::jsonb, 'running', $2::uuid, now() + interval '5 minutes')`, [committed, randomUUID()]);
  });
}

const work = (engine: PGLiteEngine) => engine.executeRaw<{ what: string; state: string; error_code: string | null; claimed: boolean }>(`
  SELECT 'request' AS what, state, error_code, execution_token IS NOT NULL AS claimed FROM persistence_requests
  UNION ALL SELECT 'effect', state, error_code, execution_token IS NOT NULL FROM persistence_effects ORDER BY what, state`);

describe('restoring a PGLite backup made by an older GBrain', () => {
  test('the v178 fixture restores and upgrades, and its data is unchanged', async () => {
    const manifest = JSON.parse(readFileSync(UPGRADE_FIXTURE_MANIFEST, 'utf8')) as UpgradeFixtureManifest;
    const { root, out, dbPath } = brainRoot();
    const tar = Bun.spawnSync(['tar', '-xzf', UPGRADE_FIXTURE_TARBALL, '--strip-components=1', '-C', dbPath], { stderr: 'pipe' });
    expect(tar.stderr.toString()).toBe('');
    const restored = await restoreUnchanged(root, out);
    await withCatalogConfig(CATALOG_CONFIGS[0]!, () => open(restored, async engine => {
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await fixtureDataStats(engine)).toEqual(manifest.data);
    }));
  }, 180_000);

  test.each([FIRST_SCHEMA_HISTORY_VERSION, 267])('a v%d backup with unfinished work restores and stops that work', async version => {
    const { root, out, dbPath } = brainRoot();
    await open(dbPath, async engine => {
      await engine.db.exec(schemaHistorySql('pglite', version));
      await engine.setConfig('version', String(version));
      await seed(engine);
    });
    const restored = await restoreUnchanged(root, out);
    const stopped = [
      { what: 'effect', state: 'failed', error_code: 'restore_new_brain', claimed: false },
      { what: 'request', state: 'cancelled', error_code: 'restore_new_brain', claimed: false },
      { what: 'request', state: 'committed', error_code: null, claimed: false },
    ];
    await withCatalogConfig(CATALOG_CONFIGS[0]!, () => open(restored, async engine => {
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await work(engine)).toEqual(stopped);
      expect(await engine.executeRaw("SELECT title, compiled_truth FROM pages WHERE slug = 'companies/acme-example'"))
        .toEqual([{ title: 'Acme Example', compiled_truth: 'Alice Example leads engineering.' }]);
    }));
  }, 180_000);

  test.each([178, FIRST_SCHEMA_HISTORY_VERSION])('a purge made after a v%d backup is replayed by the restore', async version => {
    const { root, out, dbPath } = brainRoot();
    if (version === 178) Bun.spawnSync(['tar', '-xzf', UPGRADE_FIXTURE_TARBALL, '--strip-components=1', '-C', dbPath]);
    const [page] = await open(dbPath, async engine => {
      if (version !== 178) {
        await engine.db.exec(schemaHistorySql('pglite', version));
        await engine.setConfig('version', String(version));
        await seed(engine);
      }
      return engine.executeRaw<{ id: number; slug: string; source_id: string; content_hash: string | null; incarnation: string }>(
        'SELECT p.id, p.slug, p.source_id, p.content_hash, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id ORDER BY p.id LIMIT 1');
    });
    const restored = await restoreUnchanged(root, out, async () => {
      const request = randomUUID();
      writeFileSync(join(root, '.gbrain', 'purge-events.jsonl'), [
        { kind: 'intent', request, request_id: randomUUID(), source_id: page!.source_id, source_incarnation: page!.incarnation, scope: 'page', slug: page!.slug,
          content_hashes: [page!.content_hash ?? 'synthetic'], facts: [], takes: [], lifetimes: [], purge_epoch: 1, recorded_at: new Date(Date.now() + 1000).toISOString() },
        { kind: 'committed', request, recorded_at: new Date(Date.now() + 2000).toISOString() },
      ].map(line => `${JSON.stringify(line)}\n`).join(''), { mode: 0o600 });
    });
    await open(restored, async engine => {
      expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [page!.id])).toEqual([]);
    });
  }, 180_000);
});
