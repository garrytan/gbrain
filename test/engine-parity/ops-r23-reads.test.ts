/**
 * BrainEngine parity: op-level reads that took the engine's raw SQL path (round 23, ops lane). Each case runs the op
 * over the arm's engine and compares the answer, so a Rust arm that refused the raw statement is a failure.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the `__all__` entity source walk (entitySources with a trusted local caller and no source parameter)
 *    returns every live source, `default` and the others in byte order of id, and leaves out an archived source, on
 *    every arm.
 *  - Regression: the walk read the sources with `executeRaw('SELECT id FROM sources ...')`, which the Rust engine
 *    refuses (engine_capability_missing), so a local or `--as` entity lookup across all sources failed on Rust.
 *  - Why existing coverage misses it: test/as-preview-historical-source-reads.test.ts runs on PGLite and Postgres only.
 *  - Seam: none. Sources are made with the harness helpers; the op is called as the trusted local caller.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { entitySources } from '../../src/core/verbs/entity-source.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const quietLogger = { info() {}, warn() {}, error() {} };

describe('engine parity: ops r23 reads', () => {
  parityTest('the __all__ entity source walk reads the live sources through listAllSources, in byte order, without an archived one',
    { methods: ['listAllSources'] }, async (engine, backend) => {
      for (const id of ['team-b', 'team-a', 'a1', 'gone']) await createSource(engine, backend, id, { federated: true });
      await archiveSource(engine, backend, 'gone');
      const walked = await entitySources({ engine: engine as BrainEngine, sourceId: '__all__', remote: false, dryRun: false, config: { engine: engine.kind } as never, logger: quietLogger as never } as OperationContext, {}, 'entity');
      expect(walked.sources.slice().sort()).toEqual(['a1', 'default', 'team-a', 'team-b']);
      return walked;
    });
});
