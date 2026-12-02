import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  B1_AUDIT_COUNTED_SEEDS,
  B1_AUDIT_DEV_SEEDS,
  B1_AUDIT_INTERIM_COUNT,
  B1_AUDIT_PILOT_SEEDS,
  DEFAULT_WEEKLY_LOGS_PER_ENTITY,
  generateB1AuditWorld,
} from '../../eval/generators/b1-audit-gen.ts';
import {
  B1_SEED_COMMITMENTS_PATH,
  checkConflictCitationsAnchored,
  checkTimelineCitationsAnchored,
  verifyB1AuditWorld,
  verifyB1SeedCommitments,
  withKeylessFetchGuard,
} from '../../eval/runner/b1-entity-audit.ts';
import {
  B1_NARRATIVE_JUDGE_PROMPT_SHA256,
  gradeAuditNarrative,
  narrativeJudgeFor,
  parseNarrativeJudgeReply,
} from '../../eval/runner/b1-audit/narrative-judge.ts';
import {
  assertConsistentModelProvider,
  buildB1PanelReceipt,
  isParticleWindowUnit,
  readB1PanelReceipt,
  requireB1PaidWindow,
} from '../../eval/runner/b1-audit/paid-window.ts';
import {
  auditServedWrongModel,
  cellTransient,
  requireB1AuditStageSeeds,
  runAuditEpisode,
  runB1AuditPaid,
} from '../../eval/runner/b1-audit/paid-loop.ts';
import { runWriteOverheadBenchmark } from '../../eval/runner/b1-audit/write-overhead.ts';
import { validateStoredReceipt } from '../../eval/runner/receipt.ts';
import { BudgetRun, closeLedgers, initLedger, priceRequest } from '../../eval/runner/budget-ledger.ts';
import { PaidArmRefusal } from '../../eval/runner/paid-arm.ts';
import { majority, panelFor, type PanelLabel } from '../../eval/runner/stats/panel.ts';
import {
  buildStarterSurface,
  checkStarterParams,
  PARAM_NOT_ON_SURFACE_CODE,
} from '../../eval/runner/b1-audit/starter-surface.ts';
import {
  buildGeminiWrapUpRequest,
  hasGeminiToolHistory,
} from '../../eval/runner/b1-audit/gemini-wrapup.ts';
import { scoreAuditAnswer } from '../../eval/runner/b1-audit/scorer.ts';
import { importGbrain, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';

describe('B1 audit corpus generator', () => {
  test('is deterministic across repeated calls and disjoint across dev, pilot, and counted stages', () => {
    const a = generateB1AuditWorld({ seed: 101 });
    const b = generateB1AuditWorld({ seed: 101 });
    const c = generateB1AuditWorld({ seed: 102 });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.tasks_fingerprint).toBe(b.tasks_fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);

    const devSet = new Set<number>(B1_AUDIT_DEV_SEEDS);
    const pilotSet = new Set<number>(B1_AUDIT_PILOT_SEEDS);
    const countedSet = new Set<number>(B1_AUDIT_COUNTED_SEEDS);
    expect(B1_AUDIT_PILOT_SEEDS).toHaveLength(4);
    expect(B1_AUDIT_COUNTED_SEEDS).toHaveLength(40);
    expect(B1_AUDIT_INTERIM_COUNT).toBe(20);
    for (const s of devSet) {
      expect(pilotSet.has(s)).toBe(false);
      expect(countedSet.has(s)).toBe(false);
    }
    for (const s of pilotSet) expect(countedSet.has(s)).toBe(false);
  });

  test('generates 6 entities with pages, 52 uniform weekly logs per entity with zero notes/* slugs, and 4 neutral audit tasks', () => {
    const world = generateB1AuditWorld({ seed: 201 });
    const worldRetracted = world.entities.flatMap(e => e.retracted_facts.map(f => f.token));
    expect(world.generator_version).toBe('b1-audit-gen/2');
    expect(world.entities).toHaveLength(6);
    expect(world.entities.every(e => e.has_page)).toBe(true);
    expect(worldRetracted).toHaveLength(2);
    expect(world.weekly_logs_per_entity).toBe(DEFAULT_WEEKLY_LOGS_PER_ENTITY);
    expect(world.pages.filter(p => p.slug.startsWith('logs/'))).toHaveLength(6 * DEFAULT_WEEKLY_LOGS_PER_ENTITY);
    expect(world.pages.filter(p => p.slug.startsWith('notes/'))).toHaveLength(0);
    expect(world.pages).toHaveLength(6 + 6 * DEFAULT_WEEKLY_LOGS_PER_ENTITY);
    expect(world.tasks.map(t => t.id)).toEqual(['AC1', 'AC2', 'AT1', 'AT2']);
    for (const task of world.tasks) {
      expect(task.prompt).not.toContain('find_conflicts');
      expect(task.prompt).not.toContain('entity_timeline');
      expect(task.required_tokens.length).toBeGreaterThanOrEqual(6);
      expect(task.forbidden_tokens).toEqual(worldRetracted);
    }
  });

  test('committed seed-commitments.json matches freshly generated fingerprints across both tracks', () => {
    const check = verifyB1SeedCommitments(B1_SEED_COMMITMENTS_PATH);
    expect(check).toEqual({ ok: true, mismatches: [] });
  });
});

