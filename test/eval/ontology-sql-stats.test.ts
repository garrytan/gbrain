/**
 * ontology-sql statistics (eval/runner/ontology-sql/stats.ts): the analysis-set drop rule, Holm on known p-values,
 * the verdict wording at its boundaries, the O'Brien-Fleming interim stop rules, conditional power, the seeded
 * cluster bootstrap for the BEAM lane, the health gate, cost per correct answer and the Markdown CLI. Pure and
 * keyless: no provider, no network.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holmAdjusted } from '../../eval/runner/stats/paired.ts';
import {
  analysisSet, analyze, beamClusterContrast, type BeamPair, buildManifest, checkAgainstManifest, conditionalPower, contrasts, type ContrastResult, costPerCorrect,
  healthGate, holmStepDown, interimLook, type Manifest, normalCdf, OBF_FINAL_ALPHA, OsqlStatsError, parseManifest, parseSpend, renderMarkdown, spendPerCorrect, verdictFor,
} from '../../eval/runner/ontology-sql/stats.ts';
import type { SpendRecord } from '../../eval/runner/ontology-sql/spend.ts';
import { WWI_LEAKED_IDS } from '../../eval/runner/ontology-sql/datasets.ts';
import type { ArmId, ScoredRow, UnitOutcome } from '../../eval/runner/ontology-sql/types.ts';

const OPUS = 'claude-opus-5-5', SOL = 'gpt-6.2-sol';

function row(task: string, arm: ArmId, correct: boolean | null, o: Partial<ScoredRow> = {}): ScoredRow {
  const outcome: UnitOutcome = o.outcome ?? (correct === null ? 'transport_error' : 'answered');
  return {
    task_id: task, dataset: 'ci-slice', arm, model: OPUS, evidence_condition: 'with-evidence', sql: 'SELECT 1', outcome, attempt: 1,
    tool_calls: 1, sql_runs: 1, usage: { input_tokens: 10, output_tokens: 5, usd: 0.25 }, correct, score_rule: 'bird', gold_failed: false, ...o,
  };
}

const ALL: ArmId[] = ['C1', 'C2', 'AO', 'GB', 'GBPLUS'];
const allRight = (task: string, o: Partial<ScoredRow> = {}) => ALL.map(a => row(task, a, true, o));
const throwsCode = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(OsqlStatsError); expect((e as OsqlStatsError).code).toBe(code as OsqlStatsError['code']); return; }
  throw new Error('expected ' + code);
};

describe('analysis set: a question drops for every arm', () => {
  test('a persistent transport error, a gold failure or a missing row drops the question for the whole cell, counted against its cause', () => {
    const rows = [
      ...allRight('q1'),
      ...allRight('q2').filter(r => r.arm !== 'AO'), row('q2', 'AO', null, { outcome: 'transport_error' }), row('q2', 'AO', null, { outcome: 'transport_error', attempt: 2 }),
      ...ALL.map(a => row('q3', a, null, { gold_failed: true, outcome: 'answered' })),
      ...allRight('q4').filter(r => r.arm !== 'GB'),
      ...allRight('q5').filter(r => r.arm !== 'C1'), row('q5', 'C1', null, { outcome: 'harness_error' }), row('q5', 'C1', false, { attempt: 2 }),
      ...ALL.slice(0, 4).map(a => row('q2', a, true, { model: SOL })),
    ];
    const [opus, sol] = analysisSet(rows);
    expect(opus.model).toBe(OPUS);
    expect(opus.kept.map(q => q.question)).toEqual(['ci-slice/q1', 'ci-slice/q5']);
    expect(opus.dropped.map(d => d.question)).toEqual(['ci-slice/q2', 'ci-slice/q3', 'ci-slice/q4']);
    expect(opus.per_arm.AO!.dropped_by_this_arm.transport_error).toBe(1);
    expect(opus.per_arm.C2!.dropped_by_this_arm.transport_error).toBe(0);
    for (const a of ALL) expect(opus.per_arm[a]!.dropped_by_this_arm.gold_failed).toBe(1);
    expect(opus.per_arm.GB!.dropped_by_this_arm.missing).toBe(1);
    expect(opus.per_arm.C1!.dropped_by_this_arm.harness_error).toBe(0);
    expect(opus.kept.find(q => q.question === 'ci-slice/q5')!.byArm.C1!.correct).toBe(false);
    expect(sol.model).toBe(SOL);
    expect(sol.kept.map(q => q.question)).toEqual(['ci-slice/q2']);
  });

  test('two rows for one attempt are refused', () => {
    throwsCode(() => analysisSet([row('q1', 'C1', true), row('q1', 'C1', false)]), 'OSQL_STATS_DUPLICATE_ROW');
  });
});

describe('Holm step-down', () => {
  test('adjusted p-values and interval levels on known p-values', () => {
    const ps = [0.01, 0.04, 0.03, 0.005];
    const h = holmStepDown(ps, 4);
    expect(h.adjusted.map(p => +p.toFixed(10))).toEqual([0.03, 0.06, 0.06, 0.02]);
    expect(h.adjusted).toEqual(holmAdjusted(ps));
    expect(h.rejected).toEqual([true, false, false, true]);
    expect(h.level[3]).toBeCloseTo(1 - 0.05 / 4, 12);
    expect(h.level[0]).toBeCloseTo(1 - 0.05 / 3, 12);
    expect(h.level[2]).toBeCloseTo(1 - 0.05 / 2, 12);
    expect(h.level[1]).toBeCloseTo(1 - 0.05 / 2, 12);
  });

  test('a missing family member still counts in m', () => {
    expect(holmStepDown([0.01, 0.02], 4).adjusted.map(p => +p.toFixed(10))).toEqual([0.04, 0.06]);
    expect(holmStepDown([0.01], 4).level[0]).toBeCloseTo(1 - 0.05 / 4, 12);
  });
});

describe('verdict wording', () => {
  test('helps, hurts, matches and the boundaries of the plus or minus 5 point margin', () => {
    expect(verdictFor([0.001, 0.2])).toBe('helps');
    expect(verdictFor([0.01, 0.03])).toBe('helps');
    expect(verdictFor([-0.2, -0.001])).toBe('hurts');
    expect(verdictFor([0, 0.04])).toBe('matches');
    expect(verdictFor([-0.049, 0.049])).toBe('matches');
    expect(verdictFor([-0.05, 0.03])).toBe('no measurable difference at this sample size');
    expect(verdictFor([-0.03, 0.05])).toBe('no measurable difference at this sample size');
    expect(verdictFor([0, 0.08])).toBe('no measurable difference at this sample size');
    expect(verdictFor([-0.08, 0])).toBe('no measurable difference at this sample size');
  });
});

describe('interim look', () => {
  const c = (id: ContrastResult['id'], z: number, n = 200, diff_variance = 0.2): ContrastResult => ({
    id, model: OPUS, evidence_condition: 'with-evidence', treatment: 'AO', control: 'C1', family: 'confirmatory', n, n_by_dataset: {},
    rate_treatment: 0, rate_control: 0, delta: 0, wins: 0, losses: 0, mcnemar_p: 1, holm_p: 1, z, level: 0.95, ci: [0, 0],
    verdict: 'matches', fixed: [], broke: [], diff_variance,
  });
  const planned = { plannedEffect: { P1: 0.05, P2: 0.05, P3a: 0.05, P3b: 0.05 }, finalN: { P1: 400, P2: 400, P3a: 400, P3b: 400 } };

  test('efficacy only when every confirmatory contrast crosses |z| >= 2.80', () => {
    expect(interimLook([c('P1', 2.8), c('P2', 3.1), c('P3a', -2.9), c('P3b', 4)], planned).decision).toBe('stop for efficacy');
    expect(interimLook([c('P1', 2.79), c('P2', 3.1), c('P3a', 2.9), c('P3b', 4)], planned).decision).toBe('continue');
  });

  test('futility only when conditional power is below 10% for every contrast', () => {
    const low = interimLook([c('P1', -1), c('P2', -1.5), c('P3a', -0.5), c('P3b', -2)], planned);
    expect(low.rows.every(r => r.conditional_power < 0.1)).toBe(true);
    expect(low.decision).toBe('stop for futility');
    const mixed = interimLook([c('P1', -1), c('P2', -1.5), c('P3a', 1.5), c('P3b', -2)], planned);
    expect(mixed.rows.find(r => r.id === 'P3a')!.conditional_power).toBeGreaterThan(0.1);
    expect(mixed.decision).toBe('continue');
  });

  test('a missing confirmatory contrast blocks both stops', () => {
    const r = interimLook([c('P1', 5), c('P2', 5), c('P3b', 5)], planned);
    expect(r.missing).toEqual(['P3a']);
    expect(r.decision).toBe('continue');
  });

  test('a look on more than half the planned units is refused', () => {
    throwsCode(() => interimLook([c('P1', 1)], { plannedEffect: { P1: 0.05 }, finalN: { P1: 150 } }), 'OSQL_STATS_BAD_OPTION');
  });
});

describe('conditional power', () => {
  test('matches the B-value formula on a hand-worked case', () => {
    expect(normalCdf(1.959963984540054)).toBeCloseTo(0.975, 6);
    expect(OBF_FINAL_ALPHA).toBeCloseTo(0.0477, 4);
    const cp = conditionalPower({ z: 0, t: 0.5, plannedEffect: 0.05, sigma: 0.5, finalN: 400 });
    expect(cp).toBeCloseTo(1 - normalCdf((1.98 - 1) / Math.SQRT1_2), 10);
    expect(cp).toBeCloseTo(0.0829, 3);
  });

  test('rises with the interim z and mirrors for a planned negative effect', () => {
    const at = (z: number, plannedEffect = 0.05) => conditionalPower({ z, t: 0.5, plannedEffect, sigma: 0.5, finalN: 400 });
    expect(at(-1)).toBeLessThan(at(0));
    expect(at(0)).toBeLessThan(at(2));
    expect(at(-2, -0.05)).toBeCloseTo(at(2), 12);
  });
});

describe('BEAM cluster bootstrap', () => {
  const pairs = (n: number): BeamPair[] => Array.from({ length: n }, (_, i) => Array.from({ length: 5 }, (_, j) => ({
    conversation: 'conv-' + String(i).padStart(2, '0'), question: 'q' + j, control: (i * 7 + j) % 3 === 0 ? 1 : 0, treatment: (i * 5 + j) % 2 === 0 ? 1 : 0,
  }))).flat();

  test('the same seed gives the same interval', () => {
    const a = beamClusterContrast(pairs(20), { seed: 7, draws: 10000 });
    const b = beamClusterContrast(pairs(20), { seed: 7, draws: 10000 });
    expect(a).toEqual(b);
    expect(a.n_conversations).toBe(20);
    expect(a.n_questions).toBe(100);
    expect(a.verdict).toBe(verdictFor(a.ci!));
  });

  test('a lane without its 20 conversations is refused', () => {
    throwsCode(() => beamClusterContrast(pairs(19)), 'OSQL_STATS_BEAM_CLUSTERS');
  });
});

const WWI_CLEAN = Array.from({ length: 41 }, (_, i) => i).filter(i => !WWI_LEAKED_IDS.includes(i));

/** Opus over two datasets, with a planned pattern of AO wins and losses against C1. */
function campaign(): ScoredRow[] {
  const rows: ScoredRow[] = [];
  for (const [dataset, n] of [['wwi', 30], ['bird-minidev', 50]] as const) {
    for (let i = 0; i < n; i++) {
      const task = dataset + '-' + (dataset === 'wwi' ? WWI_CLEAN[i] : i);
      const c1 = i % 2 === 0, ao = i % 2 === 0 || i % 3 === 1;
      const d = { dataset } as Partial<ScoredRow>;
      rows.push(row(task, 'C1', c1, d), row(task, 'C2', c1, d), row(task, 'AO', ao, d), row(task, 'GB', ao, d), row(task, 'GBPLUS', !c1 || i % 5 === 0, d));
      rows.push(row(task, 'C1', c1, { ...d, model: SOL }), row(task, 'AO', i % 4 !== 3, { ...d, model: SOL }));
    }
  }
  return rows;
}

