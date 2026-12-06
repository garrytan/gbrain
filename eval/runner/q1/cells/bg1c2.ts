/**
 * BG1-C2 cell definitions: fresh 40-world sealed changing-facts confirmation on gbrain v0.60.809.0
 * (docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md).
 *
 *   Counted (set BG1C2, sealed, first 40 kept worlds from slots bg1-101 to bg1-166, 64 questions each):
 *     gbrain pinned at v0.60.809.0 (rs1-stable / GBRAIN_F6=1, arm P retrieval), ext-memory-bank (recipe),
 *     and ext-extract-first (common), all at 8,000 tokens. Each live cell runs claude-opus-5-5 (effort medium)
 *     and freezes contexts.ndjson in 8 launch units of 5 kept worlds (Half 1: units 0-3, Half 2: units 4-7).
 *   Smoke (block BG1C2-smoke, set BG1C2-dev1): the same three cells on bg1-dev-01 plus all three frozen-context
 *     re-reads, serving as each arm's R111 pilot.
 *   Re-read plans: particle:particle-1, openai:gpt-6.2-sol, and gemini:gemini-4-neon each re-read every row's
 *     byte-identical frozen contexts via reread-cell.ts --manifest bg1c2 --half 1|2.
 *   Judging: cross-family gating judge per reader (definitions.ts bg1c2JudgeOf: openai:gpt-6.2-astra for
 *     claude-opus-5-5, particle-1, and gemini-4-neon; anthropic:claude-opus-5-5 for gpt-6.2-sol), pinned to
 *     PER_READER_JUDGE_SETTINGS with descriptive_view false.
 *
 * Built dynamically from per-unit rates (like weekly-line.ts) so no program-level dollar total is committed in git (R79).
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { reservationUsd } from '../../budget-ledger.ts';
import { BG1C2_CAMPAIGN, BG1C2_FIRST_HALF_UNITS, BG1C2_KEPT_UNITS } from '../../memory-qa/bg1-names.ts';
import {
  ALL_SETS, ASSUMPTIONS, BG1_MEASURED, BG1C2_JUDGE_BY_READER, BG1C2_SETS, bg1c2JudgeOf, bg1ReadUsd, F6_ASSUMPTIONS, f6ExtractionLedgerUsd, makeCell, MANIFEST_SCHEMA,
  PER_READER_JUDGE_SETTINGS, READER_TOKENS_EXTRA,
  type ArmDefinition, type ArmSpec, type BG1C2BlockId, type BG1C2SetId, type BlockId, type CellDefinition, type CellEstimate, type Manifest, type SetId,
} from './definitions.ts';
import { listPrice, OPUS, PARTICLE, stage1SmokeLeaseUsd, type RereadPlan } from './bg1.ts';
import { BG1C_RATES, BG1C_SOL, BG1C_WORLD_RATIO } from './bg1c.ts';
import { F6_ARMS, peakReservationUsd } from './f6.ts';

export const BG1C2_PREREGISTRATION = 'docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md';
export const BG1C2_GBRAIN_BUILD = { release: 'v0.60.809.0', commit: '2006bf8fa90e10c44f173e8a0519f7d5f7966708' } as const;
export const BG1C2_GBRAIN_LAUNCH: NonNullable<CellDefinition['launch']> = {
  env: { GBRAIN_BUN_IMAGE: 'oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4', GBRAIN_F6: '1', GBRAIN_SHA: BG1C2_GBRAIN_BUILD.commit },
  config: 'recipe',
};
export const BG1C2_NEON = 'gemini:gemini-4-neon';
/** Live reader per cell; the other three R54 readers re-read the byte-identical frozen contexts via reread-cell.ts. */
export const BG1C2_READERS: readonly string[] = [OPUS];
export const BG1C2_REREAD_READERS: readonly string[] = [PARTICLE, BG1C_SOL, BG1C2_NEON];
export const BG1C2_ALL_READERS: readonly string[] = [OPUS, PARTICLE, BG1C_SOL, BG1C2_NEON];

/**
 * Per-unit rates for cell sizing and leases:
 *   - row_usd_per_world: ingest + live Opus read + gpt-6.2-astra grading (gbrain measured on dev20 v0.60.809.0; comparators from BG1-C dev runs adjusted for gpt-6.2-astra's 20% lower list price vs gpt-6-astra);
 *   - reread per-answer read and gating-judge rates for particle-1, gpt-6.2-sol, and gemini-4-neon.
 */
