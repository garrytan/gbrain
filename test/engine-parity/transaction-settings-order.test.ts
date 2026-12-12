/**
 * BrainEngine parity — transaction settings, the persistence declaration and savepoints are one ordered stream.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts), the
 *    settings calls, the persistence declaration (`declarePersistence`, which sets `gbrain.persistence_protocol` to 2)
 *    and the savepoints of one transaction take effect in the order they were called, as statements on one connection do:
 *    two calls made together end with the later one's value, and a setting a parent changes while a nested transaction is
 *    open is kept when that nested transaction rolls back.
 *  - Regression: a Rust engine whose declaration wrote the setting at once while an earlier settings call finished later
 *    ended with the earlier value; and one that applied a parent's setting inside the open savepoint lost it when that
 *    savepoint rolled back.
 *  - Why existing coverage misses it: rust-engine-aborted-transaction.test.ts orders settings calls with each other only,
 *    and no parity case changes a setting while a nested transaction is open.
 *  - Seam: typed members only (no executeRaw: D18).
 *
 * Postgres and PGLite send a statement a parent makes while its nested transaction is open after that transaction ends,
 * so a parent's setting made then is the parent's and survives the nested rollback.
 */
import { describe } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const PROTOCOL = 'gbrain.persistence_protocol';
const TIER = 'gbrain.write_trust_tier';
const pause = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fold = (values: Array<string | null>) => values.map((value) => value ?? '');

describe('engine parity: one ordered transaction stream', () => {
  parityTest('a settings call made before the declaration does not overwrite it', {
    methods: ['transaction', 'applyTransactionSettings', 'declarePersistence', 'readTransactionSettings'],
  }, async (engine) => engine.transaction(async (tx) => {
    const earlier = tx.applyTransactionSettings([PROTOCOL], ['1']);
    const declared = tx.declarePersistence();
    await Promise.all([earlier, declared]);
    return fold(await tx.readTransactionSettings([PROTOCOL]));
  }));

  parityTest('a settings call made after the declaration is the one that lasts', {
    methods: ['transaction', 'applyTransactionSettings', 'declarePersistence', 'readTransactionSettings'],
  }, async (engine) => engine.transaction(async (tx) => {
    const declared = tx.declarePersistence();
    const later = tx.applyTransactionSettings([PROTOCOL], ['1']);
    await Promise.all([declared, later]);
    return fold(await tx.readTransactionSettings([PROTOCOL]));
  }));

  parityTest('a parent setting made while a nested transaction is open survives its rollback', {
    methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings'],
  }, async (engine) => engine.transaction(async (tx) => {
    await tx.applyTransactionSettings([PROTOCOL, TIER], ['1', 'agent_written']);
    const child = tx.transaction(async (inner) => {
      await inner.applyTransactionSettings([PROTOCOL, TIER], ['2', 'tool_observed']);
      await pause(60);
      throw new Error('drop the savepoint');
    }).then(() => 'returned', () => 'dropped');
    await pause(20);
    // Made while the nested transaction is open, from the parent's own flow.
    const parent = tx.applyTransactionSettings([PROTOCOL, TIER], ['3', 'operator_curated']);
    const ended = await child;
    await parent;
    return { ended, settings: fold(await tx.readTransactionSettings([PROTOCOL, TIER])) };
  }));

  parityTest('a parent declaration made while a nested transaction is open survives its rollback', {
    methods: ['transaction', 'applyTransactionSettings', 'declarePersistence', 'readTransactionSettings'],
  }, async (engine) => engine.transaction(async (tx) => {
    await tx.applyTransactionSettings([PROTOCOL], ['1']);
    const child = tx.transaction(async (inner) => {
      await inner.applyTransactionSettings([PROTOCOL], ['9']);
      await pause(60);
      throw new Error('drop the savepoint');
    }).then(() => 'returned', () => 'dropped');
    await pause(20);
    const declared = tx.declarePersistence();
    const ended = await child;
    await declared;
    return { ended, settings: fold(await tx.readTransactionSettings([PROTOCOL])) };
  }));

  parityTest('a setting made through the parent handle from inside the nested callback runs inside the nested transaction', {
    methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings'],
  }, async (engine) => engine.transaction(async (tx) => {
    await tx.applyTransactionSettings([PROTOCOL], ['1']);
    const ended = await tx.transaction(async () => {
      await tx.applyTransactionSettings([PROTOCOL], ['5']);
      throw new Error('drop the savepoint');
    }).then(() => 'returned', () => 'dropped');
    return { ended, settings: fold(await tx.readTransactionSettings([PROTOCOL])) };
  }));

  parityTest('a declaration made through the parent handle from inside the nested callback runs inside the nested transaction', {
    methods: ['transaction', 'applyTransactionSettings', 'declarePersistence', 'readTransactionSettings'],
  }, async (engine) => engine.transaction(async (tx) => {
    await tx.applyTransactionSettings([PROTOCOL], ['1']);
    const inside = await tx.transaction(async (inner) => {
      await tx.declarePersistence();
      return fold(await inner.readTransactionSettings([PROTOCOL]));
    });
    const ended = await tx.transaction(async () => {
      await tx.declarePersistence();
      throw new Error('drop the savepoint');
    }).then(() => 'returned', () => 'dropped');
    return { inside, ended, settings: fold(await tx.readTransactionSettings([PROTOCOL])) };
  }));

  // A write through the enclosing handle from inside a nested callback is a statement on the one connection, so it runs
  // inside the open savepoint and ends with it. The Rust engines held it for the nested transaction that was waiting for
  // it (a deadlock); the race turns that hang into an answer that differs from PGLite's.
  parityTest('a write made through the parent handle from inside the nested callback runs inside the nested transaction and ends with it', {
    methods: ['transaction', 'putPage', 'addTimelineEntry', 'getTimeline'],
  }, async (engine) => {
    await engine.putPage('notes/parent', { type: 'note', title: 'parent', compiled_truth: 'parent body', timeline: '' });
    const run = engine.transaction(async (tx) => {
      await tx.addTimelineEntry('notes/parent', { date: '2026-07-01', summary: 'parent' });
      const kept = await tx.transaction(async (inner) => {
        await tx.addTimelineEntry('notes/parent', { date: '2026-07-02', summary: 'inside kept' });
        return (await inner.getTimeline('notes/parent')).map((e) => e.summary).sort();
      });
      const dropped = await tx.transaction(async () => {
        await tx.addTimelineEntry('notes/parent', { date: '2026-07-03', summary: 'inside dropped' });
        throw new Error('drop the savepoint');
      }).then(() => 'returned', () => 'dropped');
      return { kept, dropped };
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([run, new Promise<'hung'>((resolve) => { timer = setTimeout(() => resolve('hung'), 10_000); })]);
    clearTimeout(timer);
    if (outcome === 'hung') return { outcome };
    return { outcome, timeline: (await engine.getTimeline('notes/parent')).map((e) => e.summary).sort() };
  });
});
