/**
 * GST-4658 Item 2 + bonus takes CLI fixes:
 *  - owner-slug resolution for holder=self across calibration, lsd/brainstorm,
 *    doctor calibration_freshness, and takes scorecard/calibration (--who self)
 *  - owner alias aggregation (canonical slug, 'self', basename, unique aliases)
 *  - clear diagnostic distinguishing unresolved/undated bets from unmapped holder
 *  - gbrain takes grades --json BigInt serialization safety
 *  - gbrain takes scorecard --group-by holder single-scan / non-N+1 performance
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseCalibrationProfile } from '../src/core/cycle/calibration-profile.ts';
import { getCalibrationProfileOp, getLatestProfile, runCalibration } from '../src/commands/calibration.ts';
import { checkCalibrationFreshness } from '../src/commands/doctor/checks/calibration.ts';
import { loadCalibrationContext } from '../src/core/brainstorm/orchestrator.ts';
import { runTakes } from '../src/commands/takes.ts';
import { readForecastJournal } from '../src/core/forecast-journal.ts';
import { resolveOwnerHolders } from '../src/core/owner-holder.ts';
import { aggregateDomainScorecards } from '../src/core/calibration/domain-aggregators.ts';
import { runThink } from '../src/core/think/index.ts';
import type { CalibrationDomain } from '../src/core/schema-pack/manifest-v1.ts';
import { batchSlugCuts, coverageAt, coverageIntervals } from '../src/core/belief/coverage-report.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { beliefBrain, beliefPage } from './helpers/belief-ledger.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { VoiceGateJudge } from '../src/core/calibration/voice-gate.ts';
import { listLatestTakeGrades } from '../src/core/engine-sql/takes-reads.ts';

let engine: PGLiteEngine;

const passJudge: VoiceGateJudge = async () => ({ verdict: 'conversational', reason: 'ok' });

function makeCtx(remote = false): OperationContext {
  return {
    engine,
    config: {} as never,
    logger: { info() {}, warn() {}, error() {} } as never,
    dryRun: false,
    remote,
    sourceId: 'default',
  } as unknown as OperationContext;
}

async function captureLog(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { await fn(); } finally { console.log = orig; }
  return lines.join('\n');
}

async function seedOwnerIdentity(opts: { memberId?: string; email?: string; slug?: string; aliases?: string[] } = {}): Promise<void> {
  const memberId = opts.memberId ?? 'alice-example';
  const email = opts.email ?? 'alice@example.com';
  const slug = opts.slug ?? 'people/alice-example';
  await addMember(engine, memberId, { name: 'Alice Example', kind: 'person', email });
  await setOwner(engine, memberId);
  await engine.putPage(slug, {
    type: 'person',
    title: 'Alice Example',
    compiled_truth: 'Founder at Acme Example.',
    timeline: '',
    frontmatter: {
      email,
      ...(opts.aliases ? { aliases: opts.aliases } : {}),
    },
  });
}

async function seedTake(opts: {
  slug: string;
  rowNum?: number;
  claim: string;
  holder: string;
  weight?: number;
  sinceDate?: string;
  quality?: 'correct' | 'incorrect' | 'partial' | null;
}): Promise<number> {
  const existing = await engine.getPage(opts.slug);
  if (!existing) {
    await engine.putPage(opts.slug, {
      type: 'company',
      title: opts.slug,
      compiled_truth: `Notes on ${opts.slug}`,
      timeline: '',
    });
  }
  const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [opts.slug]);
  const rowNum = opts.rowNum ?? 1;
  await engine.addTakesBatch([{
    page_id: page!.id,
    row_num: rowNum,
    claim: opts.claim,
    kind: 'bet',
    holder: opts.holder,
    weight: opts.weight ?? 0.8,
    since_date: opts.sinceDate ?? '2024-01-01',
  }]);
  const [take] = await engine.executeRaw<{ id: number }>(
    'SELECT id FROM takes WHERE page_id = $1 AND row_num = $2',
    [page!.id, rowNum],
  );
  if (opts.quality) {
    await engine.executeRaw(
      `UPDATE takes
          SET resolved_at = '2025-06-01T00:00:00Z',
              resolved_quality = $2,
              resolved_outcome = CASE $2 WHEN 'correct' THEN true WHEN 'incorrect' THEN false END,
              resolved_by = 'owner'
        WHERE id = $1`,
      [take!.id, opts.quality],
    );
  }
  return Number(take!.id);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

describe('calibration / lsd / takes owner-holder resolution (GST-4658)', () => {
  test('resolves holder=self to owner identity slug + aliases when emotional_weight.user_holder is unset, generates profile, and keeps remote doctor free of ownerIdentity reads', async () => {
    await seedOwnerIdentity({ aliases: ['alice-ex'] });
    // Spread 5 resolved owner takes across canonical slug, basename, alias, and 'self'
    await seedTake({ slug: 'companies/c1-example', claim: 'C1 hits milestone', holder: 'people/alice-example', quality: 'correct' });
    await seedTake({ slug: 'companies/c2-example', claim: 'C2 hits milestone', holder: 'people/alice-example', quality: 'correct' });
    await seedTake({ slug: 'companies/c3-example', claim: 'C3 hits milestone', holder: 'alice-example', quality: 'incorrect' });
    await seedTake({ slug: 'companies/c4-example', claim: 'C4 hits milestone', holder: 'alice-ex', quality: 'correct' });
    await seedTake({ slug: 'companies/c5-example', claim: 'C5 hits milestone', holder: 'self', quality: 'correct' });
    // Unrelated person's takes must NOT leak into owner calibration
    await seedTake({ slug: 'companies/other-example', claim: 'Other bet', holder: 'people/bob-example', quality: 'incorrect' });

    const res = await runPhaseCalibrationProfile(makeCtx(false), {
      patternsGenerator: async () => ['You call early milestones well — 4 of 5 held up.'],
      biasTagsGenerator: async () => ['optimistic-timelines'],
      voiceGateJudge: passJudge,
    });
    expect(res.status).toBe('ok');
    expect((res.details as Record<string, unknown>).profile_written).toBe(true);
    expect((res.details as Record<string, unknown>).total_resolved).toBe(5);

    // Written under canonical owner slug, and readable via default owner lookup
    const latest = await getLatestProfile(engine, { holder: 'people/alice-example', sourceId: 'default' });
    expect(latest).not.toBeNull();
    expect(latest!.total_resolved).toBe(5);

    // Doctor calibration_freshness finds the owner profile on trusted local calls
    const freshness = await checkCalibrationFreshness(engine, { remote: false });
    expect(freshness.status).toBe('ok');
    expect(freshness.message).toContain('generated 0d ago');

    // Brainstorm/lsd loadCalibrationContext finds the profile when given owner holders
    const ctx = await loadCalibrationContext(engine, {
      holder: 'people/alice-example',
      holders: ['people/alice-example', 'self'],
      sourceId: 'default',
    });
    expect(ctx?.active_bias_tags).toEqual(['optimistic-timelines']);

    // gbrain takes scorecard --who self aggregates all 5 owner takes (not 0, and not Bob's!)
    const scorecardJson = JSON.parse(await captureLog(() => runTakes(engine, ['scorecard', '--who', 'self', '--json'])));
    expect(scorecardJson.total_bets).toBe(5);
    expect(scorecardJson.resolved).toBe(5);
    expect(scorecardJson.correct).toBe(4);
    expect(scorecardJson.incorrect).toBe(1);

    // gbrain takes calibration --who self also resolves owner aliases
    const calibBuckets = JSON.parse(await captureLog(() => runTakes(engine, ['calibration', '--who', 'self', '--json'])));
    expect(calibBuckets.reduce((s: number, b: { n: number }) => s + b.n, 0)).toBe(5);

    // gbrain takes journal --who self also resolves owner aliases
    const journalJson = JSON.parse(await captureLog(() => runTakes(engine, ['journal', '--who', 'self', '--json'])));
    expect(journalJson.totals.predictions).toBe(5);

    // Remote or omitted-remote checkCalibrationFreshness must NOT call ownerIdentity (fail-closed)
    const execSpy = spyOn(engine, 'executeRaw');
    try {
      await checkCalibrationFreshness(engine, { sourceIds: ['default'], remote: true });
      await checkCalibrationFreshness(engine, { sourceIds: ['default'] });
      const touchedMembers = execSpy.mock.calls.some(([sql]) => String(sql).includes('access_members'));
      expect(touchedMembers).toBe(false);
    } finally {
      execSpy.mockRestore();
    }
  });

  test('explicit emotional_weight.user_holder naming another person does not merge ownerIdentity takes, and shared aliases stay excluded', async () => {
    await seedOwnerIdentity({ aliases: ['shared-nick', 'alice-only'] });
    await engine.putPage('people/bob-example', {
      type: 'person',
      title: 'Bob Example',
      compiled_truth: 'Partner at Acme Example.',
      timeline: '',
      frontmatter: { aliases: ['shared-nick'] },
    });
    await seedTake({ slug: 'companies/s1-example', claim: 'Shared nick bet', holder: 'shared-nick', quality: 'incorrect' });
    await seedTake({ slug: 'companies/s2-example', claim: 'Alice-only alias bet', holder: 'alice-only', quality: 'correct' });
    await seedTake({ slug: 'companies/s3-example', claim: 'Bob explicit bet', holder: 'people/bob-example', quality: 'correct' });

    // Without config override: owner is Alice, alice-only counts, shared-nick does NOT count
    const aliceCard = JSON.parse(await captureLog(() => runTakes(engine, ['scorecard', '--who', 'self', '--json'])));
    expect(aliceCard.total_bets).toBe(1);
    expect(aliceCard.correct).toBe(1);

    // With explicit config override pointing to Bob: Alice's takes must NOT merge into Bob
    await engine.setConfig('emotional_weight.user_holder', 'people/bob-example');
    const bobCard = JSON.parse(await captureLog(() => runTakes(engine, ['scorecard', '--who', 'self', '--json'])));
    expect(bobCard.total_bets).toBe(1);
    expect(bobCard.correct).toBe(1);
  });

  test('works on repo-less brain when only emotional_weight.user_holder config is set', async () => {
    await engine.setConfig('emotional_weight.user_holder', 'people/alice-example');
    await seedTake({ slug: 'companies/r1-example', claim: 'R1 bet', holder: 'people/alice-example', quality: 'correct' });
    await seedTake({ slug: 'companies/r2-example', claim: 'R2 bet', holder: 'people/alice-example', quality: 'correct' });
    await seedTake({ slug: 'companies/r3-example', claim: 'R3 bet', holder: 'alice-example', quality: 'correct' });
    await seedTake({ slug: 'companies/r4-example', claim: 'R4 bet', holder: 'self', quality: 'incorrect' });
    await seedTake({ slug: 'companies/r5-example', claim: 'R5 bet', holder: 'self', quality: 'correct' });
    await seedTake({ slug: 'companies/r6-other', claim: 'Other bet', holder: 'people/bob-example', quality: 'incorrect' });

    const scorecardJson = JSON.parse(await captureLog(() => runTakes(engine, ['scorecard', '--who', 'self', '--json'])));
    expect(scorecardJson.resolved).toBe(5);
    expect(scorecardJson.correct).toBe(4);
  });

  test('distinguishes unresolved/undated bets from unmapped holder in calibration_profile diagnostics', async () => {
    // Case A: unmapped holder (takes exist under another holder, 0 under self)
    await seedTake({ slug: 'companies/u1-example', claim: 'U1 bet', holder: 'people/charlie-example', quality: 'correct' });
    const unmapped = await runPhaseCalibrationProfile(makeCtx(false), {});
    expect((unmapped.details as Record<string, unknown>).skipped).toBe('insufficient_data');
    expect((unmapped.details as Record<string, unknown>).reason).toBe('unmapped_holder');
    expect(unmapped.summary).toContain('people/charlie-example');
    expect(unmapped.summary).toContain('emotional_weight.user_holder');

    // Case B: mapped holder has unresolved/undated bets (<5 resolved)
    await engine.setConfig('emotional_weight.user_holder', 'people/charlie-example');
    await seedTake({ slug: 'companies/u2-example', claim: 'U2 undated open bet', holder: 'people/charlie-example', quality: null });
    await seedTake({ slug: 'companies/u3-example', claim: 'U3 undated open bet', holder: 'people/charlie-example', quality: null });
    const unresolved = await runPhaseCalibrationProfile(makeCtx(false), {});
    expect((unresolved.details as Record<string, unknown>).skipped).toBe('insufficient_data');
    expect((unresolved.details as Record<string, unknown>).reason).toBe('unresolved_bets');
    expect((unresolved.details as Record<string, unknown>).unresolved_bets).toBe(2);
    expect((unresolved.details as Record<string, unknown>).undated_bets).toBe(2);
    expect(unresolved.summary).toContain('2 unresolved');
    expect(unresolved.summary).toContain('2 undated');
  });

  test('gbrain takes grades --limit 100 --json serializes bigint take_id and row_num safely', async () => {
    const fakeEngine = {
      kind: 'postgres',
      // The grades read is a typed member (engine-sql/takes-reads.ts): run its real statement over this fake's rows.
      listLatestTakeGrades(f: Parameters<typeof listLatestTakeGrades>[1]) { return listLatestTakeGrades(fakeEngine as never, f); },
      async executeRaw() {
        return [{
          take_id: BigInt(42),
          source_id: 'default',
          page_slug: 'companies/acme-example',
          row_num: BigInt(1),
          claim: 'Acme-example will ship by Q4',
          holder: 'alice-example',
          since_date: '2025-01-01',
          verdict: 'correct',
          confidence: '0.92',
          applied: false,
          judge_model_id: 'openai:gpt-6.1-sol',
          prompt_version: 'hybrid-evidence-v2',
          graded_at: new Date('2026-03-01T00:00:00Z'),
        }];
      },
    } as unknown as PGLiteEngine;

    const out = await captureLog(() => runTakes(fakeEngine, ['grades', '--limit', '100', '--json']));
    const parsed = JSON.parse(out);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].take_id).toBe(42);
    expect(parsed[0].row_num).toBe(1);
  });

  test('takes scorecard --group-by holder runs a single journal scan without N+1 belief-ledger coverage queries', () => beliefBrain(async b => {
    for (let i = 0; i < 20; i++) {
      await b.put(`companies/perf-${i}-example`, beliefPage({
        takes: [{ claim: `Perf ${i} will double by the end of 2027`, who: i % 2 === 0 ? 'alice-example' : 'bob-example', weight: '0.7', since: '2026-01' }],
      }));
    }
    const execSpy = spyOn(b.engine, 'executeRaw');
    try {
      const out = JSON.parse(await captureLog(() => runTakes(b.engine, ['scorecard', '--group-by', 'holder', '--min-n', '1', '--json'])));
      expect(out.groups).toHaveLength(2);
      expect(out.journal.predictions).toBe(20);
      expect(out.journal.certified_prediction_times).toBe(20);
      // Must NOT issue per-take coverageIntervals / slugCut queries or scan takes twice!
      // With 20 takes, N+1 executed 60+ queries (2x full scan * ~3 queries/take).
      // Batched single-scan should stay <= 12 executeRaw calls total regardless of take count.
      expect(execSpy.mock.calls.length).toBeLessThanOrEqual(12);
    } finally {
      execSpy.mockRestore();
    }
  }, { managed: true }), 120_000);

  test('resolveOwnerHolders and getCalibrationProfileOp fail closed when remote is true or omitted, validate holder, and keep canonical first', async () => {
    await seedOwnerIdentity({ aliases: ['alice-ex'] });
    const spy = spyOn(engine, 'executeRaw');
    try {
      const omitted = await resolveOwnerHolders(engine, {});
      expect(omitted).toEqual({ canonical: 'self', holders: ['self'], source: 'default', isOwner: true });
      await getCalibrationProfileOp({ ...makeCtx(true), remote: undefined as unknown as boolean }, {});
      await getCalibrationProfileOp(makeCtx(true), {});
      expect(spy.mock.calls.some(([sql]) => String(sql).includes('access_members') || String(sql).includes('page_aliases'))).toBe(false);
    } finally {
      spy.mockRestore();
    }

    await expect(getCalibrationProfileOp(makeCtx(false), { holder: '   ' })).rejects.toThrow('non-empty string');

    const nonString = await resolveOwnerHolders(engine, { override: ['a', 'b'] as unknown as string, remote: false });
    expect(nonString.canonical).toBe('people/alice-example');

    await engine.setConfig('emotional_weight.user_holder', 'brain');
    const localBrain = await resolveOwnerHolders(engine, { remote: false });
    const remoteBrain = await resolveOwnerHolders(engine, { remote: true });
    expect(localBrain.holders[0]).toBe('brain');
    expect(remoteBrain.holders[0]).toBe('brain');
    expect(localBrain.holders).toContain('self');
  });

  test('aggregateDomainScorecards aggregates scalar_brier, weighted_brier, and count_based across multi-holder aliases', async () => {
    await seedTake({ slug: 'companies/d1-example', claim: 'D1', holder: 'people/alice-example', weight: 0.8, quality: 'correct' });
    await seedTake({ slug: 'companies/d2-example', claim: 'D2', holder: 'alice-ex', weight: 0.6, quality: 'incorrect' });
    await seedTake({ slug: 'companies/d3-example', claim: 'D3', holder: 'self', weight: 0.9, quality: 'correct' });
    await seedTake({ slug: 'companies/d4-example', claim: 'D4', holder: 'people/bob-example', weight: 0.1, quality: 'incorrect' });

    const takeRows = await engine.executeRaw<{ id: number }>('SELECT id FROM takes ORDER BY id ASC');
    for (const row of takeRows) {
      for (const domainName of ['investing', 'weighted_inv', 'count_inv']) {
        await engine.executeRaw(
          `INSERT INTO take_domain_assignments (take_id, domain, pack, confidence) VALUES ($1, $2, 'test-pack', 1.0)`,
          [row.id, domainName],
        );
      }
    }

    const domains: CalibrationDomain[] = [
      { name: 'investing', aggregator: 'scalar_brier', page_types: ['company'] },
      { name: 'weighted_inv', aggregator: 'weighted_brier', page_types: ['company'] },
      { name: 'count_inv', aggregator: 'count_based', page_types: ['company'] },
    ];
    const scorecards = await aggregateDomainScorecards(
      engine,
      ['people/alice-example', 'alice-ex', 'self'],
      domains,
      'default',
    );
    expect(scorecards.investing?.n).toBe(3);
    expect(scorecards.weighted_inv?.n).toBe(3);
    expect(scorecards.count_inv?.n).toBe(3);
  });

  test('cold-start diagnostics count non-bet takes and scope to source without misclassifying as unmapped_holder', async () => {
    await engine.setConfig('emotional_weight.user_holder', 'people/charlie-example');
    await engine.putPage('companies/t1-example', { type: 'company', title: 'T1', compiled_truth: 'T1', timeline: '' });
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', ['companies/t1-example']);
    await engine.addTakesBatch([{
      page_id: page!.id,
      row_num: 1,
      claim: 'Non-bet take',
      kind: 'take',
      holder: 'people/charlie-example',
      weight: 0.7,
      since_date: '2026-01',
    }]);

    const res = await runPhaseCalibrationProfile(makeCtx(false), {});
    const details = res.details as Record<string, unknown>;
    expect(details.skipped).toBe('insufficient_data');
    expect(details.reason).toBe('unresolved_bets');
    expect(details.total_takes).toBe(1);
    expect(details.unresolved_bets).toBe(1);
  });

  test('batchSlugCuts handles empty slugs, exact equivalence with coverageAt, and uncovered sources', async () => {
    await beliefBrain(async b => {
      const intervals = await coverageIntervals(b.engine, b.sourceId);
      expect(intervals.length).toBeGreaterThan(0);
      expect(await batchSlugCuts(b.engine, b.sourceId, intervals[0]!, [])).toEqual(new Map());

      await b.put('companies/old-name-example', beliefPage({
        takes: [{ claim: 'Will launch by 2027-06', who: 'alice-example', weight: '0.7', since: '2026-01' }],
      }));
      const cuts = await batchSlugCuts(
        b.engine,
        b.sourceId,
        intervals[0]!,
        ['companies/old-name-example', 'companies/missing-example'],
      );
      const refOld = await coverageAt(b.engine, b.sourceId, new Date().toISOString(), 'companies/old-name-example');
      expect(cuts.has('companies/old-name-example')).toBe(true);
      expect(cuts.has('companies/missing-example')).toBe(false);
      expect(refOld.ok).toBe(true);
      if (refOld.ok) {
        expect(cuts.get('companies/old-name-example')).toBe(refOld.cut);
      }

      const coveredJournal = await readForecastJournal(b.engine, {});
      expect(coveredJournal.entries.some(e => e.source_id === b.sourceId && e.prediction.certified)).toBe(true);
    }, { managed: true });

    // Uncovered source (no belief ledger coverage intervals): batch path skips coverage cleanly
    await seedTake({ slug: 'companies/uncov-example', claim: 'Uncovered claim', holder: 'alice-example', weight: 0.7 });
    const uncovJournal = await readForecastJournal(engine, {});
    expect(uncovJournal.entries.some(e => e.page_slug === 'companies/uncov-example' && !e.prediction.certified)).toBe(true);
  }, 120_000);

  test('runCalibration --regenerate preserves owner alias aggregation instead of collapsing to canonical slug', async () => {
    await seedOwnerIdentity({ aliases: ['alice-ex'] });
    await seedTake({ slug: 'companies/r1-example', claim: 'R1', holder: 'people/alice-example', weight: 0.8, quality: 'correct' });
    await seedTake({ slug: 'companies/r2-example', claim: 'R2', holder: 'alice-ex', weight: 0.7, quality: 'correct' });
    await seedTake({ slug: 'companies/r3-example', claim: 'R3', holder: 'self', weight: 0.6, quality: 'incorrect' });

    const stderrLines: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    const origOut = process.stdout.write.bind(process.stdout);
    (process.stderr as unknown as { write: (s: string) => boolean }).write = (chunk: string) => {
      stderrLines.push(String(chunk));
      return true;
    };
    (process.stdout as unknown as { write: (s: string) => boolean }).write = () => true;
    try {
      await runCalibration(engine, ['--regenerate', '--json'], {} as never);
    } finally {
      process.stderr.write = origErr;
      process.stdout.write = origOut;
    }
    const errText = stderrLines.join('');
    // All 3 takes across canonical + alias + self must be counted together (3 < 5 cold-start, NOT 1 < 5)
    expect(errText).toContain('3 resolved takes');
    expect(errText).toContain('holder=people/alice-example');
  });

  test('runThink withCalibration fails closed when remote is omitted/true and respects source scoping', async () => {
    await seedOwnerIdentity({ aliases: ['alice-ex'] });
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a', 'source-a'), ('source-b', 'source-b') ON CONFLICT (id) DO NOTHING");
    await engine.executeRaw(
      `INSERT INTO calibration_profiles (holder, source_id, generated_at, total_resolved, domain_scorecards, pattern_statements, active_bias_tags, voice_gate_passed, voice_gate_attempts, model_id, published)
       VALUES ('people/alice-example', 'source-b', now(), 10, '{}'::jsonb, ARRAY['p1'], ARRAY['overconfident'], TRUE, 1, 'test-model', TRUE)`,
    );

    const spy = spyOn(engine, 'executeRaw');
    try {
      // Even on source-b where alice-example's profile exists, omitted remote fails closed (does not read ownerIdentity)
      const resOmitted = await runThink(engine, {
        question: 'What about companies?',
        withCalibration: true,
        sourceId: 'source-b',
        stubResponse: { answer: 'stubbed', citations: [], gaps: [] },
      });
      expect(resOmitted.warnings).toContain('NO_CALIBRATION_PROFILE');
      expect(spy.mock.calls.some(([sql]) => String(sql).includes('access_members'))).toBe(false);

      const resScoped = await runThink(engine, {
        question: 'What about companies?',
        withCalibration: true,
        remote: false,
        sourceId: 'source-a',
        stubResponse: { answer: 'stubbed', citations: [], gaps: [] },
      });
      expect(resScoped.warnings).toContain('NO_CALIBRATION_PROFILE');

      const resRightSource = await runThink(engine, {
        question: 'What about companies?',
        withCalibration: true,
        remote: false,
        sourceId: 'source-b',
        stubResponse: { answer: 'stubbed', citations: [], gaps: [] },
      });
      expect(resRightSource.warnings).not.toContain('NO_CALIBRATION_PROFILE');
    } finally {
      spy.mockRestore();
    }
  });

  test('resolveOwnerHolders tolerates pre-migration access_member_sources/alias_text errors and ignores archived source aliases', async () => {
    await seedOwnerIdentity({ aliases: ['alice-active-alias'] });
    await engine.executeRaw(
      "INSERT INTO sources (id, name, archived) VALUES ('archived-src', 'archived-src', TRUE) ON CONFLICT (id) DO UPDATE SET archived = TRUE",
    );
    await engine.putPage(
      'people/alice-example',
      {
        type: 'person',
        title: 'Alice Example (Archived)',
        compiled_truth: 'Archived copy.',
        timeline: '',
        frontmatter: { aliases: ['archived-only-alias'] },
      },
      { sourceId: 'archived-src' },
    );

    const resolved = await resolveOwnerHolders(engine, { remote: false });
    expect(resolved.holders).toContain('alice-active-alias');
    expect(resolved.holders).not.toContain('archived-only-alias');

    // Pre-v299 missing access_member_sources table falls back cleanly instead of throwing
    const preV299 = Object.create(engine) as PGLiteEngine;
    preV299.executeRaw = (async (sql: string, params?: unknown[]) => {
      if (String(sql).includes('access_member_sources')) {
        const err = new Error('relation "access_member_sources" does not exist') as Error & { code: string };
        err.code = '42P01';
        throw err;
      }
      return engine.executeRaw(sql, params);
    }) as PGLiteEngine['executeRaw'];
    const fallbackV299 = await resolveOwnerHolders(preV299, { remote: false, configValue: 'people/alice-example' });
    expect(fallbackV299.canonical).toBe('people/alice-example');

    // Pre-v206 missing alias_text column falls back cleanly without losing canonical holder
    const preV206 = Object.create(engine) as PGLiteEngine;
    preV206.executeRaw = (async (sql: string, params?: unknown[]) => {
      if (String(sql).includes('alias_text')) {
        const err = new Error('column pa.alias_text does not exist') as Error & { code: string };
        err.code = '42703';
        throw err;
      }
      return engine.executeRaw(sql, params);
    }) as PGLiteEngine['executeRaw'];
    const fallbackV206 = await resolveOwnerHolders(preV206, { remote: false });
    expect(fallbackV206.canonical).toBe('people/alice-example');

    // Pre-v308 missing access_members.labelled_only column or access_group_members table falls back cleanly
    const preV308 = Object.create(engine) as PGLiteEngine;
    preV308.executeRaw = (async (sql: string, params?: unknown[]) => {
      if (String(sql).includes('labelled_only')) {
        const err = new Error('column m.labelled_only does not exist') as Error & { code: string };
        err.code = '42703';
        throw err;
      }
      return engine.executeRaw(sql, params);
    }) as PGLiteEngine['executeRaw'];
    const fallbackV308 = await resolveOwnerHolders(preV308, { remote: false, configValue: 'people/alice-example' });
    expect(fallbackV308.canonical).toBe('people/alice-example');

    // RustEngine (capabilities without 'raw_sql'): the owner identity is typed reads, but the owner's alias holders read
    // raw SQL, so a configured holder with a slash-shaped slug stops with a named capability error (it used to drop the
    // aliases silently and return fewer holders than pglite and postgres).
    const rustLike = Object.create(engine) as PGLiteEngine;
    Object.defineProperty(rustLike, 'capabilities', { value: new Set(['config', 'pages']), configurable: true });
    const sqlSeen: string[] = [];
    rustLike.executeRaw = (async (sql: string, params?: unknown[]) => {
      sqlSeen.push(String(sql));
      return engine.executeRaw(sql, params);
    }) as PGLiteEngine['executeRaw'];
    await expect(resolveOwnerHolders(rustLike, { remote: false, configValue: 'people/alice-example' }))
      .rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'raw_sql' });
    expect(sqlSeen.some((sql) => sql.includes('page_aliases'))).toBe(false);
  });

  test('rejects slash-shaped aliases on owner page, allows holder: null in MCP op, and omits existing_holders on remote cold-start', async () => {
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: 'Owner profile',
      timeline: '',
      frontmatter: { aliases: ['people/bob-example', 'alice-unique'] },
    }, { sourceId: 'default' });
    await engine.putPage('people/bob-example', {
      type: 'person',
      title: 'Bob Example',
      compiled_truth: 'Other person',
      timeline: '',
    }, { sourceId: 'default' });

    const resolved = await resolveOwnerHolders(engine, { remote: false, configValue: 'people/alice-example' });
    expect(resolved.holders).toContain('alice-unique');
    expect(resolved.holders).not.toContain('people/bob-example');

    const nullHolderResult = await getCalibrationProfileOp(makeCtx(false), { holder: null });
    expect(nullHolderResult).toBeNull();

    await seedTake({
      slug: 'people/bob-example',
      holder: 'people/bob-example',
      claim: 'Bob bet',
    });
    const remoteCold = await runPhaseCalibrationProfile(makeCtx(true), {});
    expect((remoteCold.details as Record<string, unknown>).reason).toBe('no_takes');
    expect((remoteCold.details as Record<string, unknown>).existing_holders).toBeUndefined();
  });
});
