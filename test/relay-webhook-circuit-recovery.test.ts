import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import * as transport from '../src/relay-session/net-guard-v2.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';
import { RELAY_V2_DEFAULT_HOST } from '../src/relay-session/types.ts';
import { D1_LOOPBACK_CIDRS } from '../src/relay-session/drivers/gateway-transport.ts';
import {
  createRelayV2Webhook, deliverDueWebhooksOnce, listRelayV2WebhookDeliveries,
  listRelayV2Webhooks, replayRelayV2WebhookDlq, setRelayV2WebhookStatus,
} from '../src/relay-session/webhooks.ts';

let store: RelayV2Store;
beforeAll(() => { store = openRelayV2Store({ dbPath: ':memory:' }); });
afterAll(() => store.close());

const netGuardPolicy = {
  allowedPrivateCidrs: D1_LOOPBACK_CIDRS, allowInsecureHttpForAllowedCidrs: true, blockLocalInterfaceIps: false,
};
const url = `http://${RELAY_V2_DEFAULT_HOST}`;

test('events during a circuit pause are recorded in the ledger and can be replayed', async () => {
  const now = Date.now();
  const ctrl = issueRelayV2Grant(store, { principal_id: 'controller', role: 'controller', require_route: 'loopback' }).grant;
  const worker = issueRelayV2Grant(store, {
    principal_id: 'worker', role: 'worker', bound_target_id: 'target',
    max_isolation_level: 'same_uid_advisory', worker_trust_tier: 'owner_only',
  }).grant;
  store.upsertTarget({
    target_id: 'target', grant_id: worker.grant_id, worker_incarnation_id: 'incarnation',
    label: 'Target', kind: 'local_host', isolation_level: 'same_uid_advisory', trust_tier: 'owner_only',
    can_enforce_approvals: true, allowed_workspace_roots: [], drivers: ['acp-stdio:codex'],
    harnesses: ['codex'], transport: 'worker_pull', status: 'online', meta: {},
  });
  const { session } = store.createSession({
    owner_principal_id: ctrl.principal_id, grant_id: ctrl.grant_id, title: 'Approvals',
    harness_id: 'codex', driver_id: 'acp-stdio:codex', lease_owner_target_id: 'target',
    idempotency_key: 'approvals', request_hash: '1'.repeat(64), workspace_handle: 'workspace',
    lease_expires_at: new Date(now + 60_000).toISOString(), expires_at: new Date(now + 86_400_000).toISOString(),
  });
  const subscribe = () => createRelayV2Webhook(store, {
    url, grant_id: ctrl.grant_id, event_kinds: ['approval.requested'], netGuardPolicy,
  }).webhook.webhook_id;
  const id = subscribe();
  const disabled = subscribe();
  setRelayV2WebhookStatus(store, disabled, 'disabled');
  const append = (start: number, count: number) => store.appendEvents(session.session_id, 1,
    Array.from({ length: count }, (_, i) => ({
      event_id: `approval-${start + i}`, kind: 'approval.requested' as const,
      ts: new Date(now).toISOString(), payload_json: JSON.stringify({ approval_id: String(start + i) }),
    })), { now: new Date(now) });
  const status = () => listRelayV2Webhooks(store).find(row => row.webhook_id === id)?.status;

  const receiver = spyOn(transport, 'pinnedOutboundRequest').mockImplementation(async opts => {
    const target = opts.preResolvedTarget!;
    opts.beforeConnect?.(target);
    const gate = opts.beforeWrite?.(target);
    if (gate && !gate.ok) throw new transport.NetGuardV2Error('pre_write_aborted', gate.reason);
    return { statusCode: 503, headers: {}, body: '', pinnedIp: RELAY_V2_DEFAULT_HOST, finalUrl: opts.url };
  });
  try {
    append(1, 12);
    await deliverDueWebhooksOnce(store, { now: () => now, netGuardPolicy });
    expect(status()).toBe('paused_circuit_open');
    append(13, 3);
    const recorded = listRelayV2WebhookDeliveries(store, { webhookId: id, limit: 200 }).filter(d => d.status !== 'delivered');
    expect(recorded).toHaveLength(15);
    expect(listRelayV2WebhookDeliveries(store, { webhookId: disabled })).toHaveLength(0);

    await deliverDueWebhooksOnce(store, { now: () => now + 60_000, netGuardPolicy });
    expect(listRelayV2WebhookDeliveries(store, { webhookId: id, status: 'dlq', limit: 200 }).length).toBeGreaterThanOrEqual(3);
    const replay = replayRelayV2WebhookDlq(store, { webhookId: id, now: new Date(now + 60_000) });
    expect(replay.replayed).toBeGreaterThanOrEqual(3);
    expect(status()).toBe('active');
  } finally {
    receiver.mockRestore();
  }
});