export const BG1C2_RATES = {
  mint_usd_per_world: BG1C_RATES.mint_usd_per_world,
  row_usd_per_world: {
    'gbrain-defaults:rs1-stable': 3.42,
    'ext-memory-bank:recipe': 3.14,
    'ext-extract-first:common': 6.63,
  } as Record<string, number>,
  read_usd_per_answer: {
    [PARTICLE]: BG1C_RATES.particle_read_usd_per_answer,
    [BG1C_SOL]: bg1ReadUsd(BG1C_SOL, 8000),
    [BG1C2_NEON]: bg1ReadUsd(BG1C2_NEON, 8000),
  } as Record<string, number>,
  judge_usd_per_answer: {
    'openai:gpt-6.2-astra': BG1_MEASURED.judge_usd_per_call['openai:gpt-6-astra'] * 0.8,
    [OPUS]: BG1_MEASURED.judge_usd_per_call[OPUS],
  } as Record<string, number>,
};

const round = (x: number) => Math.round(x * 100) / 100;
const estimateOf = (lines: Record<string, number>): CellEstimate => ({
  usd: round(Object.values(lines).reduce((s, v) => s + v, 0)),
  lines: Object.fromEntries(Object.entries(lines).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, round(v)])),
});

export function bg1c2Estimate(def: Pick<CellDefinition, 'set' | 'system' | 'configuration'>): CellEstimate {
  const s = ALL_SETS[def.set], row = BG1C2_RATES.row_usd_per_world[`${def.system}:${def.configuration}`];
  if (!(row > 0)) throw new Error(`BG1-C2 has no per-world rate for ${def.system}:${def.configuration}`);
  return estimateOf({ row_dev_rate: s.conversations * row });
}

export function bg1c2Lease(c: CellDefinition): CellDefinition {
  const L = F6_ASSUMPTIONS.lease;
  const judges = c.arms.flatMap(a => (a.frontier?.settings ? a.frontier.judges.map(j => ({
    usd: reservationUsd({ provider: j.split(':')[0], model: j.split(':')[1], kind: 'chat', ...listPrice(j), inputTokens: L.judge_bytes + 64, maxOutputTokens: a.frontier!.settings!.max_tokens }),
    by: `judge ${j} at ${a.frontier!.settings!.max_tokens} output tokens`,
  })) : []));
  const peak = [peakReservationUsd(c), ...judges].reduce((a, b) => (b.usd > a.usd ? b : a));
  const peakUsd = Math.round(peak.usd * 10_000) / 10_000;
  const largest = c.estimate.usd / c.shards + c.estimate.lines.row_dev_rate / ALL_SETS[c.set].conversations * (BG1C_WORLD_RATIO - 1);
  return { ...c, lease: { usd: Math.ceil((largest * L.margin + 2 * peakUsd) * 100) / 100, basis: `BG1-C2: largest shard (${largest.toFixed(2)}, one world at ${BG1C_WORLD_RATIO}x mean) x ${L.margin} plus 2x peak reservation (${peakUsd}, ${peak.by})` } };
}

function withBg1c2Hours(c: CellDefinition): CellDefinition {
  const s = ALL_SETS[c.set];
  const whole = BG1_MEASURED.hours_per_mtok[`${c.system}:${c.configuration}`] * s.corpus_tokens / 1e6;
  return { ...c, expected_hours: Math.max(c.expected_hours, Math.ceil(whole / c.shards + whole / s.conversations * (BG1C_WORLD_RATIO - 1))) };
}

const extractionCapUsd = (set: BG1C2SetId) => {
  const s = ALL_SETS[set];
  return Math.max(1, Math.ceil(F6_ASSUMPTIONS.extraction_cap_multiple * f6ExtractionLedgerUsd(s.corpus_tokens / s.conversations * BG1C_WORLD_RATIO)));
};

