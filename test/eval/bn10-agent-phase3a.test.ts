import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashDirectoryTree, runAgentPilot, summarizeUsageByModel } from '../../eval/runner/bn10/agent-pilot.ts';
import { ASTRA, checkJudgeHealthAndRequiredArms, DEFAULT_REQUIRED_ARMS_BY_JUDGE, drawStratified, extractEventOrderingPairsFromCache, JUDGES, RUBRIC_LABELS, votersFor } from '../../eval/runner/bn10/agent-judge-check.ts';
import { BEAM_EQUIVALENCE_SYSTEM, BEAM_EQUIVALENCE_USER, instrumentFor } from '../../eval/runner/memory-qa/instruments.ts';
import { chatCacheKey, judgeTemperature, UNCACHED_JUDGE_FINISHES } from '../../eval/runner/memory-qa/qa-v2.ts';
import { PER_READER_JUDGE_SETTINGS } from '../../eval/runner/q1/cells/definitions.ts';
import { ALL_AGENT_REJUDGE_SETS, assertLoopbackKeylessUrl, buildAgentRejudgeTasks, guardNoSealedIds, summarizeAgentRejudge } from '../../eval/runner/bn10/agent-rejudge.ts';
import { OPUS, PARTICLE } from '../../eval/runner/q1/cells/bn10.ts';

