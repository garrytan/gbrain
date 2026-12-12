/**
 * BrainEngine parity — a refused transaction setting fails the transaction the way a SQL statement does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts), a
 *    `set_config` the database refuses (a `plan_cache_mode` value outside its list) is a failed statement. A caller that
 *    catches the error finds the transaction aborted: every later statement refuses (SQLSTATE 25P02) until a rollback.
 *    A savepoint that caught the refusal inside is aborted too; a savepoint that threw it rolls back, and its parent
 *    carries on with the writes made before the savepoint.
 *  - Regression: a Rust engine that lets a caller catch the refusal and keep writing commits rows a SQL engine rolls back.
 *  - Why existing coverage misses it: transaction-settings.test.ts applies only valid values, and no case catches a
 *    refused setting and then issues another statement.
 *  - Seam: typed members only (no executeRaw: D18).
 *
 * Each case reports what the callback saw (the first refusal's message, then whether each later statement refused) and the
 * rows that last. How the callback's own promise ends is not compared: PGLite resolves an aborted transaction and rolls it
 * back, Postgres rejects it with the first error, and the later refusal text (`25P02` or the first error) differs by
 * engine. The durable rows and each statement's outcome do not.
 */
import { describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const PLANNER = 'plan_cache_mode';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });

/** The outcome of one statement: 'ok', or 'refused' with the message when `withMessage`. */
async function outcome(run: () => Promise<unknown>, withMessage = false): Promise<string> {
  try { await run(); return 'ok'; } catch (error) { return withMessage ? `refused: ${(error as Error).message}` : 'refused'; }
}

/** What is stored after the case, in slug order. */
async function stored(engine: BrainEngine, slugs: readonly string[]): Promise<string[]> {
  return Promise.all(slugs.map(async (slug) => ((await engine.getPage(slug)) ? `${slug}:present` : `${slug}:absent`)));
}

describe('engine parity: a refused transaction setting', () => {
  parityTest('a caught refusal leaves the transaction aborted and nothing commits', {
    methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings', 'putPage', 'getPage'],
  }, async (engine) => {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      await tx.putPage('notes/failed-root-a', note('Root A'));
      seen.refusal = await outcome(() => tx.applyTransactionSettings([PLANNER], ['bogus_mode']), true);
      seen.write = await outcome(() => tx.putPage('notes/failed-root-b', note('Root B')));
      seen.read = await outcome(() => tx.getPage('notes/failed-root-a'));
      seen.setting = await outcome(() => tx.readTransactionSettings([PLANNER]));
      seen.again = await outcome(() => tx.applyTransactionSettings([PLANNER], ['auto']));
    }).catch(() => undefined);
    return { seen, stored: await stored(engine, ['notes/failed-root-a', 'notes/failed-root-b']) };
  });

  // A store object obtained before the refusal (chronicleStore) runs its statements on the same transaction, so they
  // refuse too: a SQL engine's executor sends them on the aborted connection.
  parityTest('a chronicle store obtained before a caught refusal refuses its later statements', {
    methods: ['transaction', 'applyTransactionSettings', 'chronicleStore', 'putPage', 'getPage'],
  }, async (engine) => {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      await tx.putPage('notes/failed-store-a', note('Store A'));
      const store = await tx.chronicleStore();
      seen.before = await outcome(() => store.campaignSpentUsd('failed-store-campaign'));
      seen.refusal = await outcome(() => tx.applyTransactionSettings([PLANNER], ['bogus_mode']), true);
      seen.read = await outcome(() => store.campaignSpentUsd('failed-store-campaign'));
      seen.write = await outcome(() => store.supersedeStaleRows());
      seen.page = await outcome(() => tx.getPage('notes/failed-store-a'));
    }).catch(() => undefined);
    return { seen, stored: await stored(engine, ['notes/failed-store-a']) };
  });

  parityTest('a refusal thrown out of a savepoint rolls only the savepoint back', {
    methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings', 'putPage', 'getPage'],
  }, async (engine) => {
    const seen: Record<string, string | Array<string | null>> = {};
    await engine.transaction(async (tx) => {
      await tx.putPage('notes/failed-outer-a', note('Outer A'));
      seen.child = await outcome(() => tx.transaction(async (inner) => {
        await inner.putPage('notes/failed-outer-child', note('Outer child'));
        await inner.applyTransactionSettings([PLANNER], ['bogus_mode']);
      }), true);
      seen.after = await outcome(() => tx.putPage('notes/failed-outer-b', note('Outer B')));
      seen.setting = await tx.readTransactionSettings([PLANNER]);
    }).catch(() => undefined);
    return { seen, stored: await stored(engine, ['notes/failed-outer-a', 'notes/failed-outer-child', 'notes/failed-outer-b']) };
  });

  parityTest('a refusal caught inside a savepoint aborts that savepoint, not its parent', {
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'getPage'],
  }, async (engine) => {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      await tx.putPage('notes/failed-inner-a', note('Inner A'));
      // The savepoint's own end differs in message by engine, so only whether it threw is compared.
      seen.child = await outcome(() => tx.transaction(async (inner) => {
        await inner.putPage('notes/failed-inner-child', note('Inner child'));
        seen.refusal = await outcome(() => inner.applyTransactionSettings([PLANNER], ['bogus_mode']), true);
        seen.write = await outcome(() => inner.putPage('notes/failed-inner-later', note('Inner later')));
      }));
      seen.after = await outcome(() => tx.putPage('notes/failed-inner-b', note('Inner B')));
    }).catch(() => undefined);
    return { seen, stored: await stored(engine, ['notes/failed-inner-a', 'notes/failed-inner-child', 'notes/failed-inner-later', 'notes/failed-inner-b']) };
  });

  // The refusal names the value it refused: with one name given twice the later, refused value is the one reported.
  parityTest('a name given twice reports the value the database refused, not the first one given', {
    methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings'],
  }, async (engine) => {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      seen.refusal = await outcome(() => tx.applyTransactionSettings([PLANNER, PLANNER], ['auto', 'bogus_mode']), true);
      seen.after = await outcome(() => tx.readTransactionSettings([PLANNER]));
    }).catch(() => undefined);
    return { seen };
  });
});