const perReader = (): NonNullable<ArmDefinition['frontier']> => ({
  judges: [...new Set(BG1C2_READERS.map(bg1c2JudgeOf))].sort(),
  readers: null,
  sample: null,
  per_reader: true,
  judge_by_reader: { ...BG1C2_JUDGE_BY_READER },
  settings: { ...PER_READER_JUDGE_SETTINGS },
});
const p = (): ArmSpec => ({ id: 'p', mode: 'packed', budget: 8000, label: F6_ARMS.p.label, retrieval: F6_ARMS.p.retrieval, readers: [...BG1C2_READERS], frontier: perReader() });
const b8 = (): ArmSpec => ({ id: 'component-b8000', mode: 'packed', budget: 8000, label: 'component, 8,000 tokens', readers: [...BG1C2_READERS], frontier: perReader() });
const noProbes = (set: SetId) => ({ sample: 0, seed: `bg1c2-probes-${set.toLowerCase()}`, conversations: 0 });

const cell = (set: BG1C2SetId, system: string, configuration: string, arm: ArmSpec): CellDefinition => {
  const counted = set === 'BG1C2';
  const made = makeCell(set, system, configuration, [arm], {
    probes: noProbes(set), ...(counted ? { keptUnits: BG1C2_KEPT_UNITS } : {}),
    ...(system === 'gbrain-defaults' ? { launch: BG1C2_GBRAIN_LAUNCH, launchEnv: { GBRAIN_F6_EXTRACT_CAP_USD: String(extractionCapUsd(set)) } } : {}),
  });
  const def: CellDefinition = { ...made, ...(counted ? { canonical_instrument: 'bg1' } : {}), descriptive_view: false };
  return bg1c2Lease(withBg1c2Hours({ ...def, estimate: bg1c2Estimate(def) }));
};

const rows = (set: BG1C2SetId) => [
  cell(set, 'gbrain-defaults', 'rs1-stable', p()),
  cell(set, 'ext-memory-bank', 'recipe', b8()),
  cell(set, 'ext-extract-first', 'common', b8()),
];

export const generateBG1C2Cells = (): CellDefinition[] => rows('BG1C2');
export const generateBG1C2SmokeCells = (): CellDefinition[] => rows('BG1C2-dev1');

export interface BG1C2RereadPlan extends RereadPlan {
  half: 1 | 2 | null;
  units: number[];
}

export function bg1c2RereadPlans(cells: CellDefinition[]): BG1C2RereadPlan[] {
  const parts = (c: CellDefinition): Array<{ half: 1 | 2 | null; units: number[] }> => {
    const all = Array.from({ length: c.shards }, (_, i) => i);
    return c.kept_units ? [{ half: 1, units: all.slice(0, BG1C2_FIRST_HALF_UNITS) }, { half: 2, units: all.slice(BG1C2_FIRST_HALF_UNITS) }] : [{ half: null, units: all }];
  };
  return cells.flatMap(c => c.arms.flatMap(a => BG1C2_REREAD_READERS.flatMap(reader => parts(c).map(({ half, units }) => {
    const s = ALL_SETS[c.set];
    const worlds = c.kept_units ? Math.min(s.conversations, (units[units.length - 1] + 1) * c.kept_units) - units[0] * c.kept_units : s.conversations;
    const answers = worlds * s.questions / s.conversations;
    const judge = bg1c2JudgeOf(reader);
    return {
      id: `${a.cell_id}.reread-${reader.replace(/[^a-z0-9.-]+/gi, '-')}${half ? `.h${half}` : ''}`,
      cell: c.id, arm: a.id, arm_cell_id: a.cell_id, reader, set: a.set, block: c.block, half, units,
      judges: [judge],
      estimate: estimateOf({
        readers: answers * BG1C2_RATES.read_usd_per_answer[reader],
        frontier_judges: answers * BG1C2_RATES.judge_usd_per_answer[judge],
      }),
    };
  }))));
}

const BG1C2_BLOCKS: Record<BG1C2BlockId, string> = {
  'BG1C2-smoke': 'BG1-C2 smoke on bg1-dev-01 (3 rows live Opus + particle-1, gpt-6.2-sol, gemini-4-neon re-reads), R111 pilot',
  BG1C2: 'BG1-C2 counted cells on first 40 kept worlds (slots bg1-101 to bg1-166) and 3-reader frozen-context re-reads by half',
};

