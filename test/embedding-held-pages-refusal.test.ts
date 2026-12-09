/** The held-embedding legacy SQL path must refuse on Rust rather than invent an empty count. */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { countEmbeddingHeld, type CoverageRelevance } from '../src/core/search/retrieval-coverage.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (rustArmRequested() && !HAVE_ADDON) {
  throw new Error(`GBRAIN_TEST_RUST_ARM=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withRustArm = test.skipIf(!rustArmRequested() || !HAVE_ADDON);

type Refusal = { code?: unknown; reason?: unknown; detail?: unknown; envelope?: { code?: unknown; detail?: { reason?: unknown; detail?: unknown } } };

const relevance: CoverageRelevance = {
  all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false,
};

function expectRawSql(error: unknown): void {
  const shown = error as Refusal;
  expect({ code: shown.code ?? shown.envelope?.code, reason: shown.reason ?? shown.envelope?.detail?.reason,
    detail: shown.detail ?? shown.envelope?.detail?.detail })
    .toEqual({
      code: 'engine_capability_missing',
      reason: 'raw_sql',
      detail: 'member=countEmbeddingHeldPages capability=raw_sql outcome=none written=nothing',
    });
}

withRustArm('embedding-held legacy path retains its exact Rust refusal', async () => {
  const rust = await openRustBrain();
  try {
    try {
      await countEmbeddingHeld(rust.engine, {}, relevance);
      throw new Error('expected countEmbeddingHeldPages to refuse');
    } catch (error) {
      expectRawSql(error);
    }
  } finally {
    await rust.engine.disconnect();
    removeBrainDir(rust.dir);
  }
}, 60_000);
