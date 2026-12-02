/**
 * The addon proofs. Each case takes the loaded addon and throws if the behavior is wrong.
 * `run.ts` runs all of them under Bun; `selfcheck.ts` runs the ones in `compiledCases` inside a
 * `bun build --compile` executable.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Addon, Pool } from './addon.ts';

export interface Case {
  name: string;
  run(addon: Addon): Promise<void> | void;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Wait until `check` holds, for at most `ms`. */
async function until(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) throw new assert.AssertionError({ message: `timed out waiting for ${what}` });
    await sleep(5);
  }
}

/** The error a synchronous call throws. */
function thrown(call: () => unknown): Error & Record<string, unknown> {
  try {
    call();
  } catch (error) {
    assert.ok(error instanceof Error, 'throws must be real Error objects');
    return error as Error & Record<string, unknown>;
  }
  throw new assert.AssertionError({ message: 'expected the call to throw' });
}

/** Await a promise that must reject, and return the rejection. */
async function rejection(promise: Promise<unknown>): Promise<Error & Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof Error, 'rejections must be real Error objects');
    return error as Error & Record<string, unknown>;
  }
  throw new assert.AssertionError({ message: 'expected the promise to reject' });
}

/** A fresh brain directory, removed when `body` ends. */
async function withBrainDir(body: (dir: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-store-smoke-'));
  try {
    await body(join(root, 'brain'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const cases: Case[] = [
  {
    name: 'metadata: target, abi, build hash, catalog version, format versions',
    run(addon) {
      assert.match(addon.target, /^(linux|darwin|win32)-(x64|arm64)(-(glibc|musl))?$/);
      assert.equal(addon.engineAbi, 1);
      assert.match(addon.engineBuild, /^[0-9a-f]{64}$/);
      assert.equal(addon.catalogVersion, 0);
      // Formats 1 to 9, then 12, 13 and 14, then the seeded-store number 19, then the newest this build writes (never
      // pinned as a literal); formats 10, 11 and 15 to 18 are allotted to other lanes and are not opened.
      const newest = Math.max(...(addon.formatVersions as number[]));
      assert.ok(newest > 19, `newest store format ${newest}`);
      const own = [...Array.from({ length: 9 }, (_, i) => i + 1), 12, 13, 14, 19, newest];
      assert.deepEqual(addon.formatVersions, own);
    },
  },
  {
    name: 'event loop stays free: a timer fires while a native task runs',
    async run(addon) {
      const pool = new addon.Pool(2);
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      const startedAt = performance.now();
      try {
        assert.equal(await pool.blockFor(300), 300);
      } finally {
        clearInterval(timer);
      }
      assert.ok(performance.now() - startedAt >= 290, 'the task waited for its full time');
      // A blocked loop would give 0 or 1 ticks. 300 ms at 10 ms is about 30; allow a lot of slack.
      assert.ok(ticks >= 10, `timer fired only ${ticks} times during a 300 ms native task`);
      await pool.shutdown(1000);
    },
  },
  {
    name: 'typed arrays: sync sum, scale, in-place scale, offset views, empty array',
    run(addon) {
      assert.equal(addon.sumF32(new Float32Array([1, 2, 3.5])), 6.5);
      const input = new Float32Array([1, 2, 3]);
      const scaled = addon.scaleF32(input, 2);
      assert.deepEqual([...scaled], [2, 4, 6]);
      assert.deepEqual([...input], [1, 2, 3], 'scaleF32 leaves its input alone');
      assert.notEqual(scaled.buffer, input.buffer, 'scaleF32 returns a new array');
      const mutable = new Float32Array([1, 2, 3]);
      assert.equal(addon.scaleInPlaceF32(mutable, 3), 3);
      assert.deepEqual([...mutable], [3, 6, 9], 'scaleInPlaceF32 writes into the caller array');
      const window = new Float32Array([5, 1, 2, 5]);
      addon.scaleInPlaceF32(window.subarray(1, 3), 10);
      assert.deepEqual([...window], [5, 10, 20, 5], 'an offset view only touches its own window');
      // A view into the middle of a larger buffer must read only its own window.
      const backing = new Float32Array([100, 100, 1, 2, 3, 100]);
      assert.equal(addon.sumF32(backing.subarray(2, 5)), 6);
      assert.equal(addon.sumF32(new Float32Array(0)), 0);
      assert.equal(addon.scaleF32(new Float32Array(0), 3).length, 0);
    },
  },
  {
    name: 'typed arrays: async calls copy the input before returning',
    async run(addon) {
      const pool = new addon.Pool(1);
      // Occupy the only worker so the sum is still queued when the array changes below.
      const busy = pool.blockFor(100);
      const values = new Float32Array([1, 2, 3]);
      const sum = pool.sumF32(values);
      const scaled = pool.scaleF32(values, 10);
      values.fill(1000);
      assert.equal(await sum, 6, 'the sum used the values at call time');
      assert.deepEqual([...(await scaled)], [10, 20, 30]);
      await busy;
      assert.equal(await pool.sumF32(new Float32Array(0)), 0);
      await pool.shutdown(1000);
    },
  },
  {
    name: 'panics: a sync panic is a typed Error and the process keeps working',
    run(addon) {
      let caught: (Error & Record<string, unknown>) | undefined;
      try {
        addon.probePanicSync();
      } catch (error) {
        caught = error as Error & Record<string, unknown>;
      }
      assert.ok(caught instanceof Error);
      assert.equal(caught.code, 'internal_error');
      assert.match(String(caught.diagnosticId), /^gbrain-\d+-\d+$/);
      assert.ok(!caught.message.includes('on purpose'), 'the panic text must not reach callers');
      assert.equal(addon.sumF32(new Float32Array([4])), 4, 'the next call still works');
    },
  },
  {
    name: 'panics: an async panic rejects, and the same pool runs the next task',
    async run(addon) {
      const pool = new addon.Pool(1);
      const error = await rejection(pool.probePanic());
      assert.equal(error.code, 'internal_error');
      assert.match(String(error.diagnosticId), /^gbrain-\d+-\d+$/);
      assert.equal(await pool.sumF32(new Float32Array([1, 2])), 3, 'the only worker survived');
      assert.equal(pool.state, 'running');
      await pool.shutdown(1000);
    },
  },
  {
    name: 'cancellation: a token cancelled after start rejects with completedSteps',
    async run(addon) {
      const pool = new addon.Pool(1);
      const token = new addon.CancelToken();
      const controller = new AbortController();
      // The mapping the TypeScript wrapper will use for AbortSignal.
      controller.signal.addEventListener('abort', () => token.cancel());
      const task = pool.runSteps(200, 10, token);
      await sleep(80);
      controller.abort();
      const error = await rejection(task);
      assert.equal(error.code, 'cancelled');
      assert.equal(error.started, true);
      const done = error.completedSteps as number;
      assert.ok(done > 0 && done < 200, `completedSteps was ${done}`);
      assert.equal(token.cancelled, true);
      // Not cancelled: runs to the end.
      assert.equal(await pool.runSteps(3, 5, new addon.CancelToken()), 3);
      // Cancelled before it starts: rejects with started=false and zero steps.
      const early = new addon.CancelToken();
      early.cancel();
      const earlyError = await rejection(pool.runSteps(5, 5, early));
      assert.equal(earlyError.code, 'cancelled');
      assert.equal(earlyError.completedSteps, 0);
      await pool.shutdown(1000);
    },
  },
  {
    name: 'shutdown: queued tasks cancel, running tasks are awaited, later calls reject',
    async run(addon) {
      const pool = new addon.Pool(1);
      const running = pool.blockFor(300);
      const queuedA = rejection(pool.blockFor(10));
      const queuedB = rejection(pool.blockFor(10));
      await until('the first task to start', () => pool.running === 1);
      assert.equal(pool.running, 1);
      assert.equal(pool.queued, 2);
      const startedAt = performance.now();
      const report = await pool.shutdown(5000);
      const waited = performance.now() - startedAt;
      assert.deepEqual(report, { cancelledQueued: 2, finishedRunning: 1, abandonedRunning: 0 });
      assert.ok(waited < 2000, `shutdown took ${waited.toFixed(0)} ms`);
      assert.equal(await running, 300, 'the running task finished normally');
      for (const error of await Promise.all([queuedA, queuedB])) {
        assert.equal(error.code, 'cancelled');
        assert.equal(error.started, false);
        assert.equal(error.completedSteps, 0);
      }
      assert.equal(pool.state, 'closed');
      assert.equal((await rejection(pool.blockFor(1))).code, 'engine_shutdown');
      assert.equal((await rejection(pool.sumF32(new Float32Array(1)))).code, 'engine_shutdown');
      // Shutting down again is allowed and reports nothing left to do.
      assert.deepEqual(await pool.shutdown(100), {
        cancelledQueued: 0,
        finishedRunning: 0,
        abandonedRunning: 0,
      });
    },
  },
  {
    name: 'shutdown: the wait is bounded when a task will not finish in time',
    async run(addon) {
      const pool: Pool = new addon.Pool(1);
      const slow = pool.blockFor(1500);
      await until('the slow task to start', () => pool.running === 1);
      const startedAt = performance.now();
      const report = await pool.shutdown(150);
      const waited = performance.now() - startedAt;
      assert.equal(report.abandonedRunning, 1);
      assert.equal(report.finishedRunning, 0);
      assert.ok(waited >= 140 && waited < 1000, `waited ${waited.toFixed(0)} ms for a 150 ms bound`);
      assert.equal(pool.state, 'closed');
      assert.equal(await slow, 1500, 'the abandoned task still settles its promise');
    },
  },
  {
    name: 'shutdown: admission closes before shutdown() returns, not when it settles',
    async run(addon) {
      const pool = new addon.Pool(1);
      const running = pool.blockFor(200);
      const queued = rejection(pool.blockFor(10));
      await until('the first task to start', () => pool.running === 1);
      const pending = pool.shutdown(5000);
      // The shutdown promise is still pending; nothing new may get in.
      assert.equal(pool.state, 'shutting_down');
      assert.equal((await rejection(pool.blockFor(1))).code, 'engine_shutdown');
      assert.equal((await rejection(pool.runSteps(1, 1))).code, 'engine_shutdown');
      assert.equal((await rejection(pool.sumF32(new Float32Array([1])))).code, 'engine_shutdown');
      assert.deepEqual(await pending, { cancelledQueued: 1, finishedRunning: 1, abandonedRunning: 0 });
      assert.equal((await queued).code, 'cancelled');
      assert.equal(await running, 200);
      assert.equal(pool.state, 'closed');
      await until('the worker to exit', () => pool.workers === 0);
    },
  },
  {
    name: 'pool: the worker count is bounded and a pool with no workers still gets one',
    async run(addon) {
      const one = new addon.Pool(0);
      assert.equal(one.workers, 1);
      assert.equal(await one.blockFor(1), 1);
      await one.shutdown(1000);
      const capped = new addon.Pool(100_000);
      assert.equal(capped.workers, 256);
      await capped.shutdown(1000);
      await until('the capped workers to exit', () => capped.workers === 0);
    },
  },
  {
    name: 'pool: a pool collected without shutdown stops its workers',
    async run(addon) {
      const collect = (globalThis as { Bun?: { gc(full: boolean): void } }).Bun?.gc;
      assert.ok(collect, 'this case runs under Bun, which can force a collection');
      const before = addon.liveWorkers();
      (() => {
        for (let i = 0; i < 8; i++) new addon.Pool(2);
      })();
      assert.equal(addon.liveWorkers(), before + 16);
      await until(
        'the collected pools to stop their workers',
        () => {
          collect(true);
          return addon.liveWorkers() <= before;
        },
        10_000,
      );
    },
  },
  {
    name: 'typed arrays: a view of a SharedArrayBuffer is refused by every entry point',
    async run(addon) {
      const shared = new Float32Array(new SharedArrayBuffer(12));
      shared.set([1, 2, 3]);
      const pool = new addon.Pool(1);
      const calls: Array<[string, () => unknown]> = [
        ['sumF32', () => addon.sumF32(shared)],
        ['scaleF32', () => addon.scaleF32(shared, 2)],
        ['scaleInPlaceF32', () => addon.scaleInPlaceF32(shared, 2)],
        ['pool.sumF32', () => pool.sumF32(shared)],
        ['pool.scaleF32', () => pool.scaleF32(shared, 2)],
      ];
      for (const [name, call] of calls) {
        const error = thrown(call);
        assert.equal(error.code, 'InvalidArg', `${name} code`);
        assert.match(error.message, /SharedArrayBuffer/, `${name} message`);
      }
      assert.deepEqual([...shared], [1, 2, 3], 'nothing wrote into the shared memory');
      assert.equal(addon.sumF32(new Float32Array([1, 2, 3])), 6, 'a plain array still works');
      assert.equal(await pool.sumF32(new Float32Array([2])), 2);
      await pool.shutdown(1000);
    },
  },
  {
    // The refusal above asks the runtime whether the buffer is a plain ArrayBuffer
    // (napi_is_arraybuffer), which reads the engine's own record of the buffer, not JavaScript
    // state. Hiding the global constructor or swapping the prototype must not change the answer.
    name: 'typed arrays: shared memory is refused even with SharedArrayBuffer hidden or a swapped prototype',
    async run(addon) {
      const realShared = globalThis.SharedArrayBuffer;
      const shared = new Float32Array(new realShared(12));
      shared.set([1, 2, 3]);
      const swapped = new Float32Array(new realShared(12));
      swapped.set([1, 2, 3]);
      Object.setPrototypeOf(swapped.buffer, ArrayBuffer.prototype);
      const pool = new addon.Pool(1);
      try {
        // @ts-expect-error hiding the global on purpose
        globalThis.SharedArrayBuffer = undefined;
        for (const [label, values] of [['hidden constructor', shared], ['swapped prototype', swapped]] as const) {
          const calls: Array<[string, () => unknown]> = [
            ['sumF32', () => addon.sumF32(values)],
            ['scaleF32', () => addon.scaleF32(values, 2)],
            ['scaleInPlaceF32', () => addon.scaleInPlaceF32(values, 2)],
            ['pool.sumF32', () => pool.sumF32(values)],
            ['pool.scaleF32', () => pool.scaleF32(values, 2)],
          ];
          for (const [name, call] of calls) {
            assert.equal(thrown(call).code, 'InvalidArg', `${label}: ${name} refuses`);
          }
          assert.deepEqual([...values], [1, 2, 3], `${label}: memory untouched`);
        }
      } finally {
        globalThis.SharedArrayBuffer = realShared;
        await pool.shutdown(1000);
      }
    },
  },
  {
    name: 'sink: a full queue says queue_full, closing says closing, nothing is lost',
    async run(addon) {
      assert.equal(addon.sinkMaxQueueSize, 4);
      const received: number[] = [];
      const sink = new addon.Sink(value => received.push(value));
      // Synchronous emits cannot drain between calls, so the fifth must be refused.
      const statuses = [0, 1, 2, 3, 4, 5, 6, 7].map(n => sink.emit(n));
      assert.deepEqual(statuses.slice(0, 4), ['ok', 'ok', 'ok', 'ok']);
      assert.ok(statuses.slice(4).every(status => status === 'queue_full'), statuses.join(','));
      await sleep(50);
      assert.deepEqual(received, [0, 1, 2, 3], 'every ok value was delivered, in order');

      // From a Rust thread the same rule holds.
      const before = received.length;
      const fromThread = await sink.emitFromThread(50);
      assert.ok(fromThread.every(status => status === 'ok' || status === 'queue_full'));
      await sleep(50);
      assert.equal(received.length - before, fromThread.filter(status => status === 'ok').length);

      sink.close();
      assert.equal(sink.emit(9), 'closing');
      assert.deepEqual(await sink.emitFromThread(2), ['closing', 'closing']);
      await sleep(20);
    },
  },
  {
    name: 'store: open, reopen, a second open is refused, close',
    async run(addon) {
      await withBrainDir(async dir => {
        const pool = new addon.Pool(2);
        const first = new addon.Brain(pool);
        assert.equal(first.isOpen, false);
        const opened = await first.open(dir, { schemaVersion: 319 });
        assert.equal(opened.created, true);
        assert.equal(opened.format_version, addon.formatVersions.at(-1)); // the store's current format, from the addon's own list (the metadata case pins the whole list)
        assert.match(opened.brain_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.equal(first.isOpen, true);

        const second = new addon.Brain(pool);
        const refused = await rejection(second.open(dir));
        assert.equal(refused.code, 'store_locked');
        assert.equal(second.isOpen, false);
        assert.equal((await first.info()).brain_id, opened.brain_id, 'the owner keeps working');
        assert.equal(await first.getConfig('version'), '319');
        assert.equal(await first.getConfig('nothing'), null);
        await first.setConfig('sync.repo', '/work');
        assert.deepEqual(await first.listConfigKeys('sync.'), ['sync.repo']);
        assert.equal(await first.unsetConfig('sync.repo'), 1);
        const sources = await first.listAllSources();
        assert.deepEqual(sources.map(s => s.id), ['default']);
        assert.deepEqual(sources[0]!.config, { federated: true });
        assert.equal(await first.getSourceById('nope'), null);

        await first.close();
        assert.equal(first.isOpen, false);
        assert.equal((await rejection(first.info())).code, 'store_closed');
        await first.close();

        const reopened = await second.open(dir);
        assert.equal(reopened.created, false);
        assert.equal(reopened.brain_id, opened.brain_id);
        await second.close();
        await pool.shutdown(1000);
      });
    },
  },
  {
    name: 'store: a close called while an open is still queued releases the brain',
    async run(addon) {
      await withBrainDir(async dir => {
        const pool = new addon.Pool(1);
        const busy = pool.blockFor(200);
        const brain = new addon.Brain(pool);
        const queued = rejection(brain.open(dir));
        await brain.close();
        assert.equal((await queued).code, 'store_closed');
        await busy;
        assert.equal(brain.isOpen, false);
        const other = new addon.Brain(pool);
        assert.equal((await other.open(dir)).created, true, 'the queued open took no lock and created nothing');
        await other.close();
        const reopened = await brain.open(dir);
        assert.equal(reopened.created, false, 'the handle opens again after the close');
        await brain.close();
        await pool.shutdown(1000);
      });
    },
  },
  {
    name: 'store: put, get, list, tags, versions and delete a page',
    async run(addon) {
      await withBrainDir(async dir => {
        const pool = new addon.Pool(2);
        const brain = new addon.Brain(pool);
        await brain.open(dir);
        assert.equal(await brain.readPageSnapshot('people/ada'), null);
        assert.deepEqual(await brain.listPages(), []);
        const put = await brain.putPage('People/Ada', {
          type: 'person',
          title: 'Ada Lovelace',
          compiled_truth: 'Wrote the first program.',
          frontmatter: { born: 1815 },
        });
        assert.equal(put.slug, 'people/ada');
        assert.equal(put.source_id, 'default');
        assert.equal(put.text_projection_revision, put.knowledge_revision, 'put indexes the page');
        const found = await brain.searchKeyword('first program');
        assert.deepEqual(found.map(r => r.slug), ['people/ada']);
        assert.equal(found[0].chunk_source, 'compiled_truth');
        assert.equal(found[0].stale, false);
        assert.deepEqual(await brain.searchKeyword('first program', { type: 'company' }), []);
        assert.equal((await brain.getChunks('people/ada')).length, 1);
        assert.match(put.updated_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
        const snapshot = await brain.readPageSnapshot('people/ada');
        assert.equal(snapshot!.page.title, 'Ada Lovelace');
        assert.equal(snapshot!.revision, put.knowledge_revision);
        assert.deepEqual(snapshot!.page.frontmatter, { born: 1815 });
        await brain.addTag('people/ada', 'math');
        assert.deepEqual(await brain.getTags('people/ada'), ['math']);
        assert.deepEqual((await brain.listPages({ tag: 'math' })).map(p => p.slug), ['people/ada']);

        const stale = await rejection(
          brain.putPage('people/ada', { type: 'person', title: 'x', compiled_truth: 'y' }, { expectedRevision: put.knowledge_revision }),
        );
        assert.equal(stale.code, 'revision_conflict', 'adding a tag moved the revision');
        const blank = await rejection(brain.putPage('people/ada', { type: 'person', title: 'x', compiled_truth: '' }));
        assert.equal(blank.code, 'empty_overwrite');
        assert.equal((await rejection(brain.putPage('../x', { type: 'note', title: 'x', compiled_truth: 'y' }))).code, 'invalid_slug');

        const version = await brain.createVersion('people/ada');
        assert.equal(version.compiled_truth, 'Wrote the first program.');
        assert.equal((await brain.getVersions('people/ada')).length, 1);
        assert.deepEqual(await brain.resolveSlugs('people/ada'), ['people/ada']);
        // A partial name resolves the way pg_trgm does on PGLite and Postgres: an exact slug first, else a similar
        // title or a slug that contains the name (engine-sql/pages.ts resolveSlugs).
        assert.deepEqual(await brain.resolveSlugs('ada'), ['people/ada'], 'resolveSlugs falls back to a pg_trgm-style partial match');
        assert.deepEqual(await brain.resolveSlugs('zzqx'), [], 'resolveSlugs finds nothing for a name no page resembles');
        assert.deepEqual(await brain.resolveSlugs('zzz'), [], 'resolveSlugs finds nothing for a name no page has');
        assert.deepEqual(await brain.softDeletePage('people/ada'), { slug: 'people/ada' });
        assert.equal(await brain.readPageSnapshot('people/ada'), null);
        assert.equal(await brain.countPages(), 0);
        assert.equal(await brain.restorePage('people/ada'), true);
        assert.equal(await brain.countPages(), 1);

        await brain.close();
        const again = new addon.Brain(pool);
        await again.open(dir);
        assert.equal((await again.readPageSnapshot('people/ada'))!.page.title, 'Ada Lovelace', 'the page survives a reopen');
        await again.putPage('people/ada', { type: 'person', title: 'Ada Lovelace', compiled_truth: 'Wrote the first program.' });
        assert.deepEqual((await again.searchKeyword('program')).map(r => r.slug), ['people/ada'], 'search works after a reopen');
        assert.equal(await again.countChunks(), 1);
        await again.upsertChunks('people/ada', [{ chunk_index: 0, chunk_text: 'engine notes', chunk_source: 'timeline' }]);
        await again.deleteChunks('people/ada');
        assert.equal(await again.countChunks(), 0);
        await again.deletePage('people/ada');
        assert.equal(await again.readPageSnapshot('people/ada', { includeDeleted: true }), null);
        await again.close();
        await pool.shutdown(1000);
      });
    },
  },
  {
    name: 'store: a journaled write is idempotent, conflicts are receipts, a second open refuses',
    async run(addon) {
      await withBrainDir(async dir => {
        const pool = new addon.Pool(2);
        const brain = new addon.Brain(pool);
        await brain.open(dir);
        const principal = { kind: 'local_cli', id: 'smoke' };
        const request = '11111111-1111-4111-8111-111111111111';
        const mutation = {
          principal,
          requestId: request,
          slug: 'notes/first',
          page: { type: 'note', title: 'First note', compiled_truth: 'The journal keeps one receipt per request.' },
        };
        const receipt = await brain.submitPageMutation(mutation);
        assert.equal(receipt.state, 'committed');
        assert.equal(receipt.status, 'created');
        assert.deepEqual(await brain.submitPageMutation(mutation), receipt, 'the same request returns the same receipt');
        const other = await rejection(
          brain.submitPageMutation({ ...mutation, page: { ...mutation.page, compiled_truth: 'different' } }),
        );
        assert.equal(other.code, 'idempotency_conflict');
        const stale = await brain.submitPageMutation({
          principal,
          requestId: '22222222-2222-4222-8222-222222222222',
          slug: 'notes/first',
          page: { type: 'note', title: 'x', compiled_truth: 'y' },
          options: { expectedRevision: '00000000-0000-4000-8000-000000000000' },
        });
        assert.equal(stale.state, 'conflict');
        assert.equal(stale.write_error, 'revision_conflict');
        assert.deepEqual((await brain.searchKeyword('receipt per request')).map(r => r.slug), ['notes/first']);
        assert.deepEqual(await brain.journalOutstanding(), { brain: 0, principals: {} });
        const writer = await brain.registerLocalWriter({
          id: '33333333-3333-4333-8333-333333333333',
          lane: 'cli',
          credentialHash: 'a'.repeat(64),
        });
        assert.equal(writer.lane, 'cli');
        assert.equal((await brain.getBrainIdentity()).brain_id, (await brain.info()).brain_id);

        const second = new addon.Brain(pool);
        assert.equal((await rejection(second.open(dir))).code, 'store_locked');
        await brain.close();
        const again = new addon.Brain(pool);
        await again.open(dir);
        assert.deepEqual(await again.submitPageMutation(mutation), receipt, 'the receipt survives a reopen');
        assert.equal((await again.getWriteRequest(principal, request))!.sequence, 1);
        await again.close();
        await pool.shutdown(1000);
      });
    },
  },
  {
    name: 'store: links, graph walks, timeline and the stale flag',
    async run(addon) {
      await withBrainDir(async dir => {
        const pool = new addon.Pool(2);
        const brain = new addon.Brain(pool);
        await brain.open(dir);
        for (const slug of ['g/a', 'g/b', 'g/c']) {
          await brain.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} zebra` });
        }
        assert.equal(await brain.addLink('g/a', 'g/b', { linkType: 'cites', context: 'ab' }), null);
        assert.equal(await brain.addLinksBatch([{ from_slug: 'g/b', to_slug: 'g/c', link_type: 'cites' }]), 1);
        assert.deepEqual((await brain.getLinks('g/a')).map(l => [l.to_slug, l.link_type, l.context]), [['g/b', 'cites', 'ab']]);
        assert.deepEqual((await brain.getBacklinks('g/c')).map(l => l.from_slug), ['g/b']);
        assert.deepEqual((await brain.traverseGraph('g/a', 1)).map(n => [n.slug, n.depth]), [['g/a', 0], ['g/b', 1]]);
        assert.deepEqual((await brain.traverseGraph('g/a')).map(n => n.slug), ['g/a', 'g/b', 'g/c'], 'default depth');
        const paths = await brain.traversePathsDetailed('g/c', { depth: 2, direction: 'in' });
        assert.deepEqual(paths.paths.map(p => [p.from_slug, p.to_slug, p.depth]), [['g/b', 'g/c', 1], ['g/a', 'g/b', 2]]);
        assert.equal(paths.truncated, false);
        assert.equal((await brain.traversePaths('g/a', { depth: 1 })).length, 1);
        const refused = await rejection(brain.addLink('g/a', 'g/c', { linkSource: 'Bad_Source' }));
        assert.equal(refused.code, 'constraint_violation');
        assert.equal((await rejection(brain.addLink('g/a', 'g/none'))).code, 'page_not_found');
        assert.equal(await brain.removeLink('g/a', 'g/b', { linkType: 'cites' }), 1);

        assert.equal((await brain.searchKeyword('zebra', { type: 'note' })).find(r => r.slug === 'g/a')!.stale, false);
        assert.equal(await brain.addTimelineEntry('g/a', { date: '2026-01-02', summary: 'met' }), true);
        assert.equal(await brain.addTimelineEntry('g/a', { date: '2026-01-02', summary: 'met' }), false);
        assert.equal(await brain.addTimelineEntriesBatch([{ slug: 'g/a', date: '2026-01-03', summary: 'again' }]), 1);
        assert.deepEqual((await brain.getTimeline('g/a')).map(e => [e.date, e.summary]), [['2026-01-03', 'again'], ['2026-01-02', 'met']]);
        assert.equal((await rejection(brain.addTimelineEntry('g/a', { date: 'soon', summary: 'x' }))).code, 'invalid_argument');
        assert.equal((await brain.searchKeyword('zebra')).find(r => r.slug === 'g/a')!.stale, true, 'an entry after the last write');
        await brain.close();
        await pool.shutdown(1000);
      });
    },
  },
];

/** The cases that make sense inside a compiled executable (everything in-process and quick). */
export const compiledCases: Case[] = cases.filter(c =>
  /^(metadata|typed arrays|panics|cancellation|shutdown: queued|sink)/.test(c.name),
);
