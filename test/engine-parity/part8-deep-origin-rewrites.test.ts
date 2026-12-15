/**
 * Engine parity: the members that rewrite a stored page or version keep working when its write origin nests 128 deep.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: putPage and createVersion store a write origin nested 128 containers deep (part 8 R1). A later write
 *    that changes another column of that row (pruneInlineVersionsById marking the kept snapshot, replaceVersionChangeReasons
 *    during version repair) updates the row in
 *    place, as the SQL `UPDATE` does, and leaves the origin as it was.
 *  - Regression: the Rust store wrote those rows back through the generic record writer, whose depth guard refuses a
 *    record nested more than 127 levels deep, so each rewrite failed with `invalid_argument` ("a value nested more than
 *    127 levels deep ... cannot be stored") and aborted the prune or the repair. The rewrites now use the
 *    page and version writer that gives the origin its own depth budget.
 *  - Why existing coverage misses it: part8-review-r1-r3-red.test.ts stores and reads the deep origin but never
 *    rewrites the row; the prune, purge and repair cases use shallow origins.
 *  - Seam: none. Typed members only. Version ids come from a sequence, so the observables name versions by body text.
 *  - Attribution repair rewrites the same rows; its case is in part7b-7375-r.test.ts. The fact purge's version
 *    rewrites (no served Rust member yet), the twin-version move, the segmented hash stamp, the managed unbound clear
 *    and restore's rebase are covered by the Rust store's tests (deep_origin_rewrites.rs, restore/tests.rs).
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const SLUG = 'notes/deep-origin';

/** An origin whose JSON nests `depth` containers deep: `origin` holds `depth - 1` arrays around a 0. */
function originText(depth: number): string {
  let inner: unknown = 0;
  for (let i = 1; i < depth; i++) inner = [inner];
  return JSON.stringify({ origin: inner });
}

/** A call's value, or the refusal it raised. */
const valueOf = async <T>(run: () => Promise<T>): Promise<T | { code: unknown; message: unknown }> => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? (out.value as T) : { code: out.code, message: out.message };
};

/** Two snapshots of one page, each with a change reason, all written under a 128-deep origin; the page id and version ids. */
async function seedDeep(engine: BrainEngine): Promise<{ pageId: number; v1: number; v2: number }> {
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['operator_curated', originText(128)]);
    const ids: number[] = [];
    let pageId = 0;
    for (const [body, reason] of [['v1 secret', 'kept version'], ['v2 secret', 'pruned secret']] as const) {
      await tx.putPage(SLUG, { type: 'note', title: 'Deep origin', compiled_truth: body, timeline: '' });
      pageId = Number((await tx.getPage(SLUG, { sourceId: 'default' }))!.id);
      const mark = (await tx.readLatestVersionId(pageId)) ?? 0;
      ids.push(Number((await tx.createVersion(SLUG, { sourceId: 'default' })).id));
      expect(await tx.stampVersionChangeReason({ pageId, afterVersionId: mark, reason })).toBe(1);
    }
    return { pageId, v1: ids[0]!, v2: ids[1]! };
  });
}

/** The page's snapshots as `body: reason`, oldest first. */
async function history(engine: BrainEngine): Promise<string[]> {
  return (await engine.getVersions(SLUG, { sourceId: 'default' }))
    .map(v => ({ id: Number(v.id), text: `${v.compiled_truth}: ${v.replaced_because ?? null}` }))
    .sort((a, b) => a.id - b.id).map(v => v.text);
}

const SEEDED = ['v1 secret: kept version', 'v2 secret: pruned secret'];

describe('engine parity: rewriting a row that holds a 128-deep write origin', () => {
  parityTest('prune: pruneInlineVersionsById deletes the named snapshot and marks the kept one', { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'getPage', 'readLatestVersionId', 'createVersion', 'stampVersionChangeReason', 'getVersions', 'pruneInlineVersionsById'] },
    async (engine: BrainEngine) => {
      const { pageId, v2 } = await seedDeep(engine);
      const seeded = await history(engine);
      const pruned = await valueOf(() => engine.pruneInlineVersionsById({ pageId, sourceId: 'default', slug: SLUG }, [v2]));
      const out = { seeded, pruned, after: await history(engine) };
      expect(out).toEqual({ seeded: SEEDED, pruned: 1, after: ['v1 secret: kept version'] });
      return out;
    });

  parityTest('version repair: replaceVersionChangeReasons replaces the named reason in place', { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'getPage', 'readLatestVersionId', 'createVersion', 'stampVersionChangeReason', 'getVersions', 'replaceVersionChangeReasons'] },
    async (engine: BrainEngine) => {
      const { v1 } = await seedDeep(engine);
      const replaced = await valueOf(async () => (await engine.replaceVersionChangeReasons('default', [{ id: v1, reason: 'kept version' }], '[repaired]')).map(id => (id === v1 ? 'v1' : `other:${id}`)));
      const out = { replaced, after: await history(engine) };
      expect(out).toEqual({ replaced: ['v1'], after: ['v1 secret: [repaired]', 'v2 secret: pruned secret'] });
      return out;
    });
});
