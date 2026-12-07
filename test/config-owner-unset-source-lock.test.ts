/**
 * Should-fix (reviewer finding, gemini-4-neon/carbon at bd7be94ff5): `gbrain config unset access.owner_member`
 * (config-line-grammar.ts unsetConfigKeys) only cleared the brain owner through `gbrain access owner clear`'s
 * locked path when the owner row was set. With no owner row the unset skipped the source locks entirely — it read
 * the row unlocked, decided there was nothing to do, and counted the key from that unlocked read — so on Postgres
 * it could run between a page write's locked owner read and its commit, and it reported the key from a state that
 * could change before the command ended. The fix always clears the owner the way `gbrain access owner clear` does
 * (access/owner.ts underSourceLocks: every source row FOR UPDATE, in id order), and counts the rows that locked
 * unset really deleted.
 *
 * Arms: PGLite runs the mechanism pin (the locked unset is taken and the count is what the unset deleted); the
 * wait test is Postgres only — PGLite is one connection (writes serialize, nothing to wait out) and the Rust
 * store admits one write transaction at a time, so the arms that serve this path there are covered by
 * single-writer serialization; the Rust arms are not covered here.
 */
import { describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { unsetConfigKeys } from '../src/commands/config-line-grammar.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';

const OWNER_KEY = 'access.owner_member';
const SKIP_PG = !process.env.DATABASE_URL;

describe('config unset of access.owner_member clears the owner under the source locks, owner set or not', () => {
  test('with no owner row the unset still takes the source locks and counts what it really deleted (PGLite)', async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    try {
      await addMember(engine, 'bob-example');
      let lockCalls = 0;
      const target = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = target.lockAllSourceRows;
      target.lockAllSourceRows = function (this: unknown, ...args: unknown[]) {
        lockCalls++;
        return (original as (...args: unknown[]) => unknown).apply(this, args);
      };
      // An owner set: the unset clears it under the source locks and counts the row it deleted.
      await setOwner(engine, 'bob-example');
      expect(await unsetConfigKeys(engine, [OWNER_KEY])).toBe(1);
      expect(await engine.getConfig(OWNER_KEY)).toBeNull();
      const afterSet = lockCalls;
      expect(afterSet).toBeGreaterThan(0);
      // No owner row: the same locked path, and the count stays 0 — the unset reports the key as
      // not found rather than claiming a deletion it did not make.
      expect(await unsetConfigKeys(engine, [OWNER_KEY])).toBe(0);
      expect(lockCalls).toBe(afterSet + 1);
      expect(await engine.getConfig(OWNER_KEY)).toBeNull();
    } finally { await engine.disconnect(); }
  }, 120_000);

  test.skipIf(SKIP_PG)('with no owner row the unset waits for a page write holding the source rows (Postgres)', async () => {
    const { engine, databaseUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' });
    const second = new PostgresEngine();
    await second.connect({ engine: 'postgres', database_url: databaseUrl, poolSize: 2 } as never);
    let release!: () => void;
    let blocker: Promise<void> = Promise.resolve();
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', ['work']);
      await addMember(engine, 'bob-example');
      expect(await engine.getConfig(OWNER_KEY)).toBeNull();
      // A writer holding every source row (as an owner change or a page write's commit check does).
      let holding!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const held = new Promise<void>(resolve => { holding = resolve; });
      blocker = second.transaction(async tx => {
        await tx.lockAllSourceRows('update');
        holding();
        await released;
      });
      await held;
      // The unset of the (absent) owner key must wait for that writer, not read between its locks.
      const change: Promise<number> = unsetConfigKeys(engine, [OWNER_KEY]);
      const settledEarly = await Promise.race([change.then(() => true), Bun.sleep(3_000).then(() => false)]);
      expect(settledEarly).toBe(false);
      release();
      await blocker;
      expect(await change).toBe(0);
      expect(await engine.getConfig(OWNER_KEY)).toBeNull();
    } finally { release?.(); await blocker.catch(() => undefined); await second.disconnect(); await close(); }
  }, 120_000);
});
