/**
 * C1 journal parity: receipt compaction's candidate listing (persistence/journal.ts `compactWriteReceiptsDetailed`),
 * which the housekeeping pass after a `remember` or `put_pages` write runs, on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with finished receipts inside the retention window and one still queued, a pass compacts nothing, frees
 *    nothing and skips nothing, with the retention read from config and given explicitly. The listing statement is
 *    the text the journal built from its fragments before it moved behind the engine member.
 *  - Regression: on a Rust brain the listing sent raw SQL through `executeRaw`, which the Rust engine never serves, so
 *    the housekeeping pass after a write refused.
 *  - Why existing coverage misses it: test/persistence-compaction-capacity-11043-8810.test.ts drives the pass on
 *    PGLite and Postgres only; test/engine-parity/persistence.test.ts calls the member, not the journal helper.
 *  - Seam: none. Real engines; receipts are admitted and completed through the typed journal members.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { COMPACTABLE_RECEIPTS_SQL } from '../../src/core/engine-sql/persistence-housekeeping.ts';
import { compactWriteReceipts, compactWriteReceiptsDetailed, NEWEST_SYNC_RECEIPT_EXCLUSION, OPEN_SYNC_CURSOR_EXCLUSION } from '../../src/core/persistence/journal.ts';
import { UNRESOLVED_CALLER_REFUSAL_SQL } from '../../src/core/persistence/terminal-classify.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { seedWorktree } from './persistence-fixtures.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000c2';
const KEYS = [`principal:local_cli:${WRITER}`, 'brain'];
const TOKEN = 'b1000000-0000-4000-8000-0000000000c2';

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** Admits one queued remember request for the local writer (`over` replaces fields); returns its journal id. */
async function admit(engine: BrainEngine, requestId: string, over: Record<string, unknown> = {}): Promise<string> {
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(KEYS);
  return (await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'remember', sourceId: 'default',
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'remember', slug: 'people/alice-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null, ...over,
  } as Parameters<BrainEngine['insertWriteRequest']>[0])).id;
}

/** Completes an admitted request as committed; returns its journal id. */
async function complete(engine: BrainEngine, id: string): Promise<string> {
  await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
  await engine.completeWriteRow({
    id, state: 'committed', outcome: { status: 'parity' }, errorCode: null, errorMessage: null, consumerVersion: 'parity',
    consumerHostId: null, errorDetail: null, resultBytes: 0, counterKeys: KEYS, intentBytes: 100, retainedBytes: 800,
    terminalReservation: 4096, probePurges: false,
  });
  return id;
}

/** A committed managed-sync receipt (`submit_job` on the sync slug) carrying `intent`, on `worktreeId` when given. */
async function syncReceipt(engine: BrainEngine, requestId: string, intent: Record<string, unknown>, worktreeId: string | null = null): Promise<string> {
  return complete(engine, await admit(engine, requestId, { operation: 'submit_job', slug: '__managed_sync__', worktreeId, intent: { kind: 'managed_sync_import', ...intent } }));
}

/** The request ids `listCompactableReceipts` returns with a cutoff one day ahead (every finished receipt is old enough). */
async function listed(engine: BrainEngine): Promise<string[]> {
  return (await strictly(() => engine.listCompactableReceipts<{ request_id: string }>(-1))).map(r => r.request_id);
}

