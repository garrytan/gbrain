/**
 * BrainEngine parity — `readSourceCheckoutRoot`, which answers the checkout bound for the asked host.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; Rust with GBRAIN_TEST_RUST_ARM=1)
 *    `readSourceCheckoutRoot` answers the checkout bound for the asked host, and the source's own path for a host with no binding or no host.
 *  - Regression: an engine that ignores the host answers the source path for a host that has a binding.
 *  - Why existing coverage misses it: this member was not covered by any parity case (coverage.tsv listed it with 0).
 *  - Seam: none. Real engines, typed methods only (no executeRaw: D18); the worktree bindings are written by the harness `bindSource` fixture (topologyStore on the SQL engines, the store's topology writer on Rust, where topologyStore is held). Generated ids (incarnations) are compared by shape, never by value.
 */
import { describe, expect } from 'bun:test';
import { bindSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKTREE = 'b0000000-0000-4000-8000-0000000000b1';
const HOST = 'c0000000-0000-4000-8000-0000000000c1';
const OTHER_HOST = 'c0000000-0000-4000-8000-0000000000c2';

describe('engine parity: source checkout root', () => {
  parityTest(
    'readSourceCheckoutRoot answers the checkout bound for the asked host, else the source path',
    { methods: ['readSourceCheckoutRoot', 'readLedgerSource'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work', {}, '/srv/acme-example/source-path');
      const before = await engine.readSourceCheckoutRoot('work', HOST);
      expect(before?.incarnation).toMatch(UUID);
      expect(before?.root).toBe('/srv/acme-example/source-path');
      await bindSource(engine, backend, 'work', WORKTREE, HOST, '/srv/acme-example/host-checkout');
      const view = (row: Awaited<ReturnType<typeof engine.readSourceCheckoutRoot>>) => row && { incarnationIsUuid: UUID.test(row.incarnation ?? ''), root: row.root };
      const answers = {
        unknown: await engine.readSourceCheckoutRoot('no-such-source', HOST),
        boundHost: view(await engine.readSourceCheckoutRoot('work', HOST)),
        otherHost: view(await engine.readSourceCheckoutRoot('work', OTHER_HOST)),
        noHost: view(await engine.readSourceCheckoutRoot('work', null)),
      };
      expect(answers).toEqual({
        unknown: null,
        boundHost: { incarnationIsUuid: true, root: '/srv/acme-example/host-checkout' },
        otherHost: { incarnationIsUuid: true, root: '/srv/acme-example/source-path' },
        noHost: { incarnationIsUuid: true, root: '/srv/acme-example/source-path' },
      });
      return { before: view(before), answers };
    },
  );
});
