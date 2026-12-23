/**
 * Protects: a Relay webhook whose receiver was away for a while gets every event once it is back.
 * Fails when: a paused subscription stops recording events, spends the attempts of waiting events, never tries again,
 * or when one its owner turned off sends or records anything.
 * Seams: the real store and dispatcher, a local HTTP receiver that can be switched off, and a clock moved by hand.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import { openRelayV2Store } from '../src/relay-session/store.ts';
import {
  createRelayV2Webhook,
  deliverDueWebhooksOnce,
  enqueueWebhookDeliveriesForEventInTx,
  listRelayV2WebhookDeliveries,
  listRelayV2Webhooks,
  setRelayV2WebhookStatus,
} from '../src/relay-session/webhooks.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'rv2-webhook-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
  cleanups.push(() => store.close());
  const receiver = { answer: (_seq: number) => 200, requests: 0, got: [] as number[], paths: [] as string[], during: async (_path: string) => {} };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const { data } = (await req.json()) as { data: { seq: number } };
      const { pathname } = new URL(req.url);
      receiver.requests++;
      receiver.paths.push(pathname);
      await receiver.during(pathname);
      const status = pathname.startsWith('/down') ? 503 : receiver.answer(data.seq);
      if (status === 200) receiver.got.push(data.seq);
      return new Response('', { status });
    },
  });
  cleanups.push(() => server.stop(true));
  const policy = { allowedPrivateCidrs: ['127.0.0.1/32'], allowInsecureHttpForAllowedCidrs: true };
  const { grant } = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'controller' });
  const worker = issueRelayV2Grant(store, { principal_id: 'worker-example', role: 'worker', bound_target_id: 'worker-one', max_isolation_level: 'same_uid_advisory', worker_trust_tier: 'standard' });
  store.upsertTarget({
    target_id: 'worker-one', grant_id: worker.grant.grant_id, label: 'Worker', kind: 'local_host', isolation_level: 'same_uid_advisory', trust_tier: 'standard', can_enforce_approvals: false,
    allowed_workspace_roots: [], worker_incarnation_id: 'inc-1', drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }], harnesses: ['codex'], transport: 'worker_pull', status: 'online',
  });
  const { session } = store.createSession({
    owner_principal_id: 'alice-example', grant_id: grant.grant_id, lease_owner_target_id: 'worker-one', harness_id: 'codex', driver_id: 'acp-stdio:codex', title: 'Webhook', approval_policy: 'harness_default',
    lease_expires_at: new Date(Date.now() + 86_400_000).toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), idempotency_key: 'wh', request_hash: 'wh', workspace_handle: 'default', workspace_meta: {},
  });
  const addHook = (url: string) => createRelayV2Webhook(store, { grant_id: grant.grant_id, url, event_kinds: ['approval.requested'], netGuardPolicy: policy }).webhook.webhook_id;
  const local = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const hook = addHook(local('/hook'));
  let now = Date.now();
  let seq = 0;
  return {
    store, receiver, hook, addHook, local,
    advance: (ms: number) => { now += ms; },
    emit: (count: number) => {
      let recorded = 0;
      for (let i = 0; i < count; i++) {
        seq++;
        recorded += store.runInImmediateTx(() => enqueueWebhookDeliveriesForEventInTx(store, {
          sessionId: session.session_id, eventSeq: seq, eventId: 'ev_' + seq, eventKind: 'approval.requested', eventTs: new Date(now).toISOString(), leaseEpoch: 1, redacted: false, payloadJson: '{}', nowMs: now,
        }));
      }
      return recorded;
    },
    tick: (opts: { lookupAll?: () => Promise<never> } = {}) => deliverDueWebhooksOnce(store, { now: () => now, netGuardPolicy: policy, ...opts }),
    status: () => listRelayV2Webhooks(store, { includeDisabled: true }).find((w) => w.webhook_id === hook)!.status,
    deliveries: () => listRelayV2WebhookDeliveries(store, { webhookId: hook, limit: 200 }),
  };
}

test('events before and during a pause all arrive once the receiver is back', async () => {
  const t = setup();
  t.receiver.answer = () => 503;
  expect(t.emit(12)).toBe(12);
  await t.tick();
  expect(t.status()).toBe('paused_circuit_open');
  expect(t.receiver.requests).toBe(10);
  expect(t.emit(3)).toBe(3);
  expect(t.deliveries().map((d) => d.status)).toEqual(Array(15).fill('pending'));

  t.receiver.answer = () => 200;
  await t.tick();
  expect(t.receiver.got).toEqual([]);
  t.advance(5_001);
  await t.tick();
  expect(t.receiver.got).toHaveLength(1);
  expect(t.status()).toBe('active');
  await t.tick();
  expect([...t.receiver.got].sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
});

test('a long outage costs one request per wait, longer each time, and no event its attempts', async () => {
  const t = setup();
  t.receiver.answer = () => 503;
  t.emit(12);
  await t.tick();
  const attempts = () => t.deliveries().map((d) => d.attempts).sort().join('');
  expect(attempts()).toBe('001111111111');
  for (const wait of [5_000, 30_000, 120_000, 600_000, 600_000, 600_000, 600_000]) {
    const before = t.receiver.requests;
    t.advance(wait - 1);
    await t.tick();
    expect(t.receiver.requests).toBe(before);
    t.advance(2);
    await t.tick();
    await t.tick();
    expect(t.receiver.requests).toBe(before + 1);
  }
  expect(attempts()).toBe('001111111111');
  expect(t.deliveries().every((d) => d.status === 'pending')).toBe(true);
  t.receiver.answer = () => 200;
  t.advance(600_001);
  await t.tick();
  await t.tick();
  expect(t.receiver.got).toHaveLength(12);
});

test('an event the receiver always refuses does not hold up the others', async () => {
  const t = setup();
  t.receiver.answer = () => 503;
  t.emit(10);
  await t.tick();
  t.receiver.answer = (seq) => (seq === 1 ? 500 : 200);
  for (let i = 0; i < 12; i++) {
    t.advance(600_001);
    await t.tick();
  }
  expect(t.receiver.got.sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(t.status()).toBe('active');
  expect(t.deliveries().filter((d) => d.status === 'dlq').map((d) => d.attempts)).toEqual([5]);
});

test('a subscription its owner turned off records and sends nothing, also when a try is under way', async () => {
  const t = setup();
  t.receiver.answer = () => 503;
  t.emit(11);
  await t.tick();
  t.receiver.answer = () => 200;
  t.receiver.during = async () => { setRelayV2WebhookStatus(t.store, t.hook, 'disabled'); };
  t.advance(5_001);
  await t.tick();
  expect(t.receiver.got).toHaveLength(1);
  expect(t.status()).toBe('disabled');
  expect(t.emit(2)).toBe(0);
  t.advance(600_001);
  await t.tick();
  expect(t.receiver.got).toHaveLength(1);
  expect(t.status()).toBe('disabled');
});

test('paused receivers that hang neither starve a healthy one nor make it get an event twice', async () => {
  const t = setup();
  for (let i = 0; i < 6; i++) {
    const down = t.addHook(t.local('/down' + i));
    t.store.prepareStatement("UPDATE relay_v2_webhooks SET status = 'paused_circuit_open', consecutive_failures = 10 WHERE webhook_id = ?").run(down);
  }
  t.emit(1);
  t.receiver.during = async (path) => {
    if (path.startsWith('/down')) return t.advance(28_000);
    t.advance(4_000);
    await t.tick();
  };
  await t.tick();
  expect(t.receiver.paths.filter((p) => p === '/hook')).toHaveLength(1);
  expect(t.receiver.got).toEqual([1]);

  t.receiver.during = async () => {};
  for (let i = 0; i < 6; i++) await t.tick();
  expect(new Set(t.receiver.paths.filter((p) => p.startsWith('/down'))).size).toBe(6);
  expect(t.receiver.paths.filter((p) => p === '/hook')).toHaveLength(1);
});

test('when the name of the receiver stops resolving, the events behind the pause keep their attempts', async () => {
  const t = setup();
  setRelayV2WebhookStatus(t.store, t.hook, 'disabled');
  const named = t.addHook('https://hook.example/relay');
  t.emit(12);
  t.store.prepareStatement('UPDATE relay_v2_webhook_deliveries SET attempts = 4 WHERE event_seq > 10').run();
  let lookups = 0;
  await t.tick({ lookupAll: async () => { lookups++; throw new Error('EAI_AGAIN'); } });
  expect(lookups).toBe(10);
  const rows = listRelayV2WebhookDeliveries(t.store, { webhookId: named });
  expect(rows.filter((d) => d.event_seq > 10).map((d) => [d.status, d.attempts])).toEqual([['pending', 4], ['pending', 4]]);
  expect(listRelayV2Webhooks(t.store).find((w) => w.webhook_id === named)).toMatchObject({ status: 'paused_circuit_open', consecutive_failures: 10 });
});
