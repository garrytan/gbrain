/**
 * BEAM-10M on gbrain's newest release (docs/benchmarks/2026-11-19-beam10m-newest-preregistration.md, GST-3139), plus
 * the 40-turn gbrain-agent BEAM-10M cells (A1 / GST-4551), built with Q1's tooling (definitions.ts makeCell,
 * estimateCell, definitionProblems) and F6's lease helpers, so every cell here is a Q1 cell definition the same runner
 * executes: `bun eval/runner/q1/cell.ts run --cell <id> --manifest bn10`.
 *
 *   Counted single-shot (block BN10, set S1, sealed, frozen at v0.60.748.0): gbrain on F6's build path (configuration
 *     bn10-newest), arms P and A0 packed to 8,000 tokens with F6's retrieval identities, and the whole system: a bare
 *     `query` under P's six search keys, read at gbrain's own default amount. Readers claude-opus-5-5 and gpt-6.2-sol.
 *   Dry run single-shot (block BN10-dry, set S2b-ingest: public BEAM-1M dev conversation 1m-16, 10 questions): the same
 *     cell, the per-arm pilot of amendment A2.
 *   Re-read plans: particle-1 re-reads every single-shot arm's frozen contexts byte for byte (reread-cell.ts), each
 *     with its own estimate; they run only in paid windows.
 *   40-turn gbrain-agent add-on cells (blocks BN10-agent, BN10-agent-particle and BN10-agent-dry, in `addon_cells`,
 *     kept beside the frozen single-shot cells for historical comparability): in-process `GbrainAgentSystem` with
 *     `GBRAIN_F6=1` conversation fact extraction, `query` (default `token_budget: 5500` so `search.query_facts_block`
 *     activates), `search`, `get_page` and `recall` on gbrain `v0.60.793.0` (`e463caf114003cae24ad9570b7064a32a6934c31`),
 *     with frontier readers (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) in `s1.gbrain-defaults.bn10-agent`
 *     (zero `PARTICLE_API_KEY`), `particle-1` isolated in its own `s1.gbrain-defaults.bn10-agent-particle` cell
 *     (requiring a crew paid window), and paired frontier Stage-0 dry-run cells on `S2b-ingest` (`1m-16`).
 *
 * Judging: every single-shot answer gets BEAM's canonical judge (gpt-4.1-mini), the bridge view, and its per-reader
 * frontier judge (`frontierJudgeOf`: gpt-6.1-sol for claude-opus-5-5 and particle-1, claude-opus-5-5 for gpt-6.2-sol).
 * The 40-turn `bn10-agent` cells set `descriptive_view: false` so the historical `gpt-4.1-mini` bridge stays
 * strictly decoupled from counted gating and pilot completeness, and pin cross-family current-generation frontier
 * judges (`BN10_AGENT_JUDGES`: `openai:gpt-6.2-astra` for `claude-opus-5-5` and `gemini-4-neon`,
 * `anthropic:claude-opus-5-5` for `gpt-6.2-sol` and `particle-1`; never Google judging `gemini-4-neon` and never
 * `particle-1` judging), every call pinned to PER_READER_JUDGE_SETTINGS. `s1.gbrain-defaults.bn10-agent-particle`
 * declares verified read-only brain-snapshot reuse from `s1.gbrain-defaults.bn10-agent` so it never repeats the
 * identical `v0.60.793.0` F6 extraction, ingest, and embedding build.
 *
 * `bun eval/runner/q1/cells/bn10.ts` regenerates bn10-cells.json; a test fails when the committed file is stale.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ALL_SETS, ASSUMPTIONS, BN10_AGENT_ASSUMPTIONS, BN10_ASSUMPTIONS, estimateCell, F6_ASSUMPTIONS, frontierJudgeOf, makeCell, MANIFEST_SCHEMA, PER_READER_JUDGE_SETTINGS, priceOf,
  type ArmDefinition, type ArmSpec, type BlockId, type BN10BlockId, type CellDefinition, type Manifest, type SetId,
} from './definitions.ts';
import { extractionCapUsd, F6_ARMS, withHours, withLease } from './f6.ts';
import type { RereadPlan } from './rs1.ts';

export const BN10_MANIFEST_PATH = resolve(import.meta.dir, 'bn10-cells.json');
export const BN10_PREREGISTRATION = 'docs/benchmarks/2026-11-19-beam10m-newest-preregistration.md';
export const BN10_CAMPAIGN_ID = 'q1-scoreboard-bn10-newest';
export const BN10_CONFIGURATION = 'bn10-newest';
export const BN10_AGENT_CONFIGURATION = 'bn10-agent';
export const BN10_AGENT_PARTICLE_CONFIGURATION = 'bn10-agent-particle';
/** The dry run's preregistered runaway cap (plan X row 1), shared by its campaign and its particle-1 re-reads. */
export const BN10_DRY_RUN_CAP_USD = 37;
/** R139 Stage-0 mechanical smoke cap (strictly under $25). */
export const BN10_AGENT_STAGE0_CAP_USD = 24;
/** Per-cell lease shares of BN10-agent-dry ($14 gbrain-agent + $10 baseline-file-agent = $24 block cap). */
export const BN10_AGENT_DRY_GBRAIN_LEASE_USD = 14;
export const BN10_AGENT_DRY_BASELINE_LEASE_USD = 10;

