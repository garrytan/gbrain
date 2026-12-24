/**
 * `gbrain backup restore` takes a backup whose database an older gbrain made (#13469, #13965). Such a backup keeps its old
 * schema, and the restore upgrades its private copy first. The fixtures in test/fixtures/older-brains are pg_dumps of
 * databases that v0.49.0.0, v0.59.20.0 and v0.60.416.0 created and filled themselves (made-up content, the folder's path
 * replaced), so the tables are those releases' own. Loaded and backed up without opening the brain first, they are also the
 * backup someone makes as the first command after an update (#13965).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite/vector';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { configDir } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { operations } from '../src/core/operations.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openFileBeliefBrain, type BeliefBrain } from './helpers/belief-ledger.ts';
import { UPGRADE_FIXTURE_TARBALL } from './helpers/pglite-upgrade-fixture.ts';
import { FIRST_SCHEMA_HISTORY_VERSION, schemaHistorySql, schemaHistoryVersions } from './helpers/schema-history.ts';
import { withEnv } from './helpers/with-env.ts';

const PAGES = ['note-1', 'note-2', 'note-3', 'notes/only-in-the-brain', 'people/alice-example'];
let temporary: string;
beforeAll(() => { temporary = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-older-backups-'))); });
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

const databaseOf = (root: string) => join(root, '.gbrain', 'brain.pglite');
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function emptyRoot(name: string): string {
  const root = join(temporary, `${name}-${randomUUID().slice(0, 8)}`);
  mkdirSync(databaseOf(root), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'content'));
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: databaseOf(root) }), { mode: 0o600 });
  return root;
}

/** A gbrain home whose database is `sql`, never opened by this version. */
async function brainOf(name: string, sql: string): Promise<string> {
  const root = emptyRoot(name);
  const db = await PGlite.create({ dataDir: databaseOf(root), extensions: { vector, pg_trgm } });
  try { await db.exec(sql); } finally { await db.close(); }
  return root;
}
const release = (version: string) => gunzipSync(readFileSync(join(import.meta.dir, 'fixtures', 'older-brains', `${version}.sql.gz`))).toString('utf8');

async function open<T>(root: string, fn: (brain: BeliefBrain) => Promise<T>): Promise<T> {
  const { brain, close } = await openFileBeliefBrain(databaseOf(root), 'default', join(root, 'content'));
  try { return await fn(brain); } finally { await close(); }
}

async function backupOf(root: string): Promise<{ archive: string; schema: number }> {
  const archive = join(temporary, `${randomUUID()}.gbrain-backup`), { manifest } = await createPgliteBackup({ root, output: archive });
  return { archive, schema: manifest.schema_version as number };
}

/** Every file below `dir` with its content hash, so any change to it shows. */
function filesOf(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name)).sort().map(path => `${path} ${sha(path)}`);
}

/** Restores `archive`, and checks that neither it, the original brain nor this machine's list of managed folders changed. */
async function restoreUnchanged(root: string, archive: string) {
  const into = join(temporary, `into-${randomUUID().slice(0, 8)}`);
  const state = () => ({ archive: sha(archive), brain: filesOf(root), machine: filesOf(join(configDir(), 'persistence', 'managed-roots')) });
  const before = state();
  const result = await restorePgliteBackup({ archive, into });
  expect(state()).toEqual(before);
  return { ...result, into };
}

