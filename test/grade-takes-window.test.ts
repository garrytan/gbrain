/**
 * grade_takes work window (src/core/cycle/grade-takes.ts, listTakes in src/core/engine-sql/takes.ts).
 *
 * Protects: the phase reads unresolved takes oldest-first, as documented; takes
 * too recent to grade (an ISO since_date after the min-age cutoff, or none) are
 * left out in SQL so they cannot fill the window; takes with no verdict for the
 * current prompt and judge come before graded ones, so with auto-resolve off a
 * graded take leaves the window and the next pass grades the ones behind it;
 * a brain smaller than the window grades exactly the same takes as before.
 * Fails when: the window sorts newest-first, 50 too-recent takes block all
 * grading, or the same graded takes hold the window every pass while older
 * ungraded takes are never judged.
 * Why new: grade-takes.test.ts drives a mocked listTakes, so no test ran the
 * window query on a real engine.
 * Runs on PGLite, and on Postgres with a safe DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine, Take } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { defaultEvidenceRetriever, defaultJudge, runPhaseGradeTakes, servableEvidenceHits, GRADE_TAKES_PROMPT_VERSION, type EvidenceRetrieverFn, type JudgeFn } from '../src/core/cycle/grade-takes.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const monthsAgo = (n: number) => { const d = new Date(); d.setMonth(d.getMonth() - n); return d.toISOString().slice(0, 10); };

for (const kind of testBackends()) {
  describe(`grade_takes window (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let n = 0;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM take_grade_cache');
      await engine.executeRaw('DELETE FROM takes');
      await engine.executeRaw('DELETE FROM needs_rederive');
      await engine.executeRaw("DELETE FROM config WHERE key = 'grade_takes.parse_backoff'");
    });

    const seed = async (rows: Array<{ claim: string; since: string | undefined }>) => {
      const page = await engine.putPage(`notes/grade-window-${++n}`, { type: 'note', title: 'Grade window', compiled_truth: 'Seed page.', timeline: '' });
      await engine.addTakesBatch(rows.map((r, i) => ({ page_id: page.id, row_num: i + 1, claim: r.claim, kind: 'bet' as const, holder: 'alice-example', weight: 0.6,
        ...(r.since ? { since_date: r.since } : {}) })));
    };
    const ctx = (): OperationContext => ({ engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' });
    const pass = async (takeLimit: number) => {
      const judged: string[] = [];
      const evidence: string[] = [];
      const judge: JudgeFn = async ({ take }: { take: Take }) => { judged.push(take.claim); return { verdict: 'unresolvable', confidence: 0.5, reasoning: 'stub' }; };
      const evidenceRetriever: EvidenceRetrieverFn = async (take: Take) => { evidence.push(take.claim); return `evidence for ${take.claim}`; };
      const result = await runPhaseGradeTakes(ctx(), { judge, evidenceRetriever, takeLimit, minAgeMonths: 6, model: 'anthropic:claude-sonnet-4-6' });
      return { judged, evidence, details: result.details as Record<string, unknown> };
    };

    test('too-recent takes do not fill the window, and it reads oldest-first', async () => {
      await seed([
        { claim: 'recent-1', since: monthsAgo(1) }, { claim: 'recent-2', since: monthsAgo(1) }, { claim: 'recent-3', since: monthsAgo(2) },
        { claim: 'undated', since: undefined }, { claim: 'old-2021', since: '2021-03' }, { claim: 'old-2020', since: '2020-01-01' },
      ]);
      const first = await pass(3);
      expect(first.judged).toEqual(['old-2020', 'old-2021']);
      expect(first.evidence).toEqual(['old-2020', 'old-2021']);
    });

    test('with auto-resolve off, graded takes leave the window and the next pass grades the takes behind them', async () => {
      await seed(['2016', '2017', '2018', '2019', '2020'].map(y => ({ claim: `take-${y}`, since: `${y}-06-01` })));
      expect((await pass(3)).judged).toEqual(['take-2016', 'take-2017', 'take-2018']);
      const second = await pass(3);
      expect(second.judged).toEqual(['take-2019', 'take-2020']);
      const third = await pass(3);
      expect(third.judged).toEqual([]);
      expect(third.details.cache_hits).toBe(3);
    });

    test('a brain smaller than the window grades every eligible take once', async () => {
      await seed([{ claim: 'a', since: '2019-01-01' }, { claim: 'b', since: '2018-01-01' }, { claim: 'c', since: '2020-01' }, { claim: 'young', since: monthsAgo(1) }]);
      expect((await pass(50)).judged.sort()).toEqual(['a', 'b', 'c']);
      const again = await pass(50);
      expect(again.judged).toEqual([]);
      expect(again.details.cache_hits).toBe(3);
    });

    test('#10923: soft-deleted page takes are never scanned or sent to the judge', async () => {
      const slug = `notes/deleted-grade-${++n}`;
      const page = await engine.putPage(slug, { type: 'note', title: 'Deleted fixture', compiled_truth: 'Fixture body.', timeline: '' });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Walnut bins are emptied after closing', kind: 'take', holder: 'world', weight: 0.6, since_date: '2020-01-01' },
      ]);
      await engine.softDeletePage(slug, { sourceId: 'default' });
      const res = await pass(50);
      expect(res.details.takes_scanned).toBe(0);
      expect(res.judged).toEqual([]);
      expect(res.evidence).toEqual([]);
    });

    test('#10923: quarantined and needs_rederive pages/takes are never scanned or sent to the judge', async () => {
      const qSlug = `notes/quarantined-grade-${++n}`;
      const qPage = await engine.putPage(qSlug, {
        type: 'note', title: 'Quarantined fixture', compiled_truth: 'Quarantined body.', timeline: '',
        frontmatter: { quarantine: { reason: 'synthetic-fixture' } },
      });
      await engine.addTakesBatch([
        { page_id: qPage.id, row_num: 1, claim: 'Quarantined take claim', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2020-02-01' },
      ]);

      const nrTakeSlug = `notes/nr-take-grade-${++n}`;
      const nrTakePage = await engine.putPage(nrTakeSlug, { type: 'note', title: 'Needs rederive take', compiled_truth: 'Body.', timeline: '' });
      await engine.addTakesBatch([
        { page_id: nrTakePage.id, row_num: 1, claim: 'Rederive take claim', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2020-03-01' },
      ]);
      const [nrTakeRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1', [nrTakePage.id]);
      await engine.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('takes', $1, 'default', 'fixture')",
        [String(nrTakeRow!.id)],
      );

      const nrPageSlug = `notes/nr-page-grade-${++n}`;
      const nrPage = await engine.putPage(nrPageSlug, { type: 'note', title: 'Needs rederive page', compiled_truth: 'Body.', timeline: '' });
      await engine.addTakesBatch([
        { page_id: nrPage.id, row_num: 1, claim: 'Rederive page claim', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2020-04-01' },
      ]);
      await engine.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_lowered')",
        [String(nrPage.id)],
      );

      const res = await pass(50);
      expect(res.details.takes_scanned).toBe(0);
      expect(res.judged).toEqual([]);
      expect(res.evidence).toEqual([]);
    });

    test('#10923: defaultEvidenceRetriever excludes deleted, quarantined, and needs_rederive pages from judge evidence', async () => {
      const token = `cobaltlantern${++n}`;
      const target = await engine.putPage(`notes/target-ev-${n}`, { type: 'note', title: 'Target', compiled_truth: 'Target page.', timeline: '' });
      const liveEv = await engine.putPage(`notes/live-ev-${n}`, { type: 'note', title: 'Live evidence', compiled_truth: `Live ${token} outcome confirmed.`, timeline: '' });
      const delEv = await engine.putPage(`notes/del-ev-${n}`, { type: 'note', title: 'Deleted evidence', compiled_truth: `Deleted ${token} secret.`, timeline: '' });
      const nrEv = await engine.putPage(`notes/nr-ev-${n}`, { type: 'note', title: 'Rederive evidence', compiled_truth: `Rederive ${token} stale.`, timeline: '' });
      const quarEv = await engine.putPage(`notes/quar-ev-${n}`, {
        type: 'note', title: 'Quarantined evidence', compiled_truth: `Quarantined ${token} junk.`, timeline: '',
        frontmatter: { quarantine: { reason: 'synthetic-fixture' } },
      });
      for (const p of [liveEv, delEv, nrEv, quarEv]) {
        await installFixtureChunks(engine, p.slug, [{ chunk_index: 0, chunk_text: p.compiled_truth, chunk_source: 'compiled_truth', token_count: 10 }]);
      }
      await engine.softDeletePage(delEv.slug, { sourceId: 'default' });
      await engine.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_lowered')",
        [String(nrEv.id)],
      );
      const fakeTake = { id: 999, page_id: target.id, page_slug: target.slug, claim: token, kind: 'bet', holder: 'world', weight: 0.7, since_date: '2020-01-01' } as Take;
      const evidence = await defaultEvidenceRetriever(engine, fakeTake, { sourceId: 'default' });
      expect(evidence).toContain(liveEv.slug);
      expect(evidence).not.toContain(delEv.slug);
      expect(evidence).not.toContain(nrEv.slug);
      expect(evidence).not.toContain(quarEv.slug);
      expect(evidence).not.toContain('secret');
      expect(evidence).not.toContain('stale');
      expect(evidence).not.toContain('junk');
      // The retriever's own page filter, apart from what search already hides: only the live page's hit survives.
      const asHit = (page: { id: number; slug: string }) => ({ page_id: page.id, slug: page.slug, source_id: 'default' });
      expect(await servableEvidenceHits(engine, [delEv, quarEv, liveEv, nrEv].map(asHit))).toEqual([asHit(liveEv)]);
    });

    test('#10923: a page deleted while its take\'s evidence is retrieved never reaches the judge and writes no verdict', async () => {
      const slug = `notes/mid-retrieval-${++n}`;
      const page = await engine.putPage(slug, { type: 'note', title: 'Mid-retrieval fixture', compiled_truth: 'Fixture body.', timeline: '' });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Deleted while evidence was read', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2020-01-01' },
      ]);
      const judged: string[] = [];
      const result = await runPhaseGradeTakes(ctx(), {
        minAgeMonths: 6, model: 'anthropic:claude-sonnet-4-6',
        evidenceRetriever: async () => { await engine.softDeletePage(slug, { sourceId: 'default' }); return 'evidence read before the delete'; },
        judge: async ({ take }) => { judged.push(take.claim); return { verdict: 'correct', confidence: 0.99, reasoning: 'stub' }; },
      });
      expect(judged).toEqual([]);
      expect((result.details as Record<string, unknown>).verdicts_written).toBe(0);
      expect(await engine.executeRaw('SELECT take_id FROM take_grade_cache')).toHaveLength(0);
    });

    test('#10923: the oldest take on a page with more than 500 newer unresolved takes is still graded', async () => {
      await seed([
        { claim: 'oldest-on-crowded-page', since: '2019-01-01' },
        ...Array.from({ length: 501 }, (_, i) => ({ claim: `crowding-recent-${i}`, since: monthsAgo(1) })),
      ]);
      const res = await pass(50);
      expect(res.judged).toEqual(['oldest-on-crowded-page']);
      expect(res.details.verdicts_written).toBe(1);
    }, 60_000);

    test('#10938: a verdict cached on one window page does not skip the fresh take on the next page', async () => {
      await seed([
        ...Array.from({ length: 451 }, (_, i) => ({ claim: `parked-${i}`, since: '2019-01-01' })),
        { claim: 'fresh-1', since: '2020-01-01' }, { claim: 'fresh-2', since: '2020-02-01' },
      ]);
      const parkedRows = await engine.executeRaw<{ id: number | string }>("SELECT id FROM takes WHERE claim LIKE 'parked-%'");
      expect(parkedRows).toHaveLength(451);
      await engine.setConfig('grade_takes.parse_backoff', JSON.stringify(Object.fromEntries(parkedRows.map(r => [String(r.id), {
        evidence_sig: 'fixture-sig', judge_model_id: 'claude-sonnet-4-6', prompt_version: GRADE_TAKES_PROMPT_VERSION,
        attempts: 4, last_failed_at: '2026-06-01T00:00:00.000Z', backoff_until: null, parked: true,
      }]))));
      // 451 parked + takeLimit 2 makes a 452-row window page: the page ends on fresh-1, and caching its verdict
      // moves it behind fresh-2.
      const res = await pass(2);
      expect(res.judged).toEqual(['fresh-1', 'fresh-2']);
      expect(res.evidence).toEqual(['fresh-1', 'fresh-2']);
      expect(res.details.backoff_skipped).toBe(451);
      expect(res.details.verdicts_written).toBe(2);
    }, 60_000);

    test('#10938: 501 takes with older cached verdicts all regrade when evidence changes (offset advances past repeated full page)', async () => {
      const page = await engine.putPage(`notes/regrade-501-${++n}`, { type: 'note', title: 'Regrade 501', compiled_truth: 'Body.', timeline: '' });
      const rows = Array.from({ length: 501 }, (_, i) => ({
        page_id: page.id,
        row_num: i + 1,
        claim: `regrade-${i + 1}`,
        kind: 'bet' as const,
        holder: 'world',
        weight: 0.6,
        since_date: `2020-01-${String((i % 28) + 1).padStart(2, '0')}`,
      }));
      await engine.addTakesBatch(rows);
      const inserted = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1', [page.id]);
      expect(inserted).toHaveLength(501);
      // Seed an older cached verdict under old-evidence for every take so ungradedFirst keeps all 501 in the graded suffix.
      for (const t of inserted) {
        await engine.executeRaw(
          `INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied)
           VALUES ($1, $2, $3, $4, 'unresolvable', 0.5, false)`,
          [t.id, GRADE_TAKES_PROMPT_VERSION, 'claude-sonnet-5-5', 'old-evidence-sig'],
        );
      }

      const judged: string[] = [];
      const res = await runPhaseGradeTakes(ctx(), {
        takeLimit: 501,
        budgetUsd: Infinity,
        model: 'anthropic:claude-sonnet-5-5',
        evidenceRetriever: async (t) => `new-evidence-${t.id}`,
        judge: async ({ take }) => {
          judged.push(take.claim);
          return { verdict: 'correct', confidence: 0.9, reasoning: 'regraded' };
        },
      });
      expect(judged).toHaveLength(501);
      expect((res.details as Record<string, unknown>).verdicts_written).toBe(501);
    }, 120_000);

    test('#10938: repeated unparseable judge replies record backoff, skip next cycle with 0 LLM calls, log stop_reason+output_tokens, and re-enable on evidence/model/prompt change', async () => {
      await seed([{ claim: 'Unparseable forecast claim', since: '2020-01-01' }]);
      let chatCalls = 0;
      const truncatedChat: NonNullable<Parameters<typeof defaultJudge>[1]> = async () => {
        chatCalls += 1;
        return {
          text: '',
          blocks: [],
          stopReason: 'length',
          usage: { input_tokens: 2185, output_tokens: 600, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 600 },
          model: 'anthropic:claude-sonnet-5-5',
          providerId: 'anthropic',
        };
      };
      const failingJudge: JudgeFn = (input) => defaultJudge(input, truncatedChat);
      const evA: EvidenceRetrieverFn = async () => 'evidence snapshot A';
      const evB: EvidenceRetrieverFn = async () => 'evidence snapshot B';

      // Cycle 1: fails to parse, writes NO cache row (#3910), logs stop_reason + output_tokens
      const r1 = await runPhaseGradeTakes(ctx(), { judge: failingJudge, evidenceRetriever: evA, model: 'anthropic:claude-sonnet-5-5' });
      expect(chatCalls).toBe(1);
      expect((r1.details as Record<string, unknown>).verdicts_written).toBe(0);
      const warnings1 = (r1.details as Record<string, unknown>).warnings as string[];
      expect(warnings1[0]).toContain('stop_reason=length');
      expect(warnings1[0]).toContain('output_tokens=600');
      const cacheRows = await engine.executeRaw('SELECT * FROM take_grade_cache');
      expect(cacheRows).toHaveLength(0);

      // Cycle 2 (same evidence, model, prompt): backed off -> 0 LLM calls
      const r2 = await runPhaseGradeTakes(ctx(), { judge: failingJudge, evidenceRetriever: evA, model: 'anthropic:claude-sonnet-5-5' });
      expect(chatCalls).toBe(1);
      expect((r2.details as Record<string, unknown>).backoff_skipped).toBe(1);
      expect((r2.details as Record<string, unknown>).cache_hits).toBe(0);

      // Cycle 3a (changed promptVersion): immediately re-enabled -> calls judge
      let okCalls = 0;
      const okJudge: JudgeFn = async () => {
        okCalls += 1;
        return { verdict: 'correct', confidence: 0.9, reasoning: 'confirmed' };
      };
      const rPrompt = await runPhaseGradeTakes(ctx(), { judge: okJudge, evidenceRetriever: evA, model: 'anthropic:claude-sonnet-5-5', promptVersion: 'hybrid-evidence-v3' });
      expect(okCalls).toBe(1);
      expect((rPrompt.details as Record<string, unknown>).verdicts_written).toBe(1);

      // Re-seed failure on default prompt: inside cooldown, evidenceRetriever is skipped entirely (zero retrieval/embedding cost),
      // and once cooldown expires the retry runs against fresh evidence (evB) and clears the backoff.
      const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
      await engine.executeRaw('DELETE FROM take_grade_cache');
      await engine.executeRaw("DELETE FROM config WHERE key = 'grade_takes.parse_backoff'");
      await runPhaseGradeTakes(ctx(), { nowMs: baseMs, judge: failingJudge, evidenceRetriever: evA, model: 'anthropic:claude-sonnet-5-5' });
      expect(chatCalls).toBe(2);
      let evBCalls = 0;
      const trackedEvB: EvidenceRetrieverFn = async () => { evBCalls += 1; return 'evidence snapshot B'; };
      const rCooldown = await runPhaseGradeTakes(ctx(), { nowMs: baseMs + 60_000, judge: okJudge, evidenceRetriever: trackedEvB, model: 'anthropic:claude-sonnet-5-5' });
      expect(evBCalls).toBe(0);
      expect(okCalls).toBe(1);
      expect((rCooldown.details as Record<string, unknown>).backoff_skipped).toBe(1);
      const rAfterCooldown = await runPhaseGradeTakes(ctx(), { nowMs: baseMs + 25 * 3_600_000, judge: okJudge, evidenceRetriever: trackedEvB, model: 'anthropic:claude-sonnet-5-5' });
      expect(evBCalls).toBe(1);
      expect(okCalls).toBe(2);
      expect((rAfterCooldown.details as Record<string, unknown>).verdicts_written).toBe(1);

      // Re-seed failure on default prompt, then verify changed model re-enables immediately even inside cooldown
      await engine.executeRaw('DELETE FROM take_grade_cache');
      await engine.executeRaw("DELETE FROM config WHERE key = 'grade_takes.parse_backoff'");
      await runPhaseGradeTakes(ctx(), { nowMs: baseMs, judge: failingJudge, evidenceRetriever: evA, model: 'anthropic:claude-sonnet-5-5' });
      expect(chatCalls).toBe(3);
      const rModel = await runPhaseGradeTakes(ctx(), { nowMs: baseMs + 60_000, judge: okJudge, evidenceRetriever: evA, model: 'openai:gpt-6.1-sol' });
      expect(okCalls).toBe(3);
      expect((rModel.details as Record<string, unknown>).verdicts_written).toBe(1);
    });
  });
}