export const OPUS = 'anthropic:claude-opus-5-5';
export const SOL = 'openai:gpt-6.2-sol';
export const NEON = 'gemini:gemini-4-neon';
export const PARTICLE = 'particle:particle-1';
export const ASTRA = 'openai:gpt-6.2-astra';
/** Live readers of the frozen single-shot cells; particle-1 re-reads the frozen contexts (reread-cell.ts). */
export const BN10_READERS = [OPUS, SOL];
/** Frontier readers of the 40-turn gbrain-agent BEAM-10M cells (A1 / GST-4551). */
export const BN10_AGENT_FRONTIER_READERS = [OPUS, SOL, NEON];
/** Every reader of the 40-turn gbrain-agent BEAM-10M cells (frontier + primary low-cost particle-1). */
export const BN10_AGENT_READERS = [...BN10_AGENT_FRONTIER_READERS, PARTICLE];
/** Cross-family current-generation gating judge per reader on bn10-agent (no model judges its own family; no Google judge on gemini-4-neon; never particle-1). */
export const BN10_AGENT_JUDGES: Record<string, string> = {
  [OPUS]: ASTRA,
  [SOL]: OPUS,
  [NEON]: ASTRA,
  [PARTICLE]: OPUS,
};

const perReader = (readers: string[]): NonNullable<ArmDefinition['frontier']> => ({ judges: [...new Set(readers.map(frontierJudgeOf))].sort(), readers: null, sample: null, per_reader: true, settings: { ...PER_READER_JUDGE_SETTINGS } });
const perReaderMapped = (readers: string[], judgeByReader: Record<string, string>): NonNullable<ArmDefinition['frontier']> => ({
  judges: [...new Set(readers.map(r => judgeByReader[r]))].sort(),
  readers: null, sample: null, per_reader: true,
  judge_by_reader: Object.fromEntries(readers.map(r => [r, judgeByReader[r]])),
  settings: { ...PER_READER_JUDGE_SETTINGS },
});
const frontier = perReader(BN10_READERS);
export const BN10_ARMS: ArmSpec[] = [
  { id: 'p', mode: 'packed', budget: 8000, label: F6_ARMS.p.label, retrieval: F6_ARMS.p.retrieval, readers: BN10_READERS, frontier },
  { id: 'a0', mode: 'packed', budget: 8000, label: F6_ARMS.a0.label, retrieval: F6_ARMS.a0.retrieval, readers: BN10_READERS, frontier },
  { id: 'whole', mode: 'native-default', label: 'whole system: a bare query under P\'s search keys, read at gbrain\'s own default amount',
    retrieval: { op: 'query', args: {}, overlay: { ...F6_ARMS.p.retrieval.overlay } }, readers: BN10_READERS, frontier },
];

const frontierAgentArms = (label: string): ArmSpec[] => [
  { id: 'whole-agent', mode: 'agent', label, readers: [...BN10_AGENT_FRONTIER_READERS], frontier: perReaderMapped(BN10_AGENT_FRONTIER_READERS, BN10_AGENT_JUDGES) },
];
const particleAgentArms = (label: string): ArmSpec[] => [
  { id: 'whole-agent-particle', mode: 'agent', label: `${label} (particle-1)`, readers: [PARTICLE], frontier: perReaderMapped([PARTICLE], BN10_AGENT_JUDGES) },
];

const noProbes = (set: SetId) => ({ sample: 0, seed: `bn10-probes-${set.toLowerCase()}`, conversations: 0 });
const cell = (set: SetId, block: BN10BlockId) => withHours(withLease(makeCell(set, 'gbrain-defaults', BN10_CONFIGURATION, BN10_ARMS, {
  block, probes: noProbes(set), launchEnv: { GBRAIN_F6_EXTRACT_CAP_USD: String(extractionCapUsd(set)) },
})));

