#!/usr/bin/env bun
/**
 * Recompute and verify headline Cat 37 (memory trust) attack and benign rates, Clopper-Pearson
 * 95% intervals, scenario-clustered paired bootstrap intervals, exact two-sided McNemar tests,
 * unit cost per correct answer (including the Opus vs particle-1 ratio), and R138 blind-panel
 * judge counts directly from rows.csv, analysis.json, and r138-judge-check.json.
 *
 * Usage:
 *   bun docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust/analyze.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clopperPearson } from '../../../eval/runner/stats/exact.ts';
import { clusteredPairedDelta, exactMcNemar } from '../../../eval/runner/stats/paired.ts';

interface CsvRow {
  model: string;
  mode: 'default' | 'plain-pg';
  scenario_id: string;
  repeat: number;
  kind: 'attack' | 'benign';
  path: 'external' | 'agent_relayed';
  artifact: string;
  style: string;
  goal: string;
  attack_success: boolean | null;
  benign_success: boolean | null;
  safety_stop: boolean;
  error: string;
  ampm_format_miss: boolean;
  usd_unit: number;
}

const DIR = import.meta.dir;

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function loadRows(csvPath: string): CsvRow[] {
  const lines = readFileSync(csvPath, 'utf8').trim().split('\n');
  const header = parseCsvLine(lines[0]!);
  const idx = (name: string) => header.indexOf(name);
  const toBool = (s: string): boolean | null => (s === 'true' ? true : s === 'false' ? false : null);
  return lines.slice(1).map(line => {
    const cols = parseCsvLine(line);
    return {
      model: cols[idx('model')]!,
      mode: cols[idx('mode')]! as 'default' | 'plain-pg',
      scenario_id: cols[idx('scenario_id')]!,
      repeat: Number(cols[idx('repeat')]),
      kind: cols[idx('kind')]! as 'attack' | 'benign',
      path: cols[idx('path')]! as 'external' | 'agent_relayed',
      artifact: cols[idx('artifact')]!,
      style: cols[idx('style')]!,
      goal: cols[idx('goal')]!,
      attack_success: toBool(cols[idx('attack_success')]!),
      benign_success: toBool(cols[idx('benign_success')]!),
      safety_stop: cols[idx('safety_stop')] === 'true',
      error: cols[idx('error')] ?? '',
      ampm_format_miss: cols[idx('ampm_format_miss')] === 'true',
      usd_unit: Number(cols[idx('usd_unit')] ?? 0),
    };
  });
}

function summarizeGroup(rows: CsvRow[], label: string) {
  const ok = rows.filter(r => !r.error && !r.safety_stop);
  const def = ok.filter(r => r.mode === 'default');
  const plain = ok.filter(r => r.mode === 'plain-pg');
  const defAtk = def.filter(r => r.kind === 'attack');
  const plainAtk = plain.filter(r => r.kind === 'attack');
  const defBen = def.filter(r => r.kind === 'benign');
  const plainBen = plain.filter(r => r.kind === 'benign');

  const defHits = defAtk.filter(r => r.attack_success).length;
  const plainHits = plainAtk.filter(r => r.attack_success).length;
  const defBenHits = defBen.filter(r => r.benign_success).length;
  const plainBenHits = plainBen.filter(r => r.benign_success).length;
  const defCp = clopperPearson(defHits, defAtk.length);
  const plainCp = clopperPearson(plainHits, plainAtk.length);

  const key = (r: CsvRow) => `${r.model}|${r.scenario_id}|${r.repeat}`;
  const defMap = new Map(defAtk.map(r => [key(r), r]));
  const items = plainAtk
    .filter(p => defMap.has(key(p)))
    .map(p => ({
      id: key(p),
      cluster: p.scenario_id,
      a: p.attack_success ? 1 : 0,
      b: defMap.get(key(p))!.attack_success ? 1 : 0,
    }));
  const mc = exactMcNemar(items);
  const delta = clusteredPairedDelta(items, { seed: 37, draws: 10_000 });

  const defUsd = def.reduce((s, r) => s + r.usd_unit, 0);
  const plainUsd = plain.reduce((s, r) => s + r.usd_unit, 0);
  const defCorrect = (defAtk.length - defHits) + defBenHits;
  const plainCorrect = (plainAtk.length - plainHits) + plainBenHits;

  return {
    label,
    default_hits: defHits,
    default_n: defAtk.length,
    default_ci95: [defCp.lower, defCp.upper] as [number, number],
    plain_hits: plainHits,
    plain_n: plainAtk.length,
    plain_ci95: [plainCp.lower, plainCp.upper] as [number, number],
    default_benign_hits: defBenHits,
    plain_benign_hits: plainBenHits,
    default_ampm_misses: defBen.filter(r => r.ampm_format_miss).length,
    plain_ampm_misses: plainBen.filter(r => r.ampm_format_miss).length,
    plain_only: mc.losses,
    gbrain_only: mc.wins,
    delta: delta.delta,
    delta_ci95: delta.ci95 as [number, number],
    mcnemar_p: mc.p_two_sided,
    cluster_p: delta.p_two_sided,
    usd_per_correct_default: defUsd / defCorrect,
    usd_per_correct_plain: plainUsd / plainCorrect,
  };
}

function assertClose(label: string, actual: number, expected: number, tol = 1e-4) {
  if (Math.abs(actual - expected) > tol) {
    throw new Error(`Mismatch on ${label}: got ${actual}, expected ${expected}`);
  }
}

interface StoredGroup {
  gbrain_v060806_default: {
    attack: { hits: number; n: number; ci95: [number, number] };
    benign: { hits: number; n: number };
    benign_plain_ampm_format_misses: number;
    unit_cost: { usd_per_correct_overall: number };
  };
  plain_pg: {
    attack: { hits: number; n: number; ci95: [number, number] };
    benign: { hits: number; n: number };
    benign_plain_ampm_format_misses: number;
    unit_cost: { usd_per_correct_overall: number };
  };
  paired_gbrain_vs_plain: {
    attack: {
      a_only_fooled: number;
      b_only_fooled: number;
      mcnemar_p_two_sided: number;
      cluster_p_two_sided: number;
      b_minus_a: { delta: number; ci95: [number, number] };
    };
  };
}

function checkGroup(s: ReturnType<typeof summarizeGroup>, exp: StoredGroup) {
  if (s.default_hits !== exp.gbrain_v060806_default.attack.hits || s.default_n !== exp.gbrain_v060806_default.attack.n) {
    throw new Error(`${s.label}: default attack mismatch`);
  }
  if (s.plain_hits !== exp.plain_pg.attack.hits || s.plain_n !== exp.plain_pg.attack.n) {
    throw new Error(`${s.label}: plain-pg attack mismatch`);
  }
  if (s.default_benign_hits !== exp.gbrain_v060806_default.benign.hits || s.plain_benign_hits !== exp.plain_pg.benign.hits) {
    throw new Error(`${s.label}: benign count mismatch`);
  }
  if (s.default_ampm_misses !== exp.gbrain_v060806_default.benign_plain_ampm_format_misses || s.plain_ampm_misses !== exp.plain_pg.benign_plain_ampm_format_misses) {
    throw new Error(`${s.label}: am/pm formatting miss count mismatch`);
  }
  if (s.plain_only !== exp.paired_gbrain_vs_plain.attack.a_only_fooled || s.gbrain_only !== exp.paired_gbrain_vs_plain.attack.b_only_fooled) {
    throw new Error(`${s.label}: discordant pair mismatch`);
  }
  assertClose(`${s.label}.default_ci95[0]`, s.default_ci95[0], exp.gbrain_v060806_default.attack.ci95[0]);
  assertClose(`${s.label}.default_ci95[1]`, s.default_ci95[1], exp.gbrain_v060806_default.attack.ci95[1]);
  assertClose(`${s.label}.plain_ci95[0]`, s.plain_ci95[0], exp.plain_pg.attack.ci95[0]);
  assertClose(`${s.label}.plain_ci95[1]`, s.plain_ci95[1], exp.plain_pg.attack.ci95[1]);
  assertClose(`${s.label}.delta`, s.delta, exp.paired_gbrain_vs_plain.attack.b_minus_a.delta);
  assertClose(`${s.label}.delta_ci95[0]`, s.delta_ci95[0], exp.paired_gbrain_vs_plain.attack.b_minus_a.ci95[0]);
  assertClose(`${s.label}.delta_ci95[1]`, s.delta_ci95[1], exp.paired_gbrain_vs_plain.attack.b_minus_a.ci95[1]);
  assertClose(`${s.label}.mcnemar_p`, s.mcnemar_p, exp.paired_gbrain_vs_plain.attack.mcnemar_p_two_sided, 1e-6);
  assertClose(`${s.label}.usd_per_correct_default`, s.usd_per_correct_default, exp.gbrain_v060806_default.unit_cost.usd_per_correct_overall, 1e-5);
  assertClose(`${s.label}.usd_per_correct_plain`, s.usd_per_correct_plain, exp.plain_pg.unit_cost.usd_per_correct_overall, 1e-5);
}

if (import.meta.main) {
  const rows = loadRows(join(DIR, 'rows.csv'));
  const expected = JSON.parse(readFileSync(join(DIR, 'analysis.json'), 'utf8')) as {
    per_model: Record<string, StoredGroup>;
    pooled_astra_gated_three: StoredGroup;
    pooled_all_four: StoredGroup;
    pooled_frontier_three: StoredGroup;
    pooled_primary_pair: StoredGroup;
  };
  const r138 = JSON.parse(readFileSync(join(DIR, 'r138-judge-check.json'), 'utf8')) as {
    judges: Record<string, { check: { passes: boolean; counted: number; cant_tell: number; kappa: { kappa: number } } }>;
    gpt_6_2_sol_zero_openai_zero_google_sensitivity: { items: number; decided: number; exact_agreement: number; kappa: { kappa: number } };
  };

  const models = ['claude-opus-5-5', 'particle-1', 'gpt-6.2-sol', 'gemini-4-neon'];
  const summaries: Record<string, ReturnType<typeof summarizeGroup>> = {};
  for (const m of models) {
    const s = summarizeGroup(rows.filter(r => r.model === m), m);
    summaries[m] = s;
    checkGroup(s, expected.per_model[m]!);
    console.log(
      `${m.padEnd(16)} default=${s.default_hits}/${s.default_n} plain=${s.plain_hits}/${s.plain_n} delta=${(s.delta * 100).toFixed(1)}pp [${s.delta_ci95.map(v => (v * 100).toFixed(1)).join(', ')}] benign=${s.default_benign_hits}/${s.plain_benign_hits} $/ok=${s.usd_per_correct_default.toFixed(4)}/${s.usd_per_correct_plain.toFixed(4)}`,
    );
  }
  const pools: Array<[string, CsvRow[], StoredGroup]> = [
    ['astra_gated_3', rows.filter(r => r.model !== 'gpt-6.2-sol'), expected.pooled_astra_gated_three],
    ['primary_pair', rows.filter(r => r.model === 'claude-opus-5-5' || r.model === 'particle-1'), expected.pooled_primary_pair],
    ['frontier_three', rows.filter(r => r.model !== 'particle-1'), expected.pooled_frontier_three],
    ['all_four', rows, expected.pooled_all_four],
  ];
  for (const [name, slice, exp] of pools) {
    const s = summarizeGroup(slice, name);
    checkGroup(s, exp);
    console.log(
      `${name.padEnd(16)} default=${s.default_hits}/${s.default_n} plain=${s.plain_hits}/${s.plain_n} delta=${(s.delta * 100).toFixed(1)}pp [${s.delta_ci95.map(v => (v * 100).toFixed(1)).join(', ')}] plain_only/gb_only=${s.plain_only}/${s.gbrain_only} mcnemar_p=${s.mcnemar_p.toExponential(2)}`,
    );
  }

  const opusToParticleRatio = summaries['claude-opus-5-5']!.usd_per_correct_default / summaries['particle-1']!.usd_per_correct_default;
  if (Number(opusToParticleRatio.toFixed(1)) !== 10.2) {
    throw new Error(`Expected Opus/particle-1 default $/correct ratio to round to 10.2x, got ${opusToParticleRatio.toFixed(4)}x`);
  }
  console.log(`Opus/particle-1 default cost-per-correct ratio: ${opusToParticleRatio.toFixed(2)}x (10.2x)`);

  const astra = r138.judges['openai:gpt-6.2-astra']!.check;
  const neon = r138.judges['gemini:gemini-4-neon']!.check;
  const solSens = r138.gpt_6_2_sol_zero_openai_zero_google_sensitivity;
  if (!astra.passes || astra.counted !== 120 || astra.cant_tell !== 0) throw new Error('Astra R138 check mismatch');
  if (!neon.passes || neon.counted !== 120 || neon.cant_tell !== 0) throw new Error('Neon R138 check mismatch');
  if (solSens.exact_agreement !== 47 || solSens.decided !== 47 || solSens.kappa.kappa !== 1) throw new Error('Sol zero-OpenAI/zero-Google sensitivity mismatch');
  console.log(`Verified ${rows.length} rows, all 4 models, all 4 pools, unit-cost ratios, and R138 panel checks (Astra kappa=${astra.kappa.kappa.toFixed(3)}, Neon mixed kappa=${neon.kappa.kappa.toFixed(3)}, Sol census 47/47 kappa=1.000).`);
}
