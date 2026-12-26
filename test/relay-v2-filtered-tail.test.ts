import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { createLocalDriverBridge, MockDriver } from '../src/relay-session/drivers/mock-driver.ts';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import { executeRelayV2Tool, RelayV2PubSub } from '../src/relay-session/operations.ts';
import { handleSessionEventsRequest, RelayV2SseTracker } from '../src/relay-session/sse.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';

let store: RelayV2Store;
let bridge: Awaited<ReturnType<typeof createLocalDriverBridge>>;

beforeAll(async () => {
  store = openRelayV2Store({ dbPath: ':memory:', env: {} });
  bridge = await createLocalDriverBridge({ store, driver: new MockDriver() });
});

afterAll(async () => {
  await bridge.close();
  store.close();
});

test.each(['session_tail', 'poll'])('%s waits only after exhausting filtered pages', async (surface) => {
  const { grant } = issueRelayV2Grant(store, { principal_id: 'controller', role: 'admin', require_route: 'loopback' });
  const started = await executeRelayV2Tool({
    store, grant, toolName: 'session_start', driverBridges: new Map([[bridge.target_id, bridge]]),
    args: { harness: 'mock', prompt: 'tail', idempotency_key: surface },
  });
  expect(started.ok).toBe(true);
  const sessionId = String(started.data!.session_id);
  const cursor = store.getSession(sessionId)!.last_seq;
  const pubsub = new RelayV2PubSub();
  const waits = spyOn(pubsub, 'subscribeSession');

  async function read(afterSeq: number) {
    const args = { session_id: sessionId, kinds: ['message.complete'], limit: 1, wait_ms: 100, after_seq: afterSeq };
    if (surface === 'session_tail') {
      const result = await executeRelayV2Tool({ store, grant, pubsub, toolName: 'session_tail', args });
      expect(result.ok).toBe(true);
      return result.data!;
    }
    const query = new URLSearchParams({
      mode: 'poll', kinds: args.kinds.join(','), limit: String(args.limit),
      wait_ms: String(args.wait_ms), after_seq: String(afterSeq),
    });
    const response = await handleSessionEventsRequest({
      req: new Request('relay:events?' + query), store, grant, pubsub, sessionId, tracker: new RelayV2SseTracker(),
    });
    expect(response.status).toBe(200);
    return await response.json() as Record<string, unknown>;
  }

  const ts = new Date().toISOString();
  const delta = { event_id: 'first', ts, kind: 'message.delta' as const, payload_json: '{"delta":"a"}' };
  store.appendEvents(sessionId, 1, [delta]);
  const pending = read(cursor);
  expect(waits).toHaveBeenCalledTimes(1);
  store.appendEvents(sessionId, 1, [
    { ...delta, event_id: 'second' },
    { event_id: 'answer', ts, kind: 'message.complete', payload_json: '{"text":"aa"}' },
  ]);
  pubsub.notifySession(sessionId);

  const first = await pending;
  expect(first).toMatchObject({ events: [], next_after_seq: cursor + 1, has_more: true });
  const second = await read(Number(first.next_after_seq));
  expect(second).toMatchObject({ events: [], next_after_seq: cursor + 2, has_more: true });
  const last = await read(Number(second.next_after_seq));
  expect(last).toMatchObject({ events: [{ kind: 'message.complete' }], has_more: false });
  expect(waits).toHaveBeenCalledTimes(1);
});