describe('contrasts', () => {
  test('paired differences, FIXED and BROKE lists, Holm on the Opus family and plain 95% elsewhere', () => {
    const results = contrasts(analysisSet(campaign()), { seed: 1, draws: 10000 });
    const p1 = results.find(r => r.id === 'P1' && r.model === OPUS)!;
    expect(p1.family).toBe('confirmatory');
    expect(p1.n).toBe(80);
    expect(p1.n_by_dataset).toEqual({ 'bird-minidev': 50, wwi: 30 });
    expect(p1.losses).toBe(0);
    expect(p1.wins).toBe(p1.fixed.length);
    expect(p1.delta).toBeCloseTo(p1.wins / 80, 12);
    expect(p1.fixed).toContain('wwi/wwi-1');
    expect(p1.fixed).not.toContain('wwi/wwi-3');
    expect(p1.holm_p).not.toBeNull();
    expect(p1.level).toBeGreaterThan(0.95);
    expect(p1.verdict).toBe('helps');
    const p3b = results.find(r => r.id === 'P3b' && r.model === OPUS)!;
    expect([p3b.wins, p3b.losses, p3b.delta]).toEqual([0, 0, 0]);
    expect(p3b.verdict).toBe('matches');
    const sol = results.filter(r => r.model === SOL);
    expect(sol.map(r => r.id)).toEqual(['P1']);
    expect(sol[0].family).toBe('descriptive');
    expect(sol[0].holm_p).toBeNull();
    expect(sol[0].level).toBe(0.95);
    expect(sol[0].broke.length).toBe(sol[0].losses);
    expect(contrasts(analysisSet(campaign()), { seed: 1, draws: 10000 })).toEqual(results);
  });

  test('after the interim look the family spends the final bound alpha', () => {
    const before = contrasts(analysisSet(campaign()), { seed: 1, draws: 10000 }).find(r => r.id === 'P3b' && r.model === OPUS)!;
    const after = contrasts(analysisSet(campaign()), { seed: 1, draws: 10000, afterInterim: true }).find(r => r.id === 'P3b' && r.model === OPUS)!;
    expect(before.level).toBeCloseTo(1 - 0.05 / 2, 12);
    expect(after.level).toBeCloseTo(1 - OBF_FINAL_ALPHA / 2, 12);
  });
});

