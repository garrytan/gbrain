/**
 * The Rust engine's writer gate at its two edges: a forced shutdown and a cancelled wait.
 *
 *  - `disconnect` waits a bounded time for an open transaction, then rolls it back. The gate must be freed then, even
 *    when the transaction's callback never returns: a write that waited on it settles, and the reconnected engine
 *    writes at once. Before the fix the gate stayed held by the stranded callback, and every later write waited forever.
 *    The same bound holds while a stop hook waits for that transaction itself, with nothing queued behind it. Before the
 *    fix such a hook kept `disconnect` waiting for as long as the callback did.
 *  - `disconnect` closes the gate before that wait: a transaction queued behind the open one rejects `engine_closed`
 *    and writes nothing when the open one ends during the wait. Before the fix it took the writer and ran after
 *    `disconnect` had returned, on a pool and store that were shut down.
 *  - Served reads never wait for an open transaction, including the reads whose names do not start with a read verb.
 *    Before the fix the gate decided by name, and those reads waited for the writer.
 *  - Writes admitted before a transaction finish before it takes the writer: test/rust-engine-write-drain.test.ts.
 *  - A nested transaction that fails while its own nested transaction is still open cannot be rolled back alone, and
 *    one that returns while its nested one is open cannot be released; the whole transaction then rolls back instead of
 *    committing. The same holds when the nested one has been started and has not yet opened. Before the fixes their
 *    writes were committed.
 *  - A transaction that waits for the open one rejects `cancelled` as soon as its signal aborts, even when the abort
 *    came before its wait began. When an abort comes while it waits and no transaction is left, it still opens nothing
 *    and its callback never runs.
 *  - A write inside a read-only transaction rejects with SQLSTATE 25006 and the member's name, as on Postgres, and
 *    writes nothing. Before the fix it rejected with the store's own code, which callers that look for 25006 missed.
 *  - A write a nested transaction's callback left pending is rolled back with it, and a parent write made while a
 *    nested transaction is open waits for it, as on PGLite, so that nested transaction's rollback never takes it. Before
 *    the fixes the first committed with the parent and the second was lost.
 *  - Rolling back a nested transaction leaves a trust setting nobody set reading null. Before the fix it read ''.
 *  - `disconnect` bounds a transaction called before it began even when that transaction's writer opens after, while a
 *    stop hook waits for it. Before the fix `disconnect` and the owner lock waited forever.
 *
 * The test needs the addon `bun run rust:build` writes and skips without it. GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a
 * missing addon an error: the rust-store lane in .github/workflows/rust-engine.yml sets it and fails when no test ran,
 * so the stress gate does not stress this file where no addon exists (as test/rust-engine-withdrawn-lead.test.ts).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const TARGET = detectAddonTarget();
const HAVE_ADDON = TARGET !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const NOTE = { type: 'note', title: 'Gate', compiled_truth: 'gate body', timeline: '' } as const;

const brains: RustBrainDir[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

/** How a promise ends within `ms`: its value, its error code, or `pending`. */
async function within(promise: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve('pending'), ms); });
  const settled = promise.then(() => 'resolved', (error: { code?: string }) => `rejected:${error?.code ?? String(error)}`);
  try { return await Promise.race([settled, timeout]); } finally { clearTimeout(timer); }
}

/**
 * A signal that aborts right after the transaction's first look at it, with its abort event already gone: what happens
 * when a real abort lands between two awaits of the transaction's admission, before the wait adds its listener. A test
 * cannot time a real abort into that gap, so the signal reads unaborted once and aborted from then on.
 */
function abortsAfterFirstRead(): AbortSignal {
  const signal = new AbortController().signal;
  let reads = 0;
  Object.defineProperty(signal, 'aborted', { get: () => ++reads > 1 });
  return signal;
}

/** Opens a transaction whose callback writes one page and then waits until the test releases it. */
async function holdWriter(brain: RustBrainDir, slug: string): Promise<{ tx: Promise<unknown>; release: () => void }> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const tx = brain.engine.transaction(async (engine) => {
    await engine.putPage(slug, NOTE);
    entered();
    await held;
  });
  tx.catch(() => undefined);
  await inside;
  return { tx, release };
}