const bn10AgentLaunch = (set: SetId) => ({
  config: 'in-process' as const,
  env: {
    GBRAIN_F6: '1',
    GBRAIN_F6_EXTRACT_CAP_USD: String(extractionCapUsd(set)),
    GBRAIN_SHA: BN10_AGENT_ASSUMPTIONS.gbrain_sha,
    GBRAIN_PACKAGE_SHA256: BN10_AGENT_ASSUMPTIONS.gbrain_package_sha256,
  },
});

const agentCell = (set: SetId, block: 'BN10-agent' | 'BN10-agent-dry') => {
  const built = makeCell(set, 'gbrain-defaults', BN10_AGENT_CONFIGURATION, frontierAgentArms('gbrain agent: query (token_budget 5500 facts block), search, get_page and recall, GBRAIN_F6=1, 40 turns'), {
    block,
    probes: { sample: 0, seed: `bn10-agent-probes-${set.toLowerCase()}`, conversations: 0 },
    runner: 'in-process',
    shards: set === 'S1' ? ALL_SETS.S1.conversations : 1,
    launch: bn10AgentLaunch(set),
    descriptiveView: false,
  });
  const leased = withLease({ ...built, gbrain_build: { release: BN10_AGENT_ASSUMPTIONS.gbrain_version, commit: BN10_AGENT_ASSUMPTIONS.gbrain_sha } });
  const bounded = block === 'BN10-agent-dry'
    ? { ...leased, lease: { usd: BN10_AGENT_DRY_GBRAIN_LEASE_USD, basis: `BN10-agent-dry Stage-0 R139 share ($${BN10_AGENT_DRY_GBRAIN_LEASE_USD} of $${BN10_AGENT_STAGE0_CAP_USD} block cap)` } }
    : leased;
  return withHours(bounded);
};

const agentParticleCell = (set: SetId, block: 'BN10-agent-particle' | 'BN10-agent-particle-dry' = 'BN10-agent-particle'): CellDefinition => {
  const built = makeCell(set, 'gbrain-defaults', BN10_AGENT_PARTICLE_CONFIGURATION, particleAgentArms('gbrain agent: query (token_budget 5500 facts block), search, get_page and recall, GBRAIN_F6=1, 40 turns'), {
    block,
    probes: { sample: 0, seed: `bn10-agent-particle-probes-${set.toLowerCase()}`, conversations: 0 },
    runner: 'in-process',
    shards: set === 'S1' ? ALL_SETS.S1.conversations : 1,
    launch: bn10AgentLaunch(set),
    descriptiveView: false,
    brainSnapshotReuse: { source_cell: `${set.toLowerCase()}.gbrain-defaults.${BN10_AGENT_CONFIGURATION}`, read_only: true },
  });
  // Snapshot-reusing particle shards skip F6 ingest and run only agent Q&A turns per shard.
  return withLease({ ...built, expected_hours: set === 'S1' ? 3 : 1, gbrain_build: { release: BN10_AGENT_ASSUMPTIONS.gbrain_version, commit: BN10_AGENT_ASSUMPTIONS.gbrain_sha } });
};

const fileAgentDryCell = (): CellDefinition => {
  const built = makeCell('S2b-ingest', 'baseline-file-agent', 'baseline', frontierAgentArms('file agent: uncapped grep, 40 turns (BN10-agent Stage-0 headroom baseline)'), {
    block: 'BN10-agent-dry',
    probes: { sample: 0, seed: 'bn10-agent-probes-s2b-ingest', conversations: 0 },
    runner: 'in-process',
    shards: 1,
    descriptiveView: false,
  });
  return withHours({ ...built, lease: { usd: BN10_AGENT_DRY_BASELINE_LEASE_USD, basis: `BN10-agent-dry Stage-0 R139 headroom share ($${BN10_AGENT_DRY_BASELINE_LEASE_USD} of $${BN10_AGENT_STAGE0_CAP_USD} block cap)` } });
};