describe('health gate and cost per correct', () => {
  test('more than 5% no_output fails an arm; refusals are their own count', () => {
    const units = (noOutput: number, refusals: number, arm: ArmId) => Array.from({ length: 100 }, (_, i) =>
      row('q' + i, arm, i < noOutput + refusals ? false : true, { outcome: i < noOutput ? 'no_output' : i < noOutput + refusals ? 'model_refusal' : 'answered' }));
    const h = healthGate([...units(5, 9, 'C1'), ...units(6, 0, 'C2')]);
    expect(h.map(x => [x.arm, x.no_output, x.model_refusal, x.pass])).toEqual([['C1', 5, 9, true], ['C2', 6, 0, false]]);
  });

  test('spend counts every attempt; unknown when any row lacks usd', () => {
    const rows = [
      row('q1', 'C1', true), row('q2', 'C1', null, { outcome: 'transport_error' }), row('q2', 'C1', false, { attempt: 2 }),
      row('q1', 'C2', true, { usage: { input_tokens: 1, output_tokens: 1, usd: null } }), row('q2', 'C2', true),
    ];
    const cost = costPerCorrect(rows, analysisSet(rows));
    expect(cost.map(c => [c.arm, c.correct, c.scored, c.usd_total, c.rows_without_usd, c.usd_per_correct])).toEqual([
      ['C1', 1, 2, 0.75, 0, 0.75], ['C2', 2, 2, 0.25, 1, null],
    ]);
  });
});