describe('bn10-agent Phase 3a runners (keyless)', () => {
  test('agent-pilot frontier exports verified snapshot and particle reuses it read-only with zero mutation and zero F6 ingest calls', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bn10-agent-pilot-test-'));
    try {
      const snapDir = join(root, 'snapshot');
      const frontierOut = join(root, 'frontier');
      const particleOut = join(root, 'particle');

      const fReport = await runAgentPilot({
        mode: 'frontier',
        out: frontierOut,
        keyless: true,
        capUsd: 25,
        exportBrainSnapshot: snapDir,
      });
      expect(fReport.passes).toBe(true);
      expect(fReport.verdict).toBe('PASS');
      expect(fReport.particle_calls).toBe(0);
      expect(fReport.arms['whole-agent']?.passes).toBe(true);
      expect(fReport.arms['whole-agent']?.gates.descriptive_view_off).toBe(true);
      expect(fReport.arms['baseline-file-agent']?.passes).toBe(true);

      const snapBefore = hashDirectoryTree(snapDir);
      expect(Object.keys(snapBefore.files).length).toBeGreaterThan(0);

      const pReport = await runAgentPilot({
        mode: 'particle',
        out: particleOut,
        keyless: true,
        capUsd: 5,
        brainSnapshotDir: snapDir,
      });
      expect(pReport.passes).toBe(true);
      expect(pReport.verdict).toBe('PASS');
      expect(pReport.f6_ingest_calls).toBe(0);
      expect((pReport.snapshot as { source_unmodified?: boolean })?.source_unmodified).toBe(true);
      expect(pReport.arms['whole-agent-particle']?.passes).toBe(true);
      expect(pReport.arms['whole-agent-particle']?.gates.snapshot_reuse_verified).toBe(true);

      const snapAfter = hashDirectoryTree(snapDir);
      expect(snapAfter.tree_sha256).toBe(snapBefore.tree_sha256);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test('agent-judge-check seats 3 distinct provider families via R138 backup xai:grok-4.7 for both primary judges', () => {
    for (const j of JUDGES) {
      const v = votersFor(j);
      const families = new Set(v.all.map(m => m.family));
      expect(families.size).toBe(3);
      expect(v.external.map(m => m.model)).toEqual(['xai:grok-4.7']);
      expect(v.all.some(m => m.model === j)).toBe(false);
    }
    const sample = Array.from({ length: 60 }, (_, i) => ({
      judge: ASTRA,
      arm: i % 2 === 0 ? 'whole-agent' : 'baseline-file-agent',
      verdict: RUBRIC_LABELS[i % 3]!,
    }));
    const drawn = drawStratified(sample, ASTRA, RUBRIC_LABELS, 30, 42, 5);
    expect(drawn.length).toBe(30);
    for (const lbl of RUBRIC_LABELS) {
      expect(drawn.filter(x => x.verdict === lbl).length).toBeGreaterThanOrEqual(5);
    }
  });

  test('extractEventOrderingPairsFromCache replays blank lines for alignment but skips empty candidate snippets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bn10-eo-cache-test-'));
    try {
      const qaDir = join(root, 'qa-cache', 'paid');
      mkdirSync(qaDir, { recursive: true });
      const refEvents = ['Signed lease on Jan 5', 'Moved boxes on Jan 12'];
      const responseLines = ['Signed lease on Jan 5', '', '   ', 'Moved boxes on Jan 12'];
      const inst = instrumentFor('beam-1m');
      const temperature = judgeTemperature(ASTRA, inst);
      const pyFormat = (tpl: string, ...args: string[]) => { let i = 0; return tpl.replace(/\{\}/g, () => args[i++] ?? ''); };

      for (const s of responseLines) {
        for (const r of refEvents) {
          const prompt = pyFormat(BEAM_EQUIVALENCE_USER, r, s);
          const key = chatCacheKey(ASTRA, prompt, {
            maxTokens: PER_READER_JUDGE_SETTINGS.max_tokens,
            effort: PER_READER_JUDGE_SETTINGS.effort,
            outputFloor: PER_READER_JUDGE_SETTINGS.max_tokens,
            uncachedFinishes: UNCACHED_JUDGE_FINISHES,
            replicate: 0,
            temperature,
            system: BEAM_EQUIVALENCE_SYSTEM,
          });
          writeFileSync(join(qaDir, `${key}.json`), JSON.stringify({ text: s === r ? 'YES' : 'NO' }));
        }
      }

      const pairs = await extractEventOrderingPairsFromCache(
        'whole-agent',
        { answer_id: 'c'.repeat(64), question_id: '1m-16:event_ordering:0', reader: OPUS, replicate: 0, outcome: 'scored', text: responseLines.join('\n') } as any,
        ASTRA,
        { id: '1m-16:event_ordering:0', category: 'event_ordering', question: 'Order the events', rubric: refEvents } as any,
        [qaDir],
      );
      // Both blank and whitespace-only candidate lines are replayed against cache without drift,
      // but excluded from EoUnit pairs; only the two non-empty matched pairs remain.
      expect(pairs.length).toBe(2);
      expect(pairs.every(p => p.verdict === 'yes')).toBe(true);
      expect(pairs.every(p => !p.item.answer.endsWith('snippet:\n'))).toBe(true);
      expect(pairs[0]!.item.answer).toContain('Signed lease on Jan 5');
      expect(pairs[1]!.item.answer).toContain('Moved boxes on Jan 12');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('agent-rejudge builds cross-family tasks and fails closed if any sealed ID would enter aggregates', () => {
    const root = mkdtempSync(join(tmpdir(), 'bn10-agent-rejudge-test-'));
    try {
      const q1Dir = join(root, 'q1');
      const cellDir = join(q1Dir, 'cells', 's1.baseline-file-agent.baseline.whole-agent');
      mkdirSync(cellDir, { recursive: true });
      writeFileSync(join(q1Dir, 'campaign.json'), JSON.stringify({
        sets: [{
          id: 'S1',
          scheduled: [
            { question_id: '10m-1:information_extraction:0', conversation: '10m-1' },
            { question_id: '10m-1:information_extraction:1', conversation: '10m-1' },
            { question_id: '10m-1:abstention:0', conversation: '10m-1' },
          ],
          exclusions: [{ question_id: '10m-1:abstention:0' }],
        }],
      }));
      writeFileSync(join(cellDir, 'receipt.json'), JSON.stringify({ run_status: 'complete', keyless: false }));
      const id1 = 'a'.repeat(64);
      const id2 = 'b'.repeat(64);
      writeFileSync(join(cellDir, 'answers.ndjson'), [
        JSON.stringify({ answer_id: id1, question_id: '10m-1:information_extraction:0', reader: OPUS, replicate: 0, outcome: 'scored', text: 'Alpha' }),
        JSON.stringify({ answer_id: id2, question_id: '10m-1:information_extraction:1', reader: OPUS, replicate: 0, outcome: 'context_overflow', text: '' }),
      ].join('\n') + '\n');

      const spec = ALL_AGENT_REJUDGE_SETS.find(s => s.id === 'q1-file-agent-opus')!;
      const built = buildAgentRejudgeTasks([spec], { q1: q1Dir });
      expect(built.tasks.length).toBe(1);
      expect(built.tasks[0]!.judge).toBe(ASTRA);
      expect(built.counts['q1-file-agent-opus']!.product_failures).toBe(1);

      const agg = summarizeAgentRejudge([spec], built, [{
        answer_id: built.tasks[0]!.answer_id,
        judge: ASTRA,
        judge_replicate: 0,
        outcome: 'scored',
        parse_ok: true,
        score: 1,
        settings: { effort: 'medium', max_tokens: 8000 },
        view: 'gating',
        detail: { rubric_scores: [1] },
      } as any], { [ASTRA]: { calls: 1, truncated: 0 } }, true);

      expect(agg.complete).toBe(true);
      expect(agg.sets['q1-file-agent-opus']!.mean_judged).toBe(1);
      expect(agg.sets['q1-file-agent-opus']!.mean_with_product_failures).toBe(0.5);
      expect(() => guardNoSealedIds('leak 10m-1:information_extraction:0', built.scheduleIds, built.tasks)).toThrow();
      expect(() => guardNoSealedIds(`leak ${built.tasks[0]!.answer_id}`, built.scheduleIds, built.tasks)).toThrow();
      expect(ALL_AGENT_REJUDGE_SETS.find(s => s.id === 'bn10-whole-particle')!.reader).toBe(PARTICLE);
      expect(ALL_AGENT_REJUDGE_SETS.find(s => s.id === 'bn10-whole-particle')!.judge).toBe(OPUS);

      // Failed judgment (parse_ok: false) or not_judged (reader_error) must mark complete: false and surface denominator_dropped.
      const badAgg = summarizeAgentRejudge([spec], built, [{
        answer_id: built.tasks[0]!.answer_id,
        judge: ASTRA,
        judge_replicate: 0,
        outcome: 'scored',
        parse_ok: false,
        score: null,
        settings: { effort: 'medium', max_tokens: 8000 },
        view: 'gating',
      } as any], { [ASTRA]: { calls: 1, truncated: 0 } }, true);
      expect(badAgg.complete).toBe(false);
      expect(badAgg.sets['q1-file-agent-opus']!.judge_errors).toBe(1);
      expect(badAgg.sets['q1-file-agent-opus']!.denominator_dropped).toBe(1);

      // Missing receipt.json or upstream.keyless=true must fail closed in buildAgentRejudgeTasks.
      writeFileSync(join(cellDir, 'receipt.json'), JSON.stringify({ run_status: 'complete', upstream: { keyless: true } }));
      expect(() => buildAgentRejudgeTasks([spec], { q1: q1Dir })).toThrow(/keyless receipt/i);
      rmSync(join(cellDir, 'receipt.json'));
      expect(() => buildAgentRejudgeTasks([spec], { q1: q1Dir })).toThrow(/missing receipt.json/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Phase 3a review hardenings: loopback keyless URL guard, forwarded ingest-only counting, and judge health/arm gates', async () => {
    // 1. Non-loopback or non-http --keyless-upstream refuses before opening S1.
    expect(assertLoopbackKeylessUrl('http://127.0.0.1:9123')).toBe('http://127.0.0.1:9123');
    expect(assertLoopbackKeylessUrl('http://localhost:9123')).toBe('http://localhost:9123');
    expect(() => assertLoopbackKeylessUrl('https://example.com/v1')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackKeylessUrl('http://10.0.0.5:8080')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackKeylessUrl('https://127.0.0.1:8080')).toThrow(/non-loopback/i);

    // 2. summarizeUsageByModel counts only forwarded ingest: calls, not answer-time or refused Haiku query expansion.
    const root = mkdtempSync(join(tmpdir(), 'bn10-usage-sum-test-'));
    try {
      const uPath = join(root, 'usage.ndjson');
      writeFileSync(uPath, [
        JSON.stringify({ key: 'answer:10m-1:q1', provider: 'anthropic', model: 'claude-haiku-5-5', outcome: 'refused', actual_usd: 0 }),
        JSON.stringify({ key: 'answer:10m-1:q2', provider: 'anthropic', model: 'claude-haiku-5-5', outcome: 'forwarded', actual_usd: 0.001 }),
        JSON.stringify({ key: 'ingest:10m-1', provider: 'anthropic', model: 'claude-haiku-5-5', outcome: 'refused', actual_usd: 0 }),
        JSON.stringify({ key: 'ingest:10m-1', provider: 'anthropic', model: 'claude-haiku-5-5', outcome: 'forwarded', actual_usd: 0.02 }),
      ].join('\n') + '\n');
      const sum = summarizeUsageByModel(uPath);
      expect(sum.f6_ingest_calls).toBe(1);
      expect(sum.total_calls).toBe(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    // 3. Judge pre-draw failure/truncation rate > 1% and missing required arms fail closed.
    const cleanFails = checkJudgeHealthAndRequiredArms(
      { 'whole-agent': { decided: 60 }, 'baseline-file-agent': { decided: 60 }, 'whole-agent-particle': { decided: 30 } },
      { attempted: 200, scored: 199, failed: 1, truncated: 0, failed_or_truncated_rate: 0.005 },
      ['whole-agent', 'baseline-file-agent', 'whole-agent-particle'],
    );
    expect(cleanFails).toEqual([]);

    const badFails = checkJudgeHealthAndRequiredArms(
      { 'whole-agent': { decided: 60 }, 'baseline-file-agent': { decided: 60 } },
      { attempted: 100, scored: 95, failed: 3, truncated: 2, failed_or_truncated_rate: 0.05 },
      ['whole-agent', 'baseline-file-agent', 'whole-agent-particle'],
    );
    expect(badFails.length).toBe(2);
    expect(badFails[0]).toMatch(/exceeds 1%/i);
    expect(badFails[1]).toMatch(/whole-agent-particle/i);

    // 4. Default per-judge required arms enforce whole-agent-particle on Opus without requiring it on Astra.
    expect(DEFAULT_REQUIRED_ARMS_BY_JUDGE[ASTRA]).toEqual(['whole-agent', 'baseline-file-agent']);
    expect(DEFAULT_REQUIRED_ARMS_BY_JUDGE[OPUS]).toEqual(['whole-agent', 'baseline-file-agent', 'whole-agent-particle']);

    // 5. Paid agent-pilot refuses when --budget-ledger is omitted.
    await expect(runAgentPilot({
      mode: 'frontier',
      out: join(tmpdir(), 'bn10-pilot-paid-no-ledger'),
      keyless: false,
      paidWindow: 'test-win',
      windowCapUsd: 25,
      capUsd: 25,
      exportBrainSnapshot: join(tmpdir(), 'bn10-pilot-paid-no-ledger-snap'),
    })).rejects.toThrow(/requires --budget-ledger/i);
  });
});