const contentOf = (root: string) => open(root, async ({ engine }) => {
  const read = <T>(sql: string) => engine.executeRaw<T>(sql);
  return {
    schema: Number(await engine.getConfig('version')),
    pages: (await read<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(p => p.slug),
    text: await read('SELECT slug, title, compiled_truth, timeline FROM pages ORDER BY slug'),
    facts: (await read<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY fact')).map(f => f.fact),
    takes: (await read<{ claim: string }>('SELECT claim FROM takes ORDER BY claim')).map(t => t.claim),
    running: (await read<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE status NOT IN ('completed','failed','dead','cancelled')"))[0]!.n,
    found: (await engine.searchKeyword('spare key', { sourceId: 'default' })).map(hit => hit.slug),
  };
});

describe.each(['v0.49.0.0', 'v0.59.20.0', 'v0.60.416.0'])('a backup of a brain that %s made', version => {
  test('restores with everything in it, and nothing else changes', async () => {
    const root = await brainOf(version, release(version)), { archive, schema } = await backupOf(root);
    expect(schema).toBeLessThan(268);
    const { into } = await restoreUnchanged(root, archive);
    // What the update itself makes of the same database is what the restore has to bring back.
    await open(root, ({ engine }) => engine.initSchema());
    const content = await contentOf(into);
    expect(content).toEqual({ ...await contentOf(root), running: 0 });
    expect(content).toMatchObject({ schema: LATEST_VERSION, pages: PAGES, found: ['notes/only-in-the-brain'] });
    expect(content.facts).toContain('Acme sells widgets');
  }, 300_000);
});

// v0.49.0.0 gave its sources no incarnation: the update gives each a random one, and the purges made since are recorded under it.
test('a page and a fact purged after a backup from before sources had an incarnation stay purged', async () => {
  const root = await brainOf('v0.49.0.0', release('v0.49.0.0')), { archive } = await backupOf(root);
  await withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    await open(root, async ({ engine, ctx }) => {
      await engine.initSchema();
      await engine.setConfig('sync.repo_path', join(root, 'content'));
      const page = await engine.readPageSnapshot('note-2', { sourceId: 'default' });
      await operations.find(o => o.name === 'delete_page')!.handler(ctx, { slug: 'note-2', purge: true, expected_revision: page!.revision, request_id: randomUUID() });
      const purge = operations.find(o => o.name === 'purge_fact')!, dry = await purge.handler(ctx, { id: 1, dry_run: true }) as { confirm_token: string; expected_revision?: string };
      await purge.handler(ctx, { id: 1, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
    });
    const { into, purge_replay } = await restoreUnchanged(root, archive), { pages, facts } = await contentOf(into);
    expect({ replayed: purge_replay.replays.map(r => r.scope), pages, facts }).toEqual({ replayed: ['page', 'fact'], pages: PAGES.filter(slug => slug !== 'note-2'), facts: [] });
    // The restored brain can be backed up and restored again.
    const again = await backupOf(into);
    expect(again.schema).toBe(LATEST_VERSION);
    expect((await contentOf((await restoreUnchanged(into, again.archive)).into)).pages).toEqual(pages);
  });
}, 300_000);

test('a page purged after a backup that v0.60.416.0 made stays purged, also when that happens during the restore', async () => {
  const root = await brainOf('v0.60.416.0', release('v0.60.416.0')), { archive } = await backupOf(root);
  const [page] = await open(root, ({ engine }) => engine.executeRaw<{ content_hash: string; incarnation: string }>(
    "SELECT p.content_hash, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.slug = 'note-2'"));
  const request = randomUUID(), recorded_at = new Date(Date.now() + 1000).toISOString();
  const purge = [
    { kind: 'intent', request, request_id: randomUUID(), source_id: 'default', source_incarnation: page!.incarnation, scope: 'page', slug: 'note-2',
      content_hashes: [page!.content_hash], facts: [], takes: [], lifetimes: [], purge_epoch: 1, recorded_at },
    { kind: 'committed', request, recorded_at },
  ].map(line => `${JSON.stringify(line)}\n`).join('');
  const upgrade = PGLiteEngine.prototype.initSchema;
  const during = spyOn(PGLiteEngine.prototype, 'initSchema').mockImplementation(async function (this: PGLiteEngine, opts) {
    await upgrade.call(this, opts);
    writeFileSync(join(root, '.gbrain', 'purge-events.jsonl'), purge, { mode: 0o600 });
  });
  try {
    const into = join(temporary, 'purged-during');
    await restorePgliteBackup({ archive, into });
    expect(during).toHaveBeenCalledTimes(1);
    during.mockRestore();
    expect((await contentOf(into)).pages).toEqual(PAGES.filter(slug => slug !== 'note-2'));
  } finally { during.mockRestore(); }
}, 180_000);

/** A managed brain with a queued write and a running effect of a finished one. */
async function seedUnfinishedWork(engine: BrainEngine): Promise<void> {
  const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    const request = async (state: string) => (await tx.executeRaw<{ id: string }>(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id,
        operation, source_id, source_incarnation, slug, digest, intent, authority, state, intent_bytes, terminal_reservation)
      VALUES (gen_random_uuid(), 'local_cli', 'alice-example', gen_random_uuid(), 'put_page', 'default', $1::uuid, 'companies/acme-example', 'synthetic',
        '{"slug":"companies/acme-example"}'::jsonb, '{"version":1}'::jsonb, $2, 1024, 65536) RETURNING id::text AS id`, [source!.incarnation, state]))[0]!.id;
    await request('queued');
    const committed = await request('committed');
    await tx.executeRaw(`INSERT INTO persistence_counters (key, outstanding_count, intent_bytes, terminal_bytes)
        SELECT key, 1, 1024, 131072 FROM unnest(ARRAY['brain', 'principal:local_cli:alice-example']) AS key
      ON CONFLICT (key) DO UPDATE SET outstanding_count = 1, intent_bytes = 1024, terminal_bytes = 131072`);
    await tx.executeRaw(`INSERT INTO persistence_effects (request_id, kind, data, state, execution_token, claim_expires_at)
      VALUES ($1::uuid, 'embedding', '{}'::jsonb, 'running', gen_random_uuid(), now() + interval '5 minutes')`, [committed]);
  });
  await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
}

test('a restore stops the unfinished work of an older managed brain and records none of its folders on this machine', async () => {
  const root = await brainOf('v260', `${schemaHistorySql('pglite', FIRST_SCHEMA_HISTORY_VERSION)}
    INSERT INTO config (key, value) VALUES ('version', '${FIRST_SCHEMA_HISTORY_VERSION}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`);
  await open(root, ({ engine }) => seedUnfinishedWork(engine));
  const { archive, schema } = await backupOf(root);
  expect(schema).toBe(FIRST_SCHEMA_HISTORY_VERSION);
  const { into } = await restoreUnchanged(root, archive);
  expect(await open(into, ({ engine }) => engine.executeRaw(`
    SELECT 'request' AS what, state, error_code, execution_token IS NOT NULL AS claimed FROM persistence_requests
    UNION ALL SELECT 'effect', state, error_code, execution_token IS NOT NULL FROM persistence_effects ORDER BY what, state`))).toEqual([
    { what: 'effect', state: 'failed', error_code: 'restore_new_brain', claimed: false },
    { what: 'request', state: 'cancelled', error_code: 'restore_new_brain', claimed: false },
    { what: 'request', state: 'committed', error_code: null, claimed: false },
  ]);
}, 180_000);

test('the v178 brain a real upgrade is tested with restores', async () => {
  const root = emptyRoot('v178');
  expect(Bun.spawnSync(['tar', '-xzf', UPGRADE_FIXTURE_TARBALL, '--strip-components=1', '-C', databaseOf(root)], { stderr: 'pipe' }).stderr.toString()).toBe('');
  const { archive, schema } = await backupOf(root);
  expect(schema).toBe(178);
  const { into } = await restoreUnchanged(root, archive);
  await open(root, ({ engine }) => engine.initSchema());
  expect(await contentOf(into)).toEqual({ ...await contentOf(root), running: 0 });
}, 180_000);

test('a database that cannot be upgraded is refused with the way to restore it, and nothing is published', async () => {
  const root = await brainOf('spoiled', `${release('v0.59.20.0')}\nDROP TABLE public.content_chunks CASCADE; CREATE VIEW public.content_chunks AS SELECT 1 AS id;`);
  const { archive } = await backupOf(root), before = sha(archive), into = join(temporary, 'refused');
  await expect(restorePgliteBackup({ archive, into })).rejects.toMatchObject({ code: 'backup_schema_upgrade_failed', message: expect.stringContaining('Restore it with the gbrain version you used before the last update') });
  expect({ archive: sha(archive), config: existsSync(join(into, '.gbrain', 'config.json')), receipt: JSON.parse(readFileSync(join(into, 'restore-receipt.json'), 'utf8')).state })
    .toEqual({ archive: before, config: false, receipt: 'failed' });
}, 180_000);

test('recovery refuses a backup from before a brain had an identity, instead of making one up', async () => {
  const { archive } = await backupOf(await brainOf('v0.49.0.0', release('v0.49.0.0')));
  await expect(restorePgliteBackup({ archive, into: join(temporary, 'recovery'), mode: 'recovery', confirmQuiesced: true, confirmBackupCompatible: true, confirmAuthorityReviewed: true }))
    .rejects.toMatchObject({ code: 'restore_recovery_unsupported' });
}, 180_000);

test('a brain whose embedding model is unknown, which no upgrade accepts, still restores as it is', async () => {
  const version = schemaHistoryVersions('pglite').at(-1)!;
  const root = await brainOf('unknown-model', `${schemaHistorySql('pglite', version)}
    INSERT INTO config (key, value) VALUES ('version', '${version}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    DELETE FROM config WHERE key = 'embedding_model';`);
  const { into } = await restoreUnchanged(root, (await backupOf(root)).archive);
  expect(await open(into, ({ engine }) => engine.getConfig('version'))).toBe(String(version));
}, 180_000);