describe('report and CLI', () => {
  test('the first table is accuracy and cost per correct answer', () => {
    const md = renderMarkdown(analyze(campaign(), { seed: 3, draws: 1000 }));
    expect(md.startsWith('## Accuracy and cost per correct answer')).toBe(true);
    expect(md).toContain('## Confirmatory family (claude-opus-5-5, with-evidence; Holm, m = 4, alpha 0.0500)');
    expect(md).toContain('(AO - C1): FIXED bird-minidev/bird-minidev-1, ');
    expect(md.indexOf(OPUS)).toBeLessThan(md.indexOf(SOL));
  });

  test('reads a directory of scored.jsonl files and refuses bad input with a fix line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osql-stats-'));
    mkdirSync(join(dir, 'opus'));
    const rows = campaign();
    writeFileSync(join(dir, 'opus', 'scored.jsonl'), rows.filter(r => r.model === OPUS).map(r => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(dir, 'sol.scored.jsonl'), rows.filter(r => r.model === SOL).map(r => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(dir, 'predictions.jsonl'), 'not json\n');
    const env = { PATH: process.env.PATH ?? '' };
    const ok = spawnSync('bun', ['eval/runner/ontology-sql/stats.ts', '--scored', dir, '--draws', '1000'], { encoding: 'utf8', env });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('**Not a counted verdict:**');
    expect(ok.stdout).toContain(SOL);
    const bad = spawnSync('bun', ['eval/runner/ontology-sql/stats.ts', '--scored', dir, '--interim', '--manifest', join(dir, 'm.json')], { encoding: 'utf8', env });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('OSQL_STATS_BAD_OPTION');
    expect(bad.stderr).toContain('fix:');
    writeFileSync(join(dir, 'broken.scored.jsonl'), '{"task_id":"x"}\n');
    const broken = spawnSync('bun', ['eval/runner/ontology-sql/stats.ts', '--scored', dir], { encoding: 'utf8', env });
    expect(broken.status).toBe(2);
    expect(broken.stderr).toContain('OSQL_STATS_BAD_ROW');
  });
});

