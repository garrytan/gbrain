/**
 * BrainEngine parity — which handle a call made inside a nested transaction's callback belongs to, and what a nested
 * transaction's handle may still do once it ended or rolled back (round 23, mu-151, mu-170, mu-154).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), (1) a member that opens a nested transaction or takes a page lock, called through an enclosing transaction's
 *    handle from inside a nested callback, is refused (`NestedTransactionUnsafeError`) and writes nothing; (2) a nested
 *    transaction's own handle, kept past its end, sends nothing more to its parent; (3) work a rolled-back nested
 *    callback left behind (a continuation that runs after the rollback) sends nothing to the open parent.
 *  - Regression: the Rust engine (embedded and served) accepted all three and wrote into the open parent transaction.
 *  - Why existing coverage misses it: transaction-page-lock-scope.test.ts covers `lockPageKeys` and `transaction` only.
 *  - Seam: typed members only (no executeRaw: D18).
 */
import { describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
const pause = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The outcome of one call: 'ok', or the error's name (the same name on every arm). */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'ok'; } catch (error) { return error instanceof Error ? error.name : String(error); }
}

const SEED = 'notes/nested-handles-seed';
const OTHER = 'notes/nested-handles-other';
const origin = (snapshot: { revision: string; sourceIncarnation: string }) => ({ slug: SEED, sourceId: 'default', expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation });

/**
 * The members that open a nested transaction (or take a page lock) on PGLite and Postgres when called on a transaction
 * handle, each with a call that gets as far as that nested transaction. Each is called through the enclosing handle from
 * inside a nested callback.
 */
function throughEnclosing(tx: BrainEngine, snapshot: { revision: string; sourceIncarnation: string }): Record<string, () => Promise<unknown>> {
  return {
    putPage: () => tx.putPage('notes/nested-handles-new', note('New')),
    putPageInline: () => tx.putPage('notes/nested-handles-inline', note('Inline'), { inline: true }),
    addTag: () => tx.addTag(SEED, 'nested-tag'),
    removeTag: () => tx.removeTag(SEED, 'seeded-tag'),
    createVersion: () => tx.createVersion(SEED),
    updateSlug: () => tx.updateSlug(OTHER, 'notes/nested-handles-moved'),
    restorePage: () => tx.restorePage(SEED),
    deletePages: () => tx.deletePages([OTHER], { sourceId: 'default' }),
    upsertChunks: () => tx.upsertChunks(SEED, [{ chunk_index: 0, chunk_text: 'a chunk', chunk_source: 'compiled_truth' }]),
    replaceDerivedLinks: () => tx.replaceDerivedLinks(origin(snapshot), []),
    replaceDerivedLinksBatch: () => tx.replaceDerivedLinksBatch([{ origin: origin(snapshot), links: [] }]),
  };
}

async function seed(engine: BrainEngine): Promise<{ revision: string; sourceIncarnation: string }> {
  await engine.putPage(SEED, note('Seed'));
  await engine.putPage(OTHER, note('Other'));
  await engine.addTag(SEED, 'seeded-tag');
  const snapshot = (await engine.readPageSnapshot(SEED, { sourceId: 'default' }))!;
  return { revision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation };
}

describe('engine parity: a nested transaction and the handles around it', () => {
  parityTest('a member that opens a nested transaction or takes a page lock is refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'addTag', 'removeTag', 'createVersion', 'updateSlug', 'restorePage', 'deletePages', 'upsertChunks',
      'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'readPageSnapshot', 'getPage', 'getTags'],
  }, async (engine) => {
    const snapshot = await seed(engine);
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      const calls = throughEnclosing(tx, snapshot);
      for (const [member, call] of Object.entries(calls)) {
        // Each call is made from inside its own nested callback, which ends normally: a refused call leaves nothing behind.
        let inside = 'not run';
        await tx.transaction(async () => { inside = await outcome(call); });
        seen[member] = inside;
      }
    });
    return {
      seen,
      newPage: !!(await engine.getPage('notes/nested-handles-new')),
      inlinePage: !!(await engine.getPage('notes/nested-handles-inline')),
      tags: (await engine.getTags(SEED)).sort(),
      moved: !!(await engine.getPage('notes/nested-handles-moved')),
      other: !!(await engine.getPage(OTHER)),
    };
  });
});

describe('engine parity: a nested transaction handle that ended', () => {
  parityTest('a retained handle of a nested transaction that rolled back sends nothing to its parent', {
    methods: ['transaction', 'putPage', 'addTimelineEntry', 'getTimeline', 'setConfig', 'getConfig'],
  }, async (engine) => {
    await engine.putPage(SEED, note('Seed'));
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      let retained!: BrainEngine;
      seen.child = await outcome(() => tx.transaction(async (inner) => { retained = inner; throw new Error('drop the nested transaction'); }));
      seen.timeline = await outcome(() => retained.addTimelineEntry(SEED, { date: '2026-01-02', summary: 'after the rollback' }));
      seen.config = await outcome(() => retained.setConfig('nested.retained', 'yes'));
    });
    return { seen, timeline: (await engine.getTimeline(SEED)).length, config: await engine.getConfig('nested.retained') };
  });

  parityTest('a retained handle of a nested transaction that was kept sends nothing to its parent either', {
    methods: ['transaction', 'putPage', 'addTimelineEntry', 'getTimeline', 'setConfig', 'getConfig'],
  }, async (engine) => {
    await engine.putPage(SEED, note('Seed'));
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      let retained!: BrainEngine;
      seen.child = await outcome(() => tx.transaction(async (inner) => { retained = inner; }));
      seen.timeline = await outcome(() => retained.addTimelineEntry(SEED, { date: '2026-01-02', summary: 'after the release' }));
      seen.config = await outcome(() => retained.setConfig('nested.retained', 'yes'));
      seen.nested = await outcome(() => retained.transaction(async (again) => { await again.setConfig('nested.retained', 'again'); }));
    });
    return { seen, timeline: (await engine.getTimeline(SEED)).length, config: await engine.getConfig('nested.retained') };
  });
});

describe('engine parity: work a rolled-back nested callback left behind', () => {
  parityTest('a continuation of a rolled-back nested callback writes nothing into the open parent', {
    methods: ['transaction', 'setConfig', 'getConfig'],
  }, async (engine) => {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let continuation!: Promise<string>;
      seen.child = await outcome(() => tx.transaction(async () => {
        continuation = gate.then(() => outcome(() => tx.setConfig('audit.late', 'yes')));
        throw new Error('drop the nested transaction');
      }));
      await pause();
      release();
      seen.late = await continuation;
    });
    return { seen, late: await engine.getConfig('audit.late') };
  });

  parityTest('a continuation of a nested callback that was kept still writes into the open parent', {
    methods: ['transaction', 'setConfig', 'getConfig'],
  }, async (engine) => {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let continuation!: Promise<string>;
      seen.child = await outcome(() => tx.transaction(async () => {
        continuation = gate.then(() => outcome(() => tx.setConfig('audit.kept', 'yes')));
      }));
      await pause();
      release();
      seen.late = await continuation;
    });
    return { seen, late: await engine.getConfig('audit.kept') };
  });
});
