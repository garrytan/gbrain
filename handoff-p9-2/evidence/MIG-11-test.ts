// MIG-11 (uncommitted red evidence): the reverse fingerprint guard must compare the primary's actual probe pairs with the Rust store's.
import { describe, expect, test } from 'bun:test';
import { OperationError } from '../src/core/ops/contract.ts';
import { planFailback, runFailback } from '../src/core/engine-swap/failback.ts';
import { PROBE_CORPUS, sqlFingerprints } from '../src/shadow/fingerprints.ts';
import { openFailbackWorld, openPglite, writeAfterSwap } from './helpers/failback-world.ts';
import { withEnv } from './helpers/with-env.ts';

describe('MIG-11 reverse fingerprint pairs', () => {
  test('a Rust store whose fingerprint of one probe text differs refuses failback', async () => {
    const w = await openFailbackWorld({ name: 'PGLite', previous: { key: 'mig11', engine: 'pglite', database_path: '/brains/old.pglite' }, open: openPglite });
    try {
      await writeAfterSwap(w.rust);
      const pairs = await sqlFingerprints(w.primary, PROBE_CORPUS);
      const rustFingerprints = async (texts: string[]) => pairs.slice(0, texts.length).map(([a, b], i) => ({ fingerprint: i === 0 ? 'f'.repeat(64) : a, fingerprint_v1: b }));
      const deps = { ...w.deps, rustFingerprints } as typeof w.deps;
      const plan = await withEnv({ GBRAIN_HOME: w.home }, () => planFailback(deps));
      const error = await withEnv({ GBRAIN_HOME: w.home }, () => runFailback(deps, plan.plan_hash)).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).reason).toBe('fingerprint_semantics_differ');
    } finally { await w.close(); }
  }, 180_000);
});
