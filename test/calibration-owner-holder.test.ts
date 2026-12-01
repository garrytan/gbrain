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
import { getLatestProfile, runCalibration } from '../src/commands/calibration.ts';
import { checkCalibrationFreshness } from '../src/commands/doctor/checks/calibration.ts';
import { loadCalibrationContext } from '../src/core/brainstorm/orchestrator.ts';
import { runTakes } from '../src/commands/takes.ts';
import { scorecardGroups } from '../src/core/forecast-journal.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { beliefBrain, beliefPage } from './helpers/belief-ledger.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { VoiceGateJudge } from '../src/core/calibration/voice-gate.ts';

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

    // Doctor calibration_freshness finds the owner profile on local calls
    const freshness = await checkCalibrationFreshness(engine);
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

    // Remote checkCalibrationFreshness must NOT call ownerIdentity (no access_members query)
    const execSpy = spyOn(engine, 'executeRaw');
    try {
      await checkCalibrationFreshness(engine, { sourceIds: ['default'], remote: true });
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
    await seedTake({ slug: 'companies/u1-example', claim: 'U1 bet', holder: 'people/diana-example', quality: 'correct' });
    const unmapped = await runPhaseCalibrationProfile(makeCtx(false), {});
    expect((unmapped.details as Record<string, unknown>).skipped).toBe('insufficient_data');
    expect((unmapped.details as Record<string, unknown>).reason).toBe('unmapped_holder');
    expect(unmapped.summary).toContain('people/diana-example');
    expect(unmapped.summary).toContain('emotional_weight.user_holder');

    // Case B: mapped holder has unresolved/undated bets (<5 resolved)
    await engine.setConfig('emotional_weight.user_holder', 'people/diana-example');
    await seedTake({ slug: 'companies/u2-example', claim: 'U2 undated open bet', holder: 'people/diana-example', quality: null });
    await seedTake({ slug: 'companies/u3-example', claim: 'U3 undated open bet', holder: 'people/diana-example', quality: null });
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
});
