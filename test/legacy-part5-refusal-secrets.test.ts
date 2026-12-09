/** Product refusal boundary for the Part 5 secret-store legacy SQL surface.
 * SQL engines retain the helpers' existing behavior; the actual Rust engine rejects every named boundary before work.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requireLegacyPart5Sql, type Part5LegacySurface } from '../src/core/legacy-part5-surface.ts';
import { seal } from '../src/core/secret-store/store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir, type RustBrainDir } from './engine-parity/rust-arm.ts';

const NAMES: readonly Part5LegacySurface[] = [
  'findSecretEntryByMac', 'insertSecretEntry', 'secretEntryExists', 'insertSecretOccurrence', 'readSecretEntry',
  'listSecretOccurrences', 'listSecretEntrySummaries', 'listAllowedSecretMacs', 'insertBackupSecretEntry',
  'readBackupEntryHold', 'insertBackupSecretOccurrence', 'listSecretHoldingPages', 'deleteUnreferencedSecretEntry',
  'readRestorePageHit', 'markSecretEntryAllowed', 'readPageRedactionRow', 'listTimelineDedupRows', 'readRawDataValue',
  'listChunkTextsForRedaction', 'deleteChunksByIds', 'setRedactedPageFields', 'setRedactedRowText',
  'listVersionBodiesForRedaction', 'setRetainedVersionBody', 'countPageVersionRows',
];

const sql: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
let rust: RustBrainDir;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  sql.push(lite);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    sql.push(pg.engine);
    closePostgres = pg.close;
  }
  rust = await openRustBrain();
}, 120_000);

afterAll(async () => {
  for (const engine of sql) await engine.disconnect();
  await closePostgres?.();
  await rust.engine.disconnect();
  removeBrainDir(rust.dir);
});

describe('Part 5 secret legacy SQL refusal boundary', () => {
  test('every named legacy helper remains available to PGLite and Postgres, while the real Rust engine rejects that exact member before work', async () => {
    expect(NAMES).toHaveLength(25);
    for (const name of NAMES) {
      for (const engine of sql) requireLegacyPart5Sql(engine, name);
      await expect(Promise.resolve().then(() => requireLegacyPart5Sql(rust.engine, name))).rejects.toMatchObject({
        code: 'engine_capability_missing', reason: 'raw_sql', detail: `member=${name} capability=raw_sql outcome=none written=nothing`,
      });
    }
  });

  test('a real store write follows the SQL path and the Rust engine stops at its nearest named helper without inserting a row', async () => {
    for (const engine of sql) {
      const sealed = await seal(engine, { sourceId: 'default', rule: 'fixture', value: 'fixture-secret-value' });
      expect(sealed.created).toBe(true);
      expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM secret_store'))[0]!.n).toBe(1);
    }
    await expect(seal(rust.engine, { sourceId: 'default', rule: 'fixture', value: 'fixture-secret-value' })).rejects.toMatchObject({
      code: 'engine_capability_missing', reason: 'raw_sql',
      detail: 'member=findSecretEntryByMac capability=raw_sql outcome=none written=nothing',
    });
    expect(await rust.engine.openStore('part5RefusalProbe').brain.findSecretEntryByMac('default', '0'.repeat(64))).toBeNull();
  });
});
