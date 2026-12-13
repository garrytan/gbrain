// Red test: the reverse fingerprint check on failback must compare the old primary's fingerprint pairs with the live
// Rust store's pairs. Today the check reads only the primary (probeOnPrimary), so a Rust store that fingerprints one
// probe text differently goes unnoticed. See recovery-drills/fingerprint-failback.md.
//
// Run: bun run rust:build && bun test recovery-drills/fingerprint-failback.test.ts
// Tests 1-3 pass at master 5a8279cca5 (the parts the fix uses exist and agree). Test 4 is red: the seam is missing.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import type { FactFingerprints } from '../src/core/rust-engine/store.ts';
import { PROBE_CORPUS, probeOnPrimary, probeRecord, sqlFingerprints, type FingerprintPair } from '../src/shadow/fingerprints.ts';

// The test preload scrubs GBRAIN_* from the environment, so the addon comes from the build output.
const ADDON = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${detectAddonTarget() ?? 'unsupported'}.node`);
const AT = new Date('2026-12-13T00:00:00Z');

let dir = '';
let primary: PGLiteEngine;
let rust: RustEngine;
let sqlPairs: FingerprintPair[];

/** Option A: a fingerprint read through the live engine's store handle, the same call the shadow follower makes. */
const rustFingerprints = (texts: string[]): Promise<FactFingerprints[]> =>
  rust.storeFor('factFingerprints').then(store => store.factFingerprints(texts));

/** The Rust pairs with the first probe text's fingerprint changed, as a store with other fold semantics would answer. */
const skewed = async (texts: string[]): Promise<FactFingerprints[]> =>
  (await rustFingerprints(texts)).map((p, i) => (i === 0 ? { ...p, fingerprint: 'f'.repeat(64) } : p));

beforeAll(async () => {
  if (!existsSync(ADDON)) throw new Error(`${ADDON} does not exist; run bun run rust:build`);
  dir = mkdtempSync('/var/tmp/gbrain-fp-failback-');
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } });
  const path = join(dir, 'brain.rust');
  rust = openRustEngine({ addon, databasePath: path });
  await rust.connect({ engine: 'rust', database_path: path } as never);
  sqlPairs = await sqlFingerprints(primary, PROBE_CORPUS);
}, 120_000);

afterAll(async () => {
  await rust?.disconnect();
  await primary?.disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('reverse fingerprint check on failback', () => {
  test('1. the live Rust store and the PGLite primary agree on every probe pair', async () => {
    const pairs = await rustFingerprints([...PROBE_CORPUS]);
    expect(pairs.length).toBe(PROBE_CORPUS.length);
    expect(pairs.map(p => [p.fingerprint, p.fingerprint_v1])).toEqual(sqlPairs);
    const { sql, ...meta } = await probeOnPrimary(primary);
    expect(probeRecord(sql, pairs, meta, AT).state).toBe('pass');
  });

  test('2. probeRecord fails when one Rust pair differs from the primary', async () => {
    const { sql, ...meta } = await probeOnPrimary(primary);
    const record = probeRecord(sql, await skewed([...PROBE_CORPUS]), meta, AT);
    expect(record.mismatches).toBe(1);
    expect(record.state).toBe('fail');
  });

  test('3. the typed member computeFactFingerprints returns one fingerprint per text, not the pair', async () => {
    const one = await rust.computeFactFingerprints([...PROBE_CORPUS]);
    expect(one).toEqual(sqlPairs.map(([a]) => a));
    // It carries no fingerprint_v1, so a reverse check through it alone cannot see a v1 difference (option B's limit).
    expect(one.every(v => typeof v === 'string')).toBe(true);
  });

  test('4. RED: the failback seam compares the live Rust pairs and refuses fingerprint_semantics_differ', async () => {
    // The module the fix adds. Missing at master, so this import rejects and the test is red.
    const seam = './../src/core/engine-swap/reverse-fingerprints.ts';
    const { reverseFingerprintProbe } = (await import(seam)) as {
      reverseFingerprintProbe(deps: { primary: unknown; rustFingerprints: typeof rustFingerprints; now?: () => Date }): Promise<unknown>;
    };
    expect(await reverseFingerprintProbe({ primary, rustFingerprints, now: () => AT })).toBe('pass');
    const error = await reverseFingerprintProbe({ primary, rustFingerprints: skewed, now: () => AT }).then(() => null, (e: unknown) => e);
    expect((error as { reason?: string } | null)?.reason).toBe('fingerprint_semantics_differ');
  });
});
