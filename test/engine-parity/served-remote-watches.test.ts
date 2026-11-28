/**
 * BrainEngine parity: the member read behind a remote list_watches over the served wire (listWakeWatches), called through
 * dispatchToolCall with a remote caller.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) a remote caller's
 *    list_watches answers its own watches, newest first, and nothing else: an empty list before it watches anything, and
 *    after two watches of its own (a job and a write request) plus one that another principal holds, exactly its two.
 *  - Regression: on the served arm listWakeWatches was not on OWNER_IPC_REMOTE_TYPED_READS, so a remote list_watches ended in
 *    a typed engine_capability_missing refusal at that member, empty or not.
 *  - Why existing coverage misses it: wakeshift.serial.test.ts runs on PGLite only; no parity file called list_watches.
 *  - Seam: the Wakeshift runtime is switched on through a temporary GBRAIN_HOME (config.json and a 0600 wakeshift.key); no
 *    network call is made, because list_watches only reads the table. Watches are seeded with openWakeWatch (a setup write
 *    outside any remote caller). Watch ids, times and the generated wake user are left out of the returned values.
 */
import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms, recordingEngine } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { encodeWakeshiftKey } from '../../src/core/wakeshift/client.ts';
import { resetWakeshiftEnvKeyForTests } from '../../src/core/wakeshift/config.ts';
import { JOB_FINISHED, WRITE_SETTLED } from '../../src/core/wakeshift/events.ts';
import { STDIO, remoteCall } from './served-remote-read-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const REQUEST = 'b0000000-0000-4000-8000-0000000000d1';

/** Runs `fn` with the Wakeshift runtime on in a throwaway home: enabled in config.json, a 0600 key file. */
async function withWakeshift<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-watches-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', wakeshift: { enabled: true, url: 'http://127.0.0.1:9' } }), { mode: 0o600 });
  writeFileSync(join(home, '.gbrain', 'wakeshift.key'), `${encodeWakeshiftKey(Buffer.alloc(32, 9))}\n`, { mode: 0o600 });
  chmodSync(join(home, '.gbrain', 'wakeshift.key'), 0o600);
  try {
    return await withEnv({ GBRAIN_HOME: home, WAKESHIFT_API_KEY: undefined }, async () => { resetWakeshiftEnvKeyForTests(); return await fn(); });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const CLIENT = 'watcher-example-client';
/** A remote HTTP caller whose credential the verifier bound to no member (`member: null`), so the caller's identity needs no member read. */
const CALLER = { ...STDIO, transport: 'http', auth: { token: 'watcher-example-token', clientId: CLIENT, principal: { kind: 'oauth_client', id: CLIENT }, member: null,
  scopes: ['read', 'write'], sourceId: 'default' } };

const watch = (principalId: string, event: string, target: string, sub: string) => ({
  event, target, targetRef: null, principalKind: 'oauth_client' as const, principalId, memberId: null,
  wakeUser: createHash('sha256').update(principalId).digest('hex').slice(0, 32), wsSubscriptionId: sub, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});

/** The recording proxy: the members called and the typed refusals. */
function watched(engine: BrainEngine) {
  const calls = new Set<string>();
  const refusals: unknown[] = [];
  return { engine: recordingEngine(engine, calls, refusals), calls, refused: () => refusals.map(e => String((e as { message?: unknown }).message ?? e).slice(0, 120)) };
}

const view = (reply: Awaited<ReturnType<typeof remoteCall>>) => ({
  error: reply.error,
  watches: ((reply.body.watches ?? []) as Array<Record<string, any>>).map(w => ({ event: w.event, target: w.target, state: w.state, job: w.job, request_id: w.request_id })),
});

parityTest('a remote list_watches answers an empty list for a caller that watches nothing', {
  methods: ['listWakeWatches'], timeout: 240_000,
}, async (engine: BrainEngine) => withWakeshift(async () => {
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'list_watches', {}, CALLER);
  const out = { ...view(reply), refused: w.refused() };
  expect(out).toEqual({ error: false, watches: [], refused: [] });
  expect(w.calls.has('listWakeWatches')).toBe(true);
  return out;
}));

parityTest('a remote list_watches answers the caller\'s own watches and none another principal holds', {
  methods: ['listWakeWatches', 'openWakeWatch'], timeout: 240_000,
}, async (engine: BrainEngine) => withWakeshift(async () => {
  await engine.openWakeWatch(watch(CLIENT, JOB_FINISHED, '7', 'sub-job'));
  await engine.openWakeWatch(watch(CLIENT, WRITE_SETTLED, REQUEST, 'sub-request'));
  await engine.openWakeWatch(watch('someone-else', JOB_FINISHED, '9', 'sub-other'));
  const w = watched(engine);
  const reply = await remoteCall(w.engine, 'list_watches', {}, CALLER);
  const out = { ...view(reply), refused: w.refused() };
  expect(out).toEqual({
    error: false, refused: [],
    watches: [
      { event: WRITE_SETTLED, target: REQUEST, state: 'open', job: undefined, request_id: REQUEST },
      { event: JOB_FINISHED, target: '7', state: 'open', job: 7, request_id: undefined },
    ],
  });
  expect(w.calls.has('listWakeWatches')).toBe(true);
  return out;
}));