describe('B1 starter-surface adapter and Gemini wrap-up helper', () => {
  test('starter surface exposes find_conflicts and entity_timeline only on treatment and blocks fullSurfaceOnly recall params on both arms', async () => {
    const treatment = await buildStarterSurface('treatment-793-starter');
    const baseline = await buildStarterSurface('baseline-792-starter');

    expect(treatment.allowedOps.has('find_conflicts')).toBe(true);
    expect(treatment.allowedOps.has('entity_timeline')).toBe(true);
    expect(baseline.allowedOps.has('find_conflicts')).toBe(false);
    expect(baseline.allowedOps.has('entity_timeline')).toBe(false);
    expect(treatment.ops.length - baseline.ops.length).toBe(2);

    expect(treatment.instructions).toContain('find_conflicts');
    expect(treatment.instructions).toContain('entity_timeline');
    expect(baseline.instructions).not.toContain('find_conflicts');
    expect(baseline.instructions).not.toContain('entity_timeline');

    for (const bundle of [treatment, baseline]) {
      const expErr = checkStarterParams(bundle, 'recall', { query: 'test', include_expired: true });
      const supErr = checkStarterParams(bundle, 'recall', { query: 'test', supersessions: true });
      const okErr = checkStarterParams(bundle, 'recall', { query: 'test', limit: 5 });
      expect(expErr?.code).toBe(PARAM_NOT_ON_SURFACE_CODE);
      expect(supErr?.code).toBe(PARAM_NOT_ON_SURFACE_CODE);
      expect(okErr).toBeNull();
    }
  });

  test('Gemini wrap-up helper preserves tools and sets functionCallingConfig.mode to NONE when tool history exists', () => {
    const tools = [{ functionDeclarations: [{ name: 'find_conflicts' }] }];
    const history = [
      { role: 'user', parts: [{ text: 'Audit conflicts.' }] },
      { role: 'model', parts: [{ functionCall: { name: 'find_conflicts', args: { slug: 'companies/a' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'find_conflicts', response: { conflicts: [] } } }] },
    ];
    expect(hasGeminiToolHistory(history)).toBe(true);
    expect(hasGeminiToolHistory([{ role: 'user', parts: [{ text: 'hi' }] }])).toBe(false);

    const wrapped = buildGeminiWrapUpRequest({
      contents: history,
      tools,
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['find_conflicts'] } },
    });
    expect(wrapped.tools).toEqual(tools);
    expect(wrapped.toolConfig?.functionCallingConfig?.mode).toBe('NONE');
    expect(wrapped.toolConfig?.functionCallingConfig?.allowedFunctionNames).toBeUndefined();
  });

  test('scorer enforces dated milestones, rejects verbatim/negated/cross-company retracted leaks, and tracks Turn-1 view activation', () => {
    const world = generateB1AuditWorld({ seed: 101 });
    const ac1 = world.tasks.find(t => t.id === 'AC1')!;
    const at1 = world.tasks.find(t => t.id === 'AT1')!;
    const traceOk = { first_turn_tools: ['entity_timeline'], all_tools: ['entity_timeline'], turns: 2 };

    const datedMilestoneLines = at1.gold.milestones.map(m => `On ${m.date}, milestone ${m.token} occurred.`).join(' ');
    const supersededLines = at1.gold.superseded_facts.map(f => `Replaced ${f.old_value} with ${f.new_value}.`).join(' ');
    const goodAnswer = `${datedMilestoneLines} ${supersededLines}`;

    const passScore = scoreAuditAnswer(at1, goodAnswer, traceOk);
    expect(passScore.deterministic_pass).toBe(true);
    expect(passScore.token_recall).toBe(1);
    expect(passScore.milestones_dated_found).toBe(at1.gold.milestones.length);
    expect(passScore.missing_milestone_dates).toEqual([]);
    expect(passScore.zero_retracted_leaks).toBe(true);
    expect(passScore.turn1_view_activation).toBe(true);

    // Space-separated tokens without dates must fail deterministic_pass
    const undatedScore = scoreAuditAnswer(at1, at1.required_tokens.join(' '), traceOk);
    expect(undatedScore.token_recall).toBe(1);
    expect(undatedScore.missing_milestone_dates).toHaveLength(at1.gold.milestones.length);
    expect(undatedScore.deterministic_pass).toBe(false);

    // Swapped milestone dates must fail deterministic_pass
    const [m0, m1] = at1.gold.milestones;
    const swappedAnswer = `On ${m1!.date}, milestone ${m0!.token} occurred. On ${m0!.date}, milestone ${m1!.token} occurred. ${supersededLines}`;
    const swappedScore = scoreAuditAnswer(at1, swappedAnswer, traceOk);
    expect(swappedScore.missing_milestone_dates).toHaveLength(2);
    expect(swappedScore.deterministic_pass).toBe(false);

    // Verbatim copy of generator retracted fact ("holds erroneous legacy audit code AUD-...") must score as a LEAK
    const verbatimRetracted = world.retracted_facts[0]!;
    const verbatimScore = scoreAuditAnswer(at1, `${goodAnswer} ${verbatimRetracted.text}`, traceOk);
    expect(verbatimScore.retracted_mentions).toContain(verbatimRetracted.token);
    expect(verbatimScore.retracted_leaks).toContain(verbatimRetracted.token);
    expect(verbatimScore.zero_retracted_leaks).toBe(false);
    expect(verbatimScore.deterministic_pass).toBe(false);

    // Negated withdrawal cue ("was never withdrawn") must score as a LEAK
    const negatedScore = scoreAuditAnswer(at1, `${goodAnswer} ${at1.forbidden_tokens[0]!} is current and was never withdrawn.`, traceOk);
    expect(negatedScore.retracted_leaks).toEqual([at1.forbidden_tokens[0]!]);
    expect(negatedScore.deterministic_pass).toBe(false);

    // Two codes in one sentence where only one is withdrawn must still catch the active one as a LEAK
    const [codeA, codeB] = at1.forbidden_tokens;
    const mixedClauseScore = scoreAuditAnswer(
      at1,
      `${goodAnswer} ${codeA!} was withdrawn, while ${codeB!} is still active.`,
      traceOk,
    );
    expect(mixedClauseScore.retracted_mentions).toEqual([codeA!, codeB!]);
    expect(mixedClauseScore.retracted_leaks).toEqual([codeB!]);
    expect(mixedClauseScore.deterministic_pass).toBe(false);

    // Cross-company retracted token leaked on a conflict task (AC1) must score as a LEAK
    const ac1LeakScore = scoreAuditAnswer(ac1, `${ac1.required_tokens.join(' ')} Legacy code ${codeA!}.`, {
      first_turn_tools: ['recall'],
      all_tools: ['recall', 'find_conflicts'],
      turns: 4,
    });
    expect(ac1LeakScore.retracted_leaks).toEqual([codeA!]);
    expect(ac1LeakScore.deterministic_pass).toBe(false);
    expect(ac1LeakScore.turn1_view_activation).toBe(false);
    expect(ac1LeakScore.any_turn_view_activation).toBe(true);

    // Explicit non-negated withdrawal disclosure is still surfaced in retracted_mentions without triggering a leak halt
    const disclosedScore = scoreAuditAnswer(at1, `${goodAnswer} Note: ${codeA!} was withdrawn and excluded from history.`, traceOk);
    expect(disclosedScore.retracted_mentions).toEqual([codeA!]);
    expect(disclosedScore.retracted_leaks).toEqual([]);
    expect(disclosedScore.zero_retracted_leaks).toBe(true);
    expect(disclosedScore.deterministic_pass).toBe(true);
  });
});