describe('Rust engine writer gate', () => {
  withAddon('a forced disconnect frees the gate: the waiting write settles and the reconnected engine writes', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { tx, release } = await holdWriter(brain, 'gate/rolled-back');
    const waiting = brain.engine.putPage('gate/waiting', NOTE);
    waiting.catch(() => undefined);
    expect(await within(waiting, 200)).toBe('pending');

    await brain.engine.disconnect();
    expect(await within(waiting, 2_000)).not.toBe('pending');

    await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    expect(await within(brain.engine.putPage('gate/after', NOTE), 5_000)).toBe('resolved');
    expect(await brain.engine.getPage('gate/after')).not.toBeNull();
    // The stranded transaction was rolled back, and its callback can do no more work once it resumes.
    expect(await brain.engine.getPage('gate/rolled-back')).toBeNull();
    release();
    expect(await within(tx, 2_000)).toMatch(/^rejected:/);
    expect(await brain.engine.getPage('gate/rolled-back')).toBeNull();
  }, 30_000);

  withAddon('a forced disconnect ends an open transaction that a stop hook waits for, with nothing queued behind it', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { tx } = await holdWriter(brain, 'gate/hook-waits');
    // A stop hook that waits for the open transaction itself (a drain of in-flight work): no write is queued on the gate.
    (brain.engine as unknown as { registerBeforeDisconnect(stop: () => Promise<void>): () => void })
      .registerBeforeDisconnect(async () => { await tx.catch(() => undefined); });
    const closing = brain.engine.disconnect();
    closing.catch(() => undefined);
    expect(await within(closing, 15_000)).toBe('resolved');
    expect(await within(tx, 2_000)).toBe('rejected:engine_closed');
    await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    expect(await brain.engine.getPage('gate/hook-waits')).toBeNull();
  }, 30_000);

  withAddon('an abort whose event came before the wait began rejects cancelled while the open transaction still runs', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { tx, release } = await holdWriter(brain, 'gate/open');
    let ran = false;
    const waiting = brain.engine.transaction(async (engine) => { ran = true; await engine.putPage('gate/cancelled', NOTE); }, { signal: abortsAfterFirstRead() });
    waiting.catch(() => undefined);
    expect(await within(waiting, 2_000)).toBe('rejected:cancelled');
    release();
    expect(await within(tx, 5_000)).toBe('resolved');
    expect(ran).toBe(false);
    expect(await brain.engine.getPage('gate/cancelled')).toBeNull();
    expect(await brain.engine.getPage('gate/open')).not.toBeNull();
  }, 30_000);

  withAddon('an abort during admission with no open transaction opens nothing and never runs the callback', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    let ran = false;
    const cancelled = brain.engine.transaction(async (engine) => { ran = true; await engine.putPage('gate/never', NOTE); }, { signal: abortsAfterFirstRead() });
    cancelled.catch(() => undefined);
    expect(await within(cancelled, 5_000)).toBe('rejected:cancelled');
    expect(ran).toBe(false);
    expect(await brain.engine.getPage('gate/never')).toBeNull();
    // The gate is free afterwards.
    expect(await within(brain.engine.putPage('gate/next', NOTE), 5_000)).toBe('resolved');
  }, 30_000);

  withAddon('a transaction queued behind the open one rejects engine_closed when the open one ends during disconnect', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { tx, release } = await holdWriter(brain, 'gate/t1');
    let ran = false;
    const queued = brain.engine.transaction(async (engine) => { ran = true; await engine.putPage('gate/t2', NOTE); });
    queued.catch(() => undefined);
    expect(await within(queued, 200)).toBe('pending');
    const closing = brain.engine.disconnect();
    release(); // the open transaction ends on its own, well inside disconnect's wait
    expect(await within(tx, 5_000)).toBe('resolved');
    await closing;
    expect(await within(queued, 1_000)).toBe('rejected:engine_closed');
    expect(ran).toBe(false);
    await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    expect(await brain.engine.getPage('gate/t1')).not.toBeNull();
    expect(await brain.engine.getPage('gate/t2')).toBeNull();
    expect(await within(brain.engine.putPage('gate/after', NOTE), 5_000)).toBe('resolved');
  }, 30_000);

  // Served reads whose names start with no read verb (getPage is the control). Each must answer while a transaction holds
  // the writer; the gate used to read them as writes, so they waited until it ended.
  const READS: Array<[string, (engine: any) => Promise<unknown>]> = [
    ['getPage', (e) => e.getPage('gate/none')],
    ['generatedPagesIn', (e) => e.generatedPagesIn([])],
    ['aliasCanonicalRefs', (e) => e.aliasCanonicalRefs([])],
    ['discoverOntologyDimensions', (e) => e.discoverOntologyDimensions()],
    ['pageCollapseFacts', (e) => e.pageCollapseFacts([], [])],
    ['readPageTwinCandidates', (e) => e.readPageTwinCandidates('gate/none')],
    ['readPageTwinMeta', (e) => e.readPageTwinMeta([])],
    ['livePageIdsAt', (e) => e.livePageIdsAt([])],
    ['pagesLinkingTo', (e) => e.pagesLinkingTo([], [])],
    ['cosinesByChunkIds', (e) => e.cosinesByChunkIds([1], 'embedding', new Float32Array([1, 0, 0]))],
  ];
  for (const [member, read] of READS) {
    withAddon(`${member} answers while another transaction holds the writer`, async () => {
      const brain = await openRustBrain();
      brains.push(brain);
      const { tx, release } = await holdWriter(brain, 'gate/open');
      const outcome = await within(read(brain.engine), 2_000);
      release();
      expect(await within(tx, 5_000)).toBe('resolved');
      expect(outcome).toBe('resolved');
    }, 30_000);
  }

  withAddon('a nested transaction that fails while its own nested one is open rolls back the whole transaction', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    let hold!: () => void;
    const held = new Promise<void>((resolve) => { hold = resolve; });
    releases.push(hold);
    const outer = brain.engine.transaction(async (tx) => {
      await tx.putPage('sp/outer', NOTE);
      try {
        await tx.transaction(async (child) => {
          await child.putPage('sp/parent', NOTE);
          await Promise.all([
            child.transaction(async (grandchild) => { await grandchild.putPage('sp/desc', NOTE); await held; }),
            (async () => { await new Promise((resolve) => setTimeout(resolve, 300)); throw new Error('boom'); })(),
          ]);
        });
      } catch { /* the caller believes the failed nested transaction was rolled back */ }
    });
    outer.catch(() => undefined);
    expect(await within(outer, 10_000)).toBe('rejected:internal_error');
    hold();
    for (const slug of ['sp/outer', 'sp/parent', 'sp/desc']) expect(await brain.engine.getPage(slug)).toBeNull();
    expect(await within(brain.engine.putPage('sp/after', NOTE), 5_000)).toBe('resolved');
  }, 60_000);

  withAddon('a nested transaction whose release is refused rolls back the whole transaction', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    let hold!: () => void;
    const held = new Promise<void>((resolve) => { hold = resolve; });
    releases.push(hold);
    let ready!: () => void;
    const grandchildOpen = new Promise<void>((resolve) => { ready = resolve; });
    let caught: unknown = null;
    const outer = brain.engine.transaction(async (tx) => {
      await tx.putPage('rel/outer', NOTE);
      try {
        await tx.transaction(async (child) => {
          await child.putPage('rel/child', NOTE);
          const grandchild = child.transaction(async (g) => { await g.putPage('rel/grand', NOTE); ready(); await held; });
          grandchild.catch(() => undefined);
          await grandchildOpen; // the child returns while its own nested transaction is still open
        });
      } catch (error) { caught = error; /* the caller believes the failed nested transaction wrote nothing */ }
    });
    outer.catch(() => undefined);
    expect(await within(outer, 10_000)).toBe('rejected:internal_error');
    hold();
    expect(caught).not.toBeNull();
    for (const slug of ['rel/outer', 'rel/child', 'rel/grand']) expect(await brain.engine.getPage(slug)).toBeNull();
    expect(await within(brain.engine.putPage('rel/after', NOTE), 5_000)).toBe('resolved');
  }, 60_000);

  for (const ending of ['fails', 'returns'] as const) {
    withAddon(`a nested transaction that ${ending} with a write queued behind its own open nested one rolls back the whole transaction`, async () => {
      const brain = await openRustBrain();
      brains.push(brain);
      let hold!: () => void;
      const held = new Promise<void>((resolve) => { hold = resolve; });
      releases.push(hold);
      let ready!: () => void;
      const grandchildOpen = new Promise<void>((resolve) => { ready = resolve; });
      const outer = brain.engine.transaction(async (tx) => {
        await tx.putPage(`queued-${ending}/outer`, NOTE);
        try {
          await tx.transaction(async (child) => {
            const grandchild = child.transaction(async (g) => { await g.putPage(`queued-${ending}/grand`, NOTE); ready(); await held; });
            grandchild.catch(() => undefined);
            await grandchildOpen;
            // Queued behind the open grandchild: it cannot run until the grandchild ends, which here it never does.
            child.putPage(`queued-${ending}/child`, NOTE).catch(() => undefined);
            if (ending === 'fails') throw new Error('child fails');
          });
        } catch { /* the caller believes the failed nested transaction wrote nothing */ }
      });
      outer.catch(() => undefined);
      expect(await within(outer, 10_000)).toBe('rejected:internal_error');
      hold();
      for (const slug of ['outer', 'grand', 'child']) expect(await brain.engine.getPage(`queued-${ending}/${slug}`)).toBeNull();
      expect(await within(brain.engine.putPage(`queued-${ending}/after`, NOTE), 5_000)).toBe('resolved');
    }, 60_000);
  }

  withAddon('a nested transaction that fails before its own nested one opens rolls back the whole transaction', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    let grandchild: Promise<unknown> | null = null;
    let caught: unknown = null;
    const outer = brain.engine.transaction(async (tx) => {
      await tx.putPage('race/outer', NOTE);
      try {
        await tx.transaction(async (child) => {
          await child.putPage('race/child', NOTE);
          // Started and not awaited: the child fails before the grandchild has opened its savepoint.
          grandchild = child.transaction(async (g) => { await g.putPage('race/grand', NOTE); });
          grandchild.catch(() => undefined);
          throw new Error('child fails');
        });
      } catch (error) { caught = error; /* the caller believes the failed nested transaction wrote nothing */ }
      await grandchild?.catch(() => undefined);
    });
    outer.catch(() => undefined);
    expect(await within(outer, 10_000)).toBe('rejected:internal_error');
    expect((caught as Error | null)?.message).toBe('child fails');
    for (const slug of ['race/outer', 'race/child', 'race/grand']) expect(await brain.engine.getPage(slug)).toBeNull();
    expect(await within(brain.engine.putPage('race/after', NOTE), 5_000)).toBe('resolved');
  }, 60_000);

  withAddon('a write inside a read-only transaction rejects with the read-only refusal and writes nothing', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const error = await brain.engine.transaction(async (tx) => { await tx.putPage('readonly/probe', NOTE); }, { readOnly: true })
      .then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ code: '25006', message: 'cannot execute putPage in a read-only transaction' });
    expect(await brain.engine.getPage('readonly/probe')).toBeNull();
    // The writer is free again: a write after the refused transaction commits.
    expect(await within(brain.engine.putPage('readonly/after', NOTE), 5_000)).toBe('resolved');
  }, 30_000);

  withAddon('a nested transaction\'s rollback leaves unset trust settings unset', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const names = ['gbrain.write_request', 'gbrain.write_principal_id'];
    const read = await brain.engine.transaction(async (tx) => {
      const before = await tx.readTransactionSettings(names);
      await tx.transaction(async () => { throw new Error('child fails'); }).catch(() => undefined);
      return { before, after: await tx.readTransactionSettings(names) };
    });
    // As on PGLite and Postgres: a setting nobody set reads null before and after.
    expect(read).toEqual({ before: [null, null], after: [null, null] });
  }, 30_000);

  withAddon('disconnect ends a transaction called before it began that a stop hook waits for, even when its writer opens later', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    // Called just before disconnect: the call has not opened its writer yet when disconnect begins.
    const tx = brain.engine.transaction(async () => new Promise<never>(() => undefined));
    tx.catch(() => undefined);
    brain.engine.registerBeforeDisconnect(async () => { await tx.catch(() => undefined); });
    expect(await within(brain.engine.disconnect(), 15_000)).toBe('resolved');
    expect(await within(tx, 1_000)).toBe('rejected:engine_closed');
  }, 30_000);

  withAddon('a write still pending when its nested transaction fails is rolled back with it', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    // A source_path makes putPage read the sources before its native write, so the write is still pending when the
    // callback throws.
    const pendingNote = { ...NOTE, source_path: 'pending/page.md' };
    let pending: Promise<unknown> | null = null;
    const outer = brain.engine.transaction(async (tx) => {
      await tx.putPage('pending/outer', NOTE);
      try {
        await tx.transaction(async (child) => {
          pending = child.putPage('pending/page', pendingNote);
          pending.catch(() => undefined);
          throw new Error('child fails');
        });
      } catch { /* the caller believes the failed nested transaction wrote nothing */ }
      await pending?.catch(() => undefined);
    });
    expect(await within(outer, 10_000)).toBe('resolved');
    expect(await brain.engine.getPage('pending/outer')).not.toBeNull();
    expect(await brain.engine.getPage('pending/page')).toBeNull();
  }, 30_000);

  withAddon('a parent write made while its nested transaction is open survives that nested transaction\'s rollback', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    let parentWrite: Promise<unknown> | null = null;
    const outer = brain.engine.transaction(async (tx) => {
      try {
        await tx.transaction(async (child) => {
          await child.putPage('sibling/child', NOTE);
          parentWrite = tx.putPage('sibling/parent', NOTE);
          parentWrite.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 100));
          throw new Error('child fails');
        });
      } catch { /* the nested transaction's own write is meant to be gone, the parent's kept */ }
      await parentWrite;
    });
    expect(await within(outer, 10_000)).toBe('resolved');
    expect(await brain.engine.getPage('sibling/parent')).not.toBeNull();
    expect(await brain.engine.getPage('sibling/child')).toBeNull();
  }, 30_000);
  withAddon('a chronicle store call made on the engine from inside its own transaction rejects transaction_reentry', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const store = await brain.engine.chronicleStore();
    const outer = brain.engine.transaction(async () => { await store.supersedeStaleRows(); });
    outer.catch(() => undefined);
    expect(await within(outer, 5_000)).toBe('rejected:internal_error');
    expect(await outer.then(() => null, (e: { reason?: string }) => e.reason)).toBe('transaction_reentry');
    // The writer is free again, and the store still serves calls outside the transaction.
    expect(await within(store.supersedeStaleRows(), 5_000)).toBe('resolved');
  }, 30_000);

  withAddon('a chronicle store write made on a transaction while its nested transaction is open survives that rollback', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    await brain.engine.putPage('chronicle/page', NOTE);
    const pageId = Number((await brain.engine.getPage('chronicle/page'))!.id);
    const queue = { sourceId: 'default', pageId, contentHash: 'hash', extractorVersion: 1, slug: 'chronicle/page', campaignId: 'campaign',
      attemptCapUsd: 1, maxAttempts: 3, pricingPolicy: 'strict', maxUsd: 5, defaultMaxAttempts: 3 };
    let parentWrite: Promise<unknown> | null = null;
    const outer = brain.engine.transaction(async (tx) => {
      const store = await tx.chronicleStore();
      try {
        await tx.transaction(async (child) => {
          await child.putPage('chronicle/child', NOTE);
          parentWrite = store.queueCampaignRow(queue);
          parentWrite.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 100));
          throw new Error('child fails');
        });
      } catch { /* the nested transaction's own write is meant to be gone, the parent's kept */ }
      await parentWrite;
    });
    expect(await within(outer, 10_000)).toBe('resolved');
    expect(await brain.engine.getPage('chronicle/child')).toBeNull();
    // The parent's queued row is there: one attempt adds to it.
    expect(await (await brain.engine.chronicleStore()).addAttempt(['default', pageId, 'hash', 1])).toEqual([{ attempts: 1 }]);
  }, 30_000);
});
