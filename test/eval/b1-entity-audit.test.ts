import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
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
  verifyB1AuditWorld,
  verifyB1SeedCommitments,
} from '../../eval/runner/b1-entity-audit.ts';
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

  test('generates 6 entities, 45 weekly logs per entity, 4 neutral audit tasks, and checks all world retracted tokens on every task', () => {
    const world = generateB1AuditWorld({ seed: 201 });
    const worldRetracted = world.entities.flatMap(e => e.retracted_facts.map(f => f.token));
    expect(world.entities).toHaveLength(6);
    expect(worldRetracted).toHaveLength(2);
    expect(world.weekly_logs_per_entity).toBe(DEFAULT_WEEKLY_LOGS_PER_ENTITY);
    expect(world.pages.filter(p => p.slug.startsWith('logs/'))).toHaveLength(6 * DEFAULT_WEEKLY_LOGS_PER_ENTITY);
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
      expect(outboundCalls).toEqual([]);
    } finally {
      gw.configureGateway({});
      globalThis.fetch = origFetch;
    }
  }, 120_000);

  test('CLI refuses --paid on the keyless preregistration harness with exit code 2', () => {
    const r = spawnSync('bun', ['eval/runner/b1-entity-audit.ts', '--paid'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Refused');
  });
});