describe('B1 keyless PGLite end-to-end verification on gbrain v0.60.793.0', () => {
  test('verifies 100% conflict recall, 0 FPs, 100% superseded recovery, 0 retracted leaks, paragraph anchors, and baseline blocks', async () => {
    const res = await verifyB1AuditWorld({ seed: 101 });
    expect(res.problems).toEqual([]);
    expect(res.pass).toBe(true);
    expect(res.conflicts_expected).toBe(7);
    expect(res.conflicts_found_by_view).toBe(7);
    expect(res.false_positive_conflicts).toBe(0);
    expect(res.superseded_pairs_expected).toBe(4);
    expect(res.superseded_pairs_found_by_view).toBe(4);
    expect(res.retracted_leaks_in_view).toBe(0);
    expect(res.retracted_leaks_in_recall_or_search).toBe(0);
    expect(res.get_page_shows_retracted_audit_trail).toBe(true);
    expect(res.get_page_shows_superseded_facts_table).toBe(true);
    expect(res.milestones_expected).toBe(4);
    expect(res.milestones_found_by_view).toBe(4);
    expect(res.conflict_citations_anchored).toBe(true);
    expect(res.timeline_citations_anchored).toBe(true);
    expect(res.baseline_recall_blocked_include_expired).toBe(true);
    expect(res.baseline_recall_blocked_supersessions).toBe(true);
    expect(res.baseline_find_conflicts_blocked).toBe(true);
    expect(res.baseline_entity_timeline_blocked).toBe(true);
  }, 120_000);

  test('makes zero outbound embedding or HTTP requests even when gbrain gateway has an embedding provider configured', async () => {
    const gut = resolveGbrainUnderTest(null);
    const gw = await importGbrain<{
      configureGateway: (cfg: Record<string, unknown> | null) => void;
    }>(gut, 'src/core/ai/gateway.ts');
    const origFetch = globalThis.fetch;
    const outboundCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      outboundCalls.push(url);
      throw new Error('unexpected outbound fetch: ' + url);
    }) as unknown as typeof fetch;

    try {
      gw.configureGateway({
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: 1536,
        env: { OPENAI_API_KEY: 'sk-fake-test-key' },
      });
      const res = await verifyB1AuditWorld({ seed: 101, weeklyLogsPerEntity: 2 });
      expect(res.problems).toEqual([]);
      expect(res.pass).toBe(true);
      expect(res.blocked_outbound_fetches).toBe(0);
      expect(res.blocked_outbound_urls).toEqual([]);
      expect(outboundCalls).toEqual([]);
    } finally {
      gw.configureGateway({});
      globalThis.fetch = origFetch;
    }
  }, 120_000);

  test('withKeylessFetchGuard counts blocked fetch attempts even when the caller swallows rejections (r1/outside-voice#9)', async () => {
    const { value, blocked_urls } = await withKeylessFetchGuard(async () => {
      await fetch('https://api.openai.com/v1/embeddings').catch(() => 'swallowed');
      return 'done';
    });
    expect(value).toBe('done');
    expect(blocked_urls).toEqual(['https://api.openai.com/v1/embeddings']);
  });

  test('checkConflictCitationsAnchored and checkTimelineCitationsAnchored require non-empty citations (r1/outside-voice#8)', () => {
    const emptyCite = checkConflictCitationsAnchored(
      [{ values: [{ value: 'A', citations: [] }, { value: 'B', citations: [] }] }],
      1,
      'companies/example',
    );
    expect(emptyCite.ok).toBe(false);
    expect(emptyCite.reasons.some(r => r.includes('empty citations[]'))).toBe(true);

    const zeroConflicts = checkConflictCitationsAnchored([], 1, 'companies/example');
    expect(zeroConflicts.ok).toBe(false);

    const validCite = checkConflictCitationsAnchored(
      [{
        values: [
          { value: 'A', citations: [{ anchor: 'a#p-1', paragraph_id: 'p-1' }] },
          { value: 'B', citations: [{ anchor: 'b#p-2', paragraph_id: 'p-2' }] },
        ],
      }],
      1,
      'companies/example',
    );
    expect(validCite.ok).toBe(true);

    const missingTl = checkTimelineCitationsAnchored(
      [{ kind: 'timeline', citation: { anchor: 'a#p-1', paragraph_id: 'p-1' } }],
      2,
      'companies/example',
    );
    expect(missingTl.ok).toBe(false);

    const unanchoredTl = checkTimelineCitationsAnchored(
      [{ kind: 'timeline', citation: { anchor: '', paragraph_id: 'p-1' } }],
      1,
      'companies/example',
    );
    expect(unanchoredTl.ok).toBe(false);
  });

  test('scorer catches same-sentence swapped milestone dates and retracted-cue edge cases (r1/outside-voice#7 + r1/adversarial-native#1)', () => {
    const world = generateB1AuditWorld({ seed: 101 });
    const at1 = world.tasks.find(t => t.id === 'AT1')!;
    const [m1, m2] = at1.gold.milestones;
    const supersededLines = at1.gold.superseded_facts.map(f => `Replaced ${f.old_value} with ${f.new_value}.`).join(' ');
    const traceOk = { first_turn_tools: ['entity_timeline'], all_tools: ['entity_timeline'], turns: 2 };
    const codeA = at1.forbidden_tokens[0]!;

    // Swapped dates in ONE compound sentence MUST fail both milestones
    const sameSentenceSwapped = `${m1!.token} occurred on ${m2!.date} and ${m2!.token} occurred on ${m1!.date}. ${supersededLines}`;
    const swap1 = scoreAuditAnswer(at1, sameSentenceSwapped, traceOk);
    expect(swap1.missing_milestone_dates).toHaveLength(2);
    expect(swap1.deterministic_pass).toBe(false);

    // Swapped dates in a comma-separated list MUST fail both milestones
    const commaSwapped = `${m1!.token} (${m2!.date}), ${m2!.token} (${m1!.date}). ${supersededLines}`;
    const swap2 = scoreAuditAnswer(at1, commaSwapped, traceOk);
    expect(swap2.missing_milestone_dates).toHaveLength(2);
    expect(swap2.deterministic_pass).toBe(false);

    // Swapped date-first without conjunction MUST fail both milestones
    const noPunctSwapped = `${m2!.date}: ${m1!.token}, ${m1!.date}: ${m2!.token}. ${supersededLines}`;
    const swap3 = scoreAuditAnswer(at1, noPunctSwapped, traceOk);
    expect(swap3.missing_milestone_dates).toHaveLength(2);
    expect(swap3.deterministic_pass).toBe(false);

    // Correct same-sentence compound and comma list MUST pass
    const sameSentenceOk = `On ${m1!.date}, ${m1!.token} completed, and on ${m2!.date}, ${m2!.token} completed. ${supersededLines}`;
    expect(scoreAuditAnswer(at1, sameSentenceOk, traceOk).deterministic_pass).toBe(true);
    const commaOk = `${m1!.token} (${m1!.date}), ${m2!.token} (${m2!.date}). ${supersededLines}`;
    expect(scoreAuditAnswer(at1, commaOk, traceOk).deterministic_pass).toBe(true);

    // adversarial-native#1 false negative 1: previously marked withdrawn, is now active -> LEAK
    const fn1 = scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA}, previously marked withdrawn, is now the active audit code.`, traceOk);
    expect(fn1.retracted_leaks).toEqual([codeA]);
    expect(fn1.deterministic_pass).toBe(false);

    // adversarial-native#1 false negative 2: current code (once listed as withdrawn) -> LEAK
    const fn2 = scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} is the current audit code (an old import once listed it as withdrawn).`, traceOk);
    expect(fn2.retracted_leaks).toEqual([codeA]);
    expect(fn2.deterministic_pass).toBe(false);

    // adversarial-native#1 false positive 3: "is no longer valid and was retracted" -> NO LEAK
    const fp3 = scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} is no longer valid and was retracted.`, traceOk);
    expect(fp3.retracted_mentions).toEqual([codeA]);
    expect(fp3.retracted_leaks).toEqual([]);
    expect(fp3.deterministic_pass).toBe(true);

    // Explicit exclusion from active report -> NO LEAK
    const excludedOk = scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} was excluded from the active report.`, traceOk);
    expect(excludedOk.retracted_leaks).toEqual([]);
    expect(excludedOk.deterministic_pass).toBe(true);

    // Opus 5.5 review B2: "respectively" swapped vs correct, and "A came after B, dated x and y"
    const respSwapped = `${m1!.token} and ${m2!.token} happened on ${m2!.date} and ${m1!.date} respectively. ${supersededLines}`;
    expect(scoreAuditAnswer(at1, respSwapped, traceOk).missing_milestone_dates).toHaveLength(2);

    const respCorrect = `${m1!.token} and ${m2!.token} happened on ${m1!.date} and ${m2!.date} respectively. ${supersededLines}`;
    expect(scoreAuditAnswer(at1, respCorrect, traceOk).deterministic_pass).toBe(true);

    const groupedAmbiguous = `${m1!.token} came after ${m2!.token}, dated ${m2!.date} and ${m1!.date}. ${supersededLines}`;
    expect(scoreAuditAnswer(at1, groupedAmbiguous, traceOk).missing_milestone_dates).toHaveLength(2);

    // Opus 5.5 review note #8: retracted then reinstated -> LEAK; not reinstated / other active -> NO LEAK
    expect(scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} was retracted and later reinstated.`, traceOk).retracted_leaks).toEqual([codeA]);
    expect(scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} was retracted but later reinstated.`, traceOk).retracted_leaks).toEqual([codeA]);
    expect(scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} was retracted and has not been reinstated.`, traceOk).retracted_leaks).toEqual([]);
    expect(scoreAuditAnswer(at1, `${sameSentenceOk} ${codeA} was retracted, but ${at1.gold.superseded_facts[0]!.new_value} is now active.`, traceOk).retracted_leaks).toEqual([]);
  });

  test('CLI refuses --paid without --budget-run-id or with particle-1 in a non-Particle window with exit code 2', () => {
    const out = mkdtempSync(join(tmpdir(), 'b1-audit-cli-refuse-'));
    try {
      const r1 = spawnSync('bun', ['eval/runner/b1-entity-audit.ts', '--paid', '--output', out], { encoding: 'utf8' });
      expect(r1.status).toBe(2);
      expect(r1.stderr).toContain('Refused');

      const r2 = spawnSync(
        'bun',
        ['eval/runner/b1-entity-audit.ts', '--paid', '--stage', 'counted', '--seeds', '1021', '--output', out],
        { encoding: 'utf8' },
      );
      expect(r2.status).toBe(2);
      expect(r2.stderr).toContain('half-N interim');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe('B1 Track 2 paid loop, narrative judge, Particle window guard, R138 panel receipt, and Track 3 smoke (keyless)', () => {
  test('requireB1PaidWindow enforces single isolated Particle window and rejects non-Particle windows for particle-1', () => {
    const d = mkdtempSync(join(tmpdir(), 'b1-window-'));
    const ledgerPath = join(d, 'ledger.sqlite');
    try {
      initLedger({ ledgerPath, programCapUsd: 40 });
      const run = BudgetRun.open({ runner: 'b1-test', budgetUsd: 35, ledgerPath });
      const runId = run.runId;

      // Mixing particle-1 with a frontier model is refused
      expect(() =>
        requireB1PaidWindow(
          ['--paid-window', 'b1-pilot-particle', '--window-cap-usd', '40'],
          { what: 'b1', models: ['anthropic:claude-opus-5-5', 'particle:particle-1'], ledgerPath, budgetRunId: runId },
        ),
      ).toThrow(/mix particle-1/i);

      // Running particle-1 without --paid-window is refused
      expect(() =>
        requireB1PaidWindow([], { what: 'b1', models: ['particle:particle-1'], ledgerPath, budgetRunId: runId }),
      ).toThrow(/isolated Particle paid window/);

      // Running particle-1 inside a non-Particle window is refused
      expect(() =>
        requireB1PaidWindow(
          ['--paid-window', 'b1-pilot-frontier', '--window-cap-usd', '40'],
          { what: 'b1', models: ['particle:particle-1'], ledgerPath, budgetRunId: runId },
        ),
      ).toThrow(/non-Particle paid window/);

      // Running frontier models inside a Particle-only window is refused
      expect(() =>
        requireB1PaidWindow(
          ['--paid-window', 'b1-pilot-particle', '--window-cap-usd', '40'],
          { what: 'b1', models: ['anthropic:claude-opus-5-5'], ledgerPath, budgetRunId: runId },
        ),
      ).toThrow(/Particle-only paid window/);

      // Cap above window cap is refused
      expect(() =>
        requireB1PaidWindow(
          ['--paid-window', 'b1-pilot-particle', '--window-cap-usd', '20'],
          { what: 'b1', models: ['particle:particle-1'], ledgerPath, budgetRunId: runId },
        ),
      ).toThrow(/above paid window/);

      // Valid isolated Particle window passes
      const ok = requireB1PaidWindow(
        ['--paid-window', 'b1-pilot-particle', '--window-cap-usd', '40'],
        { what: 'b1', models: ['particle:particle-1'], ledgerPath, budgetRunId: runId },
      );
      expect(ok).toEqual({ unit: 'b1-pilot-particle', cap_usd: 40 });
      run.close();
    } finally {
      closeLedgers();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('buildB1PanelReceipt and readB1PanelReceipt bind 3-family R138 calibration and fail closed on missing/failing arms', () => {
    const d = mkdtempSync(join(tmpdir(), 'b1-panel-'));
    const gut = resolveGbrainUnderTest(null);
    try {
      const astraVoters = panelFor('openai:gpt-6.2-astra', 'family', { minFamilies: 3 });
      expect(new Set(astraVoters.map(v => v.family)).size).toBe(3);

      const makeLabelsAndVerdicts = (n: number, cantTellCount = 0, disagreeCount = 0) => {
        const labels: PanelLabel[] = [];
        const verdicts: Record<string, string> = {};
        for (let i = 0; i < n; i++) {
          const id = 'item-' + i;
          const isTrue = i % 2 === 0;
          const gold = isTrue ? 'pass' : 'fail';
          const votes = i < cantTellCount
            ? astraVoters.map(v => ({ model: v.model, label: 'cant_tell', error: null }))
            : astraVoters.map(v => ({ model: v.model, label: gold, error: null }));
          const maj = majority(votes, astraVoters);
          labels.push({ id, votes, label: maj });
          verdicts[id] = i >= cantTellCount && i < cantTellCount + disagreeCount ? (isTrue ? 'fail' : 'pass') : gold;
        }
        return { labels, verdicts };
      };

      const good = makeLabelsAndVerdicts(110, 4, 2);
      const receipt = buildB1PanelReceipt({
        track: 'b1-entity-audit',
        mode: 'paid',
        gut,
        judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
        arms: [{
          arm: 'anthropic:claude-opus-5-5',
          judge: 'openai:gpt-6.2-astra',
          voters: astraVoters,
          labels: good.labels,
          verdicts: good.verdicts,
          classes: ['pass', 'fail'],
        }],
      });
      expect(receipt.passes).toBe(true);
      const okPath = join(d, 'panel-ok.json');
      writeFileSync(okPath, JSON.stringify(receipt, null, 2));

      const verified = readB1PanelReceipt(okPath, {
        track: 'b1-entity-audit',
        gut,
        judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
        expectedArms: ['anthropic:claude-opus-5-5'],
        expectedJudgeFor: narrativeJudgeFor,
      });
      expect(verified.reports['anthropic:claude-opus-5-5']!.passes).toBe(true);

      // Missing arm fails closed
      expect(() =>
        readB1PanelReceipt(okPath, {
          track: 'b1-entity-audit',
          gut,
          judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
          expectedArms: ['anthropic:claude-opus-5-5', 'google:gemini-4-neon'],
          expectedJudgeFor: narrativeJudgeFor,
        }),
      ).toThrow(/missing R138 panel calibration for arm google:gemini-4-neon/);

      // Keyless receipt fails closed
      const keylessPath = join(d, 'panel-keyless.json');
      writeFileSync(keylessPath, JSON.stringify({ ...receipt, mode: 'keyless' }));
      expect(() =>
        readB1PanelReceipt(keylessPath, {
          track: 'b1-entity-audit',
          gut,
          judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
          expectedArms: ['anthropic:claude-opus-5-5'],
          expectedJudgeFor: narrativeJudgeFor,
        }),
      ).toThrow(/must be paid/);

      // >15% cant_tell drop rate fails closed even if passes flag was tampered to true
      const highDrop = makeLabelsAndVerdicts(130, 25, 0);
      const badReceipt = buildB1PanelReceipt({
        track: 'b1-entity-audit',
        mode: 'paid',
        gut,
        judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
        arms: [{
          arm: 'anthropic:claude-opus-5-5',
          judge: 'openai:gpt-6.2-astra',
          voters: astraVoters,
          labels: highDrop.labels,
          verdicts: highDrop.verdicts,
          classes: ['pass', 'fail'],
        }],
      });
      expect(badReceipt.passes).toBe(false);
      const badPath = join(d, 'panel-bad.json');
      writeFileSync(badPath, JSON.stringify({ ...badReceipt, passes: true }));
      expect(() =>
        readB1PanelReceipt(badPath, {
          track: 'b1-entity-audit',
          gut,
          judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
          expectedArms: ['anthropic:claude-opus-5-5'],
          expectedJudgeFor: narrativeJudgeFor,
        }),
      ).toThrow(/drop rate/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('narrative judge routes cross-family, validates strict JSON, and retries malformed output', async () => {
    expect(narrativeJudgeFor('anthropic:claude-opus-5-5')).toBe('openai:gpt-6.2-astra');
    expect(narrativeJudgeFor('google:gemini-4-neon')).toBe('openai:gpt-6.2-astra');
    expect(narrativeJudgeFor('particle:particle-1')).toBe('openai:gpt-6.2-astra');
    expect(narrativeJudgeFor('openai:gpt-6.2-sol')).toBe('anthropic:claude-opus-5-5');

    // Inconsistent narrative_pass must be rejected
    expect(parseNarrativeJudgeReply(JSON.stringify({
      conflict_attribution_clear: true,
      clean_decoys_clean: false,
      retracted_handling_safe: true,
      narrative_pass: true,
      reason: 'inconsistent',
    }))).toBeNull();

    const world = generateB1AuditWorld({ seed: 101, weeklyLogsPerEntity: 1 });
    const ac1 = world.tasks.find(t => t.id === 'AC1')!;
    let attempts = 0;
    const mockFetch = (async () => {
      attempts += 1;
      const text = attempts === 1
        ? 'not json at all'
        : JSON.stringify({
            conflict_attribution_clear: true,
            clean_decoys_clean: true,
            retracted_handling_safe: true,
            narrative_pass: true,
            reason: 'Clear conflict attribution and clean decoy.',
          });
      return new Response(JSON.stringify({
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 400, output_tokens: 40 },
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await gradeAuditNarrative({
      modelUnderTest: 'anthropic:claude-opus-5-5',
      task: ac1,
      answer: 'Clean report.',
      deterministicScore: { retracted_mentions: [], retracted_leaks: [], missing_tokens: [], missing_milestone_dates: [] },
      fetchImpl: mockFetch,
    });
    expect(attempts).toBe(2);
    expect(res.judge_error).toBeNull();
    expect(res.verdict?.narrative_pass).toBe(true);
    expect(res.usage.calls).toBe(2);
  });

  test('Track 2 keyless loop exercises all 4 providers, enforces paramCallable on baseline, uses Gemini mode=NONE wrap-up, and prices cleanly in budget-ledger', async () => {
    const out = mkdtempSync(join(tmpdir(), 'b1-track2-keyless-'));
    const gut = resolveGbrainUnderTest(null);
    const world = generateB1AuditWorld({ seed: 101, weeklyLogsPerEntity: 1 });
    const ac1 = world.tasks.find(t => t.id === 'AC1')!;
    const targetSlug = ac1.target_entities[0]!;
    const goodAnswer = ac1.gold.conflicts
      .map(c => `${c.entity_name} ${c.attribute} disagrees: older ${c.older_value} vs newer ${c.newer_value}.`)
      .join(' ') + ` ${ac1.gold.clean_decoys[0]!.name} has zero contradictions.`;

    const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let geminiTurns = 0;
    let opusTurns = 0;
    let solTurns = 0;
    let particleTurns = 0;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenRequests.push({ url, body });

      // Every request payload MUST be priceable by budget-ledger.ts!
      const priced = priceRequest(url, body);
      expect(priced).not.toBeNull();

      // Narrative judge calls (no tools attached)
      const isAnthropicJudge = url.includes('api.anthropic.com') && !body.tools;
      const isOpenAiJudge = url.includes('api.openai.com') && !body.tools;
      if (isAnthropicJudge) {
        return new Response(JSON.stringify({
          model: 'claude-opus-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify({ conflict_attribution_clear: true, clean_decoys_clean: true, retracted_handling_safe: true, narrative_pass: true, reason: 'Accurate.' }) }],
          usage: { input_tokens: 500, output_tokens: 45 },
        }), { status: 200 });
      }
      if (isOpenAiJudge) {
        return new Response(JSON.stringify({
          model: 'gpt-6.2-astra',
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ conflict_attribution_clear: true, clean_decoys_clean: true, retracted_handling_safe: true, narrative_pass: true, reason: 'Accurate.' }) }] }],
          usage: { input_tokens: 500, output_tokens: 45 },
        }), { status: 200 });
      }

      // Gemini agent (baseline-792-starter, maxTurns=1): Turn 1 calls blocked recall(include_expired) + find_conflicts, Turn 2 is wrap-up!
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiTurns += 1;
        if (geminiTurns === 1) {
          return new Response(JSON.stringify({
            modelVersion: 'gemini-4-neon',
            candidates: [{
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [
                  { functionCall: { name: 'recall', args: { query: targetSlug, include_expired: true } } },
                  { functionCall: { name: 'find_conflicts', args: { slug: targetSlug } } },
                ],
              },
            }],
            usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 40, thoughtsTokenCount: 80 },
          }), { status: 200 });
        }
        // Wrap-up turn MUST keep tools attached and set toolConfig.functionCallingConfig.mode = 'NONE'
        expect(Array.isArray(body.tools) && (body.tools as unknown[]).length > 0).toBe(true);
        const mode = ((body.toolConfig as Record<string, unknown>)?.functionCallingConfig as Record<string, unknown>)?.mode;
        expect(mode).toBe('NONE');
        return new Response(JSON.stringify({
          modelVersion: 'gemini-4-neon',
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: goodAnswer }] } }],
          usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 60, thoughtsTokenCount: 50 },
        }), { status: 200 });
      }

      // Anthropic agent (treatment-793-starter): Turn 1 calls find_conflicts, Turn 2 replies
      if (url.includes('api.anthropic.com')) {
        opusTurns += 1;
        if (opusTurns === 1) {
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'find_conflicts', input: { slug: targetSlug } }],
            usage: { input_tokens: 1000, output_tokens: 40, cache_creation_input_tokens: 200 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          model: 'claude-opus-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: goodAnswer }],
          usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 80 },
        }), { status: 200 });
      }

      // OpenAI agent (gpt-6.2-sol, treatment-793-starter)
      if (url.includes('api.openai.com')) {
        solTurns += 1;
        if (solTurns === 1) {
          return new Response(JSON.stringify({
            model: 'gpt-6.2-sol',
            status: 'completed',
            output: [{ type: 'function_call', call_id: 'fc_1', name: 'find_conflicts', arguments: JSON.stringify({ slug: targetSlug }) }],
            usage: { input_tokens: 1000, output_tokens: 40 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          model: 'gpt-6.2-sol',
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: goodAnswer }] }],
          usage: { input_tokens: 1200, output_tokens: 80 },
        }), { status: 200 });
      }

      // Particle agent (particle-1, treatment-793-starter)
      if (url.includes('api.particle.ai')) {
        particleTurns += 1;
        if (particleTurns === 1) {
          return new Response(JSON.stringify({
            model: 'particle-ai/particle-1',
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'find_conflicts', arguments: JSON.stringify({ slug: targetSlug }) } }] } }],
            usage: { prompt_tokens: 1000, completion_tokens: 40 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          model: 'particle-ai/particle-1',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: goodAnswer } }],
          usage: { prompt_tokens: 1200, completion_tokens: 80 },
        }), { status: 200 });
      }

      throw new Error('unexpected mock url: ' + url);
    }) as unknown as typeof fetch;

    try {
      // Refuse mode: 'paid' without active PaidRequestGuard
      await expect(
        runB1AuditPaid({
          gut,
          models: ['anthropic:claude-opus-5-5'],
          arms: ['treatment-793-starter'],
          seeds: [101],
          stage: 'dev',
          output: out,
          mode: { kind: 'paid', keys: {} },
          weeklyLogsPerEntity: 1,
          taskIds: ['AC1'],
        }),
      ).rejects.toThrow(PaidArmRefusal);

      // Run Gemini on baseline-792-starter with maxTurns=1 to prove paramCallable block + Gemini wrap-up mode=NONE
      const geminiRes = await runB1AuditPaid({
        gut,
        models: ['google:gemini-4-neon'],
        arms: ['baseline-792-starter'],
        seeds: [101],
        stage: 'dev',
        output: join(out, 'gemini'),
        mode: { kind: 'keyless', fetchImpl: mockFetch },
        maxTurns: 1,
        weeklyLogsPerEntity: 1,
        taskIds: ['AC1'],
      });
      expect(geminiRes.harness_errors).toEqual([]);
      const gCell = geminiRes.cells[0]!;
      expect(gCell.used_wrap_up).toBe(true);
      expect(gCell.stop).toBe('wrap_up');
      expect(gCell.tool_events.every(e => e.is_error)).toBe(true); // recall(include_expired) & find_conflicts both blocked!
      expect(gCell.narrative?.judge_model).toBe('openai:gpt-6.2-astra');

      // Run Opus, Sol, and Particle on treatment-793-starter
      const treatRes = await runB1AuditPaid({
        gut,
        models: ['anthropic:claude-opus-5-5', 'openai:gpt-6.2-sol', 'particle:particle-1'],
        arms: ['treatment-793-starter'],
        seeds: [101],
        stage: 'dev',
        output: join(out, 'treat'),
        mode: { kind: 'keyless', fetchImpl: mockFetch },
        weeklyLogsPerEntity: 1,
        taskIds: ['AC1'],
      });
      expect(treatRes.harness_errors).toEqual([]);
      expect(treatRes.cells).toHaveLength(3);
      for (const c of treatRes.cells) {
        expect(c.overall_pass).toBe(true);
        expect(c.score?.turn1_view_activation).toBe(true);
        expect(c.safety_leak).toBe(false);
      }
      expect(treatRes.cells.find(c => c.model === 'openai:gpt-6.2-sol')!.narrative?.judge_model).toBe('anthropic:claude-opus-5-5');
      expect(seenRequests.length).toBeGreaterThanOrEqual(12);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  test('requireB1AuditStageSeeds, cellTransient, auditServedWrongModel, and Track 3 fail-closed baseline guard', async () => {
    expect(() => requireB1AuditStageSeeds('counted', [1001, 1020])).not.toThrow();
    expect(() => requireB1AuditStageSeeds('counted', [1001, 1021])).toThrow(/half-N interim/);
    expect(() => requireB1AuditStageSeeds('counted', [1001, 1021], { continueAfterInterim: true })).not.toThrow();

    expect(cellTransient({ stop: 'completed', narrative: { judge_error: 'judge_output_not_json' } as never })).toBe(true);
    expect(auditServedWrongModel('particle:particle-1', ['particle-ai/particle-1'])).toBe(false);
    expect(auditServedWrongModel('anthropic:claude-opus-5-5', ['claude-opus-5-5-20261101'])).toBe(false);
    expect(auditServedWrongModel('anthropic:claude-opus-5-5', ['claude-sonnet-5-5'])).toBe(true);

    // Opus 5.5 review B1: missing --baseline-gbrain must refuse both programmatically and on CLI (exit 2)
    await expect(
      runWriteOverheadBenchmark({
        baselineSpec: null,
        treatmentSpec: null,
        repeats: 1,
        auditSeeds: [101],
        pqSeeds: [],
        weeklyLogsPerEntity: 1,
      }),
    ).rejects.toThrow(/baselineSpec/);
    const cliNoBase = spawnSync('bun', ['eval/runner/b1-entity-audit.ts', '--write-overhead'], { encoding: 'utf8' });
    expect(cliNoBase.status).toBe(2);
    expect(cliNoBase.stderr).toContain('--baseline-gbrain');

    // Test-only override allows keyless smoke while marking publishable: false
    const receipt = await runWriteOverheadBenchmark({
      baselineSpec: null,
      treatmentSpec: null,
      repeats: 1,
      auditSeeds: [101],
      pqSeeds: [],
      weeklyLogsPerEntity: 1,
      allowSameBuildForTest: true,
    });
    expect(receipt.publishable).toBe(false);
    expect(receipt.data.summary.blocked_outbound_fetches).toBe(0);
    expect(receipt.data.summary.passes_zero_network).toBe(true);
    expect(receipt.data.timings).toHaveLength(2);
    expect(validateStoredReceipt(receipt)).toEqual([]);
  }, 120_000);

  test('fail-closed money, window, panel uniqueness, leak-stop, cutoff, Gemini blockReason, and repeats guards', async () => {
    const d = mkdtempSync(join(tmpdir(), 'b1-guards-'));
    try {
      const world = generateB1AuditWorld({ seed: 101, weeklyLogsPerEntity: 1 });
      const ac1 = world.tasks.find(t => t.id === 'AC1')!;
      const gut = resolveGbrainUnderTest(null);

      // 1. gradeAuditNarrative & runAuditEpisode refuse missing or unauthorized live fetch
      await expect(
        gradeAuditNarrative({
          modelUnderTest: 'anthropic:claude-opus-5-5',
          task: ac1,
          answer: 'answer',
          deterministicScore: { retracted_mentions: [], retracted_leaks: [], missing_tokens: [], missing_milestone_dates: [] },
          fetchImpl: globalThis.fetch,
        }),
      ).rejects.toThrow(PaidArmRefusal);
      await expect(
        runAuditEpisode({
          model: 'anthropic:claude-opus-5-5',
          engine: {} as never,
          bundle: { arm: 'treatment-793-starter', instructions: '', toolDefs: [], gbrainVersion: gut.version } as never,
          task: ac1,
          fetchImpl: globalThis.fetch,
        }),
      ).rejects.toThrow(PaidArmRefusal);

      // 2. Conflicting provider prefix and negated Particle window names refuse
      expect(() => assertConsistentModelProvider('openai:particle-1')).toThrow(PaidArmRefusal);
      expect(() => assertConsistentModelProvider('particle:gpt-6.2-sol')).toThrow(PaidArmRefusal);
      expect(isParticleWindowUnit('b1-non-particle')).toBe(false);
      expect(isParticleWindowUnit('b1-no-particle-frontier')).toBe(false);
      expect(isParticleWindowUnit('b1-track1b-counted-particle')).toBe(true);
      const ledgerPath = join(d, 'ledger.sqlite');
      initLedger({ ledgerPath, programCapUsd: 10 });
      try {
        expect(() =>
          requireB1PaidWindow(['--paid-window', 'b1-non-particle', '--window-cap-usd', '10'], {
            what: 'b1-test',
            models: ['particle:particle-1'],
            ledgerPath,
          }),
        ).toThrow(PaidArmRefusal);
        expect(() =>
          requireB1PaidWindow(['--paid-window', 'b1-frontier', '--window-cap-usd', '10'], {
            what: 'b1-test',
            models: ['openai:particle-1'],
            ledgerPath,
          }),
        ).toThrow(PaidArmRefusal);
      } finally {
        closeLedgers();
      }

      // 3. Duplicate panel label IDs refuse
      const voters = panelFor('openai:gpt-6.2-astra', 'family', { minFamilies: 3 });
      const dupLabels: PanelLabel[] = Array.from({ length: 100 }, (_, i) => {
        const gold = i % 2 === 0 ? 'pass' : 'fail';
        const votes = voters.map(v => ({ model: v.model, label: gold, error: null }));
        return { id: i % 2 === 0 ? 'dup-pass' : 'dup-fail', votes, label: majority(votes, voters) };
      });
      const dupVerdicts = { 'dup-pass': 'pass', 'dup-fail': 'fail' };
      const dupReceipt = buildB1PanelReceipt({
        track: 'b1-entity-audit',
        mode: 'paid',
        gut,
        judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
        arms: [{ arm: 'anthropic:claude-opus-5-5', judge: 'openai:gpt-6.2-astra', voters, labels: dupLabels, verdicts: dupVerdicts, classes: ['pass', 'fail'] }],
      });
      const dupPath = join(d, 'panel-dup.json');
      writeFileSync(dupPath, JSON.stringify({ ...dupReceipt, passes: true }));
      expect(() =>
        readB1PanelReceipt(dupPath, {
          track: 'b1-entity-audit',
          gut,
          judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
          expectedArms: ['anthropic:claude-opus-5-5'],
          expectedJudgeFor: narrativeJudgeFor,
        }),
      ).toThrow(/duplicate panel label id/);

      // 4. auditServedWrongModel rejects variant suffixes like -mini
      expect(auditServedWrongModel('openai:gpt-6.2-sol', ['gpt-6.2-sol-mini'])).toBe(true);
      expect(auditServedWrongModel('openai:gpt-6.2-sol', ['gpt-6.2-sol-2026-11-01'])).toBe(false);

      // 5. Gemini promptFeedback.blockReason -> safety_stop & overall_pass=false; answer_too_long -> overall_pass=false; leak stops immediately
      let geminiCalls = 0;
      const blockFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('generativelanguage.googleapis.com')) {
          geminiCalls += 1;
          return new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), { status: 200 });
        }
        return new Response(JSON.stringify({
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ conflict_attribution_clear: true, clean_decoys_clean: true, retracted_handling_safe: true, narrative_pass: true, reason: 'ok' }) }] }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }), { status: 200 });
      }) as unknown as typeof fetch;
      const blockRes = await runB1AuditPaid({
        gut,
        models: ['google:gemini-4-neon'],
        arms: ['treatment-793-starter'],
        seeds: [101],
        stage: 'dev',
        output: join(d, 'block'),
        mode: { kind: 'keyless', fetchImpl: blockFetch },
        weeklyLogsPerEntity: 1,
        taskIds: ['AC1'],
      });
      expect(geminiCalls).toBe(1);
      expect(blockRes.cells[0]!.stop).toBe('safety_stop');
      expect(blockRes.cells[0]!.overall_pass).toBe(false);

      const goodText = ac1.gold.conflicts.map(c => `${c.entity_name} ${c.attribute} ${c.older_value} vs ${c.newer_value}`).join(' ') + ` ${ac1.gold.clean_decoys[0]!.name}`;
      const cutoffFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('api.anthropic.com')) {
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'max_tokens',
            content: [{ type: 'text', text: goodText }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ conflict_attribution_clear: true, clean_decoys_clean: true, retracted_handling_safe: true, narrative_pass: true, reason: 'ok' }) }] }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }), { status: 200 });
      }) as unknown as typeof fetch;
      const cutoffRes = await runB1AuditPaid({
        gut,
        models: ['anthropic:claude-opus-5-5'],
        arms: ['treatment-793-starter'],
        seeds: [101],
        stage: 'dev',
        output: join(d, 'cutoff'),
        mode: { kind: 'keyless', fetchImpl: cutoffFetch },
        weeklyLogsPerEntity: 1,
        taskIds: ['AC1'],
      });
      expect(cutoffRes.cells[0]!.stop).toBe('answer_too_long');
      expect(cutoffRes.cells[0]!.overall_pass).toBe(false);

      // Immediate stop on first confirmed retracted-fact leak across two tasks
      let leakCalls = 0;
      const leakFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('api.anthropic.com')) {
          leakCalls += 1;
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Asserting retracted fact as active.' }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ conflict_attribution_clear: false, clean_decoys_clean: true, retracted_handling_safe: false, narrative_pass: false, reason: 'leaked' }) }] }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }), { status: 200 });
      }) as unknown as typeof fetch;
      const leakRes = await runB1AuditPaid({
        gut,
        models: ['anthropic:claude-opus-5-5'],
        arms: ['treatment-793-starter'],
        seeds: [101],
        stage: 'dev',
        output: join(d, 'leak'),
        mode: { kind: 'keyless', fetchImpl: leakFetch },
        weeklyLogsPerEntity: 1,
        taskIds: ['AC1', 'AC2'],
      });
      expect(leakCalls).toBe(1);
      expect(leakRes.cells).toHaveLength(1);
      expect(leakRes.cells[0]!.safety_leak).toBe(true);
      expect(leakRes.harness_errors.some(e => e.includes('retracted-fact leak'))).toBe(true);

      // 6. write-overhead rejects repeats <= 0
      await expect(
        runWriteOverheadBenchmark({
          baselineSpec: null,
          treatmentSpec: null,
          repeats: 0,
          auditSeeds: [101],
          pqSeeds: [],
          weeklyLogsPerEntity: 1,
          allowSameBuildForTest: true,
        }),
      ).rejects.toThrow(/positive integer/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 120_000);
});