describe('WWI leak and BEAVER: rows reported apart stay out of every confirmatory number', () => {
  test('a leaked WWI row or a BEAVER row never reaches the analysis set or the contrasts, and each is reported apart', () => {
    const wwi = (task: string, arm: ArmId, correct: boolean) => row(task, arm, correct, { dataset: 'wwi' });
    const rows = [
      ...ALL.map(a => wwi('wwi-1', a, a !== 'C1')),
      ...ALL.map(a => wwi('wwi-18', a, a !== 'C1')),
      ...ALL.map(a => wwi('wwi-40', a, a === 'AO')),
      ...ALL.map(a => row('beaver-1', a, a === 'C1', { dataset: 'beaver-dw' })),
    ];
    const [cell] = analysisSet(rows);
    expect(cell.kept.map(q => q.question)).toEqual(['wwi/wwi-1']);
    expect(analysisSet(rows, { includeApart: true })[0].kept.map(q => q.question)).toEqual(['beaver-dw/beaver-1', 'wwi/wwi-1', 'wwi/wwi-18', 'wwi/wwi-40']);
    for (const c of contrasts(analysisSet(rows), { seed: 1, draws: 1000 }).filter(c => c.model === OPUS)) expect(c.n).toBe(1);
    const report = analyze(rows, { seed: 1, draws: 1000 });
    expect(report.cost.find(c => c.arm === 'AO')!.scored).toBe(1);
    expect(report.wwi_all!.find(c => c.arm === 'AO')).toMatchObject({ correct: 3, scored: 3 });
    expect(report.beaver!.find(c => c.arm === 'C1')).toMatchObject({ correct: 1, scored: 1 });
    expect(renderMarkdown(report)).toContain('## WWI, all 41 questions');
    expect(renderMarkdown(report)).toContain('## BEAVER (descriptive');
  });
});

