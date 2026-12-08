/**
 * Contract: managed-storage link writes refuse on Rust until managed mode lands.
 * Regression: add_link/remove_link must throw the typed admission refusal, not
 * return an empty success, mutate the existing edge, or stop at another gate.
 * Real addon, populated endpoints/edge, finalized public handlers; only the
 * fixture enables managed mode directly. No journal or capability lift.
 */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const haveAddon = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!haveAddon && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`Rust managed-link refusal test requires the addon at ${rustArmAddonPath()}`);
}
const withAddon = test.skipIf(!haveAddon);
const from = 'notes/managed-from';
const existing = 'notes/existing-target';
const absent = 'notes/new-target';

for (const operation of ['add_link', 'remove_link'] as const) {
  withAddon(`managed Rust ${operation} refuses at assertPageRequestIdentity without changing links`, async () => {
    const { engine, dir } = await openRustBrain();
    try {
      for (const slug of [from, existing, absent]) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'fixture body', timeline: '' });
      }
      const ctx: OperationContext = {
        engine, config: { engine: 'pglite' }, dryRun: false, remote: false,
        transport: 'stdio', sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
      };
      const baseParams = { from, to: existing, link_type: 'works_at' };
      await operationsByName.add_link!.handler(ctx, baseParams);
      const before = await engine.getLinks(from, { sourceId: 'default' });
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ from_slug: from, to_slug: existing, link_type: 'works_at', link_source: 'manual' });
      const pagesBefore = await Promise.all([from, existing, absent].map(slug => engine.getPage(slug, { sourceId: 'default' })));
      // Native fixture setup only: production managed admission stays unchanged.
      await engine.openStore('managed-link-refusal-fixture').brain.setBrainEnabled(true);
      const params = { ...baseParams, to: operation === 'add_link' ? absent : existing, wait_ms: 0 };
      const outcome = await operationsByName[operation]!.handler(ctx, params).then(
        value => ({ kind: 'returned' as const, value }),
        (error: unknown) => ({ kind: 'threw' as const, error }),
      );
      expect(outcome.kind).toBe('threw');
      if (outcome.kind !== 'threw') throw new Error(`Managed ${operation} returned ${JSON.stringify(outcome.value)} instead of refusing`);
      expect(outcome.error).toBeInstanceOf(OperationError);
      if (!(outcome.error instanceof OperationError)) throw outcome.error;
      expect(outcome.error).toMatchObject({
        code: 'engine_capability_missing', reason: 'raw_sql',
        detail: 'member=executeRaw capability=raw_sql outcome=none written=nothing',
      });
      expect(outcome.error.stack).toMatch(/at assertPageRequestIdentity \([^\n]*persistence\/journal\.ts:\d+:\d+\)/);
      expect(outcome.error.stack).toContain('preparePageAdmission');
      expect(await engine.getLinks(from, { sourceId: 'default' })).toEqual(before);
      expect(await Promise.all([from, existing, absent].map(slug => engine.getPage(slug, { sourceId: 'default' })))).toEqual(pagesBefore);
    } finally {
      await engine.disconnect();
      removeBrainDir(dir);
    }
  }, 30_000);
}
