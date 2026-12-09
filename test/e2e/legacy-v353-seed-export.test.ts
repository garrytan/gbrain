/**
 * A Postgres brain may carry pre-v353 fingerprint rows into a seeded Rust store.
 *
 * A visible withdrawal gets the v353 alias before the seed, so the typed Rust
 * export keeps it withdrawn. A fact-purge tombstone does not carry claim text
 * and v353 cannot safely alias it; the fingerprint gate must therefore refuse
 * a swap while such a tombstone exists on an en_US primary.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { inlineExportMarkdown, readExportPage, readExportWithdrawals } from '../../src/core/export-snapshot.ts';
import { FINGERPRINT_PUNCTUATION } from '../../src/core/facts/withdrawal-schema.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { MIGRATIONS } from '../../src/core/schema-migrations/registry.generated.ts';
import { PROBE_CORPUS, probeOnPrimary, probeRecord } from '../../src/shadow/fingerprints.ts';
import { checkFingerprints, type Rpc, SwapVerifyError } from '../../src/core/engine-swap/verify.ts';
import { seedInto } from '../helpers/shadow-seed-fixture.ts';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const NEL = 'Legacy\u0085withdrawn claim';
const PRIVATE = 'Private legacy\u0085withdrawn claim';
const PURGED = 'Legacy\u0085purge tombstone';
const KEPT = 'An unrelated claim remains';
const SUBJECT = 'people/legacy-example';
const OTHER = 'people/other-example';
const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-03T04:05:06.000Z';
const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
const ADDON_REQUIRED = process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1';

if (!HAVE_ADDON && ADDON_REQUIRED) {
  throw new Error(`the Rust addon is required but ${BUILT} does not exist; run bun run rust:build`);
}

const d = hasDatabase() ? describe : describe.skip;
const withAddon = test.skipIf(!HAVE_ADDON);

/** The PostgreSQL pre-v353 locale-space fingerprint function. */
const LEGACY_FINGERPRINT = `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint(claim TEXT) RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT AS $fn$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(
    pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '${FINGERPRINT_PUNCTUATION.replace(/'/g, "''")}',
    '${' '.repeat([...FINGERPRINT_PUNCTUATION].length)}'), '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|$)', ' ', 'g'), ' +', ' ', 'g'), ' '), 'UTF8')), 'hex')
$fn$`;

const fence = (rows: Array<{ claim: string; visibility: 'world' | 'private' }>) => renderFactsTable(rows.map(({ claim, visibility }, i) => ({
  rowNum: i + 1, claim, visibility, kind: 'fact', confidence: 1, notability: 'medium', active: true, context: '',
})));

const legacy = async (engine: BrainEngine) => { await engine.executeRaw(LEGACY_FINGERPRINT); };

async function upgrade(engine: BrainEngine): Promise<void> {
  const migration = MIGRATIONS.find(m => m.name === 'fact_fingerprint_v3')!;
  await engine.runMigration(migration.version, migration.sql);
}

/** A proxy that turns any accidental export raw SQL call on the Rust engine into a test failure. */
function withoutRawSql(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') return () => { throw new Error('Rust export must not use executeRaw'); };
      return Reflect.get(target, prop, receiver);
    },
  });
}

let addon: RustAddon;
let primary: Awaited<ReturnType<typeof isolatedPersistencePostgres>>['engine'];
let closePrimary: () => Promise<void>;
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-legacy-v353-export-'));
  dirs.push(dir);
  return dir;
}

