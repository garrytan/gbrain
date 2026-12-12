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
 *  - Carbon round 7 K2 (neon N5): a store a member returns (STORE_RETURNING_MEMBERS) is a statement on the one connection
 *    too, so a call on it through the enclosing handle from inside a nested callback runs inside the innermost nested
 *    transaction; the served Rust client sent it to the enclosing transaction, which the server held for the nested one
 *    that was waiting for it (a deadlock).
 *
 * Postgres and PGLite send a statement a parent makes while its nested transaction is open after that transaction ends,
 * so a parent's setting made then is the parent's and survives the nested rollback.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../../src/core/chronicle/contract.ts';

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

  // Carbon round 7 K2 (neon N5): a store call through the enclosing handle from inside a nested callback, one level or two
  // deep, kept and rolled back. The race turns a served deadlock into an answer that differs from PGLite's.
  const hangs = async <T,>(run: Promise<T>): Promise<T | 'hung'> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([run, new Promise<'hung'>((resolve) => { timer = setTimeout(() => resolve('hung'), 10_000); })]); }
    finally { clearTimeout(timer); }
  };
  async function chronicleRow(engine: BrainEngine, slug: string) {
    await engine.putPage(slug, { type: 'meeting', title: 'store call', compiled_truth: 'Alice and Bob met about the beta plan.', timeline: '' } as never);
    const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
    const key = { sourceId: 'default', pageId: Number(page.id), contentHash: String(page.content_hash), extractorVersion: CHRONICLE_EXTRACTOR_VERSION };
    return { key, tuple: [key.sourceId, key.pageId, key.contentHash, key.extractorVersion] as [string, number, string, string] };
  }
  const row = (key: object) => ({ ...key, slug: '', state: 'pending', reason: null, trigger: 'auto', principalKind: null, principalId: null,
    requestId: null, noExtract: false, nextAttemptAt: null });

  parityTest('a store call made through the parent handle from inside the nested callback runs inside the nested transaction and ends with it', {
    methods: ['transaction', 'putPage', 'getPage', 'upsertChronicleRow', 'readChronicleRow', 'chronicleStore'],
  }, async (engine) => {
    const { key, tuple } = await chronicleRow(engine, 'meetings/store-parent');
    const run = engine.transaction(async (tx) => {
      await tx.upsertChronicleRow({ ...row(key), slug: 'meetings/store-parent' } as never);
      const kept = await tx.transaction(async (inner) => {
        await inner.putPage('notes/store-kept', { type: 'note', title: 'kept', compiled_truth: 'kept body', timeline: '' });
        const seen = (await (await tx.chronicleStore()).livePageId('default', 'notes/store-kept')) !== undefined;
        const attempts = (await (await tx.chronicleStore()).addAttempt(tuple))[0]?.attempts ?? null;
        return { seen, attempts };
      });
      const dropped = await tx.transaction(async (inner) => {
        await inner.putPage('notes/store-dropped', { type: 'note', title: 'dropped', compiled_truth: 'dropped body', timeline: '' });
        if ((await (await tx.chronicleStore()).livePageId('default', 'notes/store-dropped')) === undefined) return 'unseen';
        await (await tx.chronicleStore()).addAttempt(tuple);
        throw new Error('drop the savepoint');
      }).then(() => 'returned', () => 'dropped');
      const store = await tx.chronicleStore();
      return { kept, dropped, droppedPage: (await store.livePageId('default', 'notes/store-dropped')) !== undefined,
        attempts: (await tx.readChronicleRow(key))?.attempts ?? null };
    });
    const outcome = await hangs(run);
    if (outcome === 'hung') return { outcome };
    const out = { outcome, attempts: (await engine.readChronicleRow(key))?.attempts ?? null };
    expect(out).toEqual({ outcome: { kept: { seen: true, attempts: 1 }, dropped: 'dropped', droppedPage: false, attempts: 1 }, attempts: 1 });
    return out;
  });

  parityTest('a store call made through the outer handle two nested callbacks deep runs inside the innermost transaction', {
    methods: ['transaction', 'putPage', 'getPage', 'upsertChronicleRow', 'readChronicleRow', 'chronicleStore'],
  }, async (engine) => {
    const { key, tuple } = await chronicleRow(engine, 'meetings/store-deep');
    const run = engine.transaction(async (tx) => {
      await tx.upsertChronicleRow({ ...row(key), slug: 'meetings/store-deep' } as never);
      // A store taken before the nested transactions open still sends each later call to the innermost one.
      const early = await tx.chronicleStore();
      const kept = await tx.transaction(async (middle) => middle.transaction(async (inner) => {
        await inner.putPage('notes/store-deep-kept', { type: 'note', title: 'deep', compiled_truth: 'deep body', timeline: '' });
        const seen = (await early.livePageId('default', 'notes/store-deep-kept')) !== undefined;
        return { seen, attempts: (await (await tx.chronicleStore()).addAttempt(tuple))[0]?.attempts ?? null };
      }));
      const dropped = await tx.transaction(async (middle) => {
        const innerEnded = await middle.transaction(async (inner) => {
          await inner.putPage('notes/store-deep-dropped', { type: 'note', title: 'deep dropped', compiled_truth: 'deep dropped body', timeline: '' });
          if ((await early.livePageId('default', 'notes/store-deep-dropped')) === undefined) return 'unseen';
          await early.addAttempt(tuple);
          throw new Error('drop the inner savepoint');
        }).then(() => 'returned', () => 'dropped');
        return { innerEnded, attempts: (await middle.readChronicleRow(key))?.attempts ?? null,
          page: (await early.livePageId('default', 'notes/store-deep-dropped')) !== undefined };
      });
      return { kept, dropped };
    });
    const outcome = await hangs(run);
    if (outcome === 'hung') return { outcome };
    const out = { outcome, attempts: (await engine.readChronicleRow(key))?.attempts ?? null,
      deepKept: (await engine.getPage('notes/store-deep-kept', { sourceId: 'default' })) !== null };
    expect(out).toEqual({ outcome: { kept: { seen: true, attempts: 1 }, dropped: { innerEnded: 'dropped', attempts: 1, page: false } }, attempts: 1, deepKept: true });
    return out;
  });
});