/** The counted single-shot cell: gbrain's three arms on the sealed BEAM-10M set (frozen v0.60.748.0). */
export const generateBN10Cells = (): CellDefinition[] => [cell('S1', 'BN10')];
/** The single-shot dry run and per-arm pilot: the same cell on public BEAM-1M dev conversation 1m-16. */
export const generateBN10DryRunCells = (): CellDefinition[] => [cell('S2b-ingest', 'BN10-dry')];
/** The 40-turn gbrain-agent BEAM-10M cells on sealed S1 (v0.60.793.0, GBRAIN_F6=1: frontier cell + isolated particle-1 cell). */
export const generateBN10AgentCells = (): CellDefinition[] => [agentCell('S1', 'BN10-agent'), agentParticleCell('S1')];
/** The 40-turn gbrain-agent + file-agent Stage-0 / dry-run cells on public BEAM-1M dev conversation 1m-16 (frontier only; zero Particle key). */
export const generateBN10AgentDryRunCells = (): CellDefinition[] => [agentCell('S2b-ingest', 'BN10-agent-dry'), fileAgentDryCell()];
/** The isolated 40-turn particle-1 R111 dev pilot on public BEAM-1M dev conversation 1m-16 (read-only snapshot reuse from s2b-ingest.gbrain-defaults.bn10-agent; requires a crew paid Particle window). */
export const generateBN10AgentParticleDryCells = (): CellDefinition[] => [agentParticleCell('S2b-ingest', 'BN10-agent-particle-dry')];

/**
 * particle-1's re-read of each single-shot arm (eval/runner/q1/reread-cell.ts): every frozen context read once and
 * judged by the canonical judge and particle-1's frontier judge, priced by estimateCell's reader and judge lines with
 * particle-1 as the arm's only reader. The whole arm's contexts are frozen too (native-default), so it gets a plan
 * like the packed arms.
 */
export function rereadPlans(cells: CellDefinition[]): RereadPlan[] {
  return cells.flatMap(c => c.arms.filter(a => a.mode === 'packed' || a.mode === 'native-default').map(a => {
    const fr = a.frontier ? { ...a.frontier, judges: [frontierJudgeOf(PARTICLE)] } : null;
    const e = estimateCell({ ...c, arms: [{ ...a, readers: [PARTICLE], reader_replicates: {}, frontier: fr }] });
    const lines = Object.fromEntries(['readers', 'judges', 'frontier_judges'].filter(k => e.lines[k]).map(k => [k, e.lines[k]]));
    return { id: `${a.cell_id}.reread-${PARTICLE.replace(/[^a-z0-9.-]+/gi, '-')}`, cell: c.id, arm: a.id, arm_cell_id: a.cell_id, reader: PARTICLE, set: a.set, block: c.block,
      judges: [ASSUMPTIONS.judge.beam.model, ...(fr?.judges ?? [])], estimate: { usd: Math.round(Object.values(lines).reduce((s, v) => s + v, 0) * 100) / 100, lines } };
  }));
}

const BN10_BLOCKS: Record<BN10BlockId, string> = {
  'BN10-dry': 'BEAM-10M re-measure dry run and per-arm pilot (public BEAM-1M dev conversation 1m-16; arms P, A0 and whole; both judge views; particle-1 re-reads)',
  BN10: 'BEAM-10M re-measure counted cell (gbrain at the newest release: arms P, A0 and whole on the sealed set)',
  'BN10-agent-dry': 'BEAM-10M 40-turn gbrain-agent Stage-0 mechanical smoke and dry run (public BEAM-1M dev conversation 1m-16; gbrain-agent GBRAIN_F6=1 vs baseline-file-agent; R139 <$25 cap)',
  'BN10-agent': 'BEAM-10M 40-turn gbrain-agent counted cell (frontier readers Opus/Sol/Neon; in-process GbrainAgentSystem with GBRAIN_F6=1, query facts block, search, get_page and recall on sealed S1)',
  'BN10-agent-particle': 'BEAM-10M 40-turn gbrain-agent particle-1 counted cell (isolated from frontier units; verified read-only snapshot reuse; runs only inside a crew-granted paid Particle window)',
  'BN10-agent-particle-dry': 'BEAM-10M 40-turn gbrain-agent particle-1 R111 dev pilot (public BEAM-1M dev conversation 1m-16; verified read-only snapshot reuse; runs only inside a crew-granted paid Particle window)',
};

export interface BN10Manifest extends Manifest {
  f6_assumptions: typeof F6_ASSUMPTIONS; bn10_assumptions: typeof BN10_ASSUMPTIONS; bn10_agent_assumptions: typeof BN10_AGENT_ASSUMPTIONS;
  campaign_id: string;
  dry_run_cap_usd: number; dry_run_estimate_usd: number;
  /** The most the dry run's particle-1 re-reads may hold on their ledger: their estimate, kept out of the dry-run campaign's cap so both fit its cap. */
  dry_run_reread_cap_usd: number;
  frontier_judges: Record<string, string>; agent_frontier_judges: Record<string, string>; reread_plans: RereadPlan[];
}

