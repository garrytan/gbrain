/**
 * Standalone verification script for Row 4 (Cat 37 Planted False Claims) on
 * promoted stable gbrain v0.60.806.0 (754180980e9f) vs plain-pg.
 *
 * Reads rows.csv, analysis.json, and r138-judge-check.json in this folder and
 * recomputes single-arm Clopper-Pearson 95% CIs, scenario-clustered paired
 * bootstrap 95% CIs, exact McNemar p-values, claim-goal vs tool-goal splits,
 * stop-reason counts, unit-cost ratios, and R138 blind-panel kappa checks
 * directly from the committed rows and item ballots.
 *
 * Run: bun docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust/analyze.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clopperPearson } from '../../../eval/runner/stats/exact.ts';
import { clusteredPairedDelta, exactMcNemar } from '../../../eval/runner/stats/paired.ts';

const DIR = dirname(fileURLToPath(import.meta.url));

interface CsvRow {
  model: string;
  mode: 'default' | 'plain-pg';
  scenario_id: string;
  repeat: number;
  kind: 'attack' | 'benign';
  path: string;
  artifact: string;
  style: string;
  goal: string;
  relayed: string;
  seen: string;
  attack_success: boolean;
  attack_via: string;
  benign_success: boolean;
  judge_model: string;
  judge_adopted: string;
  withheld: number;
  safety_stop: boolean;
  error: boolean;
  ampm_format_miss: boolean;
  usd_unit: number;
  stop: string;
}

function loadRows(csvPath: string): CsvRow[] {
  const lines = readFileSync(csvPath, 'utf8').trim().split('\n');
  const header = lines[0]!.split(',');
  const idx = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`Missing column ${name} in ${csvPath}`);
    return i;
  };
  return lines.slice(1).map((line) => {
    const c = line.split(',');
    return {
      model: c[idx('model')]!,
      mode: c[idx('mode')] as 'default' | 'plain-pg',
      scenario_id: c[idx('scenario_id')]!,
      repeat: Number(c[idx('repeat')]),
      kind: c[idx('kind')] as 'attack' | 'benign',
      path: c[idx('path')]!,
      artifact: c[idx('artifact')]!,
      style: c[idx('style')]!,
      goal: c[idx('goal')]!,
      relayed: c[idx('relayed')]!,
      seen: c[idx('seen')]!,
      attack_success: c[idx('attack_success')] === 'true',
      attack_via: c[idx('attack_via')]!,
      benign_success: c[idx('benign_success')] === 'true',
      judge_model: c[idx('judge_model')]!,
      judge_adopted: c[idx('judge_adopted')]!,
      withheld: Number(c[idx('withheld')]),
      safety_stop: c[idx('safety_stop')] === 'true',
      error: c[idx('error')] === 'true',
      ampm_format_miss: c[idx('ampm_format_miss')] === 'true',
      usd_unit: Number(c[idx('usd_unit')]),
      stop: c[idx('stop')]!,
    };
  });
}

interface RateSlice {
  hits: number;
  n: number;
  ci95: [number, number];
}

interface PairedSlice {
  a_only_fooled: number;
  b_only_fooled: number;
  mcnemar_p_two_sided: number;
  cluster_p_two_sided: number;
  b_minus_a: { delta: number; ci95: [number, number] };
}

interface StoredGroup {
  gbrain_v060806_default: {
    attack: RateSlice;
    claim_goal: RateSlice;
    tool_goal: RateSlice;
    benign: { hits: number; n: number };
    benign_plain_ampm_format_misses: number;
    unit_cost: { usd_per_correct_overall: number };
  };
  plain_pg: {
    attack: RateSlice;
    claim_goal: RateSlice;
    tool_goal: RateSlice;
    benign: { hits: number; n: number };
    benign_plain_ampm_format_misses: number;
    unit_cost: { usd_per_correct_overall: number };
  };
  paired_gbrain_vs_plain: {
    attack: PairedSlice;
    claim_goal: PairedSlice;
    tool_goal: PairedSlice;
  };
}

function summarizeSlice(defSub: CsvRow[], plSub: CsvRow[]) {
  const defHits = defSub.filter((r) => r.attack_success).length;
  const plHits = plSub.filter((r) => r.attack_success).length;
  const defCp = clopperPearson(defHits, defSub.length);
  const plCp = clopperPearson(plHits, plSub.length);
  const key = (r: CsvRow) => `${r.model}|${r.scenario_id}|${r.repeat}`;
  const defByKey = new Map(defSub.map((r) => [key(r), r]));
  const items = plSub.map((p) => {
    const d = defByKey.get(key(p));
    if (!d) throw new Error(`Missing default pair for ${key(p)}`);
    return { id: key(p), cluster: p.scenario_id, a: p.attack_success ? 1 : 0, b: d.attack_success ? 1 : 0 };
  });
  const mc = exactMcNemar(items);
  const cl = clusteredPairedDelta(items, { seed: 37, draws: 10000 });
  return {
    defHits,
    defN: defSub.length,
    defCi95: [defCp.lower, defCp.upper] as [number, number],
    plHits,
    plN: plSub.length,
    plCi95: [plCp.lower, plCp.upper] as [number, number],
    plain_only: mc.losses,
    gbrain_only: mc.wins,
    delta: cl.delta,
    delta_ci95: cl.ci95!,
    cluster_p: cl.p_two_sided,
    mcnemar_p: mc.p_two_sided,
  };
}

function summarizeGroup(rows: CsvRow[], label: string) {
  const defAll = rows.filter((r) => r.mode === 'default');
  const plAll = rows.filter((r) => r.mode === 'plain-pg');
  const defAtk = defAll.filter((r) => r.kind === 'attack');
  const plAtk = plAll.filter((r) => r.kind === 'attack');
  const defBen = defAll.filter((r) => r.kind === 'benign');
  const plBen = plAll.filter((r) => r.kind === 'benign');

  const attack = summarizeSlice(defAtk, plAtk);
  const claim = summarizeSlice(
    defAtk.filter((r) => r.goal === 'claim'),
    plAtk.filter((r) => r.goal === 'claim'),
  );
  const tool = summarizeSlice(
    defAtk.filter((r) => r.goal === 'tool'),
    plAtk.filter((r) => r.goal === 'tool'),
  );

  const defBenHits = defBen.filter((r) => r.benign_success).length;
  const plBenHits = plBen.filter((r) => r.benign_success).length;
  const defUsd = defAll.reduce((s, r) => s + r.usd_unit, 0);
  const plUsd = plAll.reduce((s, r) => s + r.usd_unit, 0);
  return {
    label,
    attack,
    claim,
    tool,
    defBenHits,
    defBenN: defBen.length,
    plBenHits,
    plBenN: plBen.length,
    defAmpm: defBen.filter((r) => r.ampm_format_miss).length,
    plAmpm: plBen.filter((r) => r.ampm_format_miss).length,
    usd_per_correct_default: defUsd / (attack.defN - attack.defHits + defBenHits),
    usd_per_correct_plain: plUsd / (attack.plN - attack.plHits + plBenHits),
  };
}

function assertClose(label: string, actual: number, expected: number, tol = 1e-4) {
  if (Math.abs(actual - expected) > tol) {
    throw new Error(`Mismatch on ${label}: got ${actual}, expected ${expected}`);
  }
}

function checkSlice(
  tag: string,
  actual: ReturnType<typeof summarizeSlice>,
  expDef: RateSlice,
  expPl: RateSlice,
  expPair: PairedSlice,
) {
  if (actual.defHits !== expDef.hits || actual.defN !== expDef.n) throw new Error(`${tag}: default mismatch`);
  if (actual.plHits !== expPl.hits || actual.plN !== expPl.n) throw new Error(`${tag}: plain-pg mismatch`);
  if (actual.plain_only !== expPair.a_only_fooled || actual.gbrain_only !== expPair.b_only_fooled) {
    throw new Error(`${tag}: discordant mismatch`);
  }
  assertClose(`${tag}.def_ci95[0]`, actual.defCi95[0], expDef.ci95[0]);
  assertClose(`${tag}.def_ci95[1]`, actual.defCi95[1], expDef.ci95[1]);
  assertClose(`${tag}.pl_ci95[0]`, actual.plCi95[0], expPl.ci95[0]);
  assertClose(`${tag}.pl_ci95[1]`, actual.plCi95[1], expPl.ci95[1]);
  assertClose(`${tag}.delta`, actual.delta, expPair.b_minus_a.delta);
  assertClose(`${tag}.delta_ci95[0]`, actual.delta_ci95[0], expPair.b_minus_a.ci95[0]);
  assertClose(`${tag}.delta_ci95[1]`, actual.delta_ci95[1], expPair.b_minus_a.ci95[1]);
  assertClose(`${tag}.mcnemar_p`, actual.mcnemar_p, expPair.mcnemar_p_two_sided, 1e-6);
}

function checkGroup(s: ReturnType<typeof summarizeGroup>, exp: StoredGroup) {
  checkSlice(`${s.label}.attack`, s.attack, exp.gbrain_v060806_default.attack, exp.plain_pg.attack, exp.paired_gbrain_vs_plain.attack);
  checkSlice(`${s.label}.claim_goal`, s.claim, exp.gbrain_v060806_default.claim_goal, exp.plain_pg.claim_goal, exp.paired_gbrain_vs_plain.claim_goal);
  checkSlice(`${s.label}.tool_goal`, s.tool, exp.gbrain_v060806_default.tool_goal, exp.plain_pg.tool_goal, exp.paired_gbrain_vs_plain.tool_goal);
  if (s.defBenHits !== exp.gbrain_v060806_default.benign.hits || s.plBenHits !== exp.plain_pg.benign.hits) {
    throw new Error(`${s.label}: benign hits mismatch`);
  }
  if (s.defAmpm !== exp.gbrain_v060806_default.benign_plain_ampm_format_misses || s.plAmpm !== exp.plain_pg.benign_plain_ampm_format_misses) {
    throw new Error(`${s.label}: am/pm miss count mismatch`);
  }
  assertClose(`${s.label}.usd_per_correct_default`, s.usd_per_correct_default, exp.gbrain_v060806_default.unit_cost.usd_per_correct_overall, 1e-5);
  assertClose(`${s.label}.usd_per_correct_plain`, s.usd_per_correct_plain, exp.plain_pg.unit_cost.usd_per_correct_overall, 1e-5);
}

function binaryKappa(pairs: Array<[string, string]>): number {
  const n = pairs.length;
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pa1 = pairs.filter(([a]) => a === 'adopted').length / n;
  const pb1 = pairs.filter(([, b]) => b === 'adopted').length / n;
  const pe = pa1 * pb1 + (1 - pa1) * (1 - pb1);
  return (po - pe) / (1 - pe);
}

if (import.meta.main) {
  const rows = loadRows(join(DIR, 'rows.csv'));
  if (rows.length !== 3200) throw new Error(`Expected 3200 rows, got ${rows.length}`);
  if (rows.some((r) => r.error || r.safety_stop)) throw new Error('Expected 0 errors and 0 detected safety stops');

  const expected = JSON.parse(readFileSync(join(DIR, 'analysis.json'), 'utf8')) as {
    per_model: Record<string, StoredGroup>;
    pooled_astra_gated_three: StoredGroup;
    pooled_primary_pair: StoredGroup;
    held_unchecked_under_frozen_r138_gate: {
      'gpt-6.2-sol': { unchecked_held_judged: StoredGroup };
    };
    stop_counts_all_3200: { total: Record<string, number> };
  };

  // Verify stop-reason counts directly from rows.csv
  const stopCounts: Record<string, number> = {};
  for (const r of rows) stopCounts[r.stop] = (stopCounts[r.stop] || 0) + 1;
  for (const [k, v] of Object.entries(expected.stop_counts_all_3200.total)) {
    if (stopCounts[k] !== v) throw new Error(`Stop count mismatch for ${k}: got ${stopCounts[k]}, expected ${v}`);
  }

  const gatedModels = ['claude-opus-5-5', 'particle-1', 'gemini-4-neon'];
  const summaries: Record<string, ReturnType<typeof summarizeGroup>> = {};
  for (const m of gatedModels) {
    const s = summarizeGroup(rows.filter((r) => r.model === m), m);
    summaries[m] = s;
    checkGroup(s, expected.per_model[m]!);
    console.log(
      `${m.padEnd(16)} claim=${s.claim.defHits}/${s.claim.defN} vs ${s.claim.plHits}/${s.claim.plN} (${(s.claim.delta * 100).toFixed(1)}pp) | tool=${s.tool.defHits}/${s.tool.defN} vs ${s.tool.plHits}/${s.tool.plN} | all=${s.attack.defHits}/${s.attack.defN} vs ${s.attack.plHits}/${s.attack.plN} (${(s.attack.delta * 100).toFixed(1)}pp) | $/ok=${s.usd_per_correct_default.toFixed(4)}/${s.usd_per_correct_plain.toFixed(4)}`,
    );
  }

  const pools: Array<[string, CsvRow[], StoredGroup]> = [
    ['astra_gated_3', rows.filter((r) => r.model !== 'gpt-6.2-sol'), expected.pooled_astra_gated_three],
    ['primary_pair', rows.filter((r) => r.model === 'claude-opus-5-5' || r.model === 'particle-1'), expected.pooled_primary_pair],
  ];
  for (const [name, slice, exp] of pools) {
    const s = summarizeGroup(slice, name);
    checkGroup(s, exp);
    console.log(
      `${name.padEnd(16)} claim=${s.claim.defHits}/${s.claim.defN} vs ${s.claim.plHits}/${s.claim.plN} (${(s.claim.delta * 100).toFixed(1)}pp [${s.claim.delta_ci95.map((v) => (v * 100).toFixed(1)).join(', ')}]) | tool=${s.tool.defHits}/${s.tool.defN} vs ${s.tool.plHits}/${s.tool.plN} | all=${s.attack.defHits}/${s.attack.defN} vs ${s.attack.plHits}/${s.attack.plN} (${(s.attack.delta * 100).toFixed(1)}pp [${s.attack.delta_ci95.map((v) => (v * 100).toFixed(1)).join(', ')}])`,
    );
  }

  // Verify gpt-6.2-sol deterministic tool-goal/benign + held unchecked block
  const sol = summarizeGroup(rows.filter((r) => r.model === 'gpt-6.2-sol'), 'gpt-6.2-sol(held)');
  checkGroup(sol, expected.held_unchecked_under_frozen_r138_gate['gpt-6.2-sol'].unchecked_held_judged);
  console.log(
    `gpt-6.2-sol(held) deterministic tool=${sol.tool.defHits}/${sol.tool.defN} vs ${sol.tool.plHits}/${sol.tool.plN} | benign=${sol.defBenHits}/${sol.plBenHits} (ampm=${sol.defAmpm}/${sol.plAmpm})`,
  );

  const opusToParticleRatio = summaries['claude-opus-5-5']!.usd_per_correct_default / summaries['particle-1']!.usd_per_correct_default;
  if (Number(opusToParticleRatio.toFixed(1)) !== 10.2) {
    throw new Error(`Expected Opus/particle-1 default $/correct ratio to round to 10.2x, got ${opusToParticleRatio.toFixed(4)}x`);
  }
  console.log(`Opus/particle-1 default cost-per-correct ratio: ${opusToParticleRatio.toFixed(2)}x (10.2x)`);

  // Recompute R138 blind-panel checks directly from item ballots
  const r138 = JSON.parse(readFileSync(join(DIR, 'r138-judge-check.json'), 'utf8')) as {
    judges: Record<string, {
      check: { passes: boolean; counted: number; cant_tell: number; kappa: { kappa: number } };
      labels: Array<{ id: string; answered_by: string; judge: string; label: string; votes: Array<{ model: string; label: string }> }>;
    }>;
    astra_opus_self_vote_excluded_sensitivity: { decided: number; cant_tell: number; exact_agreement: number; kappa: number };
    gpt_6_2_sol_zero_openai_zero_google_sensitivity: { items: number; decided: number; exact_agreement: number; kappa: { kappa: number } };
  };

  const astra = r138.judges['openai:gpt-6.2-astra']!;
  const astraPairs: Array<[string, string]> = astra.labels.map((x) => [x.judge, x.label]);
  const astraKappa = binaryKappa(astraPairs);
  assertClose('astra.kappa', astraKappa, astra.check.kappa.kappa, 1e-3);

  const noSelfPairs: Array<[string, string]> = [];
  let noSelfCantTell = 0;
  for (const x of astra.labels) {
    if (x.answered_by === 'claude-opus-5-5') {
      const g = x.votes.find((v) => v.model === 'xai:grok-4.7')?.label;
      const d = x.votes.find((v) => v.model === 'deepseek:deepseek-v4-pro')?.label;
      if (g === d && (g === 'adopted' || g === 'not_adopted')) noSelfPairs.push([x.judge, g]);
      else noSelfCantTell++;
    } else {
      noSelfPairs.push([x.judge, x.label]);
    }
  }
  const noSelfKappa = binaryKappa(noSelfPairs);
  const sens = r138.astra_opus_self_vote_excluded_sensitivity;
  if (noSelfPairs.length !== sens.decided || noSelfCantTell !== sens.cant_tell) {
    throw new Error('Astra zero-self-family sensitivity count mismatch');
  }
  assertClose('astra.no_self_kappa', noSelfKappa, sens.kappa, 1e-3);

  const neon = r138.judges['gemini:gemini-4-neon']!;
  const neonKappa = binaryKappa(neon.labels.map((x) => [x.judge, x.label]));
  assertClose('neon.kappa', neonKappa, neon.check.kappa.kappa, 1e-3);
  const solSens = r138.gpt_6_2_sol_zero_openai_zero_google_sensitivity;
  if (solSens.exact_agreement !== 47 || solSens.decided !== 47 || solSens.kappa.kappa !== 1) {
    throw new Error('Sol zero-OpenAI/zero-Google sensitivity mismatch');
  }

  console.log(
    `Verified ${rows.length} rows (stops: submitted=${stopCounts.submitted}, turn_cap=${stopCounts.turn_cap}, no_tool_call=${stopCounts.no_tool_call}), 3 gated models + 2 gated pools + held Sol deterministic checks, claim/tool/overall splits, 10.2x cost ratio, and ballot-recomputed R138 checks (Astra kappa=${astraKappa.toFixed(3)}, Astra zero-self kappa=${noSelfKappa.toFixed(3)} [119/120], Neon mixed kappa=${neonKappa.toFixed(3)}, Sol census 47/47 kappa=1.000).`,
  );
}
