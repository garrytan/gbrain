/**
 * C1 carry, LW-1 slot (EMBER-c1-090 G-a): a brain's pending local-writer registrations live in a slot on the engine, not
 * in module state (check:core-world-reads). Reading them must never add that slot, and an engine that cannot hold it (a
 * frozen, sealed or non-extensible engine) still registers its writer: at once, as before LW-1.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: registerLocalWriterValue on an existing matching row, pendingWriterRow and unstoredPendingWriters change
 *    nothing on the engine object; deferLocalWriterRegistration leaves the row pending on an extensible engine and
 *    inserts it at once on one that is not.
 *  - Engine: a plain in-memory LocalWriterEngine (the three members identity.ts reads); no database, so one arm.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  deferLocalWriterRegistration, pendingWriterRow, registerLocalWriterValue, unstoredPendingWriters,
  type LocalRegistration,
} from '../src/core/persistence/identity.ts';
import { withEnv } from './helpers/with-env.ts';

type Row = { id: string; lane: string; credential_hash: string; grant_ceiling: unknown; revoked_at: null };
const home = mkdtempSync(join(tmpdir(), 'c1-pending-slot-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function memoryEngine(rows: Map<string, Row>) {
  const brainId = randomUUID();
  return {
    readPersistenceBrainId: async () => brainId,
    readLocalWriterRow: async (id: string) => rows.get(id) ?? null,
    insertLocalWriterRow: async (row: { id: string; lane: string; credentialHash: string; grant: unknown }) => {
      if (rows.has(row.id)) return false;
      rows.set(row.id, { id: row.id, lane: row.lane, credential_hash: row.credentialHash, grant_ceiling: row.grant, revoked_at: null });
      return true;
    },
  };
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const LOCK: Record<string, <T extends object>(o: T) => T> = {
  freeze: o => Object.freeze(o), seal: o => Object.seal(o), preventExtensions: o => Object.preventExtensions(o),
};

describe('LW-1 pending registrations: a slot on the engine that reads never add', () => {
  for (const [name, lock] of Object.entries(LOCK)) {
    test(`a ${name} engine verifies its stored writer and reads no pending registration`, async () => {
      const local: LocalRegistration = { id: randomUUID(), lane: 'cli', credential: 'c'.repeat(64) };
      const rows = new Map<string, Row>([[local.id, { id: local.id, lane: 'cli', credential_hash: sha256(local.credential), grant_ceiling: { scopes: ['read', 'write'] }, revoked_at: null }]]);
      const engine = lock(memoryEngine(rows));
      await registerLocalWriterValue(engine as never, local);
      expect(pendingWriterRow(engine, local.id)).toBeUndefined();
      expect(await unstoredPendingWriters(engine as never)).toEqual([]);
      expect(Reflect.ownKeys(engine).filter(k => typeof k === 'symbol')).toEqual([]);
    });
  }

  test('reads on an extensible engine add no slot', async () => {
    const local: LocalRegistration = { id: randomUUID(), lane: 'cli', credential: 'd'.repeat(64) };
    const rows = new Map<string, Row>([[local.id, { id: local.id, lane: 'cli', credential_hash: sha256(local.credential), grant_ceiling: { scopes: ['read', 'write'] }, revoked_at: null }]]);
    const engine = memoryEngine(rows);
    await registerLocalWriterValue(engine as never, local);
    expect(pendingWriterRow(engine, local.id)).toBeUndefined();
    expect(await unstoredPendingWriters(engine as never)).toEqual([]);
    expect(Object.getOwnPropertySymbols(engine)).toEqual([]);
  });

  test('a write path leaves the registration pending on an extensible engine and inserts it at once on a frozen one', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const openRows = new Map<string, Row>();
      const open = memoryEngine(openRows);
      await deferLocalWriterRegistration(open as unknown as BrainEngine, 'cli');
      expect(openRows.size).toBe(0);
      const [pending] = await unstoredPendingWriters(open as never);
      expect(pending?.lane).toBe('cli');
      expect(pendingWriterRow(open, pending!.id)?.credential_hash).toBe(pending!.credentialHash);
      // The slot is the engine's own and is never copied by a spread.
      expect(Object.getOwnPropertySymbols({ ...open })).toEqual([]);

      const frozenRows = new Map<string, Row>();
      const frozen = Object.freeze(memoryEngine(frozenRows));
      await deferLocalWriterRegistration(frozen as unknown as BrainEngine, 'cli');
      expect(frozenRows.size).toBe(1);
      expect(await unstoredPendingWriters(frozen as never)).toEqual([]);
    });
  });
});