const rid = (n: number) => `b0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

describe('engine parity: C1 journal receipt compaction', () => {
  // The three exclusions compaction keeps, each with the receipt next to it that SQL does compact.
  parityTest('compaction keeps the receipt of a managed-sync run that is not done and lists the run that is done', {
    methods: ['listCompactableReceipts', 'insertOpCheckpointIfAbsent'],
    timeout: 60000,
  }, async engine => {
    await syncReceipt(engine, rid(0x101), { runId: 'run-open' });
    await syncReceipt(engine, rid(0x102), { runId: 'run-done' });
    await engine.insertOpCheckpointIfAbsent('managed-sync', 'default:run-open', [{ runId: 'run-open', done: false }]);
    await engine.insertOpCheckpointIfAbsent('managed-sync', 'default:run-done', [{ runId: 'run-done', done: true }]);
    const ids = await listed(engine);
    expect(ids).toEqual([rid(0x102)]);
    return ids;
  });

  parityTest('compaction keeps the receipt of an open managed-sync pass and lists the closed pass', {
    methods: ['listCompactableReceipts', 'insertOpCheckpointIfAbsent'],
    timeout: 60000,
  }, async engine => {
    await syncReceipt(engine, rid(0x201), { passId: 'pass-open' });
    await syncReceipt(engine, rid(0x202), { passId: 'pass-closed' });
    await engine.insertOpCheckpointIfAbsent('managed-sync-pass', 'default:pass-open', [{ telemetry: { pass_id: 'pass-open', outcome: 'open' } }]);
    await engine.insertOpCheckpointIfAbsent('managed-sync-pass', 'default:pass-closed', [{ telemetry: { pass_id: 'pass-closed', outcome: 'closed' } }]);
    const ids = await listed(engine);
    expect(ids).toEqual([rid(0x202)]);
    return ids;
  });

  parityTest("compaction keeps a worktree's newest committed managed-sync receipt and lists its older one", {
    methods: ['listCompactableReceipts'],
    timeout: 60000,
  }, async engine => {
    const worktree = await seedWorktree(engine);
    await syncReceipt(engine, rid(0x301), { passId: 'pass-w-old' }, worktree);
    await syncReceipt(engine, rid(0x302), { passId: 'pass-w-new' }, worktree);
    const ids = await listed(engine);
    expect(ids).toEqual([rid(0x301)]);
    return ids;
  });

  // The kept receipts finish first, so a filter after the 100-row cut would fill the window with them.
  parityTest('with more than 100 candidates the kept receipts that sort first leave the 100 oldest others', {
    methods: ['listCompactableReceipts', 'insertOpCheckpointIfAbsent'],
    timeout: 180000,
  }, async engine => {
    const worktree = await seedWorktree(engine);
    await syncReceipt(engine, rid(0x401), { runId: 'run-open' });
    await syncReceipt(engine, rid(0x402), { passId: 'pass-open' });
    await syncReceipt(engine, rid(0x403), { passId: 'pass-w' }, worktree);
    await engine.insertOpCheckpointIfAbsent('managed-sync', 'default:run-open', [{ runId: 'run-open', done: false }]);
    await engine.insertOpCheckpointIfAbsent('managed-sync-pass', 'default:pass-open', [{ telemetry: { pass_id: 'pass-open', outcome: 'open' } }]);
    const plain: string[] = [];
    for (let i = 0; i < 102; i++) {
      await complete(engine, await admit(engine, rid(0x500 + i)));
      plain.push(rid(0x500 + i));
    }
    const ids = await listed(engine);
    expect(ids).toEqual(plain.slice(0, 100));
    return ids;
  });


  parityTest('a compaction pass over receipts inside the retention window compacts and skips nothing', {
    methods: ['listCompactableReceipts'],
    timeout: 60000,
  }, async engine => {
    await complete(engine, await admit(engine, 'b0000000-0000-4000-8000-0000000000c1'));
    await complete(engine, await admit(engine, 'b0000000-0000-4000-8000-0000000000c2'));
    await admit(engine, 'b0000000-0000-4000-8000-0000000000c3');
    const answers = {
      fromConfig: await strictly(() => compactWriteReceiptsDetailed(engine)),
      explicit: await strictly(() => compactWriteReceiptsDetailed(engine, 30)),
      count: await strictly(() => compactWriteReceipts(engine, 30)),
    };
    const none = { compacted: 0, freed_bytes: 0, skipped_by_reason: {} };
    expect(answers).toEqual({ fromConfig: none, explicit: none, count: 0 });
    return answers;
  });
});

// The listing moved behind the engine member; its text must stay the statement the journal built from its fragments.
test('the compaction listing is the statement the journal built from its fragments', () => {
  const built = `SELECT * FROM persistence_requests r
    WHERE state IN ('committed','conflict','failed','cancelled') AND recovery IS NULL AND NOT compacted
    AND completed_at < now()-($1::double precision*interval '1 day')
    AND NOT EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state<>'committed')
    AND NOT COALESCE(${UNRESOLVED_CALLER_REFUSAL_SQL('r')}, false)
    ${OPEN_SYNC_CURSOR_EXCLUSION('r')}
    ${NEWEST_SYNC_RECEIPT_EXCLUSION('r')}
    ORDER BY completed_at, sequence LIMIT 100`;
  expect(COMPACTABLE_RECEIPTS_SQL).toBe(built);
});

// Every pass must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal receipt case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-receipts.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 5, refused: 0, diverged: 0 });
});