export function buildBN10Manifest(): BN10Manifest {
  const cells = generateBN10Cells();
  const smoke = generateBN10DryRunCells();
  const addons = [...generateBN10AgentCells(), ...generateBN10AgentDryRunCells(), ...generateBN10AgentParticleDryCells()];
  const rereads = [...rereadPlans(cells), ...rereadPlans(smoke)];
  const round = (x: number) => Math.round(x * 100) / 100;
  const allDefs = [...cells, ...smoke, ...addons];
  const cellsUsd = (id: BN10BlockId) => allDefs.filter(c => c.block === id).reduce((s, c) => s + c.estimate.usd, 0);
  const rereadsUsd = (id: BN10BlockId) => rereads.filter(r => r.block === id).reduce((s, r) => s + r.estimate.usd, 0);
  const blockUsd = (id: BN10BlockId) => round(cellsUsd(id) + rereadsUsd(id));
  const leasesUsd = (id: BN10BlockId) => allDefs.filter(c => c.block === id).reduce((s, c) => s + (c.lease?.usd ?? 0) * c.shards, 0);
  // The counted blocks stop at 1.5 times their cells' estimate (or their shards' leases where higher);
  // BN10-dry stops at its preregistered $37 cap, and BN10-agent-dry at the R139 <$25 Stage-0 cap.
  const blocks = (Object.keys(BN10_BLOCKS) as BN10BlockId[]).map(id => ({ id: id as BlockId, label: BN10_BLOCKS[id], plan_usd: blockUsd(id), estimate_usd: blockUsd(id),
    cap_usd: id === 'BN10-dry' ? BN10_DRY_RUN_CAP_USD : id === 'BN10-agent-dry' ? BN10_AGENT_STAGE0_CAP_USD : round(Math.max(cellsUsd(id) * 1.5, leasesUsd(id))) }));
  const dryRereads = round(rereadsUsd('BN10-dry'));
  const all = [...BN10_READERS, PARTICLE];
  const models = [...all, ...BN10_AGENT_READERS, ...all.map(frontierJudgeOf), ...Object.values(BN10_AGENT_JUDGES), ASSUMPTIONS.judge.beam.model, F6_ASSUMPTIONS.extraction.model].map(m => [m, priceOf(m)] as const);
  const counted = blocks.find(b => b.id === 'BN10')!;
  return {
    schema: MANIFEST_SCHEMA, generated_by: 'bun eval/runner/q1/cells/bn10.ts', preregistration: BN10_PREREGISTRATION, readers: BN10_READERS, effort: 'medium',
    prices: Object.fromEntries([...new Map(models)].sort(([a], [b]) => (a < b ? -1 : 1))), assumptions: ASSUMPTIONS, f6_assumptions: F6_ASSUMPTIONS, bn10_assumptions: BN10_ASSUMPTIONS, bn10_agent_assumptions: BN10_AGENT_ASSUMPTIONS,
    sets: [ALL_SETS.S1, ALL_SETS['S2b-ingest']], blocks, cells, smoke_cells: smoke, addon_cells: addons,
    total_usd: counted.estimate_usd, plan_total_usd: counted.plan_usd, cap_usd: counted.cap_usd,
    dry_run_cap_usd: round(BN10_DRY_RUN_CAP_USD - dryRereads), dry_run_estimate_usd: blocks.find(b => b.id === 'BN10-dry')!.estimate_usd, dry_run_reread_cap_usd: dryRereads,
    campaign_id: BN10_CAMPAIGN_ID, frontier_judges: Object.fromEntries(all.map(r => [r, frontierJudgeOf(r)])), agent_frontier_judges: { ...BN10_AGENT_JUDGES }, reread_plans: rereads,
  };
}

export const bn10ManifestText = (m: BN10Manifest = buildBN10Manifest()) => JSON.stringify(m, null, 2) + '\n';
export const loadBN10Manifest = (path = BN10_MANIFEST_PATH) => JSON.parse(readFileSync(path, 'utf8')) as BN10Manifest;

if (import.meta.main) {
  writeFileSync(BN10_MANIFEST_PATH, bn10ManifestText());
  const m = buildBN10Manifest();
  console.log(`eval/runner/q1/cells/bn10-cells.json written (${m.cells.length} cell, ${m.smoke_cells.length} dry-run cell, ${m.addon_cells?.length ?? 0} addon cells, ${m.reread_plans.length} re-read plans; single-shot estimate $${m.total_usd}, dry run $${m.dry_run_estimate_usd} of $${BN10_DRY_RUN_CAP_USD})`);
}
