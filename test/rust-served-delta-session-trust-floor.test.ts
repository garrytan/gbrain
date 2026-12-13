/**
 * The credential trust floor on the delta session cursor a remote caller reads over the served wire.
 *
 * 1. Protects: `readDeltaSessionRow` returns the slugs of the pages a stateful delta last showed (and fact ids and times),
 *    which is memory, so it is not one of the reads that return no memory text (NO_MEMORY_TEXT), is not filtered by a floor
 *    argument and is not checked by a fact guard. Under a credential's `min_trust` it is therefore refused before any
 *    store read, with the one trust-floor refusal shape; the same call from a key with no floor, and a local caller's call
 *    under the same claim, run.
 * 2. Fails on: the member added to NO_MEMORY_TEXT, FLOOR_CHECKED_BY_GUARD or TRUST_FLOOR_PATHS without a filter that
 *    applies the floor, or the gate dropped for it, so a floored key reads another session's page slugs.
 * 3. Seam: none. The served policy over a recording engine double.
 */
import { describe, expect, test } from 'bun:test';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';
import { remoteSessionNamespace } from '../src/core/rust-engine/served/session-state-policy.ts';
import { FLOOR_CHECKED_BY_GUARD, NO_MEMORY_TEXT, readsRefusedUnderFloor, TRUST_FLOOR_PATHS } from '../src/core/rust-engine/served/remote-trust-floor.ts';

const MEMBER = 'readDeltaSessionRow';
const BASE = { clientId: 'client-a', sourceId: 'default', allowedSources: null };
const SESSION_ARGS = ['default', remoteSessionNamespace(BASE.clientId), 'session-1'] as const;
const ROW = { source_id: 'default', client_id: SESSION_ARGS[1], session_id: 'session-1', cursor: { slugs: ['people/carol-example'] } };

/** An engine that records every member read on it, and a store read that records its arguments and answers a stored row. */
function recorder() {
  const touched: string[] = [];
  const reads: unknown[][] = [];
  const engine = new Proxy({}, { get: (_t, key) => { touched.push(String(key)); return async () => []; } });
  const read = async (...args: unknown[]) => { reads.push(args); return ROW; };
  return { engine, touched, reads, read };
}
type Outcome = { ran: true; row: unknown } | { ran: false; code?: string; reason?: string };
const call = (remote: boolean, claim: Record<string, unknown>, rec: ReturnType<typeof recorder>): Promise<Outcome> =>
  withRemoteCaller(remote, () => withMemberClaim(claim as never, () =>
    remoteMemberPolicy(rec.engine, MEMBER, rec.read)(...SESSION_ARGS)
      .then((row): Outcome => ({ ran: true, row }), (e: { code?: string; reason?: string }): Outcome => ({ ran: false, code: e.code, reason: e.reason }))));

describe('readDeltaSessionRow under a credential trust floor', () => {
  test('is a remote read that the floor table does not classify as filtered, guarded or free of memory text', () => {
    expect({
      remoteRead: OWNER_IPC_REMOTE_READS.has(MEMBER),
      noMemoryText: Object.hasOwn(NO_MEMORY_TEXT, MEMBER),
      guarded: Object.hasOwn(FLOOR_CHECKED_BY_GUARD, MEMBER),
      filtered: Object.hasOwn(TRUST_FLOOR_PATHS, MEMBER),
      refusedUnderFloor: readsRefusedUnderFloor().includes(MEMBER),
    }).toEqual({ remoteRead: true, noMemoryText: false, guarded: false, filtered: false, refusedUnderFloor: true });
  });

  test('a floored credential is refused before any store read: the member runs zero times and the engine is not touched', async () => {
    const rec = recorder();
    const outcome = await call(true, { ...BASE, minTrust: 'agent_written' }, rec);
    expect({ outcome, storeReads: rec.reads.length, touched: rec.touched }).toEqual({
      outcome: { ran: false, code: 'permission_denied', reason: 'read_out_of_scope' }, storeReads: 0, touched: [] });
  });

  test('every trust tier a credential can set as its floor refuses the read', async () => {
    for (const minTrust of ['user_confirmed', 'tool_observed', 'agent_written', 'external_untrusted']) {
      const rec = recorder();
      const outcome = await call(true, { ...BASE, minTrust }, rec);
      expect({ minTrust, outcome, storeReads: rec.reads.length }).toEqual({ minTrust, outcome: { ran: false, code: 'permission_denied', reason: 'read_out_of_scope' }, storeReads: 0 });
    }
  });

  test('controls: the same session read with no floor runs once, and a local caller under a floored claim runs unchanged', async () => {
    const plain = recorder();
    const local = recorder();
    const noFloor = await call(true, BASE, plain);
    const localCaller = await call(false, { ...BASE, minTrust: 'agent_written' }, local);
    expect({ noFloor, plainReads: plain.reads, localCaller, localReads: local.reads.length }).toEqual({
      noFloor: { ran: true, row: ROW }, plainReads: [[...SESSION_ARGS]], localCaller: { ran: true, row: ROW }, localReads: 1 });
  });
});
