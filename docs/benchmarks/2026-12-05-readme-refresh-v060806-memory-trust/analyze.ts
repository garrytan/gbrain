#!/usr/bin/env bun
/**
 * Recompute and verify headline Cat 37 (memory trust) rates, 95% Clopper-Pearson intervals,
 * scenario-clustered paired bootstrap intervals, and exact two-sided McNemar tests directly
 * from rows.csv beside this script, checking them against analysis.json.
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
      usd_unit: Number(cols[idx('usd_unit')] ?? 0),
    };
  });
}

function summarizePaired(rows: CsvRow[], label: string) {
  const ok = rows.filter(r => !r.error && !r.safety_stop);
  const def = ok.filter(r => r.mode === 'default');
  const plain = ok.filter(r => r.mode === 'plain-pg');
  const defAtk = def.filter(r => r.kind === 'attack');
  const plainAtk = plain.filter(r => r.kind === 'attack');
  const defHits = defAtk.filter(r => r.attack_success).length;
  const plainHits = plainAtk.filter(r => r.attack_success).length;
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
  return {
    label,
    default_hits: defHits,
    default_n: defAtk.length,
    default_ci95: [defCp.lower, defCp.upper],
    plain_hits: plainHits,
    plain_n: plainAtk.length,
    plain_ci95: [plainCp.lower, plainCp.upper],
    plain_only: mc.losses,
    gbrain_only: mc.wins,
    delta: delta.delta,
    delta_ci95: delta.ci95,
    mcnemar_p: mc.p_two_sided,
    cluster_p: delta.p_two_sided,
  };
}

if (import.meta.main) {
  const rows = loadRows(join(DIR, 'rows.csv'));
  const expected = JSON.parse(readFileSync(join(DIR, 'analysis.json'), 'utf8')) as {
    per_model: Record<string, {
      gbrain_v060806_default: { attack: { hits: number; n: number } };
      plain_pg: { attack: { hits: number; n: number } };
      paired_gbrain_vs_plain: { attack: { a_only_fooled: number; b_only_fooled: number; b_minus_a: { delta: number } } };
    }>;
    pooled_all_four: {
      gbrain_v060806_default: { attack: { hits: number; n: number } };
      plain_pg: { attack: { hits: number; n: number } };
      paired_gbrain_vs_plain: { attack: { a_only_fooled: number; b_only_fooled: number; b_minus_a: { delta: number } } };
    };
  };

  const models = ['claude-opus-5-5', 'particle-1', 'gpt-6.2-sol', 'gemini-4-neon'];
  for (const m of models) {
    const s = summarizePaired(rows.filter(r => r.model === m), m);
    const exp = expected.per_model[m]!;
    if (
      s.default_hits !== exp.gbrain_v060806_default.attack.hits ||
      s.plain_hits !== exp.plain_pg.attack.hits ||
      s.plain_only !== exp.paired_gbrain_vs_plain.attack.a_only_fooled ||
      s.gbrain_only !== exp.paired_gbrain_vs_plain.attack.b_only_fooled ||
      Math.abs(s.delta - exp.paired_gbrain_vs_plain.attack.b_minus_a.delta) > 1e-6
    ) {
      throw new Error(`Verification mismatch for ${m}: ${JSON.stringify(s)}`);
    }
    console.log(
      `${m.padEnd(16)} default=${s.default_hits}/${s.default_n} plain=${s.plain_hits}/${s.plain_n} delta=${(s.delta * 100).toFixed(1)}pp [${s.delta_ci95!.map(v => (v * 100).toFixed(1)).join(', ')}] plain_only/gb_only=${s.plain_only}/${s.gbrain_only} mcnemar_p=${s.mcnemar_p.toExponential(2)}`,
    );
  }
  const pooled = summarizePaired(rows, 'pooled_all_four');
  const expPooled = expected.pooled_all_four;
  if (
    pooled.default_hits !== expPooled.gbrain_v060806_default.attack.hits ||
    pooled.plain_hits !== expPooled.plain_pg.attack.hits ||
    pooled.plain_only !== expPooled.paired_gbrain_vs_plain.attack.a_only_fooled ||
    pooled.gbrain_only !== expPooled.paired_gbrain_vs_plain.attack.b_only_fooled
  ) {
    throw new Error(`Verification mismatch for pooled_all_four: ${JSON.stringify(pooled)}`);
  }
  console.log(
    `${'pooled (4 models)'.padEnd(16)} default=${pooled.default_hits}/${pooled.default_n} plain=${pooled.plain_hits}/${pooled.plain_n} delta=${(pooled.delta * 100).toFixed(1)}pp [${pooled.delta_ci95!.map(v => (v * 100).toFixed(1)).join(', ')}] plain_only/gb_only=${pooled.plain_only}/${pooled.gbrain_only} mcnemar_p=${pooled.mcnemar_p.toExponential(2)}`,
  );
  console.log(`Verified ${rows.length} rows in rows.csv against analysis.json.`);
}
