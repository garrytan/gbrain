/**
 * C1 census item 7 (topology-recovery.ts:224): the owner's topology recovery scan lists changes with a recovery record
 * through the typed member listTopologyRecoveries, so a Rust brain answers the scan instead of refusing it on every
 * consumer tick.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: recoverSourceTopologies(engine) asks listTopologyRecoveries(host, cursor, limit) with the engine's own host
 *    id (hostIdFor(engine)), the rotating cursor (null on the first pass, then the last listed change id) and the limit
 *    (2 by default, clamped to 1..16). An empty page restarts the scan from the beginning once. A change on a worktree
 *    another host owns is not listed. PGLite and Postgres send the statement recoverSourceTopologies sent, byte for byte
 *    (engine-sql/persistence-claims.ts TOPOLOGY_RECOVERIES_SQL, pinned below by sha256).
 *  - Regression: recoverSourceTopologies sent the scan through executeRaw, which a Rust brain refuses (raw_sql), so the
 *    consumer's topology pass failed on every tick, even with nothing to recover.
 *  - Why existing coverage misses it: journal-receipt-reads-direct.test.ts proves the member on every engine, but no
 *    test drives recoverSourceTopologies on the Rust arm.
 *  - Seam: none. Real engines; worktrees through the typed fixture (persistence-fixtures.ts), changes through the typed
 *    insertTopologyChange. spyOn records the member's arguments without replacing it.
 *
 * Named limit: with a listed change, the pass takes the topology locks first, and withTopologyLocks reads the brain id
 * with a raw statement (topology-locks.ts, `SELECT brain_id FROM persistence_brain WHERE singleton=1`), which a Rust brain
 * still refuses. Changes with a recovery record exist only on a managed brain, which a Rust brain cannot activate yet.
 */
import { expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { TOPOLOGY_RECOVERIES_SQL } from '../../src/core/engine-sql/persistence-claims.ts';
import { recoverSourceTopologies } from '../../src/core/persistence/topology-recovery.ts';
import { hostIdFor, setEngineHostId } from '../../src/core/persistence/identity.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const HOST = 'c1000000-0000-4000-8000-00000000e701';
const OTHER = 'c1000000-0000-4000-8000-00000000e702';
const { arms, resetArm } = parityArms(testBackends());

async function seedRecovery(engine: BrainEngine, owner: string): Promise<string> {
  const worktree = await seedWorktree(engine, owner);
  const change = await engine.insertTopologyChange({ principalId: owner, requestId: randomUUID(), digest: 'c1-topology-recovery', operation: 'remove',
    sourceId: 'default', sourceIncarnation: null, worktreeIds: [worktree], state: 'recovering', recovery: { worktreeId: worktree }, terminalBytes: 20, outcome: null });
  return change.id;
}

const failure = (caught: unknown) => ({ code: (caught as { code?: unknown }).code ?? null, message: (caught as Error).message });

test('the topology recovery statement is the one recoverSourceTopologies sent', () => {
  expect(createHash('sha256').update(TOPOLOGY_RECOVERIES_SQL).digest('hex').slice(0, 16)).toBe('8f74ce2393b3ecf4');
});

test('the owner topology recovery scan reads with the engine own host id and skips other hosts changes, on every engine', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    setEngineHostId(engine, HOST);
    const scan = spyOn(engine, 'listTopologyRecoveries');
    const attempts: string[] = [];
    let error: unknown = null;
    let nothing: number | null = null;
    let foreign: number | null = null;
    let owned: unknown = null;
    let ownedId: string | null = null;
    try {
      nothing = await recoverSourceTopologies(engine);
      await seedRecovery(engine, OTHER);
      foreign = await recoverSourceTopologies(engine, { limit: 40, onAttempt: id => attempts.push(id) });
      ownedId = await seedRecovery(engine, HOST);
      const id = ownedId;
      // Twice: the second pass starts after the listed change (the cursor), finds nothing, and restarts from the top.
      const pass = async () => {
        try {
          return { recovered: await recoverSourceTopologies(engine, { onAttempt: done => attempts.push(done === id ? 'owned' : done) }) };
        } catch (caught) {
          return { error: failure(caught) };
        }
      };
      owned = [await pass(), await pass()];
    } catch (caught) {
      error = failure(caught);
    }
    const asked = scan.mock.calls.map(call => [...call]);
    scan.mockRestore();
    ran.push(arm.backend);
    const named = asked.map(([host, after, limit]) => [host, after === ownedId ? 'owned' : after, limit]);
    outcomes.push({ backend: arm.backend, outcome: { error, nothing, foreign, owned, attempts, asked: named, processDiffers: hostIdFor() !== HOST } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(ran.includes('rust')).toBe(rustArmRequested());
  // Empty: the cursor pass and the restart. Foreign: nothing listed, limit 40 clamped to 16. Owned: listed, then the
  // next pass starts after it and restarts from the top.
  const asked = [[HOST, null, 2], [HOST, null, 2], [HOST, null, 16], [HOST, null, 16], [HOST, null, 2], [HOST, 'owned', 2], [HOST, null, 2]];
  // On the SQL engines the bare fixture change has no clone record to finish, so the pass leaves it for a later one.
  // A Rust brain lists it, then refuses the raw brain id read that withTopologyLocks starts with: named limit.
  const raw = { error: { code: 'engine_capability_missing', message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." } };
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: { error: null, nothing: 0, foreign: 0,
    owned: backend === 'rust' ? [raw, raw] : [{ recovered: 0 }, { recovered: 0 }], attempts: ['owned', 'owned'], asked, processDiffers: true } })));
}, 60_000);