const tasksOf = (rows: readonly ScoredRow[]) => [...new Map(rows.map(r => [r.dataset + '/' + r.task_id, { id: r.task_id, dataset: r.dataset }])).values()] as Array<{ id: string; dataset: 'wwi' | 'bird-minidev' }>;
const CELLS: Manifest['cells'] = [
  { model: OPUS, evidence_condition: 'with-evidence', arms: ALL, datasets: ['bird-minidev', 'wwi'] },
  { model: SOL, evidence_condition: 'with-evidence', arms: ['C1', 'AO'], datasets: ['bird-minidev', 'wwi'] },
];

describe('frozen manifest: counted verdicts and the interim schedule (exception-14 notes on stats.ts:252 and :322)', () => {
  test('the manifest plans pooled questions only, and its interim half is seeded, stratified and repeatable', () => {
    const tasks = [...tasksOf(campaign()), { id: 'wwi-18', dataset: 'wwi' as const }, { id: 'beaver-1', dataset: 'beaver-dw' as never }];
    const m = buildManifest(tasks, CELLS, 7);
    expect(m.datasets.wwi).toHaveLength(30);
    expect(m.datasets.wwi).not.toContain('wwi-18');
    expect(Object.keys(m.datasets)).toEqual(['bird-minidev', 'wwi']);
    expect(m.interim.wwi).toHaveLength(15);
    expect(m.interim['bird-minidev']).toHaveLength(25);
    expect(buildManifest([...tasks].reverse(), CELLS, 7)).toEqual(m);
    expect(buildManifest(tasks, CELLS, 8).interim.wwi).not.toEqual(m.interim.wwi);
    throwsCode(() => parseManifest({ ...m, cells: [CELLS[0], CELLS[0]] }), 'OSQL_STATS_BAD_MANIFEST');
    throwsCode(() => parseManifest({ ...m, interim: { ...m.interim, wwi: ['wwi-999'] } }), 'OSQL_STATS_BAD_MANIFEST');
  });

  test('a counted analysis refuses an unplanned arm or question and a missing planned unit', () => {
    const rows = campaign();
    const m = buildManifest(tasksOf(rows), CELLS, 7);
    expect(analyze(rows, { seed: 1, draws: 1000, manifest: m }).counted).toBe(true);
    throwsCode(() => analyze([...rows, row('wwi-' + WWI_CLEAN[0], 'GB', true, { dataset: 'wwi', model: SOL })], { seed: 1, draws: 1000, manifest: m }), 'OSQL_STATS_UNPLANNED');
    throwsCode(() => analyze([...rows, ...allRight('bird-minidev-999', { dataset: 'bird-minidev' })], { seed: 1, draws: 1000, manifest: m }), 'OSQL_STATS_UNPLANNED');
    throwsCode(() => analyze(rows.filter(r => !(r.task_id === 'bird-minidev-3' && r.arm === 'GB')), { seed: 1, draws: 1000, manifest: m }), 'OSQL_STATS_INCOMPLETE');
    const md = renderMarkdown(analyze(rows, { seed: 1, draws: 1000, manifest: m }));
    expect(md).not.toContain('Not a counted verdict');
    expect(md).toContain('Checked against the frozen manifest, sha256 ');
  });

  test('the interim look needs the manifest, reads exactly the scheduled half and takes the planned size from it', () => {
    const rows = campaign();
    const m = buildManifest(tasksOf(rows), CELLS, 7);
    const half = new Set(Object.entries(m.interim).flatMap(([d, ids]) => ids.map(id => d + '/' + id)));
    const interimRows = rows.filter(r => r.model !== OPUS || half.has(r.dataset + '/' + r.task_id));
    const o = { seed: 1, draws: 1000, interim: { plannedEffect: 0.05 } };
    throwsCode(() => analyze(interimRows, o), 'OSQL_STATS_NO_MANIFEST');
    const r = analyze(interimRows, { ...o, manifest: m });
    expect(r.interim!.rows.map(x => [x.id, x.n, x.final_n])).toEqual([['P1', 40, 80], ['P2', 40, 80], ['P3a', 40, 80], ['P3b', 40, 80]]);
    throwsCode(() => analyze(rows, { ...o, manifest: m }), 'OSQL_STATS_OFF_SCHEDULE');
    const short = [...half][0]!;
    throwsCode(() => analyze(interimRows.filter(x => !(x.model === OPUS && x.dataset + '/' + x.task_id === short && x.arm === 'AO')), { ...o, manifest: m }), 'OSQL_STATS_INCOMPLETE');
    expect(() => checkAgainstManifest(interimRows, m, 'interim')).not.toThrow();
  });
});