d('legacy v353 fingerprint rows across PostgreSQL seed and Rust export', () => {
  beforeAll(async () => {
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 60_000);
  beforeEach(async () => {
    ({ engine: primary, close: closePrimary } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' }));
    const [{ datctype }] = await primary.executeRaw<{ datctype: string }>('SELECT datctype FROM pg_database WHERE datname=current_database()');
    expect(datctype).toBe('en_US.utf8');
  }, 120_000);
  afterEach(async () => {
    await closePrimary();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('PGLite keeps one effective fingerprint for the same U+0085 withdrawal', async () => {
    const pglite = new PGLiteEngine();
    await pglite.connect({ engine: 'pglite', database_path: tempDir() } as never);
    try {
      await pglite.initSchema();
      await pglite.insertFactWithdrawal('default', 'world', NEL, SUBJECT, T0);
      const [hash] = await pglite.computeFactFingerprints([NEL]);
      const rows = (await readExportWithdrawals(pglite, 'default')).filter(row => row.fact_hash === hash);
      expect(rows).toHaveLength(1);
      expect({ ...rows[0], withdrawn_at: new Date(rows[0]!.withdrawn_at).toISOString() }).toMatchObject({ subject: SUBJECT, visibility: 'world', withdrawn_at: T0 });
    } finally {
      await pglite.disconnect();
    }
  }, 60_000);

  test('the SQL export consumes v353 aliases directly without a second legacy-hash lookup', async () => {
    await legacy(primary);
    await primary.putPage(SUBJECT, { type: 'person', title: 'Legacy Example', compiled_truth: fence([{ claim: NEL, visibility: 'world' }]), timeline: '' });
    await primary.insertFactWithdrawal('default', 'world', NEL, SUBJECT, T0);
    await upgrade(primary);
    const page = (await primary.getPage(SUBJECT))!;
    const withdrawals = await readExportWithdrawals(primary, 'default');
    const real = primary.executeRaw.bind(primary);
    let legacyLookups = 0;
    primary.executeRaw = async (sql, params, options) => {
      if (sql.includes('FROM unnest($1::text[]) AS c')) legacyLookups++;
      return real(sql, params, options);
    };
    try {
      const exported = inlineExportMarkdown(await readExportPage(primary, { id: String(page.id), source_id: page.source_id, slug: SUBJECT }, withdrawals));
      expect(exported).toContain(`~~${NEL}~~`);
      expect(legacyLookups).toBe(0);
    } finally {
      primary.executeRaw = real;
    }
  }, 120_000);

  withAddon('v353 aliases visible U+0085 withdrawals before a seed, and typed Rust export keeps the truth and timeline withdrawn', async () => {
    await legacy(primary);
    await primary.putPage(SUBJECT, {
      type: 'person', title: 'Legacy Example',
      compiled_truth: fence([{ claim: NEL, visibility: 'world' }, { claim: PRIVATE, visibility: 'private' }, { claim: KEPT, visibility: 'world' }]),
      timeline: fence([{ claim: NEL, visibility: 'world' }, { claim: KEPT, visibility: 'world' }]),
    });
    await primary.putPage(OTHER, {
      type: 'person', title: 'Other Example',
      compiled_truth: fence([{ claim: NEL, visibility: 'world' }, { claim: PRIVATE, visibility: 'private' }, { claim: KEPT, visibility: 'world' }]), timeline: '',
    });
    await primary.insertFactWithdrawal('default', 'world', NEL, SUBJECT, T0);
    await primary.insertFactWithdrawal('default', 'private', PRIVATE, SUBJECT, T1);

    const [{ legacy: oldHash }] = await primary.executeRaw<{ legacy: string }>('SELECT gbrain_fact_fingerprint($1) AS legacy', [NEL]);
    await upgrade(primary);
    const [{ current: currentHash }] = await primary.executeRaw<{ current: string }>('SELECT gbrain_fact_fingerprint($1) AS current', [NEL]);
    expect(oldHash).not.toBe(currentHash);
    const aliases = (await readExportWithdrawals(primary, 'default')).filter(row => row.fact_hash === currentHash && row.subject === SUBJECT && row.visibility === 'world');
    expect(aliases.map(row => ({ ...row, withdrawn_at: new Date(row.withdrawn_at).toISOString() })))
      .toEqual([{ visibility: 'world', fact_hash: currentHash, withdrawn_at: T0, subject: SUBJECT, purged: false }]);

    const sourceWithdrawals = await readExportWithdrawals(primary, 'default');
    const primaryPages = await Promise.all([SUBJECT, OTHER].map(async slug => {
      const page = (await primary.getPage(slug))!;
      return inlineExportMarkdown(await readExportPage(primary, { id: String(page.id), source_id: page.source_id, slug }, sourceWithdrawals));
    }));
    const { storePath } = await seedInto(primary, addon, tempDir(), 'postgres');
    const rust = openRustEngine({ addon, databasePath: storePath });
    await rust.connect({ engine: 'pglite', database_path: storePath } as never);
    try {
      const typedRust = withoutRawSql(rust as unknown as BrainEngine);
      const withdrawals = await readExportWithdrawals(typedRust, 'default');
      const exported = await Promise.all([SUBJECT, OTHER].map(async slug => {
        const page = (await typedRust.getPage(slug))!;
        return inlineExportMarkdown(await readExportPage(typedRust, { id: String(page.id), source_id: page.source_id, slug }, withdrawals));
      }));
      expect(exported).toEqual(primaryPages);
      expect(exported[0]).toContain(`~~${NEL}~~`);
      expect(exported[0]).toContain(`~~${PRIVATE}~~`);
      expect(exported[0]).toContain(KEPT);
      expect(exported[0]).toContain(`~~${NEL}~~`); // the timeline uses the same earliest withdrawal.
      expect(exported[1]).not.toContain(`~~${NEL}~~`);
      expect(exported[1]).not.toContain(`~~${PRIVATE}~~`);
      expect(exported[1]).toContain(KEPT);
    } finally {
      await rust.disconnect();
    }
  }, 180_000);

  withAddon('an old U+0085 purge tombstone whose claim text is gone refuses the swap before the seeded store can become authoritative', async () => {
    await legacy(primary);
    await primary.insertFacts([{ fact: PURGED, entity_slug: SUBJECT, source_markdown_slug: SUBJECT, row_num: 1, kind: 'fact', visibility: 'world', source: 'fence' }] as never, { source_id: 'default' });
    const [target] = await primary.listFactsByEntity('default', SUBJECT, { activeOnly: false } as never);
    const old = (await primary.loadPurgeTarget(Number(target!.id), 'default'))!;
    await primary.insertFactPurge({ sourceId: 'default', visibility: old.visibility, subject: SUBJECT, factHash: old.fact_hash, requestId: null, actor: 'owner:local', reason: 'legacy test' });
    // A real purge deletes the claim; the retained tombstone has no text from which to derive a safe alias.
    await primary.executeRaw('DELETE FROM facts WHERE id=$1', [target!.id]);
    await upgrade(primary);

    const { storePath } = await seedInto(primary, addon, tempDir(), 'postgres');
    const store = await (await import('../../src/core/rust-engine/store.ts')).openRustStore(addon, storePath);
    try {
      const { sql, ...meta } = await probeOnPrimary(primary);
      const record = probeRecord(sql, await store.factFingerprints([...PROBE_CORPUS]), meta, new Date(0));
      expect(record.ctype).toBe('en_US.utf8');
      expect(record.differing_code_points_total).toBeGreaterThan(0);
      expect(record.facts_with_differing_code_points).toBe(0);
      expect(record.fact_purges_unverifiable).toBe(1);
      expect(record.state).toBe('fail');

      const reads = { read: async <T>(fn: (tx: BrainEngine) => Promise<T>) => fn(primary) };
      const rpc: Rpc = async <T>(method: string) => {
        expect(method).toBe('probe');
        return record as T;
      };
      const err = await checkFingerprints(reads as never, rpc).catch(error => error);
      expect(err).toBeInstanceOf(SwapVerifyError);
      expect((err as SwapVerifyError).reason).toBe('fingerprint_semantics_differ');
    } finally {
      await store.close();
    }
  }, 240_000);
});
