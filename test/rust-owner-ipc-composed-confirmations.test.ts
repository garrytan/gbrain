/**
 * The source, fact and belief members composed into the owner socket must bring their confirming observers too.
 * Protects: a confirming read cannot overtake a started write, including after its caller cancels. Fails when a
 * composition omits the write's entry or points it at a different table/partial fact projection. The existing orphan
 * suite covers insertFact; these cases cover the independently composed members and filtered queue-read limitation.
 * Seam: gated recording engines over two real owner-socket connections; no database/native scheduling claim.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { membersWaitingFor } from '../src/core/rust-engine/owner-ipc/confirming-reads.ts';
import { confirmingReadAdvice, OWNER_IPC_REMOTE_READS, ownerMemberOnlyReads } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { markTransactionReadOnly } from '../src/core/rust-engine/store-members/git-gap-census.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { OperationError } from '../src/core/ops/contract.ts';

function deferred() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await new Promise<void>(resolve => setImmediate(resolve));
  if (!done()) throw new Error('owner socket did not reach the expected call state');
}

const observers: ReadonlyArray<readonly [string, string]> = [
  ['writeSourceSyncHeartbeat', 'getSource'],
  ['advanceSourcePurgeEpoch', 'readSourcePurgeEpoch'],
  ['insertReasonPurgeTombstones', 'readReasonPurgeTombstones'],
  ['upsertCliFileRow', 'getFile'], ['upsertRawFileRow', 'getFile'], ['upsertSyncFileRow', 'getFile'],
  ['expireSupersededFact', 'readPairFactRow'], ['restoreSupersededFact', 'readPairFactRow'],
  ['queueWithdrawalReview', 'listDueDecideReviewQueue'],
  ['bumpWithdrawnPageRevisions', 'readPageRevisions'],
  ['insertPinnedQuestion', 'readPinnedQuestion'],
  ['mintBeliefLifetime', 'readOpenBeliefLifetimes'], ['renameBeliefLifetime', 'readOpenBeliefLifetimes'],
];

// The tricky observers return the columns/table actually changed, not a synthetic field on getSource,
// a counter from page_purges, or the partial { active, text_hash } fact projection.
function confirmationValue(write: string, committed: boolean): unknown {
  switch (write) {
    case 'advanceSourcePurgeEpoch': return committed ? '1' : '0';
    case 'insertReasonPurgeTombstones': return committed ? [{ commit_sha: 'commit-1', path: 'notes/a.md' }] : [];
    case 'restoreSupersededFact': return {
      id: 7, expired_at: null, valid_until: committed ? null : '2026-01-01T00:00:00.000Z',
      superseded_by: committed ? null : 8,
    };
    // An enqueue may commit and still be invisible to this filtered read. Ordering is not an unrestricted receipt.
    case 'queueWithdrawalReview': return [];
    default: return { committed };
  }
}

describe('composed owner writes keep their own confirming observer', () => {
  // Value: protects=the observer names the changed table and enough columns; fails_when=historical wrong-table or
  // activity-only descriptions are copied; why_new=the composition omitted these entries; seam=metadata;
  // no_claim=per-request identity under concurrent writes
  test.each(observers)('%s names %s without opening it to remote callers', (write, read) => {
    expect([...membersWaitingFor(write)]).toEqual([read]);
    expect(ownerMemberOnlyReads(write)).toBe(false);
    expect(ownerMemberOnlyReads(read)).toBe(true);
    expect(OWNER_IPC_REMOTE_READS.has(write)).toBe(false);
  });

  // The owner hosts a recording SQL-kind engine so even currently unsupported Rust writes can exercise the
  // transport's observer rule without registering an adapter or claiming a Rust capability.
  for (const [write, read] of observers) {
    // Value: protects=the correct observer waits for this write after cancellation; fails_when=the observer answers
    // from before the commit; why_new=each composed entry was absent; seam=recording engine on a real socket;
    // no_claim=the native store's implementation or SQL result shape
    test(`${read} waits for a cancelled ${write} before observing its result`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-composed-confirm-'));
      const gate = deferred();
      const started = deferred();
      let committed = false;
      let reads = 0;
      const owner = {
        kind: 'pglite', capabilities: new Set<string>(),
        [write]: async () => { started.open(); await gate.promise; committed = true; return 1; },
        [read]: async () => { reads++; return confirmationValue(write, committed); },
        getHealth: async () => ({ ok: true }),
      } as unknown as BrainEngine;
      const server = await serveOwnerEngine(owner, join(dir, 'owner.sock'), { permits: 4 });
      if (!server) throw new Error('owner socket unavailable');
      const cleanups: Array<() => void> = [];
      let first: Promise<OperationError | null> | undefined;
      let observed: Promise<unknown> | undefined;
      try {
        const client = async () => {
          const engine = { kind: 'rust', capabilities: new Set<string>() };
          cleanups.push(installOwnerClient(engine, await connectOwner(server.socketPath)));
          return engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        };
        const writer = await client();
        const reader = await client();
        const abort = new AbortController();
        first = withRequestSignal(abort.signal, () => writer[write]!()).then(() => null, e => e as OperationError);
        await started.promise;
        abort.abort();
        expect(await first).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
        let answered = false;
        observed = reader[read]!().then(value => { answered = true; return value; });
        // Bound the state wait, not a timing assertion: an unfixed read answers; a fixed one queues.
        await until(() => answered || server.stats().queued === 1);
        expect({ answered, reads, committed }).toEqual({ answered: false, reads: 0, committed: false });
        // The barrier is observer-specific, not a stop-the-world lock.
        expect(await reader.getHealth!()).toEqual({ ok: true });
        gate.open();
        expect(await observed).toEqual(confirmationValue(write, true));
        expect(committed).toBe(true);
        expect(reads).toBe(1);
      } finally {
        gate.open();
        await first;
        await observed;
        for (const close of cleanups.reverse()) close();
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('a filtered queue read does not turn absence into proof that enqueue did not commit', () => {
    const advice = confirmingReadAdvice('queueWithdrawalReview');
    expect(advice).toContain('listDueDecideReviewQueue');
    expect(advice).toContain('only due rows');
    expect(advice).toContain('attempts below five');
    expect(advice).toContain('requested limit');
    expect(advice).toContain('limited-out');
    expect(advice).toContain('absence does not prove');
    expect(advice).toContain('do not rerun');
    expect(advice).not.toContain('isFactWithdrawn');
  });

  test('a socket-local transaction marker stays a no-op and unsupported/remote calls never run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-composed-refusal-'));
    let nativeCalls = 0;
    let unsupportedCalls = 0;
    let writes = 0;
    const owner = {
      kind: 'rust', capabilities: new Set<string>(),
      markTransactionReadOnly: () => markTransactionReadOnly.call({ _txScope: null } as never,
        { setTransactionReadOnly: async () => { nativeCalls++; } } as never),
      listQuestionCandidatePages: async () => { unsupportedCalls++; return []; },
      advanceSourcePurgeEpoch: async () => { writes++; return 1; },
    } as unknown as BrainEngine;
    const server = await serveOwnerEngine(owner, join(dir, 'owner.sock'));
    if (!server) throw new Error('owner socket unavailable');
    const engine = { kind: 'rust', capabilities: new Set<string>() };
    const close = installOwnerClient(engine, await connectOwner(server.socketPath));
    const client = engine as unknown as Pick<BrainEngine, 'markTransactionReadOnly' | 'listQuestionCandidatePages' | 'advanceSourcePurgeEpoch'>;
    try {
      await client.markTransactionReadOnly();
      expect(nativeCalls).toBe(0);
      // The in-process transaction form still invokes the read-only setting exactly once; only the
      // standalone socket form is a no-op. No native store is opened for this recording scope.
      await markTransactionReadOnly.call({ _txScope: {
        ended: false, brain: { setTransactionReadOnly: async () => { nativeCalls++; } },
      } } as never, {} as never);
      expect(nativeCalls).toBe(1);
      expect(ownerMemberOnlyReads('markTransactionReadOnly')).toBe(true);
      expect(OWNER_IPC_REMOTE_READS.has('markTransactionReadOnly')).toBe(false);
      await expect(client.listQuestionCandidatePages('work', [])).rejects.toMatchObject({ code: 'engine_capability_missing' });
      await expect(withRemoteCaller(true, () => client.advanceSourcePurgeEpoch('work'))).rejects.toMatchObject({ code: 'engine_capability_missing' });
      expect({ unsupportedCalls, writes }).toEqual({ unsupportedCalls: 0, writes: 0 });
    } finally {
      close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
