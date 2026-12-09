/** Rust refuses the legacy consumer-registry SQL boundary before a probe, renewal, or delete can run. */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { requireLegacyPart5Sql } from '../src/core/legacy-part5-surface.ts';
import { probeLiveFullConsumer } from '../src/core/persistence/consumer-heartbeat.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';

const ADDON_REQUIRED = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const RUN_RUST = rustArmRequested() || ADDON_REQUIRED;
const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (RUN_RUST && !HAVE_ADDON) {
  throw new Error(`Rust addon requested or required but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

type Refusal = { code?: unknown; reason?: unknown; detail?: unknown; envelope?: { code?: unknown; detail?: { reason?: unknown; detail?: unknown } } };

function expectRawSql(error: unknown, member: string): void {
  const shown = error as Refusal;
  expect({ code: shown.code ?? shown.envelope?.code, reason: shown.reason ?? shown.envelope?.detail?.reason,
    detail: shown.detail ?? shown.envelope?.detail?.detail })
    .toEqual({ code: 'engine_capability_missing', reason: 'raw_sql', detail: `member=${member} capability=raw_sql outcome=none written=nothing` });
}

function expectRefusal(run: () => unknown, member: string): void {
  try { run(); } catch (error) {
    expectRawSql(error, member);
    return;
  }
  throw new Error(`expected ${member} to refuse`);
}

test('consumer registry legacy paths retain their exact Rust refusals', async () => {
  if (!RUN_RUST) {
    // Exercise the real capability boundary even in the addon-free stress job.
    const engine = { capabilities: { has: () => false } };
    for (const member of ['probeLiveConsumerRows', 'renewConsumerRow', 'deleteConsumerRow']) {
      expectRefusal(() => requireLegacyPart5Sql(engine, member), member);
    }
    return;
  }
  const rust = await openRustBrain();
  try {
    try {
      await probeLiveFullConsumer(rust.engine, 'c3000000-0000-4000-8000-000000000001');
      throw new Error('expected probeLiveConsumerRows to refuse');
    } catch (error) {
      expectRawSql(error, 'probeLiveConsumerRows');
    }
    expectRefusal(() => requireLegacyPart5Sql(rust.engine, 'renewConsumerRow'), 'renewConsumerRow');
    expectRefusal(() => requireLegacyPart5Sql(rust.engine, 'deleteConsumerRow'), 'deleteConsumerRow');
  } finally {
    await rust.engine.disconnect();
    removeBrainDir(rust.dir);
  }
}, 60_000);
