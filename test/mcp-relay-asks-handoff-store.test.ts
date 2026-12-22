/**
 * Level 1 RelayStore Ask FSM, Thread State CAS, Handoff Lifecycle,
 * verifyLevel1Participation, and B6a-B8b security/concurrency regression tests
 * (MR-279104 M1B PR 2/2 / GST-6802).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  createRelayAuditSink,
  createSqliteAuditWriter,
  GENESIS_AUDIT_CHAIN_HASH,
  readSqliteAuditRecords,
  verifyAuditReceiptChain,
  type RelayAuditRecord,
} from '../src/mcp/audit-receipts.ts';
import {
  createRelayStore,
  RelayStoreError,
  verifyLevel1Participation,
  type RelayStore,
} from '../src/mcp/relay-store.ts';
import {
  assertDistinctPeers,
  normalizePeerAgentId,
  RELAY_L1_MAX_PAYLOAD_BYTES,
  RELAY_L1_MAX_REASON_BYTES,
  type RelayStoreErrorCode,
} from '../src/mcp/relay-store-schema.ts';
import {
  generateOpaqueId128,
  hashBearerToken,
} from '../src/mcp/scope-middleware.ts';

const tmpDirs: string[] = [];
const openStores: RelayStore[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-relay-pr2-'));
  tmpDirs.push(dir);
  return dir;
}

function trackStore(store: RelayStore): RelayStore {
  openStores.push(store);
  return store;
}

function expectRelayError(fn: () => unknown, code: RelayStoreErrorCode): RelayStoreError {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RelayStoreError);
  expect((caught as RelayStoreError).code).toBe(code);
  return caught as RelayStoreError;
}

afterAll(() => {
  for (const s of openStores) {
    try { s.close(); } catch {}
  }
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Peer identity normalization and distinct-peer enforcement', () => {
  test('normalizes whitespace/case and rejects self-relay tricks fail-closed', () => {
    const ok = assertDistinctPeers(' Agent-Alpha ', 'agent-beta');
    expect(ok.sender).toEqual({ display: 'Agent-Alpha', canonical: 'agent-alpha' });
    expect(ok.recipient).toEqual({ display: 'agent-beta', canonical: 'agent-beta' });

    for (const [a, b] of [
      ['worker-1', 'worker-1'],
      ['Worker-1', 'worker-1'],
      [' worker-1 ', 'WORKER-1\t'],
    ]) {
      expectRelayError(() => assertDistinctPeers(a, b), 'SELF_PEER_FORBIDDEN');
    }

    for (const bad of ['', '   ', 'bad id with spaces', 'a\u200bb', 'a\u0000b', 'x'.repeat(129)]) {
      expectRelayError(() => normalizePeerAgentId(bad), 'INVALID_PEER_ID');
    }
  });
});

describe('B6a-B8b cross-run isolation, privilege inversion, and handoff reclamation regressions', () => {
  test('B6a: createHandoff enforces one consistent effectiveRunId across grants/input, validates to_grant_id against revoked floor, and bounds reason', () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'b6a.sqlite');
    const store = trackStore(createRelayStore({ dbPath }));
    const ns = generateOpaqueId128();
    const gX = store.issueGrant({ namespace_id: ns, agent_id: 'peer-1', run_id: 'run-X', allowed_source_ids: ['src-a'] });
    const gY = store.issueGrant({ namespace_id: ns, agent_id: 'peer-2', run_id: 'run-Y', allowed_source_ids: ['src-a'] });
    const gX2 = store.issueGrant({ namespace_id: ns, agent_id: 'peer-2', run_id: 'run-X', allowed_source_ids: ['src-a'] });
    const gUnboundFrom = store.issueGrant({ namespace_id: ns, agent_id: 'peer-1', allowed_source_ids: ['src-a'] });
    const gUnboundTo = store.issueGrant({ namespace_id: ns, agent_id: 'peer-2', allowed_source_ids: ['src-a'] });

    // Cross-run grants when run_id omitted -> DENIED
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-xrun-1', logical_task_id: 'lt-xrun-1',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gX.grant.grant_id, to_grant_id: gY.grant.grant_id,
    }), 'DENIED');

    // Unbound to_grant_id on run-bound handoff (implicit from_grant_id.run_id and explicit run_id) -> DENIED
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-xrun-2', logical_task_id: 'lt-xrun-2',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gX.grant.grant_id, to_grant_id: gUnboundTo.grant.grant_id,
    }), 'DENIED');
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-xrun-3', logical_task_id: 'lt-xrun-3',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      to_grant_id: gUnboundTo.grant.grant_id, run_id: 'run-X',
    }), 'DENIED');

    // Unbound from_grant_id paired with run-bound to_grant_id -> DENIED
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-xrun-4', logical_task_id: 'lt-xrun-4',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gUnboundFrom.grant.grant_id, to_grant_id: gY.grant.grant_id,
    }), 'DENIED');

    // to_grant_id whose token is tombstoned in relay_l1_revoked_tokens (even if row revoked_at_ms is NULL) -> REVOKED
    const gTomb = store.issueGrant({ namespace_id: ns, agent_id: 'peer-2', run_id: 'run-X', allowed_source_ids: ['src-a'] });
    const tombSha = hashBearerToken(gTomb.token!);
    const rawDb = new Database(dbPath);
    try {
      rawDb.prepare('INSERT INTO relay_l1_revoked_tokens (token_sha256, grant_id, revoked_at_ms) VALUES (?, ?, ?)').run(tombSha, gTomb.grant.grant_id, Date.now() - 1000);
    } finally {
      rawDb.close();
    }
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-tomb', logical_task_id: 'lt-tomb',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gX.grant.grant_id, to_grant_id: gTomb.grant.grant_id, run_id: 'run-X',
    }), 'REVOKED');

    // Non-string reason -> INVALID_INPUT; >512 UTF-8 byte reason -> PAYLOAD_TOO_LARGE
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-bad-reason', logical_task_id: 'lt-bad-reason',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gX.grant.grant_id, to_grant_id: gX2.grant.grant_id,
      reason: { nested: true } as unknown as string,
    }), 'INVALID_INPUT');
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 't-big-reason', logical_task_id: 'lt-big-reason',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gX.grant.grant_id, to_grant_id: gX2.grant.grant_id,
      reason: 'r'.repeat(RELAY_L1_MAX_REASON_BYTES + 1),
    }), 'PAYLOAD_TOO_LARGE');

    // Matching run-X grants with omitted run_id -> succeeds and derives effectiveRunId='run-X'
    const ok = store.createHandoff({
      namespace_id: ns, thread_id: 't-same-run', logical_task_id: 'lt-same-run',
      sender_agent_id: 'peer-1', recipient_agent_id: 'peer-2',
      from_grant_id: gX.grant.grant_id, to_grant_id: gX2.grant.grant_id,
      revoke_from_grant: false,
    });
    expect(ok.handoff.run_id).toBe('run-X');
  });

  test('B6b: createAsk rejects caller-declared run_id/assignment_id when boundGrant lacks them or grant is omitted', () => {
    const store = trackStore(createRelayStore({ dbPath: ':memory:' }));
    const ns = generateOpaqueId128();
    const gUnbound = store.issueGrant({ namespace_id: ns, agent_id: 'peer-3', allowed_source_ids: ['src-a'] });
    const gRunOnly = store.issueGrant({ namespace_id: ns, agent_id: 'peer-3', run_id: 'run-real', allowed_source_ids: ['src-a'] });

    // Unbound sender_grant_id cannot stamp run_id
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 't-spoof-1', logical_task_id: 'lt-spoof-1', step_id: 's1',
      sender_agent_id: 'peer-3', recipient_agent_id: 'peer-2',
      sender_grant_id: gUnbound.grant.grant_id, run_id: 'run-Y',
      question: 'Spoof run_id via unbound grant?',
    }), 'DENIED');

    // Unbound sender_grant_id cannot stamp assignment_id
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 't-spoof-2', logical_task_id: 'lt-spoof-2', step_id: 's1',
      sender_agent_id: 'peer-3', recipient_agent_id: 'peer-2',
      sender_grant_id: gUnbound.grant.grant_id, assignment_id: 'forged-asgn',
      question: 'Spoof assignment_id via unbound grant?',
    }), 'DENIED');

    // Run-bound grant without assignment_id cannot stamp assignment_id
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 't-spoof-3', logical_task_id: 'lt-spoof-3', step_id: 's1',
      sender_agent_id: 'peer-3', recipient_agent_id: 'peer-2',
      sender_grant_id: gRunOnly.grant.grant_id, run_id: 'run-real', assignment_id: 'forged-asgn',
      question: 'Spoof assignment_id via run-only grant?',
    }), 'DENIED');

    // Grant-less createAsk cannot declare run_id or assignment_id
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 't-spoof-4', logical_task_id: 'lt-spoof-4', step_id: 's1',
      sender_agent_id: 'peer-3', recipient_agent_id: 'peer-2',
      run_id: 'run-Y',
      question: 'Spoof run_id without grant?',
    }), 'DENIED');
  });

  test('B6c: createAsk idempotent replay is isolated by effectiveRunId so Run B never receives Run A reply_text', () => {
    const store = trackStore(createRelayStore({ dbPath: ':memory:' }));
    const ns = generateOpaqueId128();
    const gA1 = store.issueGrant({ namespace_id: ns, agent_id: 'w-a1', run_id: 'run-A', allowed_source_ids: ['src-a'] });
    const gA2 = store.issueGrant({ namespace_id: ns, agent_id: 'w-a2', run_id: 'run-A', allowed_source_ids: ['src-a'] });
    const gB1 = store.issueGrant({ namespace_id: ns, agent_id: 'w-a1', run_id: 'run-B', allowed_source_ids: ['src-a'] });

    const askA = store.createAsk({
      namespace_id: ns, thread_id: 't-dup', logical_task_id: 'shared-task', step_id: 'step-1',
      sender_agent_id: 'w-a1', recipient_agent_id: 'w-a2',
      sender_grant_id: gA1.grant.grant_id, run_id: 'run-A', question: 'What is X?',
    });
    const leasedA = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w-a2', recipient_grant_id: gA2.grant.grant_id });
    expect(leasedA?.ask_id).toBe(askA.ask.ask_id);
    store.replyAsk({
      namespace_id: ns, ask_id: askA.ask.ask_id, responder_agent_id: 'w-a2',
      responder_grant_id: gA2.grant.grant_id, expected_epoch: leasedA!.epoch,
      status: 'answered', text: 'run-A secret answer',
    });

    // Run B replays identical tuple -> MUST get a distinct queued ask in run-B, never Run A's reply_text
    const askB = store.createAsk({
      namespace_id: ns, thread_id: 't-dup', logical_task_id: 'shared-task', step_id: 'step-1',
      sender_agent_id: 'w-a1', recipient_agent_id: 'w-a2',
      sender_grant_id: gB1.grant.grant_id, run_id: 'run-B', question: 'What is X?',
    });
    expect(askB.idempotent_replay).toBe(false);
    expect(askB.ask.ask_id).not.toBe(askA.ask.ask_id);
    expect(askB.ask.run_id).toBe('run-B');
    expect(askB.ask.status).toBe('queued');
    expect(askB.ask.reply_text).toBeNull();

    // Same-run replay in Run A still returns Run A's ask idempotently
    const askAReplay = store.createAsk({
      namespace_id: ns, thread_id: 't-dup', logical_task_id: 'shared-task', step_id: 'step-1',
      sender_agent_id: 'w-a1', recipient_agent_id: 'w-a2',
      sender_grant_id: gA1.grant.grant_id, run_id: 'run-A', question: 'What is X?',
    });
    expect(askAReplay.idempotent_replay).toBe(true);
    expect(askAReplay.ask.ask_id).toBe(askA.ask.ask_id);
  });

  test('B7: blocks grant-less lease privilege inversion, replyAsk oracle, and orphan relay/reply participation forgery', async () => {
    const records: RelayAuditRecord[] = [];
    const sink = createRelayAuditSink({
      writer: { writeBatch: (b) => { records.push(...b); } },
      maxBatchSize: 1,
      flushIntervalMs: 5,
    });
    const store = trackStore(createRelayStore({ dbPath: ':memory:', auditSink: sink }));
    const ns = generateOpaqueId128();

    const g1 = store.issueGrant({ namespace_id: ns, agent_id: 'w1', run_id: 'run-priv', allowed_source_ids: ['src-a'] });
    const g2 = store.issueGrant({ namespace_id: ns, agent_id: 'w2', run_id: 'run-priv', allowed_source_ids: ['src-a'] });
    const g2Alt = store.issueGrant({ namespace_id: ns, agent_id: 'w2', run_id: 'run-priv', allowed_source_ids: ['src-a'] });
    const gEve = store.issueGrant({ namespace_id: ns, agent_id: 'eve', run_id: 'run-priv', allowed_source_ids: ['src-a'] });
    const gUnbound = store.issueGrant({ namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['src-a'] });

    const runBoundAsk = store.createAsk({
      namespace_id: ns, thread_id: 't-priv', logical_task_id: 'lt-priv', step_id: 's1',
      sender_agent_id: 'w1', recipient_agent_id: 'w2',
      sender_grant_id: g1.grant.grant_id, run_id: 'run-priv', question: 'Run-bound secret question',
    });

    // Grant-less leaseAsk CANNOT hijack run-bound ask
    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w2' })).toBeNull();

    // Grant-less leaseAsk CANNOT hijack sender_grant_id-bound unbound ask either
    store.createAsk({
      namespace_id: ns, thread_id: 't-priv-ub', logical_task_id: 'lt-priv-ub', step_id: 's1',
      sender_agent_id: 'w1', recipient_agent_id: 'w2',
      sender_grant_id: gUnbound.grant.grant_id, question: 'Unbound grant-backed question',
    });
    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w2' })).toBeNull();

    // Run-bound grant CANNOT lease unbound run_id=NULL ask
    const gW = store.issueGrant({
      namespace_id: ns, agent_id: 'w-forge', worker_id: 'w-forge',
      run_id: 'run-forge', assignment_id: 'asgn-1', allowed_source_ids: ['src-a'],
    });
    const unboundExternalAsk = store.createAsk({
      namespace_id: ns, thread_id: 't-ext', logical_task_id: 'lt-ext', step_id: 's1',
      sender_agent_id: 'outsider', recipient_agent_id: 'w-forge',
      question: 'Unbound external ask',
    });
    expect(store.leaseAsk({
      namespace_id: ns, recipient_agent_id: 'w-forge', recipient_grant_id: gW.grant.grant_id,
    })).toBeNull();

    // Grant-less caller CAN still lease truly unbound (run_id IS NULL AND sender_grant_id IS NULL) ask,
    // and run-bound grant CANNOT reply to that unbound ask
    const unboundLeased = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w-forge' });
    expect(unboundLeased?.ask_id).toBe(unboundExternalAsk.ask.ask_id);
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: unboundExternalAsk.ask.ask_id, responder_agent_id: 'w-forge',
      responder_grant_id: gW.grant.grant_id, expected_epoch: unboundLeased!.epoch,
      status: 'answered', text: 'forge reply with run-bound grant',
    }), 'DENIED');

    // Authorized responder leases run-bound ask; verify STALE_EPOCH precedes lease_grant_id oracle
    const leased = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w2', recipient_grant_id: g2.grant.grant_id })!;
    expect(leased.ask_id).toBe(runBoundAsk.ask.ask_id);
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: runBoundAsk.ask.ask_id, responder_agent_id: 'w2',
      responder_grant_id: g2Alt.grant.grant_id, expected_epoch: leased.epoch + 99,
      status: 'answered', text: 'stale epoch with wrong grant',
    }), 'STALE_EPOCH');

    // Answer the ask, then verify unauthorized peer eve gets DENIED (not TERMINAL_STATE oracle)
    store.replyAsk({
      namespace_id: ns, ask_id: runBoundAsk.ask.ask_id, responder_agent_id: 'w2',
      responder_grant_id: g2.grant.grant_id, expected_epoch: leased.epoch,
      status: 'answered', text: 'legit answer',
    });
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: runBoundAsk.ask.ask_id, responder_agent_id: 'eve',
      responder_grant_id: gEve.grant.grant_id, expected_epoch: leased.epoch + 1,
      status: 'answered', text: 'oracle probe',
    }), 'DENIED');

    // verifyLevel1Participation MUST reject orphan relay/reply without a paired valid-grant relay/ask
    const orphanRecords: RelayAuditRecord[] = [];
    const orphanSink = createRelayAuditSink({
      writer: { writeBatch: (b) => { orphanRecords.push(...b); } },
      maxBatchSize: 1,
      flushIntervalMs: 5,
    });
    orphanSink.record({
      namespace_id: ns, agent_id: 'w-forge', worker_id: 'w-forge', grant_id: gW.grant.grant_id,
      token_sha256: hashBearerToken(gW.token!), tool: 'search', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-forge', assignment_id: 'asgn-1', gbrain_source_id: 'src-a',
    });
    orphanSink.record({
      namespace_id: ns, agent_id: 'w-forge', worker_id: 'w-forge', grant_id: gW.grant.grant_id,
      token_sha256: hashBearerToken(gW.token!), tool: 'relay/reply', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-forge', assignment_id: 'asgn-1',
      sender_agent_id: 'outsider', recipient_agent_id: 'w-forge', peer_exchange_id: 'orphan-ask-1', thread_id: 't-ext',
    });
    await orphanSink.close();
    await sink.close();

    const orphanVerdict = verifyLevel1Participation({
      run_id: 'run-forge',
      expected_workers: [{ worker_id: 'w-forge', assignment_id: 'asgn-1', agent_id: 'w-forge' }],
      required_distinct_sources: 1,
      audit_records: orphanRecords,
      dropped_for_run: 0,
    });
    expect(orphanVerdict.ok).toBe(false);
    expect(orphanVerdict.workers[0]!.missing).toContain('distinct_peer_exchange');
    expect(orphanVerdict.unique_peer_relationships).toBe(0);
  });

  test('B8a: handoff expires poison-pill asks, transfers queued asks, cancels queued self-loops, and isolates other runs', () => {
    let now = 1_700_000_000_000;
    const store = trackStore(createRelayStore({ dbPath: ':memory:', now: () => now }));
    const ns = generateOpaqueId128();
    const gA = store.issueGrant({ namespace_id: ns, agent_id: 'agent-a', run_id: 'run-h', allowed_source_ids: ['src-a'] });
    const gB = store.issueGrant({ namespace_id: ns, agent_id: 'agent-b', run_id: 'run-h', allowed_source_ids: ['src-a'] });
    const gC = store.issueGrant({ namespace_id: ns, agent_id: 'agent-c', run_id: 'run-h', allowed_source_ids: ['src-a'] });
    const gOtherA = store.issueGrant({ namespace_id: ns, agent_id: 'agent-a', run_id: 'run-other', allowed_source_ids: ['src-a'] });
    const gOtherC = store.issueGrant({ namespace_id: ns, agent_id: 'agent-c', run_id: 'run-other', allowed_source_ids: ['src-a'] });

    // Poison-pill leased ask (max_fail_count=1, lease expires before handoff)
    const askPoison = store.createAsk({
      namespace_id: ns, thread_id: 't-h', logical_task_id: 'task-h', step_id: 's-poison',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a',
      sender_grant_id: gC.grant.grant_id, run_id: 'run-h', question: 'Poison pill ask',
      max_fail_count: 1, deadline_ms: now + 300_000,
    });
    const lp = store.leaseAsk({
      namespace_id: ns, recipient_agent_id: 'agent-a', recipient_grant_id: gA.grant.grant_id,
      thread_id: 't-h', lease_ms: 5_000,
    });
    expect(lp?.ask_id).toBe(askPoison.ask.ask_id);

    // Unexpired queued ask addressed to agent-a -> MUST transfer to agent-b
    const askQueued = store.createAsk({
      namespace_id: ns, thread_id: 't-h', logical_task_id: 'task-h', step_id: 's-queued',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a',
      sender_grant_id: gC.grant.grant_id, run_id: 'run-h', question: 'Queued ask for A',
    });

    // Unexpired queued self-loop ask (agent-b -> agent-a) -> MUST cancel when A hands off to B
    const askQueuedLoop = store.createAsk({
      namespace_id: ns, thread_id: 't-h', logical_task_id: 'task-h', step_id: 's-loop',
      sender_agent_id: 'agent-b', recipient_agent_id: 'agent-a',
      sender_grant_id: gB.grant.grant_id, run_id: 'run-h', question: 'Queued self-loop',
    });

    // Queued ask on same thread in a DIFFERENT run (run-other) -> MUST remain untouched
    const askOtherRun = store.createAsk({
      namespace_id: ns, thread_id: 't-h', logical_task_id: 'task-other', step_id: 's-other',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a',
      sender_grant_id: gOtherC.grant.grant_id, run_id: 'run-other', question: 'Other run ask',
    });
    void gOtherA;

    now += 10_000;
    const h = store.createHandoff({
      namespace_id: ns, thread_id: 't-h', logical_task_id: 'task-h',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      from_grant_id: gA.grant.grant_id, to_grant_id: gB.grant.grant_id, run_id: 'run-h',
    });

    expect(h.reclaimed_asks).toBe(1);
    const pAfter = store.getAsk(askPoison.ask.ask_id, ns);
    expect(pAfter?.status).toBe('expired');
    expect(pAfter?.fail_count).toBe(1);

    const qAfter = store.getAsk(askQueued.ask.ask_id, ns);
    expect(qAfter?.status).toBe('queued');
    expect(qAfter?.recipient_agent_id).toBe('agent-b');
    expect(qAfter?.epoch).toBe(askQueued.ask.epoch + 1);

    const loopAfter = store.getAsk(askQueuedLoop.ask.ask_id, ns);
    expect(loopAfter?.status).toBe('cancelled');

    const otherAfter = store.getAsk(askOtherRun.ask.ask_id, ns);
    expect(otherAfter?.status).toBe('queued');
    expect(otherAfter?.recipient_agent_id).toBe('agent-a');
  });

  test('B8b: verifyLevel1Participation credits post-handoff distinct-peer replies (single & multi-hop) and rejects unhanded-off rogue replies', async () => {
    const records: RelayAuditRecord[] = [];
    const sink = createRelayAuditSink({
      writer: { writeBatch: (b) => { records.push(...b); } },
      maxBatchSize: 1,
      flushIntervalMs: 5,
    });
    const store = trackStore(createRelayStore({ dbPath: ':memory:', auditSink: sink }));
    const ns = generateOpaqueId128();

    const gA = store.issueGrant({ namespace_id: ns, agent_id: 'agent-a', worker_id: 'agent-a', run_id: 'run-p', assignment_id: 'a1', allowed_source_ids: ['src-a'] });
    const gB = store.issueGrant({ namespace_id: ns, agent_id: 'agent-b', worker_id: 'agent-b', run_id: 'run-p', assignment_id: 'a2', allowed_source_ids: ['src-b'] });
    const gC = store.issueGrant({ namespace_id: ns, agent_id: 'agent-c', worker_id: 'agent-c', run_id: 'run-p', assignment_id: 'a3', allowed_source_ids: ['src-a'] });

    const ask1 = store.createAsk({
      namespace_id: ns, thread_id: 't-p', logical_task_id: 'task-p', step_id: 's1',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a',
      sender_grant_id: gC.grant.grant_id, run_id: 'run-p', question: 'Transferred ask',
    });
    store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-a', recipient_grant_id: gA.grant.grant_id, thread_id: 't-p', lease_ms: 60_000 });
    store.createHandoff({
      namespace_id: ns, thread_id: 't-p', logical_task_id: 'task-p',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      from_grant_id: gA.grant.grant_id, to_grant_id: gB.grant.grant_id, run_id: 'run-p',
    });
    const lb = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-b', recipient_grant_id: gB.grant.grant_id, thread_id: 't-p' });
    expect(lb?.ask_id).toBe(ask1.ask.ask_id);
    store.replyAsk({
      namespace_id: ns, ask_id: lb!.ask_id, responder_agent_id: 'agent-b',
      responder_grant_id: gB.grant.grant_id, expected_epoch: lb!.epoch,
      status: 'answered', text: 'Answer from B after handoff',
    });

    sink.record({
      namespace_id: ns, agent_id: 'agent-c', worker_id: 'agent-c', grant_id: gC.grant.grant_id,
      token_sha256: createHash('sha256').update(gC.token!, 'utf8').digest('hex'), tool: 'search', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-p', assignment_id: 'a3', gbrain_source_id: 'src-a',
    });
    sink.record({
      namespace_id: ns, agent_id: 'agent-b', worker_id: 'agent-b', grant_id: gB.grant.grant_id,
      token_sha256: createHash('sha256').update(gB.token!, 'utf8').digest('hex'), tool: 'get_page', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-p', assignment_id: 'a2', gbrain_source_id: 'src-b',
    });
    await sink.flush();

    const verdict = verifyLevel1Participation({
      run_id: 'run-p',
      audit_records: records,
      expected_workers: [
        { worker_id: 'agent-c', assignment_id: 'a3', agent_id: 'agent-c', expected_source_ids: ['src-a'] },
        { worker_id: 'agent-b', assignment_id: 'a2', agent_id: 'agent-b', expected_source_ids: ['src-b'] },
      ],
      required_distinct_sources: 2,
      dropped_for_run: 0,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.distinct_workers_verified).toBe(2);

    // Unrelated rogue responder with NO handoff chain from agent-a MUST NOT be credited
    const rogueRecords: RelayAuditRecord[] = [];
    const rogueSink = createRelayAuditSink({
      writer: { writeBatch: (b) => { rogueRecords.push(...b); } },
      maxBatchSize: 1,
      flushIntervalMs: 5,
    });
    rogueSink.record({
      namespace_id: ns, agent_id: 'agent-c', worker_id: 'agent-c', grant_id: gC.grant.grant_id,
      token_sha256: hashBearerToken(gC.token!), tool: 'search', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-rogue', assignment_id: 'a3', gbrain_source_id: 'src-a',
    });
    rogueSink.record({
      namespace_id: ns, agent_id: 'agent-c', worker_id: 'agent-c', grant_id: gC.grant.grant_id,
      token_sha256: hashBearerToken(gC.token!), tool: 'relay/ask', outcome: 'allow', status: 201,
      code: 'OK', latency_ms: 1, run_id: 'run-rogue', assignment_id: 'a3',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a', peer_exchange_id: 'ask-r1', thread_id: 't-r',
    });
    rogueSink.record({
      namespace_id: ns, agent_id: 'agent-rogue', worker_id: 'agent-rogue', grant_id: 'g-rogue',
      token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-rogue', assignment_id: 'a-rogue',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-rogue', peer_exchange_id: 'ask-r1', thread_id: 't-r',
    });
    await rogueSink.close();
    await sink.close();

    const rogueVerdict = verifyLevel1Participation({
      run_id: 'run-rogue',
      audit_records: rogueRecords,
      expected_workers: [{ worker_id: 'agent-c', assignment_id: 'a3', agent_id: 'agent-c' }],
      required_distinct_sources: 1,
      dropped_for_run: 0,
    });
    expect(rogueVerdict.ok).toBe(false);
    expect(rogueVerdict.workers[0]!.missing).toContain('distinct_peer_exchange');
  });
});

describe('RelayStore Ask FSM, P10 invariants, Thread CAS, and Handoff state-machine matrix', () => {
  test('enforces all 5 P10 invariants, poison-pill reclaim, idempotency, secret blocking, and distinct-peer audit', async () => {
    const records: RelayAuditRecord[] = [];
    const auditSink = createRelayAuditSink({
      writer: { writeBatch: b => { records.push(...b); } },
      maxBatchSize: 1,
      flushIntervalMs: 5,
      hmacSecret: 'hmac-p10-test-secret-key-0123456789',
    });
    let clockMs = 1_000_000;
    const store = trackStore(createRelayStore({
      dbPath: ':memory:',
      auditSink,
      now: () => clockMs,
      quotas: { maxPerPrincipal: 2, maxPerNamespace: 10, maxGlobal: 100 },
      maxFailCount: 2,
      defaultLeaseMs: 10_000,
      defaultAskDedupTtlMs: 60_000,
    }));
    const ns = generateOpaqueId128();
    const gA = store.issueGrant({ namespace_id: ns, agent_id: 'worker-a', worker_id: 'worker-a', run_id: 'run-p10', assignment_id: 'asgn-a', allowed_source_ids: ['src-a'] });
    const gB = store.issueGrant({ namespace_id: ns, agent_id: 'worker-b', worker_id: 'worker-b', run_id: 'run-p10', assignment_id: 'asgn-b', allowed_source_ids: ['src-b'] });

    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-self',
      sender_agent_id: ' Worker-A ', recipient_agent_id: 'WORKER-A\t',
      sender_grant_id: gA.grant.grant_id, question: 'Should never pass',
    }), 'SELF_PEER_FORBIDDEN');
    expect(store.stats().rejections.self_peer_rejected).toBe(1);

    const syntheticSecret = ['gh' + 'p_', randomBytes(18).toString('hex')].join('');
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-sec',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: `Leak ${syntheticSecret}`,
    }), 'SECRET_BLOCKED');
    expect(store.stats().rejections.secret_blocked).toBe(1);

    const oversizedUtf8 = 'é'.repeat(Math.floor(RELAY_L1_MAX_PAYLOAD_BYTES / 2) + 1);
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-big',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: oversizedUtf8,
    }), 'PAYLOAD_TOO_LARGE');

    const ask1 = store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: 'First question', deadline_ms: clockMs + 30_000,
    });
    expect(ask1.idempotent_replay).toBe(false);
    expect(ask1.ask.status).toBe('queued');

    const ask1Replay = store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: 'First question', deadline_ms: clockMs + 30_000,
    });
    expect(ask1Replay.idempotent_replay).toBe(true);
    expect(ask1Replay.ask.ask_id).toBe(ask1.ask.ask_id);

    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: 'Mutated question', deadline_ms: clockMs + 30_000,
    }), 'IDEMPOTENCY_CONFLICT');

    const ask2 = store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-2',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: 'Second question', deadline_ms: clockMs + 30_000,
    });

    const capErr = expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'thread-1', logical_task_id: 'task-1', step_id: 'step-3',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b',
      sender_grant_id: gA.grant.grant_id, question: 'Third hits quota',
    }), 'CAPACITY_FULL');
    expect(capErr.http_status).toBe(429);
    expect(capErr.retry_after_ms).toBeGreaterThan(0);

    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-a', recipient_grant_id: gA.grant.grant_id })).toBeNull();
    const leased1 = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id })!;
    expect(leased1.ask_id).toBe(ask1.ask.ask_id);
    expect(leased1.epoch).toBe(2);

    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: ask1.ask.ask_id, responder_agent_id: 'worker-b',
      responder_grant_id: gB.grant.grant_id, expected_epoch: 1, status: 'answered', text: 'Wrong epoch',
    }), 'STALE_EPOCH');

    const replied = store.replyAsk({
      namespace_id: ns, ask_id: ask1.ask.ask_id, responder_agent_id: 'worker-b',
      responder_grant_id: gB.grant.grant_id, expected_epoch: leased1.epoch, status: 'answered', text: 'Confirmed answer.',
    });
    expect(replied.ask.status).toBe('answered');
    expect(replied.ask.reply_envelope?.untrusted).toBe(true);

    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: ask1.ask.ask_id, responder_agent_id: 'worker-b',
      responder_grant_id: gB.grant.grant_id, expected_epoch: replied.ask.epoch, status: 'denied', text: 'Downgrade',
    }), 'TERMINAL_STATE');

    // Mid-lease timeout reclaim + poison-pill expiry
    const leased2a = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id })!;
    expect(leased2a.ask_id).toBe(ask2.ask.ask_id);
    clockMs += 11_000;
    const leased2b = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id })!;
    expect(leased2b.fail_count).toBe(1);
    clockMs += 11_000;
    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id })).toBeNull();
    expect(store.getAsk(ask2.ask.ask_id, ns)?.status).toBe('expired');

    // Prune ONLY once expires_at_ms <= now
    expect(store.getAsk(ask1.ask.ask_id, ns)?.status).toBe('answered');
    clockMs += 100_000;
    expect(store.reclaimExpired(clockMs).pruned).toBeGreaterThanOrEqual(1);
    expect(store.getAsk(ask1.ask.ask_id, ns)).toBeNull();

    await auditSink.close();
    const chain = verifyAuditReceiptChain(records, { hmacSecret: 'hmac-p10-test-secret-key-0123456789' });
    expect(chain.ok).toBe(true);
  });

  test('Thread state CAS (Probe #7b), handoff superseding, completeHandoff, revokeHandoff, and SQLite deadline persistence', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'matrix.sqlite');
    let clockMs = 5_000_000;
    const store = trackStore(createRelayStore({ dbPath, now: () => clockMs, defaultLeaseMs: 60_000 }));
    const ns = generateOpaqueId128();
    const gA = store.issueGrant({ namespace_id: ns, agent_id: 'agent-a', allowed_source_ids: ['src-a'], ttl_ms: 600_000 });
    const gB = store.issueGrant({ namespace_id: ns, agent_id: 'agent-b', allowed_source_ids: ['src-a'], ttl_ms: 600_000 });
    const gC = store.issueGrant({ namespace_id: ns, agent_id: 'agent-c', allowed_source_ids: ['src-a'], ttl_ms: 600_000 });

    const s0 = store.putThreadState({
      namespace_id: ns, thread_id: 'th-cas', logical_task_id: 'lt-cas', expected_epoch: 0, state: { step: 1 },
    });
    expect(s0.policy_epoch).toBe(1);

    // Depth-34 gbrain_l1_ token blocked fail-closed in putThreadState
    let nested: unknown = 'gbrain_l1_' + 'a'.repeat(64);
    for (let i = 0; i < 34; i++) nested = { n: nested };
    expectRelayError(() => store.putThreadState({
      namespace_id: ns, thread_id: 'th-depth', logical_task_id: 'lt-depth', expected_epoch: 0,
      state: nested as Record<string, unknown>,
    }), 'SECRET_BLOCKED');

    // Handoff bumps epoch 1 -> 2 and revokes gA
    const h1 = store.createHandoff({
      namespace_id: ns, thread_id: 'th-cas', logical_task_id: 'lt-cas',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      from_grant_id: gA.grant.grant_id, to_grant_id: gB.grant.grant_id,
    });
    expect(h1.handoff.policy_epoch).toBe(2);
    expect(h1.revoked_from_grant).toBe(true);
    expect(store.getGrant(gA.grant.grant_id)?.status).toBe('revoked');

    // Stale expected_epoch=1 fenced with STALE_EPOCH
    expectRelayError(() => store.putThreadState({
      namespace_id: ns, thread_id: 'th-cas', logical_task_id: 'lt-cas', expected_epoch: 1, state: { stale: true },
    }), 'STALE_EPOCH');

    // H2 supersedes H1 -> H1 becomes revoked
    const h2 = store.createHandoff({
      namespace_id: ns, thread_id: 'th-cas', logical_task_id: 'lt-cas',
      sender_agent_id: 'agent-b', recipient_agent_id: 'agent-c',
      from_grant_id: gB.grant.grant_id, to_grant_id: gC.grant.grant_id,
    });
    expect(store.getHandoff(h1.handoff.handoff_id)?.status).toBe('revoked');
    expect(h2.handoff.policy_epoch).toBe(3);

    // Complete H2 at exact epoch 3
    const completed = store.completeHandoff(h2.handoff.handoff_id, { expectedEpoch: 3 });
    expect(completed.status).toBe('completed');
    expectRelayError(() => store.revokeHandoff(h2.handoff.handoff_id), 'INVALID_TRANSITION');

    // Deadline expiry persists status='expired' to SQLite before throwing EXPIRED
    const gD = store.issueGrant({ namespace_id: ns, agent_id: 'agent-d', allowed_source_ids: ['src-a'], ttl_ms: 600_000 });
    const aExp = store.createAsk({
      namespace_id: ns, thread_id: 'th-exp', logical_task_id: 'lt-exp', step_id: 's1',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-d', sender_grant_id: gC.grant.grant_id,
      question: 'expire test', deadline_ms: clockMs + 5_000, ttl_ms: 120_000,
    });
    const lExp = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-d', recipient_grant_id: gD.grant.grant_id, thread_id: 'th-exp' })!;
    clockMs += 10_000;
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: aExp.ask.ask_id, responder_agent_id: 'agent-d',
      responder_grant_id: gD.grant.grant_id, expected_epoch: lExp.epoch, status: 'answered', text: 'late',
    }), 'EXPIRED');
    const ro = new Database(dbPath, { readonly: true });
    try {
      const r = ro.prepare('SELECT status FROM relay_l1_asks WHERE ask_id = ?').get(aExp.ask.ask_id) as { status: string };
      expect(r.status).toBe('expired');
    } finally {
      ro.close();
    }

    // Verify audit chain continuity & drop rejection in verifyLevel1Participation
    const auditDbPath = join(dir, 'chain.sqlite');
    const hmacSecret = 'chain-hmac-secret-0123456789abcdef';
    const s1 = createRelayAuditSink({ writer: createSqliteAuditWriter(auditDbPath), maxBatchSize: 1, flushIntervalMs: 5, hmacSecret });
    s1.record({
      namespace_id: ns, agent_id: 'w1', worker_id: 'w1', grant_id: 'g-1',
      token_sha256: 'a'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK',
      latency_ms: 2, run_id: 'run-drop', assignment_id: 'asgn-1', gbrain_source_id: 'src-a',
    });
    await s1.close();
    const rows = readSqliteAuditRecords(auditDbPath, { runId: 'run-drop' });
    expect(rows[0]!.prev_receipt_sha256).toBe(GENESIS_AUDIT_CHAIN_HASH);
    const dropVerdict = verifyLevel1Participation({
      run_id: 'run-drop',
      expected_workers: [{ worker_id: 'w1', assignment_id: 'asgn-1' }],
      required_distinct_sources: 1,
      audit_records: rows,
      dropped_for_run: 1,
      hmac_secret: hmacSecret,
    });
    expect(dropVerdict.ok).toBe(false);
    expect(dropVerdict.reasons).toContain('audit_drops_detected');
  });

  test('RelayAskFSM full state-matrix: queued reply refusals, queued/leased cancel & expire, withheld/denied replies, poison-pill cancel, post-deadline idempotency, listAsks', () => {
    const dir = makeTmpDir();
    let clockMs = 1_765_000_000_000;
    const dbPath = join(dir, 'ask-matrix.sqlite');
    const store = trackStore(createRelayStore({ dbPath, now: () => clockMs, defaultLeaseMs: 10_000, defaultAskDedupTtlMs: 120_000 }));
    const ns = generateOpaqueId128();
    const gA = store.issueGrant({ namespace_id: ns, agent_id: 'worker-a', run_id: 'run-m', assignment_id: 'asgn-a', allowed_source_ids: ['src-a'] });
    const gB = store.issueGrant({ namespace_id: ns, agent_id: 'worker-b', run_id: 'run-m', assignment_id: 'asgn-b', allowed_source_ids: ['src-b'] });

    // queued x reply_{answered,withheld,denied} -> STALE_EPOCH, row remains queued
    for (const status of ['answered', 'withheld', 'denied'] as const) {
      const created = store.createAsk({
        namespace_id: ns, thread_id: 'th-q', logical_task_id: 'lt-q', step_id: `q-${status}`,
        sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
        question: `queued ${status}`,
      });
      expectRelayError(() => store.replyAsk({
        namespace_id: ns, ask_id: created.ask.ask_id, responder_agent_id: 'worker-b',
        responder_grant_id: gB.grant.grant_id, expected_epoch: created.ask.epoch, status, text: 'unleased',
      }), 'STALE_EPOCH');
      const row = store.getAsk(created.ask.ask_id, ns)!;
      expect(row.status).toBe('queued');
      expect(row.reply_text).toBeNull();
    }

    // queued x cancel -> cancelled, epoch+1, idempotent re-cancel, un-leasable
    const qCancel = store.createAsk({
      namespace_id: ns, thread_id: 'th-qc', logical_task_id: 'lt-qc', step_id: 'qc-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
      question: 'cancel queued',
    });
    const cancelledQ = store.cancelAsk(qCancel.ask.ask_id, ns);
    expect(cancelledQ.status).toBe('cancelled');
    expect(cancelledQ.epoch).toBe(qCancel.ask.epoch + 1);
    expect(cancelledQ.lease_holder).toBeNull();
    expect(store.cancelAsk(qCancel.ask.ask_id, ns).status).toBe('cancelled');
    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id, thread_id: 'th-qc' })).toBeNull();

    // leased x reply_withheld and leased x reply_denied -> terminal state + lease cleared
    for (const status of ['withheld', 'denied'] as const) {
      const created = store.createAsk({
        namespace_id: ns, thread_id: `th-l-${status}`, logical_task_id: `lt-l-${status}`, step_id: 's1',
        sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
        question: `leased ${status}`,
      });
      const leased = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id, thread_id: `th-l-${status}` })!;
      const res = store.replyAsk({
        namespace_id: ns, ask_id: leased.ask_id, responder_agent_id: 'worker-b',
        responder_grant_id: gB.grant.grant_id, expected_epoch: leased.epoch, status, text: `body-${status}`,
      });
      expect(res.ask.status).toBe(status);
      expect(res.ask.epoch).toBe(leased.epoch + 1);
      expect(res.ask.lease_holder).toBeNull();
      expect(res.ask.lease_grant_id).toBeNull();
      expect(res.ask.reply_envelope?.untrusted).toBe(true);
      expectRelayError(() => store.cancelAsk(leased.ask_id, ns), 'TERMINAL_STATE');
      expectRelayError(() => store.replyAsk({
        namespace_id: ns, ask_id: leased.ask_id, responder_agent_id: 'worker-b',
        responder_grant_id: gB.grant.grant_id, expected_epoch: res.ask.epoch, status: 'answered', text: 'override',
      }), 'TERMINAL_STATE');
    }

    // leased x cancel -> cancelled, lease cleared, late reply rejected with TERMINAL_STATE
    const lCancel = store.createAsk({
      namespace_id: ns, thread_id: 'th-lc', logical_task_id: 'lt-lc', step_id: 'lc-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
      question: 'cancel leased',
    });
    const leasedC = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id, thread_id: 'th-lc' })!;
    const cancelledL = store.cancelAsk(leasedC.ask_id, ns);
    expect(cancelledL.status).toBe('cancelled');
    expect(cancelledL.epoch).toBe(leasedC.epoch + 1);
    expect(cancelledL.lease_holder).toBeNull();
    expect(cancelledL.lease_grant_id).toBeNull();
    expect(cancelledL.lease_expires_at_ms).toBeNull();
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: leasedC.ask_id, responder_agent_id: 'worker-b',
      responder_grant_id: gB.grant.grant_id, expected_epoch: leasedC.epoch, status: 'answered', text: 'late',
    }), 'TERMINAL_STATE');

    // queued x expire + post-deadline idempotency replay + listAsks filter branches
    const explicitDeadline = clockMs + 5_000;
    const qExp = store.createAsk({
      namespace_id: ns, thread_id: 'th-qexp', logical_task_id: 'lt-qexp', step_id: 'qexp-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
      question: 'expire queued', deadline_ms: explicitDeadline, ttl_ms: 120_000,
    });
    const qAlive = store.createAsk({
      namespace_id: ns, thread_id: 'th-qexp', logical_task_id: 'lt-qexp', step_id: 'qexp-2',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
      question: 'alive queued', deadline_ms: clockMs + 60_000, ttl_ms: 120_000,
    });
    // Poison-pill leased ask for cancelAsk expiry materialization
    const qPoison = store.createAsk({
      namespace_id: ns, thread_id: 'th-pc', logical_task_id: 'lt-pc', step_id: 'pc-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
      question: 'poison cancel', deadline_ms: clockMs + 60_000, ttl_ms: 120_000, max_fail_count: 1,
    });
    store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'worker-b', recipient_grant_id: gB.grant.grant_id, thread_id: 'th-pc', lease_ms: 4_000 });

    clockMs += 6_000;

    // listAsks lazily excludes deadlined queued asks from status:'queued' and includes them in status:'expired'
    const listedQueued = store.listAsks({ namespace_id: ns, thread_id: 'th-qexp', run_id: 'run-m', status: 'queued', limit: 10 });
    expect(listedQueued.map(a => a.ask_id)).toEqual([qAlive.ask.ask_id]);
    const listedExpiredLazy = store.listAsks({ namespace_id: ns, thread_id: 'th-qexp', status: 'expired' });
    expect(listedExpiredLazy.map(a => a.ask_id)).toContain(qExp.ask.ask_id);

    // cancelAsk on poison-pill-exhausted leased ask persists expired before throwing EXPIRED (before reclaimExpired runs)
    expectRelayError(() => store.cancelAsk(qPoison.ask.ask_id, ns), 'EXPIRED');
    expect(store.getAsk(qPoison.ask.ask_id, ns)?.status).toBe('expired');

    // reclaimExpired transitions deadlined queued ask to persisted SQLite expired with epoch+1
    const reclaimRes = store.reclaimExpired(clockMs);
    expect(reclaimRes.expired).toBeGreaterThanOrEqual(1);

    // Idempotent replay with explicit deadline_ms after deadline still succeeds
    const replayedPostDeadline = store.createAsk({
      namespace_id: ns, thread_id: 'th-qexp', logical_task_id: 'lt-qexp', step_id: 'qexp-1',
      sender_agent_id: 'worker-a', recipient_agent_id: 'worker-b', sender_grant_id: gA.grant.grant_id,
      question: 'expire queued', deadline_ms: explicitDeadline, ttl_ms: 120_000,
    });
    expect(replayedPostDeadline.idempotent_replay).toBe(true);
    expect(replayedPostDeadline.ask.ask_id).toBe(qExp.ask.ask_id);
    const ro = new Database(dbPath, { readonly: true });
    try {
      const persisted = ro.prepare('SELECT status, epoch, lease_holder FROM relay_l1_asks WHERE ask_id = ?').get(qExp.ask.ask_id) as {
        status: string; epoch: number; lease_holder: string | null;
      };
      expect(persisted).toEqual({ status: 'expired', epoch: qExp.ask.epoch + 1, lease_holder: null });
    } finally {
      ro.close();
    }
  });

  test('Pass 1 security & FSM fixes: createAsk audit-spoofing prevention, cross-run handoff isolation, revoke/supersede reclaim, expired handoff cells, and verifier hardening', async () => {
    const dir = makeTmpDir();
    let clockMs = 1_766_000_000_000;
    const dbPath = join(dir, 'security-fixes.sqlite');
    const auditDbPath = join(dir, 'security-fixes-audit.sqlite');
    const hmacSecret = 'sec-fixes-hmac-secret-0123456789ab';
    const auditSink = createRelayAuditSink({
      writer: createSqliteAuditWriter(auditDbPath),
      maxBatchSize: 1,
      flushIntervalMs: 5,
      hmacSecret,
    });
    const store = trackStore(createRelayStore({ dbPath, auditSink, now: () => clockMs, defaultLeaseMs: 5_000 }));
    const ns = generateOpaqueId128();
    const nsOther = generateOpaqueId128();

    const gA1 = store.issueGrant({ namespace_id: ns, agent_id: 'agent-a', worker_id: 'worker-a', run_id: 'run-1', assignment_id: 'asgn-a', allowed_source_ids: ['src-a'] });
    const gB1 = store.issueGrant({ namespace_id: ns, agent_id: 'agent-b', worker_id: 'worker-b', run_id: 'run-1', assignment_id: 'asgn-b', allowed_source_ids: ['src-b'] });
    const gB1Second = store.issueGrant({ namespace_id: ns, agent_id: 'agent-b', worker_id: 'worker-b', run_id: 'run-1', assignment_id: 'asgn-b', allowed_source_ids: ['src-b'] });
    const gC1 = store.issueGrant({ namespace_id: ns, agent_id: 'agent-c', worker_id: 'worker-c', run_id: 'run-1', assignment_id: 'asgn-c', allowed_source_ids: ['src-c'] });
    const gD1 = store.issueGrant({ namespace_id: ns, agent_id: 'agent-d', worker_id: 'worker-d', run_id: 'run-1', assignment_id: 'asgn-d', allowed_source_ids: ['src-d'] });
    const gA2 = store.issueGrant({ namespace_id: ns, agent_id: 'agent-a', worker_id: 'worker-a', run_id: 'run-2', assignment_id: 'asgn-a2', allowed_source_ids: ['src-a'] });
    const gB2 = store.issueGrant({ namespace_id: ns, agent_id: 'agent-b', worker_id: 'worker-b', run_id: 'run-2', assignment_id: 'asgn-b2', allowed_source_ids: ['src-b'] });

    // 1. Cross-run audit-stream spoofing blocked in createAskOp (SELF_PEER_FORBIDDEN & SECRET_BLOCKED)
    const spoofSecret = ['gh' + 'p_', randomBytes(18).toString('hex')].join('');
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'th-spoof', logical_task_id: 'lt-spoof', step_id: 'sp-1',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-a',
      run_id: 'run-victim', assignment_id: 'asgn-victim', question: 'spoof self peer without grant',
    }), 'SELF_PEER_FORBIDDEN');
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'th-spoof', logical_task_id: 'lt-spoof', step_id: 'sp-2',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      sender_grant_id: gA2.grant.grant_id, run_id: 'run-victim', question: `Leak ${spoofSecret}`,
    }), 'SECRET_BLOCKED');
    // Legitimate run-1 grant omitting input.run_id still attributes denial to run-1
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'th-spoof', logical_task_id: 'lt-spoof', step_id: 'sp-3',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-a',
      sender_grant_id: gA1.grant.grant_id, question: 'legit self peer',
    }), 'SELF_PEER_FORBIDDEN');
    await auditSink.flush();
    expect(readSqliteAuditRecords(auditDbPath, { runId: 'run-victim' }).length).toBe(0);
    const run1Denials = readSqliteAuditRecords(auditDbPath, { runId: 'run-1' }).filter(r => r.code === 'SELF_PEER_FORBIDDEN');
    expect(run1Denials.length).toBe(1);

    // 2. Cross-run handoff isolation on shared (namespace_id, thread_id)
    const hRun1 = store.createHandoff({
      namespace_id: ns, thread_id: 'th-shared', logical_task_id: 'lt-shared',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      from_grant_id: gA1.grant.grant_id, to_grant_id: gB1.grant.grant_id,
      revoke_from_grant: false, run_id: 'run-1', checkpoint: { owner: 'run-1' }, ttl_ms: 60_000,
    });
    expectRelayError(() => store.createHandoff({
      namespace_id: ns, thread_id: 'th-shared', logical_task_id: 'lt-shared',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      from_grant_id: gA2.grant.grant_id, to_grant_id: gB2.grant.grant_id,
      run_id: 'run-2', checkpoint: { owner: 'run-2' }, ttl_ms: 60_000,
    }), 'DENIED');
    expect(store.getHandoff(hRun1.handoff.handoff_id)?.status).toBe('active');
    expect(store.getThreadState(ns, 'th-shared')?.state).toEqual({ owner: 'run-1' });

    // 3. Revoking a handoff returns moved asks to original sender (without cancelling sender->recipient asks)
    const askToA = store.createAsk({
      namespace_id: ns, thread_id: 'th-rev', logical_task_id: 'lt-rev', step_id: 'rev-1',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a', sender_grant_id: gC1.grant.grant_id,
      question: 'Needs A or handoff',
    });
    const askAtoB = store.createAsk({
      namespace_id: ns, thread_id: 'th-rev', logical_task_id: 'lt-rev', step_id: 'rev-2',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b', sender_grant_id: gA1.grant.grant_id,
      question: 'Direct A to B',
    });
    const hRev = store.createHandoff({
      namespace_id: ns, thread_id: 'th-rev', logical_task_id: 'lt-rev',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      to_grant_id: gB1.grant.grant_id, run_id: 'run-1', ttl_ms: 60_000,
    });
    expect(hRev.reclaimed_asks).toBe(1);
    expect(store.getAsk(askToA.ask.ask_id, ns)?.recipient_agent_id).toBe('agent-b');

    const rev1 = store.revokeHandoff(hRev.handoff.handoff_id, { revokeToGrant: true });
    expect(rev1.already_revoked).toBe(false);
    expect(rev1.revoked_to_grant).toBe(true);
    // Idempotent second revoke returns already_revoked: true
    expect(store.revokeHandoff(hRev.handoff.handoff_id).already_revoked).toBe(true);
    // Revoked recipient B cannot lease askToA even with a second same-run grant; A gets it back; askAtoB stays intact
    expect(store.getAsk(askToA.ask.ask_id, ns)?.recipient_agent_id).toBe('agent-a');
    expect(store.getAsk(askAtoB.ask.ask_id, ns)?.status).toBe('queued');
    const leasedBackByA = store.leaseAsk({
      namespace_id: ns, recipient_agent_id: 'agent-a', recipient_grant_id: gA1.grant.grant_id, thread_id: 'th-rev',
    });
    expect(leasedBackByA?.ask_id).toBe(askToA.ask.ask_id);

    // 4. Superseding A->B with A->C reclaims asks held by superseded recipient B to C
    const askSup = store.createAsk({
      namespace_id: ns, thread_id: 'th-sup', logical_task_id: 'lt-sup', step_id: 'sup-1',
      sender_agent_id: 'agent-d', recipient_agent_id: 'agent-a', sender_grant_id: gD1.grant.grant_id,
      question: 'Follows supersede chain',
    });
    store.createHandoff({
      namespace_id: ns, thread_id: 'th-sup', logical_task_id: 'lt-sup',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-b',
      to_grant_id: gB1Second.grant.grant_id, run_id: 'run-1', ttl_ms: 60_000,
    });
    expect(store.getAsk(askSup.ask.ask_id, ns)?.recipient_agent_id).toBe('agent-b');
    const hSup2 = store.createHandoff({
      namespace_id: ns, thread_id: 'th-sup', logical_task_id: 'lt-sup',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-c',
      to_grant_id: gC1.grant.grant_id, run_id: 'run-1', ttl_ms: 60_000,
    });
    expect(hSup2.reclaimed_asks).toBe(1);
    expect(store.getAsk(askSup.ask.ask_id, ns)?.recipient_agent_id).toBe('agent-c');
    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-b', recipient_grant_id: gB1Second.grant.grant_id, thread_id: 'th-sup' })).toBeNull();
    expect(store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-c', recipient_grant_id: gC1.grant.grant_id, thread_id: 'th-sup' })?.ask_id).toBe(askSup.ask.ask_id);

    // 5. reclaimHandoffAsksInTx deadlined expiry, timed-out reclaimable leased ask fail_count+1, and leased self-loop cancel
    const deadlinedAsk = store.createAsk({
      namespace_id: ns, thread_id: 'th-rc', logical_task_id: 'lt-rc', step_id: 'rc-dead',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a', sender_grant_id: gC1.grant.grant_id,
      question: 'deadlined', deadline_ms: clockMs + 3_000, ttl_ms: 120_000,
    });
    const timedOutReclaim = store.createAsk({
      namespace_id: ns, thread_id: 'th-rc', logical_task_id: 'lt-rc', step_id: 'rc-to',
      sender_agent_id: 'agent-c', recipient_agent_id: 'agent-a', sender_grant_id: gC1.grant.grant_id,
      question: 'timed out reclaimable', deadline_ms: clockMs + 60_000, ttl_ms: 120_000, max_fail_count: 3,
    });
    const leasedSelfLoop = store.createAsk({
      namespace_id: ns, thread_id: 'th-rc', logical_task_id: 'lt-rc', step_id: 'rc-sl',
      sender_agent_id: 'agent-d', recipient_agent_id: 'agent-a', sender_grant_id: gD1.grant.grant_id,
      question: 'leased self-loop when handed to D', deadline_ms: clockMs + 60_000, ttl_ms: 120_000,
    });
    store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-a', recipient_grant_id: gA1.grant.grant_id, thread_id: 'th-rc', lease_ms: 4_000 });
    store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-a', recipient_grant_id: gA1.grant.grant_id, thread_id: 'th-rc', lease_ms: 4_000 });
    store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'agent-a', recipient_grant_id: gA1.grant.grant_id, thread_id: 'th-rc', lease_ms: 30_000 });
    clockMs += 5_000;
    const hRc = store.createHandoff({
      namespace_id: ns, thread_id: 'th-rc', logical_task_id: 'lt-rc',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-d',
      to_grant_id: gD1.grant.grant_id, run_id: 'run-1', ttl_ms: 60_000,
    });
    expect(hRc.reclaimed_asks).toBe(1);
    expect(store.getAsk(deadlinedAsk.ask.ask_id, ns)?.status).toBe('expired');
    const rcRow = store.getAsk(timedOutReclaim.ask.ask_id, ns)!;
    expect(rcRow.status).toBe('queued');
    expect(rcRow.recipient_agent_id).toBe('agent-d');
    expect(rcRow.fail_count).toBe(1);
    expect(store.getAsk(leasedSelfLoop.ask.ask_id, ns)?.status).toBe('cancelled');

    // 6. RelayHandoffFSM active_expired x {complete, revoke, supersede} + completeHandoff negative paths
    const hExpC = store.createHandoff({
      namespace_id: ns, thread_id: 'th-hexp-c', logical_task_id: 'lt-hexp-c',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-d', to_grant_id: gD1.grant.grant_id, run_id: 'run-1', ttl_ms: 5_000,
    });
    const hExpR = store.createHandoff({
      namespace_id: ns, thread_id: 'th-hexp-r', logical_task_id: 'lt-hexp-r',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-d', to_grant_id: gD1.grant.grant_id, run_id: 'run-1', ttl_ms: 5_000,
    });
    const hExpS = store.createHandoff({
      namespace_id: ns, thread_id: 'th-hexp-s', logical_task_id: 'lt-hexp-s',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-d', to_grant_id: gD1.grant.grant_id, run_id: 'run-1', ttl_ms: 5_000,
    });
    // completeHandoff STALE_EPOCH on wrong expectedEpoch
    expectRelayError(() => store.completeHandoff(hExpC.handoff.handoff_id, { expectedEpoch: hExpC.handoff.policy_epoch + 1 }), 'STALE_EPOCH');
    const threadEpochBeforeExpR = store.getThreadState(ns, 'th-hexp-r')!.policy_epoch;
    clockMs += 6_000;

    expectRelayError(() => store.completeHandoff(hExpC.handoff.handoff_id), 'INVALID_TRANSITION');
    expectRelayError(() => store.revokeHandoff(hExpR.handoff.handoff_id), 'INVALID_TRANSITION');
    expect(store.getThreadState(ns, 'th-hexp-r')).toBeNull(); // thread also expired; epoch not bumped on expired handoff
    expect(threadEpochBeforeExpR).toBe(1);
    store.createHandoff({
      namespace_id: ns, thread_id: 'th-hexp-s', logical_task_id: 'lt-hexp-s',
      sender_agent_id: 'agent-d', recipient_agent_id: 'agent-c', to_grant_id: gC1.grant.grant_id, run_id: 'run-1', ttl_ms: 60_000,
    });

    const ro = new Database(dbPath, { readonly: true });
    try {
      expect(ro.prepare('SELECT status, completed_at_ms FROM relay_l1_handoffs WHERE handoff_id = ?').get(hExpC.handoff.handoff_id)).toEqual({ status: 'expired', completed_at_ms: null });
      expect(ro.prepare('SELECT status, revoked_at_ms FROM relay_l1_handoffs WHERE handoff_id = ?').get(hExpR.handoff.handoff_id)).toEqual({ status: 'expired', revoked_at_ms: null });
      expect(ro.prepare('SELECT status, revoked_at_ms FROM relay_l1_handoffs WHERE handoff_id = ?').get(hExpS.handoff.handoff_id)).toEqual({ status: 'expired', revoked_at_ms: null });
    } finally {
      ro.close();
    }

    // completeHandoff refuses revoked to_grant_id and completed handoff
    const gTemp = store.issueGrant({ namespace_id: ns, agent_id: 'agent-c', run_id: 'run-1', allowed_source_ids: ['src-c'] });
    const hRevGrant = store.createHandoff({
      namespace_id: ns, thread_id: 'th-rg', logical_task_id: 'lt-rg',
      sender_agent_id: 'agent-a', recipient_agent_id: 'agent-c', to_grant_id: gTemp.grant.grant_id, run_id: 'run-1', ttl_ms: 60_000,
    });
    store.revokeGrant(gTemp.grant.grant_id);
    expectRelayError(() => store.completeHandoff(hRevGrant.handoff.handoff_id), 'REVOKED');
    expectRelayError(() => store.completeHandoff(hRev.handoff.handoff_id), 'INVALID_TRANSITION');

    // 7. verifyLevel1Participation: multi-hop A->B->D, out-of-order rejection, IDEMPOTENT_REPLAY handoff rejection,
    //    revoked handoff rejection, namespace isolation, unbound distinctSources rejection, NaN dropped_for_run rejection
    const runV = async (name: string, emit: (sink: ReturnType<typeof createRelayAuditSink>) => void, droppedForRun = 0, reqSources = 1) => {
      const p = join(dir, `${name}.sqlite`);
      const s = createRelayAuditSink({ writer: createSqliteAuditWriter(p), maxBatchSize: 1, flushIntervalMs: 5, hmacSecret });
      emit(s);
      await s.close();
      return verifyLevel1Participation({
        run_id: 'run-v',
        expected_workers: [
          { worker_id: 'w-c', assignment_id: 'asgn-c' },
          { worker_id: 'w-d', assignment_id: 'asgn-d' },
        ],
        required_distinct_sources: reqSources,
        audit_records: readSqliteAuditRecords(p, { runId: 'run-v' }),
        dropped_for_run: droppedForRun,
        hmac_secret: hmacSecret,
      });
    };

    const emitReads = (s: ReturnType<typeof createRelayAuditSink>) => {
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-v', assignment_id: 'asgn-c', gbrain_source_id: 'src-c' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-v', assignment_id: 'asgn-d', gbrain_source_id: 'src-d' });
    };

    // 7a. 2-hop handoff A->B->D passes
    const multiHopOk = await runV('v-multihop', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-b', worker_id: 'w-d', sender_agent_id: 'w-b', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-2', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(multiHopOk.ok).toBe(true);

    // 7b. Out-of-order handoff (B->D before A->B) rejected
    const outOfOrder = await runV('v-ooo', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-b', worker_id: 'w-d', sender_agent_id: 'w-b', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-2', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(outOfOrder.ok).toBe(false);

    // 7c. IDEMPOTENT_REPLAY of pre-ask handoff rejected
    const replayHandoff = await runV('v-replay', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-pre', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'IDEMPOTENT_REPLAY', latency_ms: 1, peer_exchange_id: 'ho-pre', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(replayHandoff.ok).toBe(false);

    // 7d. Post-revoke reply rejected
    const revokedEdge = await runV('v-revoked', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-rev', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'admin', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/revoke', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-rev', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(revokedEdge.ok).toBe(false);

    // 7e. Cross-namespace handoff cannot authorize reply in another namespace
    const crossNs = await runV('v-crossns', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: nsOther, agent_id: 'w-a', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-ns', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(crossNs.ok).toBe(false);

    // 7f. Unbound/admin grant_id reads do NOT satisfy required_distinct_sources, and NaN dropped_for_run fails closed
    const unboundSrc = await runV('v-unbound', s => {
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-v', assignment_id: 'asgn-c', gbrain_source_id: 'src-c' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-v', assignment_id: 'asgn-d', gbrain_source_id: 'src-c' });
      s.record({ namespace_id: ns, agent_id: 'admin', worker_id: 'admin', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-v', gbrain_source_id: 'src-forged' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    }, 0, 2);
    expect(unboundSrc.ok).toBe(false);
    expect(unboundSrc.distinct_sources_read).toEqual(['src-c']);

    const nanDrops = await runV('v-nan', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    }, Number.NaN, 2);
    expect(nanDrops.ok).toBe(false);
    expect(nanDrops.reasons).toContain('audit_drops_detected');

    // 7g. Red-Team repro 1: H1(w-d -> w-b) active -> ask(w-c -> w-b) -> revokeHandoff(H1) returns ask to w-d -> w-d replies -> verified
    const revokeReturnOk = await runV('v-revoke-return', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-b', sender_agent_id: 'w-d', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-ret', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-b', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'admin', worker_id: 'w-b', sender_agent_id: 'w-d', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/revoke', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-ret', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(revokeReturnOk.ok).toBe(true);

    // 7h. Red-Team repro 2: ask(w-c -> w-a) -> H1(w-a -> w-b) -> H2(w-x -> w-d) supersedes H1 -> w-d replies (verified); superseded w-b reply rejected
    const supersedeTransferOk = await runV('v-sup-ok', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-s1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-x', worker_id: 'w-d', sender_agent_id: 'w-x', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-s2', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(supersedeTransferOk.ok).toBe(true);

    const supersededRogueRej = await runV('v-sup-rogue', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-r1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-x', sender_agent_id: 'w-a', recipient_agent_id: 'w-x', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-r2', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(supersededRogueRej.ok).toBe(false);

    // 7i. Completed handoff is NOT superseded by later unrelated handoff (active_handoff x complete)
    const completedNotSupersededOk = await runV('v-comp-ok', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-c1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'admin', worker_id: 'w-d', sender_agent_id: 'w-a', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/complete', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-c1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-x', worker_id: 'w-y', sender_agent_id: 'w-x', recipient_agent_id: 'w-y', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-c2', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(completedNotSupersededOk.ok).toBe(true);

    const completedNoStealRej = await runV('v-comp-nosteal', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-c3', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'admin', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/complete', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-c3', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-b', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-x', worker_id: 'w-d', sender_agent_id: 'w-x', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-c4', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(completedNoStealRej.ok).toBe(false);

    // 7j. Self-loop cancellation on handoff create (ask.sender === toPeer) & preserve direct sender->recipient ask on revoke
    const selfLoopCancelRej = await runV('v-selfloop-cancel', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-c', sender_agent_id: 'w-a', recipient_agent_id: 'w-c', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-sl1', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-sl2', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(selfLoopCancelRej.ok).toBe(false);

    const revokePreserveDirectOk = await runV('v-rev-direct', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-dir', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'admin', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/revoke', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-dir', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(revokePreserveDirectOk.ok).toBe(true);

    // 7k. Cross-namespace admin/handoff/complete and admin/handoff/revoke do not deactivate active handoff in ns
    const crossNsDeactivateIgnored = await runV('v-xns-deact', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-a', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-xns', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: nsOther, agent_id: 'admin', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/complete', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-xns', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: nsOther, agent_id: 'admin', worker_id: 'w-b', sender_agent_id: 'w-a', recipient_agent_id: 'w-b', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/revoke', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-xns', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-x', worker_id: 'w-d', sender_agent_id: 'w-x', recipient_agent_id: 'w-d', grant_id: 'admin', token_sha256: '0'.repeat(64), tool: 'admin/handoff/create', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ho-xns-sup', thread_id: 'th-1', run_id: 'run-v' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    });
    expect(crossNsDeactivateIgnored.ok).toBe(true);

    // 7l. NaN / negative required_distinct_sources fails closed
    const nanSources = await runV('v-nan-src', s => {
      emitReads(s);
      s.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gc', token_sha256: 'a'.repeat(64), tool: 'relay/ask', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-c' });
      s.record({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', sender_agent_id: 'w-c', recipient_agent_id: 'w-d', grant_id: 'gd', token_sha256: 'b'.repeat(64), tool: 'relay/reply', outcome: 'allow', code: 'OK', latency_ms: 1, peer_exchange_id: 'ex-1', thread_id: 'th-1', run_id: 'run-v', assignment_id: 'asgn-d' });
    }, 0, Number.NaN);
    expect(nanSources.ok).toBe(false);
    expect(nanSources.reasons).toContain('insufficient_distinct_sources');

    await auditSink.close();
  });

  test('Step 11 fixes: replyAsk cross-run audit/oracle isolation, handoff TTL expiry audit sync, poison-pill read projection, and non-finite quota guards', async () => {
    const dir = makeTmpDir();
    let clockMs = 1_767_000_000_000;
    const dbPath = join(dir, 'step11-fixes.sqlite');
    const auditDbPath = join(dir, 'step11-audit.sqlite');
    const hmacSecret = 'step11-hmac-secret-0123456789abcd';
    const auditSink = createRelayAuditSink({
      writer: createSqliteAuditWriter(auditDbPath),
      maxBatchSize: 1,
      flushIntervalMs: 5,
      hmacSecret,
    });
    // Non-finite quota/payload options fall back safely to defaults (never disable caps)
    const store = trackStore(createRelayStore({
      dbPath,
      auditSink,
      now: () => clockMs,
      quotas: { maxPerPrincipal: Number.NaN, maxPerNamespace: Number.POSITIVE_INFINITY, maxGlobal: Number.NaN },
      maxPayloadBytes: Number.NaN,
      maxFailCount: 1,
      defaultLeaseMs: 4_000,
    }));
    const ns = generateOpaqueId128();
    const gC = store.issueGrant({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', run_id: 'run-exp', assignment_id: 'asgn-c', allowed_source_ids: ['src-c'] });
    const gA = store.issueGrant({ namespace_id: ns, agent_id: 'w-a', worker_id: 'w-a', run_id: 'run-exp', assignment_id: 'asgn-a', allowed_source_ids: ['src-a'] });
    const gB = store.issueGrant({ namespace_id: ns, agent_id: 'w-b', worker_id: 'w-b', run_id: 'run-exp', assignment_id: 'asgn-b', allowed_source_ids: ['src-b'] });
    const gD = store.issueGrant({ namespace_id: ns, agent_id: 'w-d', worker_id: 'w-d', run_id: 'run-exp', assignment_id: 'asgn-d', allowed_source_ids: ['src-d'] });
    const gForeign = store.issueGrant({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', run_id: 'run-other', assignment_id: 'asgn-other', allowed_source_ids: ['src-c'] });

    // 1. replyAsk cross-run & grant-less SELF_PEER_FORBIDDEN oracle/audit-injection blocked with DENIED
    const ask = store.createAsk({
      namespace_id: ns, thread_id: 'th-exp-sync', logical_task_id: 'lt-exp-sync', step_id: 's1',
      sender_agent_id: 'w-c', recipient_agent_id: 'w-a', sender_grant_id: gC.grant.grant_id,
      question: 'Need handoff then expiry sync', deadline_ms: clockMs + 60_000, ttl_ms: 120_000,
    });
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: ask.ask.ask_id, responder_agent_id: 'w-c',
      expected_epoch: ask.ask.epoch, status: 'answered', text: 'unbound self-peer probe',
    }), 'DENIED');
    expectRelayError(() => store.replyAsk({
      namespace_id: ns, ask_id: ask.ask.ask_id, responder_agent_id: 'w-c',
      responder_grant_id: gForeign.grant.grant_id, expected_epoch: ask.ask.epoch, status: 'answered', text: 'cross-run self-peer probe',
    }), 'DENIED');
    await auditSink.flush();
    expect(readSqliteAuditRecords(auditDbPath, { runId: 'run-exp' }).filter(r => r.code === 'SELF_PEER_FORBIDDEN').length).toBe(0);
    expect(readSqliteAuditRecords(auditDbPath, { runId: 'run-other' }).filter(r => r.tool === 'relay/reply' || r.code === 'SELF_PEER_FORBIDDEN').length).toBe(0);

    // 2. Handoff TTL expiry emits admin/handoff/expire before admin/handoff/create so verifier stays synced with SQLite
    auditSink.record({ namespace_id: ns, agent_id: 'w-c', worker_id: 'w-c', grant_id: gC.grant.grant_id, token_sha256: 'a'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-exp', assignment_id: 'asgn-c', gbrain_source_id: 'src-c' });
    auditSink.record({ namespace_id: ns, agent_id: 'w-b', worker_id: 'w-b', grant_id: gB.grant.grant_id, token_sha256: 'b'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-exp', assignment_id: 'asgn-b', gbrain_source_id: 'src-b' });
    store.createHandoff({
      namespace_id: ns, thread_id: 'th-exp-sync', logical_task_id: 'lt-exp-sync',
      sender_agent_id: 'w-a', recipient_agent_id: 'w-b', to_grant_id: gB.grant.grant_id, run_id: 'run-exp', ttl_ms: 5_000,
    });
    clockMs += 6_000;
    // H1 expired; H2(w-x -> w-d) does NOT supersede H1 in SQLite and emits admin/handoff/expire before admin/handoff/create
    store.createHandoff({
      namespace_id: ns, thread_id: 'th-exp-sync', logical_task_id: 'lt-exp-sync',
      sender_agent_id: 'w-x', recipient_agent_id: 'w-d', to_grant_id: gD.grant.grant_id, run_id: 'run-exp', ttl_ms: 60_000,
    });
    const leasedByB = store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w-b', recipient_grant_id: gB.grant.grant_id, thread_id: 'th-exp-sync' })!;
    expect(leasedByB.ask_id).toBe(ask.ask.ask_id);
    store.replyAsk({
      namespace_id: ns, ask_id: leasedByB.ask_id, responder_agent_id: 'w-b',
      responder_grant_id: gB.grant.grant_id, expected_epoch: leasedByB.epoch, status: 'answered', text: 'Answered by B after H1 TTL',
    });
    await auditSink.flush();
    const persisted = readSqliteAuditRecords(auditDbPath, { runId: 'run-exp' });
    expect(persisted.some(r => r.tool === 'admin/handoff/expire')).toBe(true);
    const verdict = verifyLevel1Participation({
      run_id: 'run-exp',
      expected_workers: [
        { worker_id: 'w-c', assignment_id: 'asgn-c' },
        { worker_id: 'w-b', assignment_id: 'asgn-b' },
      ],
      required_distinct_sources: 2,
      audit_records: persisted,
      dropped_for_run: 0,
      hmac_secret: hmacSecret,
    });
    expect(verdict.ok).toBe(true);

    // 3. Poison-pill read projection in getAsk & listAsks before reclaimExpired runs
    const ppAsk = store.createAsk({
      namespace_id: ns, thread_id: 'th-pp-read', logical_task_id: 'lt-pp-read', step_id: 'pp-1',
      sender_agent_id: 'w-c', recipient_agent_id: 'w-b', sender_grant_id: gC.grant.grant_id,
      question: 'poison read projection', deadline_ms: clockMs + 60_000, ttl_ms: 120_000, max_fail_count: 1,
    });
    store.leaseAsk({ namespace_id: ns, recipient_agent_id: 'w-b', recipient_grant_id: gB.grant.grant_id, thread_id: 'th-pp-read', lease_ms: 4_000 });
    clockMs += 5_000;
    expect(store.getAsk(ppAsk.ask.ask_id, ns)?.status).toBe('expired');
    expect(store.listAsks({ namespace_id: ns, thread_id: 'th-pp-read', status: 'leased' })).toEqual([]);
    expect(store.listAsks({ namespace_id: ns, thread_id: 'th-pp-read', status: 'expired' }).map(a => a.ask_id)).toEqual([ppAsk.ask.ask_id]);

    // 4. Non-finite maxPayloadBytes still enforces RELAY_L1_MAX_PAYLOAD_BYTES cap
    expectRelayError(() => store.createAsk({
      namespace_id: ns, thread_id: 'th-cap', logical_task_id: 'lt-cap', step_id: 'cap-1',
      sender_agent_id: 'w-c', recipient_agent_id: 'w-b', sender_grant_id: gC.grant.grant_id,
      question: 'x'.repeat(RELAY_L1_MAX_PAYLOAD_BYTES + 1),
    }), 'PAYLOAD_TOO_LARGE');

    await auditSink.close();
  });
});
