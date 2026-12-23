/**
 * #13989: a synthesis answer that is paid for survives a checkout refresh.
 *   - a refresh during the call: the run waits for it and saves the pages, or keeps them for the next run; one call in all
 *   - a refresh that never ends or needs a person: no run pays again, and each run waits a bounded time
 *   - a refresh at the last publish puts the publish off instead of failing the phase
 *   - oneshot and agentic children, `persistence.refresh_barrier` off and on
 *   - queue recovery, a stopped run, a dead one and one out of time never cancel a held child
 *   - a transcript that grew meanwhile keeps its paid pages, and an explicit run finishes only its own transcripts
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { releaseHeldSynthesis } from '../src/core/engine-sql/held-synthesis.ts';
import { CYCLE_DEADLINE_RESERVE_MS } from '../src/core/cycle/base-phase.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { _setRepairRefreshWaitForTests } from '../src/core/persistence/admission-retry.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { expireDeferredWrites } from '../src/core/persistence/refresh-barrier.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { managedSynthesisFixture, type SynthesisFixture } from './helpers/managed-synthesis-fixture.ts';
import { freezeCorpusSessions } from './helpers/frozen-corpus.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { refreshEnds, refreshStarts } from './helpers/checkout-refresh.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const usage = { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 };
const body = (i: number) => `A memory strategy with [[people/example]]. Evidence item ${i}.`;

for (const backend of testBackends()) describe(`#13989 (${backend}): a paid synthesis survives a checkout refresh`, () => {
  let engine: BrainEngine;
  let closeEngine: () => Promise<void>;
  let restoreWriteWait = () => {};

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    restoreWriteWait = __setMaintenanceWriteWaitForTests(5_000);
    if (backend === 'postgres') {
      const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      engine = pg.engine; closeEngine = pg.close;
    } else {
      const pglite = new PGLiteEngine();
      await pglite.connect({}); await pglite.initSchema();
      engine = pglite; closeEngine = () => pglite.disconnect();
    }
  }, 120_000);
  afterEach(async () => {
    _setRepairRefreshWaitForTests(null);
    await engine.setConfig('persistence.refresh_barrier', 'false');
    await engine.executeRaw("DELETE FROM config WHERE key='persistence.refresh_barrier_max_wait_ms'");
    await engine.setConfig('agent.use_gateway_loop', 'false');
    await engine.setConfig('dream.synthesize.mode', 'oneshot');
    resetWriteSwitches();
  });
  afterAll(async () => { restoreWriteWait(); await disposePersistenceConsumer(engine); await closeEngine(); resetGateway(); });

  /** Counts paid synthesis calls (triage apart); `during` runs while the nth call is in flight. */
  const provider = (during: (call: number) => Promise<void>) => {
    const paid = { calls: 0 };
    __setChatTransportForTests(async opts => {
      const triage = (opts.system ?? '').startsWith('You triage');
      const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(JSON.stringify(opts.messages?.[0]?.content ?? ''))?.[1] ?? 'missing';
      if (!triage) await during(++paid.calls);
      const slug = (i: number) => `wiki/personal/reflections/session${i ? `-${i}` : ''}-${hash}`;
      const done = { usage, model: opts.model!, providerId: 'anthropic' };
      if (!triage && opts.tools?.length) {
        const turn = opts.messages!.filter(m => m.role === 'assistant').length;
        if (turn < 2) return { ...done, text: '', stopReason: 'tool_calls', blocks: [{ type: 'tool-call', toolCallId: `w-${turn}`, toolName: 'brain_put_page',
          input: { slug: slug(turn), content: `---\ntitle: Session ${turn}\ntype: note\n---\n${body(turn)}` } }] } as never;
        return { ...done, text: 'Saved.', stopReason: 'end', blocks: [{ type: 'text', text: 'Saved.' }] } as never;
      }
      const text = JSON.stringify(triage ? { score: 0.9, content_type: 'reflection', segments: [], entities: [], reasons: ['durable insight'] }
        : { pages: [0, 1].map(i => ({ slug: slug(i), title: `Session ${i}`, type: 'note', body: body(i) })), skipped: false });
      return { ...done, text, stopReason: 'end', blocks: [{ type: 'text', text }] } as never;
    });
    return paid;
  };
  const pages = async (f: SynthesisFixture) => (await engine.executeRaw<{ slug: string }>(
    "SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'wiki/personal/reflections/%' ORDER BY slug", [f.sourceId])).length;
  const jobs = (f: SynthesisFixture) => engine.executeRaw<{ id: number; status: string; attempts_made: number }>(
    "SELECT id,status,attempts_made FROM minion_jobs WHERE name='subagent' AND data->>'source_id'=$1 ORDER BY id", [f.sourceId]);
  const fixture = (run: (f: SynthesisFixture) => Promise<void>) => managedSynthesisFixture([engine], run, 1, undefined, true);
  /** Two or more ordinary transcripts in a corpus dir, for runs that name no file. */
  const corpus = async (f: SynthesisFixture, names: string[]) => {
    const dir = join(f.root, '..', 'corpus');
    mkdirSync(dir);
    const text = readFileSync(f.opts.inputFile, 'utf8');
    for (const name of names) writeFileSync(join(dir, name), `${name}\n${text}`);
    freezeCorpusSessions(dir, f.sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', dir);
    await engine.executeRaw("DELETE FROM config WHERE key='dream.synthesize.last_completion_ts'");
    return { dir, opts: { brainDir: f.root, sourceId: f.sourceId, dryRun: false } };
  };

  const configure = async (mode: 'oneshot' | 'agentic', barrier: string) => {
    await engine.setConfig('dream.synthesize.mode', mode);
    await engine.setConfig('agent.use_gateway_loop', String(mode === 'agentic'));
    await engine.setConfig('persistence.refresh_barrier', barrier);
    await engine.setConfig('persistence.refresh_barrier_max_wait_ms', '1');
    resetWriteSwitches();
  };
  /** The owner's housekeeping: a write kept behind the refresh is refused for good after its limit, 1 ms here. */
  const expireWaitingWrites = async (f: SynthesisFixture) => {
    const [owner] = await engine.executeRaw<{ host: string }>('SELECT w.owner_host_id::text AS host FROM persistence_worktrees w JOIN persistence_source_bindings b ON b.worktree_id=w.id WHERE b.source_id=$1', [f.sourceId]);
    await expireDeferredWrites(engine, owner!.host);
  };
  const unstamped = async (f: SynthesisFixture) => (await engine.executeRaw<{ slug: string }>(
    "SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'wiki/personal/reflections/%' AND frontmatter->>'dream_generated' IS DISTINCT FROM 'true'", [f.sourceId])).map(row => row.slug);

  for (const mode of ['oneshot', 'agentic'] as const) for (const barrier of ['false', 'true']) {
    // An agentic child pays one call per saved page and one to finish.
    const calls = mode === 'oneshot' ? 1 : 3;
    test(`${mode}, barrier ${barrier}: a refresh during the call ends while the run waits: the same run saves the pages`, () => fixture(async f => {
      await configure(mode, barrier);
      const paid = provider(async call => {
        if (call !== 1) return;
        await refreshStarts(engine, f.sourceId);
        setTimeout(() => void refreshEnds(engine, f.sourceId), 900);
      });
      const result = await runPhaseSynthesize(engine, f.opts);
      expect({ status: result.status, paid: paid.calls, pages: await pages(f) }).toEqual({ status: 'ok', paid: calls, pages: 2 });
      expect(await jobs(f)).toMatchObject([{ status: 'completed', attempts_made: 0 }]);
    }), 60_000);

    for (const state of ['syncing', 'recovery_required'] as const) test(`${mode}, barrier ${barrier}: a refresh left ${state} during the call never costs a second one`, () => fixture(async f => {
      await configure(mode, barrier);
      _setRepairRefreshWaitForTests(600);
      const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId, state); });
      for (let run = 0; run < 3; run++) {
        const started = Date.now();
        const result = await runPhaseSynthesize(engine, f.opts);
        expect(result.status).toBe('warn');
        expect(result.details).toMatchObject({ reason: 'worktree_refreshing', refresh_hold: { held_children: 1 } });
        expect(Date.now() - started).toBeLessThan(15_000);
        await new MinionQueue(engine).reconcileOrphanedPrivateQueues({ reason: 'startup recovery' });
        await expireWaitingWrites(f);
        expect(paid.calls).toBe(1);
      }
      const [held] = await jobs(f);
      expect(held).toMatchObject({ status: 'paused', attempts_made: 0 });
      await refreshEnds(engine, f.sourceId);
      const saved = await runPhaseSynthesize(engine, f.opts);
      expect({ status: saved.status, paid: paid.calls, pages: await pages(f) }).toEqual({ status: 'ok', paid: calls, pages: 2 });
      expect(await jobs(f)).toMatchObject([{ id: held!.id, status: 'completed', attempts_made: 0 }]);
    }), 90_000);
  }

  test('a refresh that already runs is waited for before the first paid call, and one that needs a person is not', () => fixture(async f => {
    const paid = provider(async () => {});
    await refreshStarts(engine, f.sourceId, 'recovery_required');
    for (let run = 0; run < 2; run++) expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('warn');
    expect({ paid: paid.calls, jobs: await jobs(f) }).toEqual({ paid: 0, jobs: [] });
    await refreshEnds(engine, f.sourceId);
    await refreshStarts(engine, f.sourceId);
    setTimeout(() => void refreshEnds(engine, f.sourceId), 700);
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('ok');
    expect({ paid: paid.calls, pages: await pages(f) }).toEqual({ paid: 1, pages: 2 });
  }), 60_000);

  for (const barrier of ['false', 'true']) test(`barrier ${barrier}: a refresh at the last publish puts it off; the next run publishes without a model call`, () => fixture(async f => {
    await engine.setConfig('persistence.refresh_barrier', barrier);
    resetWriteSwitches();
    const paid = provider(async () => {});
    let started = false;
    const during = await runPhaseSynthesize(engine, { ...f.opts, yieldDuringPhase: async () => {
      if (started || (await jobs(f))[0]?.status !== 'completed') return;
      started = true;
      await refreshStarts(engine, f.sourceId);
    } });
    expect(started).toBe(true);
    expect({ status: during.status, error: during.error, pages: await pages(f) }).toEqual({ status: 'warn', error: undefined, pages: 2 });
    expect(during.details.publish_pending).toBeGreaterThan(0);
    await refreshEnds(engine, f.sourceId);
    const after = await runPhaseSynthesize(engine, f.opts);
    expect({ status: after.status, paid: paid.calls }).toEqual({ status: 'ok', paid: 1 });
    expect(await engine.readPageSnapshot(String(after.details.summary_slug), { sourceId: f.sourceId })).toBeTruthy();
  }), 60_000);

  for (const mode of ['oneshot', 'agentic'] as const) test(`${mode}: a second transcript is not paid for while the refresh lasts, and a transcript that grew keeps its paid pages`, () => fixture(async f => {
    await configure(mode, 'false');
    const calls = mode === 'oneshot' ? 1 : 3;
    const { dir, opts } = await corpus(f, ['2026-09-21-first.txt', '2026-09-22-second.txt']);
    _setRepairRefreshWaitForTests(400);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    expect((await runPhaseSynthesize(engine, opts)).status).toBe('warn');
    expect(paid.calls).toBe(1);
    const held = (await jobs(f)).find(job => job.status === 'paused')!;
    const [{ key }] = await engine.executeRaw<{ key: string }>('SELECT idempotency_key AS key FROM minion_jobs WHERE id=$1', [held.id]) as [{ key: string }];
    const grown = key.includes('first') ? '2026-09-21-first.txt' : '2026-09-22-second.txt';
    appendFileSync(join(dir, grown), 'User: One more line after the answer was paid for.\n');
    await refreshEnds(engine, f.sourceId);
    await runPhaseSynthesize(engine, opts);
    expect((await jobs(f)).find(job => job.id === held.id)).toMatchObject({ status: 'completed' });
    // The held answer's two pages, the other transcript's two and the grown version's two; all of them stamped.
    expect({ paid: paid.calls, pages: await pages(f), unstamped: await unstamped(f) }).toEqual({ paid: 3 * calls, pages: 6, unstamped: [] });
  }), 90_000);

  for (const pruned of [false, true]) test(`a run that stops right after a held answer is saved leaves its pages to the next run, although the transcript grew${pruned ? ' and old jobs were pruned' : ''}`, () => fixture(async f => {
    await configure('agentic', 'false');
    const { dir, opts } = await corpus(f, ['2026-09-21-first.txt']);
    _setRepairRefreshWaitForTests(300);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    await runPhaseSynthesize(engine, opts);
    appendFileSync(join(dir, '2026-09-21-first.txt'), 'User: One more line after the answer was paid for.\n');
    await refreshEnds(engine, f.sourceId);
    const stop = new AbortController();
    const complete = MinionQueue.prototype.completeJob;
    MinionQueue.prototype.completeJob = async function (this: MinionQueue, ...args: Parameters<typeof complete>) {
      try { return await complete.apply(this, args); } finally { stop.abort(new Error('stopped')); }
    };
    try { await runPhaseSynthesize(engine, { ...opts, signal: stop.signal }).catch(() => {}); } finally { MinionQueue.prototype.completeJob = complete; }
    expect({ jobs: (await jobs(f)).map(job => job.status), unstamped: (await unstamped(f)).length }).toEqual({ jobs: ['completed'], unstamped: 2 });
    const prune = () => new MinionQueue(engine).prune({ olderThan: new Date(Date.now() + 60_000) });
    if (pruned) await prune();
    await runPhaseSynthesize(engine, opts);
    expect({ paid: paid.calls, pages: await pages(f), unstamped: await unstamped(f) }).toEqual({ paid: 6, pages: 4, unstamped: [] });
    await prune();
    expect(await jobs(f)).toEqual([]);
  }), 90_000);

  test('a refresh that begins between the last check and the save, with the barrier on, does not lose the page', () => fixture(async f => {
    await configure('agentic', 'true');
    _setRepairRefreshWaitForTests(400);
    let armed = false;
    const paid = provider(async call => { armed = call === 1; });
    const read = engine.executeRaw;
    engine.executeRaw = async function (this: BrainEngine, sql: string, ...rest: never[]) {
      const rows = await read.call(this, sql, ...rest);
      if (armed && sql.includes('JOIN persistence_worktree_refreshes f ON f.worktree_id=b.worktree_id')) { armed = false; await refreshStarts(engine, f.sourceId); }
      return rows;
    } as typeof engine.executeRaw;
    try { expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('warn'); } finally { engine.executeRaw = read; }
    await expireWaitingWrites(f);
    await refreshEnds(engine, f.sourceId);
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('ok');
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status), pages: await pages(f) }).toEqual({ paid: 3, jobs: ['completed'], pages: 2 });
  }), 60_000);

  test('a held agentic child is finished by the loop that wrote it when the setting changed meanwhile', () => fixture(async f => {
    await configure('agentic', 'false');
    _setRepairRefreshWaitForTests(400);
    const paid = provider(async call => { if (call === 2) await refreshStarts(engine, f.sourceId); });
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('warn');
    expect(await pages(f)).toBe(1);
    await engine.setConfig('agent.use_gateway_loop', 'false');
    await refreshEnds(engine, f.sourceId);
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('ok');
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status), pages: await pages(f) }).toEqual({ paid: 3, jobs: ['completed'], pages: 2 });
  }), 60_000);

  test('a held child stranded in the queue of a run that died is taken over, not cancelled', () => fixture(async f => {
    _setRepairRefreshWaitForTests(300);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    await runPhaseSynthesize(engine, f.opts);
    await refreshEnds(engine, f.sourceId);
    const [job] = await jobs(f);
    await releaseHeldSynthesis(engine, [job!.id], { queueName: `dream-inline-${Date.now() - 2 * 60 * 60_000}-0123abcd`, ownerJobId: null, ownerToken: 'gone', leaseMs: 60_000 });
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('ok');
    expect({ paid: paid.calls, jobs: await jobs(f), pages: await pages(f) }).toMatchObject({ paid: 1, jobs: [{ id: job!.id, status: 'completed' }], pages: 2 });
  }), 60_000);

  test('a held child resumed by hand is not cancelled for waiting too long', () => fixture(async f => {
    _setRepairRefreshWaitForTests(300);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    await runPhaseSynthesize(engine, f.opts);
    const [job] = await jobs(f);
    const queue = new MinionQueue(engine);
    await queue.resumeJob(job!.id);
    await engine.executeRaw("UPDATE minion_jobs SET updated_at=now()-interval '72 hours' WHERE id=$1", [job!.id]);
    await queue.handleWaitingTTL();
    expect(await jobs(f)).toMatchObject([{ status: 'waiting' }]);
    await refreshEnds(engine, f.sourceId);
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('ok');
    expect({ paid: paid.calls, jobs: await jobs(f), pages: await pages(f) }).toMatchObject({ paid: 1, jobs: [{ id: job!.id, status: 'completed' }], pages: 2 });
  }), 60_000);

  for (const same of [true, false]) test(`an explicit run of a file with the same name and ${same ? 'the same' : 'other'} text ${same ? 'finishes the held answer' : 'leaves the held answer alone'}`, () => fixture(async f => {
    _setRepairRefreshWaitForTests(300);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    await runPhaseSynthesize(engine, f.opts);
    await refreshEnds(engine, f.sourceId);
    const other = join(f.root, '..', 'other');
    mkdirSync(other);
    const copy = join(other, basename(f.opts.inputFile));
    writeFileSync(copy, readFileSync(f.opts.inputFile, 'utf8') + (same ? '' : 'User: This is another conversation.\n'));
    await runPhaseSynthesize(engine, { ...f.opts, inputFile: copy });
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status) }).toEqual(same ? { paid: 1, jobs: ['completed'] } : { paid: 2, jobs: ['paused', 'completed'] });
  }), 60_000);

  for (const how of ['is stopped', 'has no time left', 'dies'] as const) test(`a run that ${how} while it finishes a held answer gives it back`, () => fixture(async f => {
    _setRepairRefreshWaitForTests(300);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    await runPhaseSynthesize(engine, f.opts);
    if (how !== 'has no time left') await refreshEnds(engine, f.sourceId);
    if (how === 'is stopped') {
      const stop = new AbortController();
      await runPhaseSynthesize(engine, { ...f.opts, signal: stop.signal, yieldDuringPhase: async () => {
        if ((await jobs(f))[0]?.status === 'active') stop.abort(new Error('stopped'));
      } }).catch(() => {});
    } else if (how === 'has no time left') {
      // Enough time for a child (2 min) when the run starts, not when the refresh it waits for ends.
      _setRepairRefreshWaitForTests(null);
      setTimeout(() => void refreshEnds(engine, f.sourceId), 1_500);
      await runPhaseSynthesize(engine, { ...f.opts, deadlineAtMs: Date.now() + CYCLE_DEADLINE_RESERVE_MS + 121_000 });
      expect((await engine.executeRaw("SELECT 1 FROM persistence_worktree_refreshes WHERE state<>'completed' AND $1=ANY(source_ids)", [f.sourceId])).length).toBe(0);
    } else {
      const queueName = `dream-inline-died-${f.sourceId}`;
      await releaseHeldSynthesis(engine, [(await jobs(f))[0]!.id], { queueName, ownerJobId: null, ownerToken: 'gone', leaseMs: -60_000 });
      expect(await new MinionQueue(engine).claim('gone', 1, queueName, ['subagent'])).toBeTruthy();
      await engine.executeRaw("UPDATE minion_jobs SET lock_until=now()-interval '1 hour',updated_at=now()-interval '1 hour' WHERE queue=$1", [queueName]);
      await new MinionQueue(engine).reconcileOrphanedPrivateQueues({ reason: 'startup recovery' });
    }
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status) }).toEqual({ paid: 1, jobs: ['paused'] });
    expect((await runPhaseSynthesize(engine, f.opts)).status).toBe('ok');
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status), pages: await pages(f) }).toEqual({ paid: 1, jobs: ['completed'], pages: 2 });
  }), 60_000);

  test('an explicit run finishes only its own held transcripts', () => fixture(async f => {
    const { opts } = await corpus(f, ['2026-09-21-first.txt']);
    _setRepairRefreshWaitForTests(400);
    const paid = provider(async call => { if (call === 1) await refreshStarts(engine, f.sourceId); });
    await runPhaseSynthesize(engine, opts);
    await refreshEnds(engine, f.sourceId);
    await runPhaseSynthesize(engine, f.opts);
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status) }).toEqual({ paid: 2, jobs: ['paused', 'completed'] });
    await runPhaseSynthesize(engine, opts);
    expect({ paid: paid.calls, jobs: (await jobs(f)).map(job => job.status), pages: await pages(f) }).toEqual({ paid: 2, jobs: ['completed', 'completed'], pages: 4 });
  }), 90_000);
});
