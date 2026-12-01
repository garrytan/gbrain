/**
 * Spend records for ontology-sql's cost per correct answer (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md,
 * "Metric and denominator": cost per correct answer comes from the proxy's metered usage and counts every attempt).
 *
 * Every paid run writes one `spend.json` beside its predictions: the sum of `actual_usd` over every line of its metering
 * proxy's request log (every attempt, retries and resumes included, and every label, so gbrain's own Voyage embedding
 * and rerank requests count toward the GB and GB+ rows). An Auto-Ontology run that built its ontology also names the
 * log lines the build used; that spend is kept apart as `ontology_build`, and stats.ts spreads it evenly over the
 * matched AO rows of every reader model that reused that dataset's ontology. A hermetic run writes a record of zero.
 *
 *   bun eval/runner/ontology-sql/spend.ts write --out <spend.json> --dataset <id> --arm <arm> --model <model>
 *     --evidence-condition with-evidence|no-evidence --variant matched|as-shipped (--request-log <jsonl> | --hermetic)
 *     [--build-lines <first>:<last>]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { ArmId, DatasetId, EvidenceCondition } from './types.ts';

export type Variant = 'matched' | 'as-shipped';

export interface SpendRecord {
  kind: 'ontology-sql-spend';
  dataset: DatasetId;
  arms: ArmId[];
  model: string;
  evidence_condition: EvidenceCondition;
  variant: Variant;
  hermetic: boolean;
  /** Spend on answering, every attempt and label, ontology build excluded. */
  usd: number;
  usd_by_label: Record<string, number>;
  requests: number;
  /** An AO run that built its dataset's ontology: what the build cost (1-based log lines first..last). */
  ontology_build: { usd: number; lines: [number, number] } | null;
}

export class SpendError extends Error {
  constructor(readonly what: string) { super(`OSQL_SPEND: ${what}`); this.name = 'SpendError'; }
}

/** Sum a metering proxy request log; lines in `buildLines` (1-based, inclusive) count as the ontology build. */
export function summarizeRequestLog(path: string, buildLines: [number, number] | null = null): Pick<SpendRecord, 'usd' | 'usd_by_label' | 'requests' | 'ontology_build'> {
  if (!existsSync(path)) throw new SpendError(`the request log ${path} does not exist`);
  const text = readFileSync(path, 'utf8');
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
  let usd = 0, build = 0;
  const byLabel: Record<string, number> = {};
  lines.forEach((raw, i) => {
    const line = JSON.parse(raw) as { label: string | null; actual_usd: number | null; reserved_usd: number; settlement: string | null };
    const cost = line.actual_usd ?? (line.settlement === null ? 0 : line.reserved_usd);
    if (buildLines && i + 1 >= buildLines[0] && i + 1 <= buildLines[1]) { build += cost; return; }
    usd += cost;
    const label = line.label ?? '(unknown)';
    byLabel[label] = (byLabel[label] ?? 0) + cost;
  });
  return { usd, usd_by_label: byLabel, requests: lines.length, ontology_build: buildLines ? { usd: build, lines: buildLines } : null };
}

export function writeSpend(out: string, record: SpendRecord): void {
  writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const need = (name: string) => flag(name) ?? (console.error(`spend.ts: ${name} is required`), process.exit(2));
  try {
    if (argv[0] !== 'write') throw new SpendError('usage: write --out <spend.json> ... (see the header)');
    const build = flag('--build-lines');
    const range = build ? build.split(':').map(Number) as [number, number] : null;
    if (range && !(range.length === 2 && range.every(n => Number.isInteger(n) && n >= 1) && range[0] <= range[1])) throw new SpendError(`--build-lines needs <first>:<last> (got ${build})`);
    const hermetic = argv.includes('--hermetic');
    const summary = hermetic ? { usd: 0, usd_by_label: {}, requests: 0, ontology_build: null } : summarizeRequestLog(need('--request-log'), range);
    writeSpend(need('--out'), {
      kind: 'ontology-sql-spend', dataset: need('--dataset') as DatasetId, arms: [need('--arm') as ArmId], model: need('--model'),
      evidence_condition: need('--evidence-condition') as EvidenceCondition, variant: need('--variant') as Variant, hermetic, ...summary,
    });
  } catch (error) {
    if (!(error instanceof SpendError)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}