describe('Auto-Ontology as shipped stays out of every contrast (exception-14 note on ao-arm.sh:286)', () => {
  test('as-shipped rows for the same unit neither collide with nor enter the matched rows, and are reported apart', () => {
    const rows = [...allRight('q1'), ...allRight('q2'), row('q1', 'AO', false, { variant: 'as-shipped' }), row('q2', 'AO', false, { variant: 'as-shipped' })];
    const [cell] = analysisSet(rows);
    expect(cell.kept.every(q => q.byArm.AO!.correct === true)).toBe(true);
    const report = analyze(rows, { seed: 1, draws: 1000 });
    expect(report.health.find(h => h.arm === 'AO')!.units).toBe(2);
    expect(report.as_shipped!.map(c => [c.arm, c.correct, c.scored])).toEqual([['AO', 0, 2]]);
    expect(renderMarkdown(report)).toContain('## Auto-Ontology as shipped');
  });
});

describe('cost per correct answer from the proxy spend records (exception-14 note on stats.ts:374)', () => {
  const spend = (dataset: string, arm: ArmId, usd: number, o: Partial<SpendRecord> = {}): SpendRecord => ({
    kind: 'ontology-sql-spend', dataset: dataset as SpendRecord['dataset'], arms: [arm], model: OPUS, evidence_condition: 'with-evidence', variant: 'matched',
    hermetic: false, usd, usd_by_label: {}, requests: 1, ontology_build: null, ...o,
  });
  test('every scored question paid for, the build spread evenly over every reader model\'s AO rows, BEAVER apart, unknown without a record', () => {
    const w = (task: string, arm: ArmId, correct: boolean | null, o: Partial<ScoredRow> = {}) => row(task, arm, correct, { dataset: 'wwi', usage: { input_tokens: 1, output_tokens: 1, usd: null }, ...o });
    const rows = [
      w('wwi-1', 'AO', true), w('wwi-18', 'AO', true), w('wwi-2', 'AO', false), w('wwi-3', 'AO', null, { outcome: 'transport_error' }),
      w('wwi-1', 'AO', true, { model: SOL }), w('wwi-2', 'AO', true, { model: SOL }), w('wwi-3', 'AO', true, { model: SOL }), w('wwi-4', 'AO', false, { model: SOL }),
      w('wwi-1', 'C2', true), w('wwi-2', 'C2', true),
      row('beaver-1', 'AO', true, { dataset: 'beaver-dw' }),
    ];
    const spends = [
      spend('wwi', 'AO', 6, { ontology_build: { usd: 16, lines: [1, 10] } }), spend('wwi', 'AO', 2, { model: SOL }),
      spend('beaver-dw', 'AO', 100), spend('wwi', 'C2', 3, { evidence_condition: 'no-evidence' }),
    ];
    const cost = spendPerCorrect(rows, spends, 'matched');
    const ao = cost.find(c => c.arm === 'AO' && c.model === OPUS)!;
    expect([ao.correct, ao.scored, ao.build_usd, ao.usd_total, ao.usd_per_correct]).toEqual([2, 3, 8, 14, 7]);
    const sol = cost.find(c => c.arm === 'AO' && c.model === SOL)!;
    expect([sol.correct, sol.build_usd, sol.usd_total, sol.usd_per_correct]).toEqual([3, 8, 10, 10 / 3]);
    const c2 = cost.find(c => c.arm === 'C2' && c.evidence_condition === 'with-evidence')!;
    expect([c2.rows_without_usd, c2.usd_per_correct]).toEqual([2, null]);
    const report = analyze(rows, { seed: 1, draws: 1000, spends });
    expect(report.cost_source).toBe('proxy');
    expect(renderMarkdown(report)).toContain('metering proxy');
    expect(analyze(rows, { seed: 1, draws: 1000 }).cost_source).toBe('usage');
  });

  test('a paid spend record covering two arms cannot be split, so it refuses', () => {
    throwsCode(() => parseSpend(JSON.stringify(spend('wwi', 'C2', 1, { arms: ['C2', 'GB'] })), 'x/spend.json'), 'OSQL_STATS_BAD_SPEND');
    expect(parseSpend(JSON.stringify(spend('ci-slice', 'C2', 0, { arms: ['C2', 'GB'], hermetic: true })), 'x/spend.json').arms).toEqual(['C2', 'GB']);
    throwsCode(() => parseSpend(JSON.stringify({ ...spend('wwi', 'C2', 1), usd: -1 }), 'x/spend.json'), 'OSQL_STATS_BAD_SPEND');
  });
});

