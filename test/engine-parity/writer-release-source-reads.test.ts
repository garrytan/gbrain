/**
 * BrainEngine parity — the source and binding reads of the writer-release store: `configuredSources`,
 * `sourceLocalPaths`, `boundSourceIds`, `sourceBindingCount` and `writerProtocolCount`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; Rust with GBRAIN_TEST_RUST_ARM=1) the
 *    store lists the configured sources with their local paths, lists the local paths, names the sources that have a
 *    worktree binding (none until one is written), and counts source bindings and writer protocols as numbers.
 *  - Regression: an engine that drops a source, its path, or a binding from these reads, or counts bindings wrongly,
 *    differs from the other engines on the same brain.
 *  - Why existing coverage misses it: these reads were checked only by a PGLite smoke check in
 *    test/engine-surface-coverage.test.ts, which asserted the shapes and one path, never a bound source or a count of 1.
 *  - Seam: none. Real engines, typed members only (no executeRaw: D18); the binding is written through
 *    `topologyStore`, a typed member of every arm. Generated incarnations are compared by shape, never by value.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKTREE = 'b0000000-0000-4000-8000-0000000000b1';
const HOST = 'c0000000-0000-4000-8000-0000000000c1';
const PATH = '/srv/acme-example/source-path';

/** Everything the five reads answer, with ids sorted and incarnations reduced to their shape. */
async function reads(engine: BrainEngine) {
  return engine.transaction(async (tx) => {
    const store = await tx.writerReleaseStore();
    const configured = await store.configuredSources(false);
    return {
      configured: configured.map((r) => ({ id: r.id, incarnationIsUuid: UUID.test(r.incarnation), local_path: r.local_path, kind: r.kind })).sort((a, b) => a.id.localeCompare(b.id)),
      paths: [...(await store.sourceLocalPaths())].sort(),
      bound: [...(await store.boundSourceIds())].sort(),
      bindings: await store.sourceBindingCount(),
      protocols: await store.writerProtocolCount(),
    };
  });
}

describe('engine parity: writer-release source reads', () => {
  parityTest(
    'the writer-release store lists configured sources and paths, names bound sources, and counts bindings',
    { methods: ['transaction', 'writerReleaseStore', 'topologyStore', 'readLedgerSource'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work', {}, PATH);
      const before = await reads(engine);
      expect(before.configured.map((r) => r.id)).toEqual(['default', 'work']);
      expect(before.configured.find((r) => r.id === 'work')).toMatchObject({ incarnationIsUuid: true, local_path: PATH });
      expect(before.paths).toContain(PATH);
      expect({ bound: before.bound, bindings: before.bindings, protocols: before.protocols }).toEqual({ bound: [], bindings: 0, protocols: 0 });

      const incarnation = (await engine.readLedgerSource('work'))!.incarnation;
      await engine.transaction(async (tx) => {
        const topology = await tx.topologyStore();
        await topology.insertWorktree(WORKTREE, HOST);
        await topology.insertHostBinding(WORKTREE, HOST, '/srv/acme-example/host-checkout', '/srv/acme-example/host-checkout/.coordination');
        await topology.upsertSourceBinding('work', incarnation, WORKTREE, '');
      });
      const after = await reads(engine);
      expect({ bound: after.bound, bindings: after.bindings, protocols: after.protocols }).toEqual({ bound: ['work'], bindings: 1, protocols: 0 });
      expect(after.configured).toEqual(before.configured);
      expect(after.paths).toEqual(before.paths);
      return { before, after };
    },
  );
});
