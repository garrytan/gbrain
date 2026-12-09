/** Product paths for the Part 5 secret-store legacy SQL surface. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { allowedMatcher, entryRow, insertBackupRows, listEntries, occurrencesOf, purgeSecretsForSlugs, recordOccurrence, seal, sealWithId } from '../src/core/secret-store/store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';

const sql: BrainEngine[] = [];
const home = mkdtempSync(join(tmpdir(), 'gbrain-part5-secret-refusal-'));
let closePostgres: (() => Promise<void>) | undefined;
let rust: RustBrainDir | undefined;
const runRust = rustArmRequested();

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  sql.push(lite);
  if (testBackends().includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    sql.push(pg.engine);
    closePostgres = pg.close;
  }
  if (runRust) rust = await openRustBrain();
}, 120_000);

afterAll(async () => {
  for (const engine of sql) await engine.disconnect();
  await closePostgres?.();
  if (rust) {
    await rust.engine.disconnect();
    removeBrainDir(rust.dir);
  }
  rmSync(home, { recursive: true, force: true });
});

const refusal = async (run: () => Promise<unknown>, member: string) => {
  await expect(run()).rejects.toMatchObject({
    code: 'engine_capability_missing',
    reason: 'raw_sql',
    detail: `member=${member} capability=raw_sql outcome=none written=nothing`,
  });
};

describe('Part 5 secret legacy SQL refusal boundary', () => {
  test('each direct secret-store product helper preserves SQL behavior and the actual Rust engine names its first historical boundary', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const engine of sql) {
      const suffix = engine.kind;
      const sealed = await seal(engine, { sourceId: 'default', rule: 'fixture', value: `sealed-${suffix}` });
      expect(sealed.created).toBe(true);
      expect((await sealWithId(engine, { id: 'ss_abcdefabcdef', sourceId: 'default', rule: 'fixture', value: `spooled-${suffix}` })).kind).toBe('inserted');
      await recordOccurrence(engine, { entryId: sealed.id, sourceId: 'default', field: 'fixture', origin: 'repair', commit: `commit-${suffix}` });
      expect((await entryRow(engine, sealed.id)).id).toBe(sealed.id);
      expect(await occurrencesOf(engine, sealed.id)).toHaveLength(1);
      expect((await listEntries(engine, { sourceId: 'default' })).map(row => row.id)).toContain(sealed.id);
      await engine.executeRaw("UPDATE secret_store SET status='allowed' WHERE id=$1", [sealed.id]);
      expect((await allowedMatcher(engine, 'default'))(`sealed-${suffix}`)).toBe(true);
      expect(await insertBackupRows(engine, [], [])).toEqual({ entries: 0, occurrences: 0, skipped_no_page: 0 });
      expect(await purgeSecretsForSlugs(engine, 'default', [`missing-${suffix}`])).toEqual({ occurrences: 0, entries: 0 });
      const preview = await previewRestore(engine, sealed.id);
      expect(preview.pages).toEqual([]);
      expect((await applyRestore(engine, sealed.id, preview.hash, 'fixture')).status).toBe('allowed');
    }

    if (!runRust) return;
    const engine = rust!.engine;
    await refusal(() => seal(engine, { sourceId: 'default', rule: 'fixture', value: 'sealed-rust' }), 'findSecretEntryByMac');
    await refusal(() => sealWithId(engine, { id: 'ss_abcdefabcdef', sourceId: 'default', rule: 'fixture', value: 'spooled-rust' }), 'secretEntryExists');
    await refusal(() => recordOccurrence(engine, { entryId: 'ss_abcdefabcdef', sourceId: 'default', field: 'fixture', origin: 'repair' }), 'insertSecretOccurrence');
    await refusal(() => entryRow(engine, 'ss_abcdefabcdef'), 'readSecretEntry');
    await refusal(() => occurrencesOf(engine, 'ss_abcdefabcdef'), 'listSecretOccurrences');
    await refusal(() => listEntries(engine, {}), 'listSecretEntrySummaries');
    await refusal(() => allowedMatcher(engine, 'default'), 'listAllowedSecretMacs');
    await refusal(() => insertBackupRows(engine, [], []), 'insertBackupSecretEntry');
    await refusal(() => purgeSecretsForSlugs(engine, 'default', ['missing-rust']), 'deleteUnreferencedSecretEntry');
    await refusal(() => previewRestore(engine, 'ss_abcdefabcdef'), 'readRestorePageHit');
    await refusal(() => applyRestore(engine, 'ss_abcdefabcdef', 'fixture', 'fixture'), 'markSecretEntryAllowed');
    expect(await engine.openStore('part5RefusalProbe').brain.findSecretEntryByMac('default', '0'.repeat(64))).toBeNull();
  }));
});
