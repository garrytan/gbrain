/**
 * grade_takes grades only the claim its judge read (#12738, #12739) and only takes a score reads (#12366).
 *
 * Protects: on a brain without managed persistence, a take that is edited in place, superseded or graded by its owner
 * while the judge call is running does not get that verdict, and no unapplied verdict stays cached as applied; a claim
 * rewritten after grading is graded again instead of keeping the old claim's verdict; `fact` takes cost no judge call.
 * Fails when: the verdict is applied by row number alone, or the window holds takes that no score reads.
 * Seams: the phase's injected judge and evidence retriever. PGLite, and Postgres through testBackends().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine, Take, TakeBatchInput } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { defaultJudge, runPhaseGradeTakes, type GradeTakesOpts, type JudgeFn, type JudgeVerdict } from '../src/core/cycle/grade-takes.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { guardTakeRows } from '../src/core/trust/fence-guard.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const CLAIM = 'Acme ships the widget by 2021';
const EDITED = 'Acme never ships the widget';

test('#12738: the judge reads the claim and evidence exactly as stored', async () => {
  const claim = 'New stores will be rated $$ rather than $$$$, {KIND} or $& aside';
  let prompt = '';
  await defaultJudge({ take: { claim, kind: 'bet', holder: 'alice-example', since_date: '2020-01-01', weight: 0.7 } as Take, evidence: 'Rated $$ in 2024. {CLAIM}', modelHint: 'anthropic:claude-sonnet-4-6' },
    (async (request: { messages: Array<{ content: string }> }) => { prompt = request.messages[0]!.content; return { text: '{"verdict":"correct","confidence":0.9,"reasoning":"stub"}', stopReason: 'end' }; }) as never);
  expect(prompt).toContain(`Claim:    ${claim}\n`);
  expect(prompt).toContain('Rated $$ in 2024. {CLAIM}');
  expect(prompt).toContain('Kind:     bet\n');
});

for (const kind of testBackends()) {
  describe(`grade_takes grades the claim it judged (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let watcher: postgres.Sql | undefined;
    let pageId = 0;
    let n = 0;

    beforeAll(async () => {
      if (kind === 'postgres') {
        const brain = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        ({ engine, close } = brain);
        // Its own connection: with the engine's pool full, a query from the pool is sent behind the blocked edit and never answered.
        watcher = postgres(brain.databaseUrl, { max: 1, prepare: false });
      }
      else {
        engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await watcher?.end(); await close?.(); });
    // put_page starts a background worker that locks each new page once to index it; left running, it holds a later test's page.
    afterEach(() => disposePersistenceConsumer(engine));
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM take_grade_cache');
      await engine.executeRaw('DELETE FROM takes');
      pageId = (await engine.putPage(`notes/judged-claim-${++n}`, { type: 'note', title: 'Judged claim', compiled_truth: 'Seed page.', timeline: '' })).id;
    });

    const row = (over: Partial<TakeBatchInput> = {}): TakeBatchInput => ({ page_id: pageId, row_num: 1, claim: CLAIM, kind: 'bet', holder: 'alice-example', weight: 0.7, since_date: '2020-01-01', ...over });
    const grade = async (during: (take: Take) => Promise<unknown> = async () => {}, verdict: Partial<JudgeVerdict> = {}, opts: GradeTakesOpts = {}) => {
      const judged: string[] = [];
      const judge: JudgeFn = async ({ take }) => { judged.push(take.claim); await during(take); return { verdict: 'correct', confidence: 0.99, reasoning: 'stub', ...verdict }; };
      const ctx: OperationContext = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' };
      const result = await runPhaseGradeTakes(ctx, { judge, evidenceRetriever: async () => 'the same evidence', autoResolve: true, autoResolveThreshold: 0.95, model: 'anthropic:claude-sonnet-4-6', ...opts });
      return { judged, details: result.details as { auto_applied: number; warnings: string[] } };
    };
    const takes = () => engine.executeRaw<{ row_num: number; claim: string; active: boolean; q: string | null; by: string | null }>(
      'SELECT row_num, claim, active, resolved_quality AS q, resolved_by AS by FROM takes ORDER BY row_num');
    const cached = () => engine.executeRaw<{ verdict: string; applied: boolean }>('SELECT verdict, applied FROM take_grade_cache');

    test('control: an unchanged take gets the verdict', async () => {
      await engine.addTakesBatch([row()]);
      expect((await grade()).details.auto_applied).toBe(1);
      expect(await takes()).toEqual([{ row_num: 1, claim: CLAIM, active: true, q: 'correct', by: 'gbrain:grade_takes' }]);
      expect(await cached()).toEqual([{ verdict: 'correct', applied: true }]);
    });

    test('#12738: a claim edited in place during the judge call does not get the old claim\'s grade', async () => {
      await engine.addTakesBatch([row()]);
      const first = await grade(() => engine.addTakesBatch([row({ claim: EDITED })]));
      expect(first.details.auto_applied).toBe(0);
      expect(await takes()).toEqual([{ row_num: 1, claim: EDITED, active: true, q: null, by: null }]);
      expect(await cached()).toEqual([]);
      expect(first.details.warnings.join('\n')).toContain('changed during grading');
      const second = await grade(undefined, { verdict: 'incorrect' });
      expect(second.judged).toEqual([EDITED]);
      expect((await takes())[0]!.q).toBe('incorrect');
    });

    test.each([['date', { since_date: '2020-02-01' }], ['holder', { holder: 'bob-example' }]] as const)('#12738: a take whose %s is corrected during the judge call is judged again', async (_field, over) => {
      await engine.addTakesBatch([row()]);
      const first = await grade(() => engine.addTakesBatch([row(over)]));
      expect(first.details.auto_applied).toBe(0);
      expect((await takes())[0]!.q).toBeNull();
      expect(await cached()).toEqual([]);
      expect((await grade()).details.auto_applied).toBe(1);
    });

    test('#12738: a take superseded during the judge call is not resolved', async () => {
      await engine.addTakesBatch([row()]);
      const run = await grade(() => engine.supersedeTake(pageId, 1, { claim: EDITED, kind: 'bet', holder: 'alice-example', weight: 0.4 }));
      expect(run.details.auto_applied).toBe(0);
      expect((await takes()).map(t => [t.row_num, t.active, t.q])).toEqual([[1, false, null], [2, true, null]]);
      expect(await cached()).toEqual([]);
    });

    test('#12738: a grade the owner records during the judge call stays, and no verdict is cached as applied', async () => {
      await engine.addTakesBatch([row()]);
      const run = await grade(() => engine.resolveTake(pageId, 1, { quality: 'incorrect', resolvedBy: 'alice-example' }));
      expect(run.details.auto_applied).toBe(0);
      expect((await takes()).map(t => [t.q, t.by])).toEqual([['incorrect', 'alice-example']]);
      expect(await cached()).toEqual([]);
    });

    test('#12738: a grade that could not be written keeps the paid verdict as not applied, and it is not bought again', async () => {
      await engine.addTakesBatch([row()]);
      const transaction = engine.transaction;
      engine.transaction = (fn => transaction.call(engine, async (tx: BrainEngine) => {
        tx.resolveTake = async () => { throw new Error('write refused'); };
        return fn(tx);
      })) as BrainEngine['transaction'];
      try {
        const run = await grade();
        expect(run.details.auto_applied).toBe(0);
        expect(run.details.warnings.join('\n')).toContain('auto-apply failed');
      } finally { engine.transaction = transaction; }
      expect((await takes())[0]!.q).toBeNull();
      expect(await cached()).toEqual([{ verdict: 'correct', applied: false }]);
      expect((await grade()).judged).toEqual([]);
    });

    test.if(kind === 'postgres').each([['put_page', true], ['put_page', false], ['addTakesBatch', true], ['addTakesBatch', false]] as const)('#12738, #12739: an edit by %s written while the grade commits keeps neither its resolution nor its verdict (auto-resolve %p)', async (editor, autoResolve) => {
      const slug = `notes/judged-claim-race-${++n}`;
      const ctx: OperationContext = { engine, config: { engine: kind } as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' };
      const put = (claim: string, expected_revision?: unknown) => operationsByName.put_page!.handler(ctx, { slug, ...(expected_revision ? { expected_revision } : {}), content: `---\ntype: note\ntitle: Race\n---\n${TAKES_FENCE_BEGIN}\n`
        + `| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | ${claim} | bet | alice-example | 0.7 | 2020-01 | test |\n${TAKES_FENCE_END}\n` });
      await put(CLAIM);
      await disposePersistenceConsumer(engine);
      const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const [stored] = await engine.executeRaw<{ page_id: number }>('SELECT page_id FROM takes');
      const rewrite = () => editor === 'put_page' ? put(EDITED, revision) : engine.addTakesBatch([row({ page_id: stored!.page_id, claim: EDITED })]);
      const transaction = engine.transaction;
      let edit: Promise<unknown> | undefined;
      engine.transaction = (fn => transaction.call(engine, async (tx: BrainEngine) => {
        const executeRaw = tx.executeRaw.bind(tx);
        tx.executeRaw = (async (sql: string, params?: unknown[]) => {
          const rows = await executeRaw(sql, params);
          if (!edit && sql.includes('INSERT INTO take_grade_cache')) {
            engine.transaction = transaction;
            edit = rewrite();
            for (let i = 0; i < 200; i++) {
              const [waiting] = await watcher!<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
              if (waiting!.n) break;
              await Bun.sleep(50);
            }
          }
          return rows;
        }) as BrainEngine['executeRaw'];
        return fn(tx);
      })) as BrainEngine['transaction'];
      try { await grade(undefined, {}, { autoResolve }); } finally { engine.transaction = transaction; }
      expect(edit).toBeDefined();
      await edit;
      expect(await takes()).toEqual([{ row_num: 1, claim: EDITED, active: true, q: null, by: null }]);
      expect(await cached()).toEqual([]);
    }, 60_000);

    test.if(kind === 'postgres')('a batch that rewrites a claim and adds a take on the same page does not deadlock with a grade being saved', async () => {
      await engine.addTakesBatch([row()]);
      const transaction = engine.transaction;
      let edit: Promise<unknown> | undefined;
      engine.transaction = (fn => transaction.call(engine, async (tx: BrainEngine) => {
        const lockPageKeys = tx.lockPageKeys.bind(tx);
        tx.lockPageKeys = (async (...args: Parameters<BrainEngine['lockPageKeys']>) => {
          const locked = await lockPageKeys(...args);
          if (edit) return locked;
          engine.transaction = transaction;
          edit = engine.addTakesBatch([row({ claim: EDITED }), row({ row_num: 2, claim: 'A new take' })]).then(() => null, (err: unknown) => err);
          for (let i = 0; i < 200; i++) {
            const [waiting] = await watcher!<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (waiting!.n) break;
            await Bun.sleep(50);
          }
          return locked;
        }) as BrainEngine['lockPageKeys'];
        return fn(tx);
      })) as BrainEngine['transaction'];
      let run: Awaited<ReturnType<typeof grade>>;
      try { run = await grade(); } finally { engine.transaction = transaction; }
      expect(await edit).toBeNull();
      expect(run.details).toMatchObject({ auto_applied: 1, warnings: [] });
      expect((await takes()).map(t => [t.claim, t.q])).toEqual([[EDITED, null], ['A new take', null]]);
      expect(await cached()).toEqual([]);
    }, 60_000);

    test.if(kind === 'postgres').each(['addTakesBatch', 'guardTakeRows'] as const)('%s locks its pages in source and slug order, and before any take, as page edits do', async writer => {
      const put = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Seed page.', timeline: '' });
      const later = (await put(`notes/lock-order-${++n}-z`)).id;
      const first = (await put(`notes/lock-order-${n}-a`)).id;
      const rows = (claim: string) => [row({ page_id: later, claim }), row({ page_id: first, claim })];
      await engine.addTakesBatch(rows(CLAIM));
      const run = () => writer === 'addTakesBatch' ? engine.addTakesBatch(rows(EDITED))
        : engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)");
          return (await guardTakeRows(tx, rows(EDITED).map(r => ({ ...r, active: true })), [])).length;
        });
      let write: Promise<unknown> | undefined;
      await engine.transaction(async tx => {
        const [holder] = await tx.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM pages WHERE id = $1 FOR UPDATE', [first]);
        write = run();
        let waiting = 0;
        for (let i = 0; !waiting && i < 40; i++) {
          await Bun.sleep(50);
          waiting = (await watcher!<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holder!.pid} = ANY(pg_blocking_pids(pid))`)[0]!.n;
        }
        expect(waiting).toBe(1);
        expect(await tx.executeRaw('SELECT id FROM pages WHERE id = $1 FOR UPDATE NOWAIT', [later])).toHaveLength(1);
        expect(await tx.executeRaw('SELECT id FROM takes FOR UPDATE NOWAIT')).toHaveLength(2);
      });
      expect(await write).toBe(2);
    }, 60_000);

    test('#12739: a claim rewritten after it was graded is graded again and drops the old verdict', async () => {
      await engine.addTakesBatch([row()]);
      await grade(undefined, {}, { autoResolve: false });
      expect(await cached()).toHaveLength(1);
      await engine.addTakesBatch([row({ claim: EDITED })]);
      expect(await cached()).toEqual([]);
      expect((await grade(undefined, { verdict: 'incorrect' }, { autoResolve: false })).judged).toEqual([EDITED]);
      await engine.addTakesBatch([row({ claim: EDITED, weight: 0.5 })]);
      expect(await cached()).toEqual([{ verdict: 'incorrect', applied: false }]);
    });

    test('a claim rewritten after it was resolved drops the old claim\'s resolution with its verdict, and is graded again', async () => {
      await engine.addTakesBatch([row()]);
      await grade();
      expect((await takes())[0]!.q).toBe('correct');
      await engine.addTakesBatch([row({ weight: 0.5 })]);
      expect((await takes())[0]).toMatchObject({ q: 'correct', by: 'gbrain:grade_takes' });
      await engine.addTakesBatch([row({ claim: EDITED })]);
      expect(await takes()).toEqual([{ row_num: 1, claim: EDITED, active: true, q: null, by: null }]);
      expect(await cached()).toEqual([]);
      expect((await grade(undefined, { verdict: 'incorrect' })).judged).toEqual([EDITED]);
    });

    test('a claim reworded after its owner resolved it keeps that resolution', async () => {
      await engine.addTakesBatch([row()]);
      const pageId = (await engine.executeRaw<{ page_id: number }>('SELECT page_id FROM takes'))[0]!.page_id;
      await engine.resolveTake(pageId, 1, { quality: 'partial', resolvedBy: 'alice-example' });
      await engine.addTakesBatch([row({ claim: EDITED })]);
      expect(await takes()).toEqual([{ row_num: 1, claim: EDITED, active: true, q: 'partial', by: 'alice-example' }]);
    });

    test('#12366: a bet that becomes a fact while its evidence is read is not judged, and one that does during the judge call is not graded', async () => {
      const toFact = () => engine.addTakesBatch([row({ kind: 'fact' })]);
      await engine.addTakesBatch([row()]);
      expect((await grade(undefined, {}, { evidenceRetriever: async () => { await toFact(); return 'the same evidence'; } })).judged).toEqual([]);
      await engine.addTakesBatch([row()]);
      expect((await grade(toFact)).details.auto_applied).toBe(0);
      expect((await takes())[0]!.q).toBeNull();
      expect(await cached()).toEqual([]);
    });

    test('#12366: fact takes are never judged, cached or resolved, and do not take a bet\'s place', async () => {
      await engine.addTakesBatch([1, 2, 3].map(i => row({ row_num: i, claim: `Fact ${i}`, kind: 'fact', holder: 'self', since_date: `2018-01-0${i}` })).concat(row({ row_num: 4 })));
      const run = await grade(undefined, {}, { takeLimit: 2 });
      expect(run.judged).toEqual([CLAIM]);
      expect((await takes()).map(t => t.q)).toEqual([null, null, null, 'correct']);
      expect(await cached()).toHaveLength(1);
    });
  });
}
