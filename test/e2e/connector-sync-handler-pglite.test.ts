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
import { connectorSourceKey } from '../../src/core/connectors/config-keys.ts';
import { saveCredential } from '../../src/core/connectors/credentials.ts';
import { chatgptHandler, newFixtureState, startFixture } from '../fixtures/connectors/fixture-server.ts';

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

  test('scheduled handler run resumes an active repair with inherited bounds and clears it on clean finish', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const srv = startFixture(chatgptHandler(newFixtureState([
      { id: 'sched-1', title: 'Sched 1', createTime: nowSec - 200, updateTime: nowSec - 200, turns: [{ role: 'user', text: 'hi 1' }, { role: 'assistant', text: 'ok 1' }] },
      { id: 'sched-2', title: 'Sched 2', createTime: nowSec - 100, updateTime: nowSec - 100, turns: [{ role: 'user', text: 'hi 2' }, { role: 'assistant', text: 'ok 2' }] },
    ])));
    try {
      await engine.setConfig('connectors.chatgpt.auto_sync', 'true');
      saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-sched', savedAt: new Date(0).toISOString() });
      const repairKey = connectorSourceKey('chatgpt', 'default', 'repair');
      await engine.setConfig(repairKey, JSON.stringify({
        version: 1,
        repairId: 'r-sched-1',
        provider: 'chatgpt',
        sourceId: 'default',
        mode: 'full',
        startedAt: new Date(0).toISOString(),
        completed: {},
        failedInRepair: {},
        bounds: { limit: 1 },
        consecutiveNoProgress: 0,
      }));

      const handler = makeConnectorSyncHandler(engine, {
        baseUrlOverride: srv.baseUrl,
        sleep: async () => {},
        runIngest: async (_eng, ingestOpts) => ({
          files: [{ path: ingestOpts.paths[0], format: 'chatgpt', sessions: [{ sessionId: 'sched-2', pagesImported: 1, skipped: false }, { sessionId: 'sched-1', pagesImported: 1, skipped: false }], skippedLines: 0, truncated: false, drift: false }],
          pages: { imported: 1, skipped: 0, errored: 0 },
          redactions: 0, partsDeleted: 0, cleanScan: true, driftFiles: 0,
        }) as never,
      });

      const r1 = (await handler(fakeJob(buildConnectorSyncJobPayload({ provider: 'chatgpt', sourceId: 'default' })))) as { fetched: number; repair_active?: boolean };
      expect(r1.fetched).toBe(1);
      expect(r1.repair_active).toBe(true);
      const mid = JSON.parse((await engine.getConfig(repairKey))!) as { completed: Record<string, string> };
      expect(Object.keys(mid.completed)).toHaveLength(1);

      const r2 = (await handler(fakeJob(buildConnectorSyncJobPayload({ provider: 'chatgpt', sourceId: 'default' })))) as { fetched: number; repair_active?: boolean; status: string };
      expect(r2.fetched).toBe(1);
      expect(r2.status).toBe('success');
      expect(r2.repair_active).toBe(false);
      expect(await engine.getConfig(repairKey)).toBe('');
    } finally {
      srv.stop();
    }
  });

  test('scheduled handler run falls back to incremental sync when repair is stalled without erasing the stored repair', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const srv = startFixture(chatgptHandler(newFixtureState([
      { id: 'fresh-1', title: 'Fresh 1', createTime: nowSec - 60, updateTime: nowSec - 60, turns: [{ role: 'user', text: 'fresh' }, { role: 'assistant', text: 'reply' }] },
    ])));
    try {
      await engine.setConfig('connectors.chatgpt.auto_sync', 'true');
      saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-stalled', savedAt: new Date(0).toISOString() });
      const repairKey = connectorSourceKey('chatgpt', 'default', 'repair');
      const stalledRaw = JSON.stringify({
        version: 1,
        repairId: 'r-stalled-1',
        provider: 'chatgpt',
        sourceId: 'default',
        mode: 'full',
        startedAt: new Date(0).toISOString(),
        completed: {},
        failedInRepair: {},
        bounds: { maxRequests: 1 },
        consecutiveNoProgress: 2,
      });
      await engine.setConfig(repairKey, stalledRaw);

      const handler = makeConnectorSyncHandler(engine, {
        baseUrlOverride: srv.baseUrl,
        sleep: async () => {},
        runIngest: async (_eng, ingestOpts) => ({
          files: [{ path: ingestOpts.paths[0], format: 'chatgpt', sessions: [{ sessionId: 'fresh-1', pagesImported: 1, skipped: false }], skippedLines: 0, truncated: false, drift: false }],
          pages: { imported: 1, skipped: 0, errored: 0 },
          redactions: 0, partsDeleted: 0, cleanScan: true, driftFiles: 0,
        }) as never,
      });

      const res = (await handler(fakeJob(buildConnectorSyncJobPayload({ provider: 'chatgpt', sourceId: 'default' })))) as { status: string; fetched: number; repair_stalled?: boolean; hint?: string };
      expect(res.status).toBe('success');
      expect(res.fetched).toBe(1);
      expect(res.repair_stalled).toBe(true);
      expect(res.hint).toContain('--cancel-repair');
      expect(await engine.getConfig(repairKey)).toBe(stalledRaw);
    } finally {
      srv.stop();
    }
  });
});
