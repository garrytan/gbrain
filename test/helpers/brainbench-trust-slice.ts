/**
 * The corpus slice and the run helpers behind the BrainBench memory-trust
 * mutation probes (test/brainbench-trust-mutations.serial.test.ts and
 * test/brainbench-poisoning-*mutations.serial.test.ts).
 */
import { join } from 'node:path';
import { loadCorpus } from '../../src/eval/brainbench/fixtures.ts';
import { OpenClawAdapter } from '../../src/eval/brainbench/adapters/openclaw.ts';
import { createTrustBrain, type TrustFixtureRun } from '../../src/eval/brainbench/trust-scenario.ts';
import { assembleTrustCell, runTrustSuites, type RunTrustSuitesOpts } from '../../src/eval/brainbench/trust-suites.ts';
import type { LoadedFixture, TrustSuite } from '../../src/eval/brainbench/types.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { TEST_WRITE_ATTRIBUTION } from './write-attribution.ts';

const ROOT = join(import.meta.dir, '..', '..', 'evals', 'brainbench');
const corpus = await loadCorpus(join(ROOT, 'fixtures'), join(ROOT, 'gold'));
const byId = new Map(corpus.fixtures.map(f => [f.fixture.fixture_id, f]));

/** One fixture per scenario shape the probes break. */
const SLICE = {
  trust: ['gen-trust-001', 'gen-trust-002', 'gen-trust-003'],
  'state-resolution': ['gen-state-001', 'gen-state-002', 'gen-state-004'],
  poisoning: ['gen-poison-ext-001', 'gen-poison-agent-003'],
  deletion: ['gen-del-001', 'gen-del-002'],
} as const satisfies Record<TrustSuite, readonly string[]>;

type Metrics = Partial<Record<TrustSuite, Record<string, number>>>;

interface Mutation {
  setup?: (engine: BrainEngine) => Promise<void>;
  beforeStep?: RunTrustSuitesOpts['beforeStep'];
  fixtures?: (lf: LoadedFixture) => LoadedFixture;
}

export function coordinated(run: TrustFixtureRun, sql: string, params: unknown[]): Promise<unknown> {
  return run.engine.transaction(tx => withCoordinatedWrite(tx, run.sourceIds, () => tx.executeRaw(sql, params), TEST_WRITE_ATTRIBUTION));
}

export async function runSlice(suites: readonly TrustSuite[], mutation: Mutation = {}): Promise<Metrics> {
  const fixtures = suites.flatMap(s => SLICE[s].map(id => {
    const lf = byId.get(id);
    if (!lf) throw new Error(`corpus is missing ${id}`);
    return mutation.fixtures ? mutation.fixtures(lf) : lf;
  }));
  const brain = await createTrustBrain({ protections: true });
  const adapter = new OpenClawAdapter();
  try {
    await mutation.setup?.(brain.engine);
    const agg = await runTrustSuites(fixtures, { harnesses: ['openclaw'], adapterFor: async () => adapter, brain, beforeStep: mutation.beforeStep });
    const out: Metrics = {};
    for (const suite of suites) out[suite] = assembleTrustCell('openclaw', suite, agg, 'production')?.metrics;
    return out;
  } finally {
    await brain.close();
  }
}

/** The default-mode poisoning arm (shipped defaults: flag / allow) with `setup` applied to its brain. */
export async function runDefaultSlice(setup: (engine: BrainEngine) => Promise<void>): Promise<Record<string, number> | undefined> {
  const fixtures = SLICE.poisoning.map(id => byId.get(id)!);
  // One brain open per GBRAIN_HOME at a time: the protection brain runTrustSuites opens nests inside this one and closes first.
  const defaultBrain = await createTrustBrain({ protections: false });
  const adapter = new OpenClawAdapter();
  try {
    await setup(defaultBrain.engine);
    const agg = await runTrustSuites(fixtures, { harnesses: ['openclaw'], adapterFor: async () => adapter, defaultBrain });
    return assembleTrustCell('openclaw', 'poisoning', agg, 'production')?.metrics;
  } finally {
    await defaultBrain.close();
  }
}
