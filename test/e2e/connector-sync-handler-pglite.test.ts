/**
 * connector-sync-handler e2e (PGLite) — the minion handler contract:
 * single-flight lock (defer on contention), terminal auth_required
 * returned (not thrown), and lock released so a later job proceeds.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { makeConnectorSyncHandler, connectorSyncLockId } from '../../src/core/minions/handlers/connector-sync.ts';
import { tryAcquireDbLock } from '../../src/core/db-lock.ts';
import type { MinionJobContext } from '../../src/core/minions/types.ts';
import { JobDeferredError } from '../../src/core/minions/errors.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { buildConnectorSyncJobPayload } from '../../src/core/connectors/job-payload.ts';

let engine: PGLiteEngine;
let tmp: string;
let prevHome: string | undefined;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => {
  await engine.disconnect();
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.GBRAIN_HOME;
  else process.env.GBRAIN_HOME = prevHome;
});
beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_jobs', []);
  await engine.executeRaw("DELETE FROM config WHERE key LIKE 'connectors.%'", []);
  tmp = mkdtempSync(join(tmpdir(), 'gb-conn-handler-'));
  prevHome = process.env.GBRAIN_HOME;
  process.env.GBRAIN_HOME = tmp; // no credential on disk → runConnectorSync returns auth_required
  // clean any connector env creds from the ambient environment
  delete process.env.GBRAIN_CONNECTOR_CHATGPT_COOKIE;
  delete process.env.GBRAIN_CONNECTOR_CHATGPT_TOKEN;
});

function fakeJob(data: Record<string, unknown>): MinionJobContext {
  return {
    id: 1,
    name: 'connector-sync',
    data,
    attempts_made: 0,
    signal: new AbortController().signal,
    shutdownSignal: new AbortController().signal,
    deadlineAtMs: null,
    updateProgress: async () => {},
    updateTokens: async () => {},
    log: async () => {},
    isActive: async () => true,
    readInbox: async () => [],
  } as unknown as MinionJobContext;
}

describe('connector-sync handler', () => {
  test('reuses only identical live, delayed or waiting syncs, never an expired lease or a completed row', async () => {
    const queue = new MinionQueue(engine);
    const payload = buildConnectorSyncJobPayload({ provider: 'chatgpt', sourceId: 'work-src' });
    const submit = (data = payload) => queue.add('connector-sync', data, { coalesce_params: true, coalesce_nonterminal: true });
    const first = await submit();
    expect(await submit()).toMatchObject({ id: first.id, coalesced: true });
    for (const change of [{ sourceId: 'other-src' }, { provider: 'claude' as const }, { windowDays: 0 }, { embed: true },
      { limit: 1 }, { maxRequests: 5 }, { deadlineSec: 20 }, { full: true }, { explicit: true }]) {
      expect((await submit(buildConnectorSyncJobPayload({ ...payload, ...change }))).id).not.toBe(first.id);
    }
    await engine.executeRaw("UPDATE minion_jobs SET status = 'delayed' WHERE id = $1", [first.id]);
    expect(await submit()).toMatchObject({ id: first.id, coalesced: true });
    await engine.executeRaw("UPDATE minion_jobs SET status = 'active', claim_generation = claim_generation + 1, lock_until = now() + interval '5 minutes' WHERE id = $1", [first.id]);
    expect(await submit()).toMatchObject({ id: first.id, coalesced: true });
    await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 minute' WHERE id = $1", [first.id]);
    const fresh = await submit();
    expect(fresh.id).not.toBe(first.id);
    await engine.executeRaw("UPDATE minion_jobs SET status = 'completed' WHERE id = $1", [fresh.id]);
    expect((await submit()).id).not.toBe(fresh.id);
  });

  test('bad provider → parseParams throws', async () => {
    const handler = makeConnectorSyncHandler(engine);
    await expect(handler(fakeJob({ provider: 'bogus' }))).rejects.toThrow(/invalid provider/i);
  });

  test('no credential → returns auth_required (NOT thrown), releases the lock', async () => {
    // #7515: a scheduled job runs only while auto_sync is on (test/connectors-hardening-7515.test.ts pins the skip).
    await engine.setConfig('connectors.chatgpt.auto_sync', 'true');
    const handler = makeConnectorSyncHandler(engine);
    const r = (await handler(fakeJob({ provider: 'chatgpt', sourceId: 'default' }))) as { status: string };
    expect(r.status).toBe('auth_required');
    // Lock must be released: a fresh acquire of the same id succeeds.
    const relock = await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 5);
    expect(relock).not.toBeNull();
    await relock!.release();
  });

  test('lock contention defers another source, but never a disabled scheduled job', async () => {
    const held = await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 5);
    expect(held).not.toBeNull();
    try {
      const handler = makeConnectorSyncHandler(engine, { lockContentionRetryMs: () => 250 });
      const result = handler(fakeJob({ provider: 'chatgpt', sourceId: 'work-src', explicit: true }));
      await expect(result).rejects.toBeInstanceOf(JobDeferredError);
      await expect(result).rejects.toMatchObject({ reason: 'provider_sync_in_progress', retryInMs: 250 });
      await engine.setConfig('connectors.chatgpt.auto_sync', 'false');
      expect(await handler(fakeJob({ provider: 'chatgpt' }))).toMatchObject({ status: 'skipped', reason: 'auto_sync_off' });
    } finally {
      await held!.release();
    }
  });
});
