/**
 * A whole operation (the file and content imports, the snapshot store and status) writes through the owner's
 * persistence journal, so a client whose owner does not report `persistence_journal` in its hello is refused with
 * `engine_capability_missing` before anything is sent (owner-ipc/whole-op.ts requireOwnerJournal). The check runs on the
 * connection the engine has when the call starts and on the one an election finds when the owner went away first.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a client never sends a journaled save to an owner that cannot journal it.
 * 2. Fails when: forwardWholeOperation sends importFromContent (or any other journaled whole operation) to an owner
 *    without `persistence_journal`, on the first send or after an election.
 * 3. Existing coverage: test/rust-owner-forwarded-writes.test.ts sends registry operations; none sends a whole operation
 *    to an owner without the capability.
 * 4. Seam: a scripted OwnerConnection (the socket is the only thing replaced) installed on a bare engine object, as
 *    RustEngine.connect does; no process or store.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { installOwnerClient, type OwnerConnection } from '../src/core/rust-engine/owner-ipc/client.ts';
import { forwardWholeOperation, type WholeOperationName } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { OperationError } from '../src/core/ops/contract.ts';

const JOURNALED: readonly WholeOperationName[] = ['importFromContent', 'importFromFile', 'importImageFile', 'importManagedFiles'];
/** The whole operations that write nothing through the journal (whole-op.ts NO_JOURNAL). */
const UNJOURNALED: readonly WholeOperationName[] = ['engineSwapFence', 'snapshotStore', 'snapshotStatus'];

/** An owner connection that answers `fn` with `answer` and counts what it was asked. */
function scripted(capabilities: string[], pid: number): OwnerConnection & { requests: Array<[string, string, unknown[]]>; shut(): void } {
  const requests: Array<[string, string, unknown[]]> = [];
  let closed = false;
  return {
    hello: { t: 'hello', version: 1, pid, kind: 'rust', capabilities, serve: false, operations: [] },
    get closed() { return closed; },
    request: async (kind, member, args) => { requests.push([kind, member, args]); return 'sent'; },
    pending: () => 0,
    close() { closed = true; },
    shut() { closed = true; },
    requests,
  };
}

const bareEngine = (): BrainEngine => ({ kind: 'rust', capabilities: new Set<string>() }) as unknown as BrainEngine;

async function refusal(call: Promise<unknown> | undefined): Promise<OperationError> {
  expect(call).toBeDefined();
  const error = await call!.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
}

describe('a whole operation sent to an owner without persistence_journal', () => {
  // Value: protects=a client never sends a journaled save to an owner that cannot journal it; fails_when=forwardWholeOperation
  // sends the operation (connection.request is called) or rejects with another code; why_new=a re-cut dropped the check from
  // both send paths and no test ran a whole operation against such an owner; seam=a scripted OwnerConnection; no_claim=the
  // owner's own handling of the operation
  test.each(JOURNALED)('%s is refused with engine_capability_missing and nothing is sent', async name => {
    const engine = bareEngine();
    const owner = scripted(['pages', 'raw_sql'], 4101);
    const undo = installOwnerClient(engine, owner);
    try {
      const error = await refusal(forwardWholeOperation(engine, name, name === 'importFromContent' ? [engine, 'notes/a', 'body', {}] : ['x']));
      expect(error.code).toBe('engine_capability_missing');
      expect(`${error.message} ${error.detail ?? ''} ${error.reason ?? ''}`).toContain('persistence_journal');
      expect(owner.requests).toEqual([]);
    } finally { undo(); }
  });

  // Value: protects=the same refusal on the connection an election finds after the owner went away; fails_when=the operation
  // is sent to the new owner without persistence_journal; why_new=the post-election send had no check; seam=a scripted
  // OwnerConnection whose rejoin installs another; no_claim=the election itself
  test('the owner an election finds without persistence_journal is refused too, and nothing is sent to it', async () => {
    const engine = bareEngine();
    const gone = scripted(['pages', 'persistence_journal'], 4102);
    const next = scripted(['pages', 'raw_sql'], 4103);
    installOwnerClient(engine, gone, { rejoin: async () => { installOwnerClient(engine, next); } });
    gone.shut();
    const error = await refusal(forwardWholeOperation(engine, 'importFromContent', [engine, 'notes/a', 'body', {}]));
    expect(error.code).toBe('engine_capability_missing');
    expect(`${error.message} ${error.detail ?? ''} ${error.reason ?? ''}`).toContain('persistence_journal');
    expect(next.requests).toEqual([]);
    expect(gone.requests).toEqual([]);
  });

  // Value: protects=the check refuses only what it should; fails_when=an owner with persistence_journal is refused, or the
  // swap fence (which writes no journal record) is refused by one without it; why_new=negative control for the two tests
  // above; seam=a scripted OwnerConnection; no_claim=the result of the operation
  test('an owner with persistence_journal is sent the operation', async () => {
    const engine = bareEngine();
    const journaled = scripted(['pages', 'persistence_journal'], 4104);
    const undo = installOwnerClient(engine, journaled);
    try {
      expect(await forwardWholeOperation(engine, 'importFromContent', [engine, 'notes/a', 'body', {}])).toBe('sent');
      expect(journaled.requests.map(([kind, member]) => `${kind}:${member}`)).toEqual(['fn:importFromContent']);
    } finally { undo(); }
  });

  // Value: protects=an owner without persistence_journal still serves the operations that write no journal record;
  // fails_when=the engine swap fence or a snapshot call is refused by an owner without the capability; why_new=NO_JOURNAL
  // listed only the swap fence, so a snapshot (shadow drill, gbrain backup) on such an owner would be refused; seam=a
  // scripted OwnerConnection; no_claim=the snapshot itself
  test.each(UNJOURNALED)('%s is sent to an owner without persistence_journal', async name => {
    const engine = bareEngine();
    const owner = scripted(['pages'], 4105);
    const undo = installOwnerClient(engine, owner);
    try {
      expect(await forwardWholeOperation(engine, name, ['x'])).toBe('sent');
      expect(owner.requests.map(([kind, member]) => `${kind}:${member}`)).toEqual([`fn:${name}`]);
    } finally { undo(); }
  });
});