export interface BG1C2Manifest extends Manifest {
  campaign_id: string;
  gbrain_build: typeof BG1C2_GBRAIN_BUILD;
  bg1c2_rates: typeof BG1C2_RATES;
  reader_tokens_extra: typeof READER_TOKENS_EXTRA;
  bg1_measured: typeof BG1_MEASURED;
  f6_assumptions: typeof F6_ASSUMPTIONS;
  frontier_judges: Record<string, string>;
  reread_plans: BG1C2RereadPlan[];
  halves: { first: string[]; second: string[] };
}

export function buildBG1C2Manifest(): BG1C2Manifest {
  const cells = generateBG1C2Cells(), smoke = generateBG1C2SmokeCells();
  const rereads = [...bg1c2RereadPlans(cells), ...bg1c2RereadPlans(smoke)];
  const cellsUsd = (id: BG1C2BlockId) => [...cells, ...smoke].filter(c => c.block === id).reduce((s, c) => s + c.estimate.usd, 0);
  const blockUsd = (id: BG1C2BlockId) => round(cellsUsd(id) + rereads.filter(r => r.block === id).reduce((s, r) => s + r.estimate.usd, 0));
  const capUsd = (id: BG1C2BlockId) => (id === 'BG1C2-smoke' ? Math.ceil(Math.max(1.5 * blockUsd(id), stage1SmokeLeaseUsd(smoke))) : round(Math.max(1.5 * cellsUsd(id), cells.reduce((s, c) => s + c.lease!.usd * c.shards, 0))));
  const blocks = (Object.keys(BG1C2_BLOCKS) as BG1C2BlockId[]).map(id => ({ id: id as BlockId, label: BG1C2_BLOCKS[id], plan_usd: blockUsd(id), estimate_usd: blockUsd(id), cap_usd: capUsd(id) }));
  const units = (first: boolean) => cells.flatMap(c => Array.from({ length: c.shards }, (_, i) => i).filter(i => (i < BG1C2_FIRST_HALF_UNITS) === first).map(i => `${c.id}.c${i}`));
  const models = [...BG1C2_ALL_READERS, ...Object.values(BG1C2_JUDGE_BY_READER), F6_ASSUMPTIONS.extraction.model];
  const counted = blocks.find(b => b.id === 'BG1C2')!;
  return {
    schema: MANIFEST_SCHEMA, generated_by: 'bun eval/runner/q1/cells/bg1c2.ts', preregistration: BG1C2_PREREGISTRATION,
    readers: [...BG1C2_READERS], effort: 'medium',
    prices: Object.fromEntries([...new Set(models)].sort().map(m => { const { input, output, cache_read, cache_write } = listPrice(m); return [m, { input, output, ...(cache_read !== undefined ? { cache_read } : {}), ...(cache_write !== undefined ? { cache_write } : {}) }]; })),
    assumptions: ASSUMPTIONS, f6_assumptions: F6_ASSUMPTIONS, bg1_measured: BG1_MEASURED, reader_tokens_extra: READER_TOKENS_EXTRA, bg1c2_rates: BG1C2_RATES,
    sets: Object.values(BG1C2_SETS), blocks, cells, smoke_cells: smoke,
    total_usd: counted.estimate_usd, plan_total_usd: counted.plan_usd, cap_usd: counted.cap_usd,
    campaign_id: BG1C2_CAMPAIGN, gbrain_build: { ...BG1C2_GBRAIN_BUILD },
    frontier_judges: { ...BG1C2_JUDGE_BY_READER }, reread_plans: rereads,
    halves: { first: units(true), second: units(false) },
  };
}

export const bg1c2ManifestText = (m: BG1C2Manifest = buildBG1C2Manifest()) => JSON.stringify(m, null, 2) + '\n';

if (import.meta.main) {
  const i = process.argv.indexOf('--out'), out = i >= 0 ? process.argv[i + 1] : undefined;
  if (!out) { console.error('usage: bun eval/runner/q1/cells/bg1c2.ts --out <scratch path outside repo>'); process.exit(2); }
  const m = buildBG1C2Manifest();
  writeFileSync(resolve(out), bg1c2ManifestText(m));
  console.log(`${out} written (${m.cells.length} cells, ${m.smoke_cells.length} smoke cells, ${m.reread_plans.length} re-read plans)`);
}
