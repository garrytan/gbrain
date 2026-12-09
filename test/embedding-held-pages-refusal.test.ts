/** The held-embedding legacy SQL path must refuse on Rust rather than invent an empty count. */
import { expect, test } from 'bun:test';
import { countEmbeddingHeld, type CoverageRelevance } from '../src/core/search/retrieval-coverage.ts';
import { openRustBrain, removeBrainDir } from './engine-parity/rust-arm.ts';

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

test('embedding-held legacy path retains its exact Rust refusal', async () => {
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
