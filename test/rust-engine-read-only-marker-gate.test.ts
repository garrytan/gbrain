/**
 * Classification regression only: real RustEngine admission/transactions over an explicit in-memory addon double.
 * No native module, persisted brain, configured brain, owner socket or filesystem store is opened.
 * The double records dispatch; it does not establish native SQLSTATE/storage semantics.
 */
import { expect, test } from 'bun:test';
import { RustEngine } from '../src/core/rust-engine.ts';
import { openRustStore, type RustStore } from '../src/core/rust-engine/store.ts';
import { READ_MEMBERS, WRITE_MEMBERS } from '../src/core/rust-engine/member-access.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('markTransactionReadOnly is explicitly WRITE, not an ordinary snapshot read', () => {
  expect(WRITE_MEMBERS.has('markTransactionReadOnly')).toBe(true);
  expect(READ_MEMBERS.has('markTransactionReadOnly')).toBe(false);
});

test('markTransactionReadOnly waits for an open nested transaction before mutating its parent transaction', async () => {
  const events: string[] = [];
  class Pool { async shutdown() {} }
  class Brain {
    isOpen = false;
    async open() { this.isOpen = true; }
    async close() { this.isOpen = false; }
    async beginTransaction() { events.push('begin'); }
    async commitTransaction() { events.push('commit'); }
    async rollbackTransaction() { events.push('rollback'); }
    async clearWriteTrust() {}
    async readWriteTrust(names: string[]) { return names.map(() => null); }
    async savepoint() { events.push('savepoint'); return 1; }
    async releaseSavepoint() { events.push('release-savepoint'); }
    async setTransactionReadOnly() { events.push('mark-read-only'); }
    async getConfig() { events.push('read-control'); return null; }
  }
  const addon = { Pool, Brain };
  const store = await openRustStore(addon, '/var/tmp/unused-marker-classification-double');
  class Shell extends RustEngine {
    override openStore(_member: string): RustStore { return store; }
  }
  const engine = new Shell({ addon, databasePath: '/var/tmp/unused-marker-classification-double' });
  const entered = deferred();
  const release = deferred();
  try {
    await engine.transaction(async parent => {
      const child = parent.transaction(async () => {
        events.push('child-held'); entered.resolve(); await release.promise;
      });
      await entered.promise;
      const marker = parent.markTransactionReadOnly();
      marker.catch(() => undefined);
      try {
        // A known read completes on this same clone while the marker must queue behind its child.
        expect(await parent.getConfig('control')).toBeNull();
        expect(events).toEqual(['begin', 'savepoint', 'child-held', 'read-control']);
        // Root admission is conservative too; the transaction clone bypasses that root gate correctly.
        expect(engine._writeWouldWait('markTransactionReadOnly')).not.toBeNull();
        expect(engine._writeWouldWait('getConfig')).toBeNull();
      } finally {
        release.resolve();
        await Promise.allSettled([child, marker]);
      }
      await marker;
      expect(events).toEqual(['begin', 'savepoint', 'child-held', 'read-control', 'release-savepoint', 'mark-read-only']);
    });
    expect(events.at(-1)).toBe('commit');
    expect(events.filter(event => event === 'mark-read-only')).toHaveLength(1);
    expect(engine._writeWouldWait('markTransactionReadOnly')).toBeNull();
  } finally {
    release.resolve();
    await engine.disconnect();
    await store.close();
  }
});
