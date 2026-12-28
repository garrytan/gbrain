/**
 * performSync reports SyncLockBusyError only when the source's own sync lock is held. A different lock held inside
 * the sync's work (a nested lease such as the cycle lock) propagates as the LockUnavailableError it is, so a caller
 * (onboard --propose, the sync job, the cycle) never reports it as "a sync is already running" for this source.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LockUnavailableError, syncLockId, tryAcquireDbLock } from '../src/core/db-lock.ts';
import { SyncLockBusyError } from '../src/core/sync-lock.ts';
import * as incremental from '../src/commands/sync/incremental.ts';
import { performSync } from '../src/commands/sync/perform.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('a nested lock held inside the sync work is not wrapped as this source\'s sync lock being busy', async () => {
  const inner = spyOn(incremental, 'performSyncInner').mockImplementation(async () => { throw new LockUnavailableError('gbrain-cycle'); });
  try {
    const err = await performSync(engine, { sourceId: 'default', noEmbed: true } as never).then(() => null, e => e);
    expect(err).toBeInstanceOf(LockUnavailableError);
    expect(err).not.toBeInstanceOf(SyncLockBusyError);
    expect((err as LockUnavailableError).lockId).toBe('gbrain-cycle');
  } finally { inner.mockRestore(); }
});

test('the source\'s own sync lock held by another run is SyncLockBusyError with that lock key', async () => {
  const held = await tryAcquireDbLock(engine, syncLockId('default'), 5);
  expect(held).not.toBeNull();
  try {
    const err = await performSync(engine, { sourceId: 'default', noEmbed: true } as never).then(() => null, e => e);
    expect(err).toBeInstanceOf(SyncLockBusyError);
    expect((err as SyncLockBusyError).lockKey).toBe(syncLockId('default'));
  } finally { await held!.release(); }
});
