/**
 * Regression for the native Own-33 stale-fact embedding predicate.
 *
 * A shadow-seeded en_US store must use its configured current-and-legacy
 * fingerprint forms when excluding withdrawn facts from the backfill scan.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustEngine, RustEngine } from '../../src/core/rust-engine.ts';

const target = detectAddonTarget();
// The addon loader's production override is GBRAIN_RUST_ENGINE_ADDON. The
// GBRAIN_TEST_* name is the parity harness's explicit test-artifact override.
const addonPath = process.env.GBRAIN_RUST_ENGINE_ADDON
  ?? process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${target ?? 'unsupported'}.node`);
const haveAddon = target !== null && existsSync(addonPath);
if (!haveAddon && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_RUST_ARM === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) {
  throw new Error(`GBRAIN_TEST_RUST_ARM=1 (or GBRAIN_TEST_REQUIRE_RUST_ADDON=1) needs the Rust addon, and ${addonPath} does not exist; run bun run rust:build`);
}
const testWithAddon = test.skipIf(!haveAddon);
const dirs: string[] = [];
const engines: RustEngine[] = [];
let addon: RustAddon | undefined;

async function open(): Promise<RustEngine> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-seeded-embedding-withdrawal-'));
  dirs.push(dir);
  const engine = openRustEngine({ addon, databasePath: dir });
  engines.push(engine);
  await engine.connect({ engine: 'pglite', database_path: dir } as never);
  return engine;
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.disconnect().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

testWithAddon('a seeded en_US withdrawal excludes an already-active fact while retaining an eligible control', async () => {
  const engine = await open();
  const seed = 'part7-seeded-embedding-withdrawal';
  const store = engine.openStore(seed);
  // Match the shadow-seed consumer contract: bind the source fold before import.
  await store.configureSeedFingerprintContext(seed, 'en-us-v1');
  await engine.setConfig('embedding_model', 'm1');
  await engine.setConfig('embedding_dimensions', '2');

  // The fact exists before the withdrawal import, so a passing result cannot be
  // explained by insertFact's withdrawal write guard expiring it on insertion.
  const withdrawn = await engine.insertFact({
    fact: 'Alpha\u0085Beta.', entity_slug: 'people/seeded-withdrawal', visibility: 'private', source: 'chat',
  }, { source_id: 'default' });
  const control = await engine.insertFact({
    fact: 'Unwithdrawn control fact', entity_slug: 'people/seeded-withdrawal', visibility: 'private', source: 'chat',
  }, { source_id: 'default' });

  await store.importRelation(seed, 'fact_withdrawals', [{
    source_id: 'default', visibility: 'private', subject: '*',
    // `Alpha\u0085Beta.` under the en_US current fingerprint. This is a Unicode
    // collision witness: the native fold must not substitute its own fingerprint.
    fact_hash: 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec',
    withdrawn_at: '2026-03-04 05:06:07+00',
  }]);

  const rows = await engine.listFactsByEntity('default', 'people/seeded-withdrawal', { activeOnly: false });
  expect(rows.find((row) => row.id === withdrawn.id)?.expired_at).toBeNull();
  expect(rows.find((row) => row.id === control.id)?.expired_at).toBeNull();

  const query = {
    sourceId: 'default', model: 'm1', dims: 2,
    afterId: '0', lastId: control.id.toString(), limit: 10,
  };
  expect(await engine.readStaleFactEmbeddingCensus(query)).toEqual({ count: 1, lastId: control.id.toString() });
  expect(await engine.listStaleFactEmbeddingBatch(query)).toEqual([
    expect.objectContaining({ id: control.id.toString(), fact: 'Unwithdrawn control fact' }),
  ]);
});
