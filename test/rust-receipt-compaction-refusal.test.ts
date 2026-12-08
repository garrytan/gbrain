/**
 * Receipt compaction on a Rust brain, end to end from a real `gbrain put`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a Rust engine, `compactWriteReceiptsDetailed` lists and compacts aged put receipts as the SQL engines
 *    do. While the put's embedding effect is still queued the receipt is kept exactly as it was (nothing compacted, no
 *    bytes freed). Once the effect worker settles that effect (with no embedding provider configured it completes as
 *    skipped), the same call compacts the receipt: its intent is dropped, it is marked compacted, and its reservation
 *    shrinks, so the freed bytes are positive.
 *  - Regression: compaction refused on a Rust brain (the listing first, then raw SQL in `compactReceipt`), so a Rust
 *    brain's receipts stayed at full size past the retention window.
 *  - Why existing coverage misses it: test/engine-parity/receipt-compaction-step.test.ts runs the per-receipt step on
 *    receipts seeded through typed members; no other case lists and compacts the receipt a real CLI put leaves behind,
 *    with its real embedding effect.
 *  - Seam: test-only (no production seam), in the put's child process. A preload replaces
 *    `PersistenceConsumer.prototype.drainEffects` (the consumer's effect worker) with a no-op that writes a marker, so
 *    the put process never runs its own embedding effect. Without it the case is timing-dependent: a one-shot
 *    `gbrain put` drains effects until its consumer stops, and when its post-publication tick beats its shutdown (often
 *    under a loaded parallel pool) it completes the embedding effect as skipped before exiting, so no unfinished effect
 *    is left to test. Everything else is real: the `gbrain put` CLI (admission, preparation, publication, receipt, the
 *    queued embedding effect) on a Rust brain, the real addon, and the real effect worker (`runPersistenceEffects`)
 *    that settles the effect in the second case. The marker proves the put's consumer reached the replaced worker, and
 *    the preload throws if the worker is renamed, so the seam cannot silently stop applying.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { compactWriteReceiptsDetailed } from '../src/core/persistence/journal.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { loadRustArmAddon, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const CONSUMER = join(import.meta.dir, '..', 'src', 'core', 'persistence', 'consumer.ts');

/** The put's preload: its consumer runs no effect worker, so the put's embedding effect is still queued when it exits. */
const noEffectWorker = (marker: string) => `import { appendFileSync } from 'node:fs';
import { PersistenceConsumer } from ${JSON.stringify(CONSUMER)};
const proto = PersistenceConsumer.prototype as unknown as { drainEffects?: unknown };
if (typeof proto.drainEffects !== 'function') throw new Error('PersistenceConsumer has no drainEffects; update the seam in test/rust-receipt-compaction-refusal.test.ts');
proto.drainEffects = async () => { appendFileSync(${JSON.stringify(marker)}, 'effect worker not run\\n'); };
`;

describe.skipIf(!rustArmRequested())('Rust engine: receipt compaction', () => {
  let root: string;
  let engine: RustEngine;
  let receiptId: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-rust-compaction-'));
    const home = join(root, 'home');
    const db = join(root, 'db');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: db }));
    const preload = join(root, 'no-effect-worker.ts');
    const marker = join(root, 'effect-worker-skipped');
    writeFileSync(preload, noEffectWorker(marker));
    const put = spawnSync(process.execPath, ['--no-env-file', '--preload', preload, CLI, 'put', 'notes/aged', '--content', '---\ntype: note\ntitle: Aged\n---\n# Aged\n\nA page whose put receipt ages.\n', '--json'], {
      cwd: root, encoding: 'utf8', timeout: 120_000,
      env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() },
    });
    if (put.status !== 0) throw new Error(`gbrain put exited ${put.status}: ${put.stdout.trim() || put.stderr.trim().slice(-2000)}`);
    // The put's consumer reached its effect worker and ran the no-op in its place.
    expect(existsSync(marker) ? readFileSync(marker, 'utf8') : '').toContain('effect worker not run');
    engine = openRustEngine({ addon: await loadRustArmAddon(), databasePath: db });
    await engine.connect({ engine: 'pglite', database_path: db } as never);
    // The put's receipt, found by the request id the put printed. Every case passes a retention of 0 days, which makes
    // every completed receipt older than the window.
    const requestId = (JSON.parse(put.stdout) as { request_id?: string }).request_id;
    expect(typeof requestId).toBe('string');
    const rows = await (engine as unknown as BrainEngine).readWriteRequestsByRequestId(requestId!);
    expect(rows.length).toBe(1);
    receiptId = rows[0]!.id;
  }, 180_000);
  afterAll(async () => {
    await engine?.disconnect();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const receipt = () => (engine as unknown as BrainEngine).readWriteRequestById(receiptId);

  test('an aged put receipt whose embedding effect is still queued is kept as it was', async () => {
    const before = await receipt();
    expect(before).toMatchObject({ operation: 'put_page', state: 'committed', compacted: false });
    expect(before!.intent).not.toBeNull();
    expect((await (engine as unknown as BrainEngine).readRequestEffects(receiptId)).map(e => [e.kind, e.state])).toEqual([['embedding', 'queued']]);

    const result = await compactWriteReceiptsDetailed(engine as unknown as BrainEngine, 0);
    expect(result).toMatchObject({ compacted: 0, freed_bytes: 0 });
    expect(await receipt()).toEqual(before!);
  });

  test('once its effects settle, the aged put receipt is compacted', async () => {
    // No embedding provider is configured, so the worker completes the embedding effect as skipped.
    expect(await runPersistenceEffects(engine as unknown as BrainEngine, { engine: 'rust', database_path: 'unused' } as never, { hostId: crypto.randomUUID() })).toBe(1);
    expect((await (engine as unknown as BrainEngine).readRequestEffects(receiptId)).map(e => [e.kind, e.state])).toEqual([['embedding', 'committed']]);

    const result = await compactWriteReceiptsDetailed(engine as unknown as BrainEngine, 0);
    expect(result.compacted).toBe(1);
    expect(result.freed_bytes).toBeGreaterThan(0);
    const after = await receipt();
    expect(after).toMatchObject({ operation: 'put_page', state: 'committed', compacted: true });
    expect(after!.intent).toBeNull();
  });
});