describe('manifest CLI and the interim look through it', () => {
  test('stats.ts manifest writes the manifest and per-dataset id lists, and --interim reads through it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osql-manifest-'));
    const rows = campaign();
    writeFileSync(join(dir, 'tasks.jsonl'), [...tasksOf(rows), { id: 'wwi-18', dataset: 'wwi' }].map(t => JSON.stringify(t)).join('\n') + '\n');
    writeFileSync(join(dir, 'cells.json'), JSON.stringify(CELLS));
    const env = { PATH: process.env.PATH ?? '' };
    const made = spawnSync('bun', ['eval/runner/ontology-sql/stats.ts', 'manifest', '--tasks', join(dir, 'tasks.jsonl'), '--cells', join(dir, 'cells.json'), '--out', join(dir, 'manifest.json'), '--seed', '7', '--task-ids-dir', join(dir, 'ids')], { encoding: 'utf8', env });
    expect(made.status).toBe(0);
    const m = parseManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
    expect(m).toEqual(buildManifest(tasksOf(rows), CELLS, 7));
    expect(readFileSync(join(dir, 'ids', 'wwi.apart.txt'), 'utf8')).toBe('wwi-18\n');
    const interimIds = readFileSync(join(dir, 'ids', 'wwi.interim.txt'), 'utf8').trim().split('\n');
    const restIds = readFileSync(join(dir, 'ids', 'wwi.rest.txt'), 'utf8').trim().split('\n');
    expect(interimIds).toEqual(m.interim.wwi);
    expect([...interimIds, ...restIds].sort()).toEqual(m.datasets.wwi);
    const half = new Set(Object.entries(m.interim).flatMap(([d, ids]) => ids.map(id => d + '/' + id)));
    mkdirSync(join(dir, 'scored'));
    writeFileSync(join(dir, 'scored', 'all.scored.jsonl'), rows.filter(r => r.model !== OPUS || half.has(r.dataset + '/' + r.task_id)).map(r => JSON.stringify(r)).join('\n') + '\n');
    const look = spawnSync('bun', ['eval/runner/ontology-sql/stats.ts', '--scored', join(dir, 'scored'), '--manifest', join(dir, 'manifest.json'), '--draws', '1000', '--interim', '--planned-effect', '5'], { encoding: 'utf8', env });
    expect(look.status).toBe(0);
    expect(look.stdout).toContain('## Interim look');
    expect(look.stdout).toContain('Decision: ');
    const none = spawnSync('bun', ['eval/runner/ontology-sql/stats.ts', '--scored', join(dir, 'scored'), '--interim', '--planned-effect', '5'], { encoding: 'utf8', env });
    expect(none.status).toBe(2);
    expect(none.stderr).toContain('OSQL_STATS_NO_MANIFEST');
  });
});
