import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BN10_AGENT_ASSUMPTIONS, BN10_ASSUMPTIONS, definitionProblems, estimateCell, frontierJudgesFor, PER_READER_JUDGE_SETTINGS, policyKey, type CellDefinition } from '../../eval/runner/q1/cells/definitions.ts';
import { ASTRA, BN10_AGENT_CONFIGURATION, BN10_AGENT_DRY_BASELINE_LEASE_USD, BN10_AGENT_DRY_GBRAIN_LEASE_USD, BN10_AGENT_PARTICLE_CONFIGURATION, BN10_AGENT_STAGE0_CAP_USD, BN10_DRY_RUN_CAP_USD, BN10_MANIFEST_PATH, bn10ManifestText, buildBN10Manifest, NEON, OPUS, PARTICLE, SOL } from '../../eval/runner/q1/cells/bn10.ts';
import { campaignManifest, cellUsesParticle, findCell, loadCellManifest, runCell, runUpstreamOptions } from '../../eval/runner/q1/cell.ts';
import type { Corpus, MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import type { ChatLike, ChatResult } from '../../eval/runner/memory-qa/qa-v2.ts';
import type { PublicQuestion, RetrievalPolicy } from '../../eval/runner/systems/types.ts';
import { FakeMemorySystem } from '../../eval/runner/systems/fake.ts';

const ROOT = join(import.meta.dir, '..', '..');
const KINDS = new Set((JSON.parse(readFileSync(join(ROOT, 'eval/systems/kinds.json'), 'utf8')) as { kinds: Array<{ id: string }> }).kinds.map(k => k.id));
const m = buildBN10Manifest();
const f6p = (id: string) => JSON.parse(readFileSync(join(ROOT, 'eval/runner/q1/cells/f6-cells.json'), 'utf8')).cells.find((c: CellDefinition) => c.id === 's1.gbrain-defaults.f6-master').arms.find((a: { id: string }) => a.id === id);

describe('bn10-cells.json', () => {
  test('the committed manifest is what bn10.ts generates, and --manifest bn10 loads it', () => {
    expect(readFileSync(BN10_MANIFEST_PATH, 'utf8')).toBe(bn10ManifestText(m));
    expect(loadCellManifest('bn10').cells.map(c => c.id)).toEqual(m.cells.map(c => c.id));
  });

  test('one counted cell on S1 and one dry-run cell on 1m-16, each with arms P, A0 and whole read by claude-opus-5-5 and gpt-6.2-sol', () => {
    expect(m.cells.map(c => c.id)).toEqual(['s1.gbrain-defaults.bn10-newest']);
    expect(m.smoke_cells.map(c => c.id)).toEqual(['s2b-ingest.gbrain-defaults.bn10-newest']);
    for (const c of [...m.cells, ...m.smoke_cells]) {
      expect(definitionProblems(c, KINDS)).toEqual([]);
      expect(c.arms.map(a => [a.id, a.mode, a.policy, a.budget, a.readers])).toEqual([
        ['p', 'packed', 'fixed-evidence', 8000, [OPUS, SOL]], ['a0', 'packed', 'fixed-evidence', 8000, [OPUS, SOL]], ['whole', 'native-default', 'vendor-default', null, [OPUS, SOL]]]);
      expect(c.launch?.env.GBRAIN_F6).toBe('1');
      expect(Number(c.launch?.env.GBRAIN_F6_EXTRACT_CAP_USD)).toBeGreaterThan(0);
    }
    expect(m.cells[0].shards).toBe(10);
  });

  test('the stack runs the gbrain commit its counted runs froze, v0.60.748.0, wherever package.json has since moved', () => {
    expect(BN10_ASSUMPTIONS).toMatchObject({ gbrain_sha: '7f162344652afc725793dd476945716e09d26104', gbrain_version: 'v0.60.748.0' });
    for (const c of [...m.cells, ...m.smoke_cells]) expect(c.launch?.env.GBRAIN_SHA).toBe(BN10_ASSUMPTIONS.gbrain_sha);
  });

  test('P and A0 carry F6\'s retrieval identities; whole is a bare query under P\'s six search keys', () => {
    const [p, a0, whole] = m.cells[0].arms;
    expect([p.retrieval, a0.retrieval]).toEqual([f6p('p').retrieval, f6p('a0').retrieval]);
    expect(whole.retrieval).toEqual({ op: 'query', args: {}, overlay: f6p('p').retrieval.overlay });
    expect(policyKey(whole)).toMatch(/^vendor-default@query-[0-9a-f]{12}$/);
    expect(new Set(m.cells[0].arms.map(policyKey)).size).toBe(3);
  });

  test('a native-default identity still needs an F6 stack, and an agent arm still carries none', () => {
    const noF6 = structuredClone(m.cells[0]) as CellDefinition;
    noF6.launch!.env.GBRAIN_F6 = '0';
    expect(definitionProblems(noF6, KINDS).join(' ')).toContain('a retrieval identity runs only on a gbrain-defaults stack started with GBRAIN_F6=1');
    const agent = structuredClone(m.cells[0]) as CellDefinition;
    agent.arms[2].mode = 'agent';
    expect(definitionProblems(agent, KINDS).join(' ')).toContain('only packed, retrieval-only and native-default arms carry a retrieval identity');
  });

  test('each arm is judged by the reader\'s other family, and particle-1 re-reads every arm, whole included', () => {
    for (const a of [...m.cells, ...m.smoke_cells].flatMap(c => c.arms)) {
      expect(a.frontier?.per_reader).toBe(true);
      expect(a.frontier?.settings).toEqual(PER_READER_JUDGE_SETTINGS);
      expect(frontierJudgesFor(a, OPUS)).toEqual(['openai:gpt-6.1-sol']);
      expect(frontierJudgesFor(a, SOL)).toEqual(['anthropic:claude-opus-5-5']);
    }
    expect(m.frontier_judges).toEqual({ [OPUS]: 'openai:gpt-6.1-sol', [SOL]: 'anthropic:claude-opus-5-5', [PARTICLE]: 'openai:gpt-6.1-sol' });
    expect(m.reread_plans.map(p => [p.arm_cell_id, p.reader, p.judges])).toEqual(['s1.gbrain-defaults.bn10-newest', 's2b-ingest.gbrain-defaults.bn10-newest']
      .flatMap(c => ['p', 'a0', 'whole'].map(a => [`${c}.${a}`, PARTICLE, ['openai:gpt-4.1-mini', 'openai:gpt-6.1-sol']])));
  });

  test('the dry run and its re-reads fit the preregistered dry-run cap together', () => {
    expect(m.dry_run_cap_usd + m.dry_run_reread_cap_usd).toBeCloseTo(BN10_DRY_RUN_CAP_USD, 2);
    expect(m.dry_run_estimate_usd).toBeLessThanOrEqual(BN10_DRY_RUN_CAP_USD);
    expect(m.smoke_cells.reduce((s, c) => s + c.lease!.usd * c.shards, 0)).toBeLessThanOrEqual(m.dry_run_cap_usd);
  });
});

describe('the whole arm\'s identity on the runner', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bn10-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const raw = JSON.parse(readFileSync(join(ROOT, 'test/eval/fixtures/q1-cell/locomo-shaped.json'), 'utf8')) as { conversations: Corpus['conversations']; questions: MemoryQuestion[] };
  const corpus: Corpus = { benchmark: 'fixture', conversations: raw.conversations, questions: raw.questions, source: { name: 'LoCoMo-shaped fixture (invented)', files: [{ path: 'test/eval/fixtures/q1-cell/locomo-shaped.json', sha256: 'fixture' }], revision: 'r' } } as Corpus;
  const chat = (text: string): ChatLike => ({ async chat(): Promise<ChatResult> { return { text, input_tokens: 10, output_tokens: 5, cached: false, finish: null, usage: null, response_model: null, attempt_errors: [] }; } });
  class Recording extends FakeMemorySystem {
    calls: Array<{ name: string; mode: string; settings: unknown }> = [];
    async retrieve(ns: string, q: PublicQuestion, p: RetrievalPolicy) { this.calls.push({ name: p.name, mode: p.mode, settings: p.settings }); return super.retrieve(ns, q, { ...p, settings: {} }); }
  }

  test('whole retrieves as vendor-default with a bare query and P\'s overlay; P keeps fixed-evidence', async () => {
    const cell = m.smoke_cells[0];
    const { only_conversations: _, ...rest } = cell;
    const base = { ...rest, selection: { kind: 'all' as const }, shards: 1, arms: cell.arms.filter(a => a.id !== 'a0').map(a => ({ ...a, readers: [OPUS], frontier: null })) };
    const def: CellDefinition = { ...base, estimate: estimateCell(base) };
    const system = new Recording();
    await runCell(def, { out: join(tmp, 'whole'), probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus, system, reader: chat('The history does not say.'), judge: chat('no') });
    const [p, whole] = def.arms;
    const of = (a: typeof p) => system.calls.filter(c => c.name === `fake:${policyKey(a)}`);
    expect(of(whole).length).toBeGreaterThan(0);
    expect(new Set(of(whole).map(c => c.mode))).toEqual(new Set(['vendor-default']));
    expect(of(whole)[0].settings).toEqual({ op: 'query', args: {}, overlay: p.retrieval!.overlay });
    expect(new Set(of(p).map(c => c.mode))).toEqual(new Set(['fixed-evidence']));
  });
});

describe('40-turn gbrain-agent BEAM-10M cells (bn10-agent)', () => {
  test('addon_cells isolates particle-1 in its own cell, keeps frontier cells free of PARTICLE_API_KEY, and fits BN10-agent-dry leases inside the $24 block cap', () => {
    const addons = m.addon_cells ?? [];
    expect(addons.map(c => c.id)).toEqual([
      's1.gbrain-defaults.bn10-agent',
      's1.gbrain-defaults.bn10-agent-particle',
      's2b-ingest.gbrain-defaults.bn10-agent',
      's2b-ingest.baseline-file-agent.baseline',
      's2b-ingest.gbrain-defaults.bn10-agent-particle',
    ]);
    for (const c of addons) {
      expect(definitionProblems(c, KINDS)).toEqual([]);
      expect(c.runner).toBe('in-process');
      expect(c.descriptive_view).toBe(false);
      expect(c.estimate.lines.judges).toBeUndefined();
      for (const a of c.arms) expect(a.frontier?.settings).toEqual(PER_READER_JUDGE_SETTINGS);
    }
    const [s1Agent, s1Particle, dryAgent, dryBase, dryParticle] = addons;
    for (const c of [s1Agent, dryAgent, dryBase]) {
      expect(cellUsesParticle(c)).toBe(false);
      expect(c.arms.map(a => [a.id, a.mode, a.readers])).toEqual([['whole-agent', 'agent', [OPUS, SOL, NEON]]]);
      expect(frontierJudgesFor(c.arms[0]!, OPUS)).toEqual([ASTRA]);
      expect(frontierJudgesFor(c.arms[0]!, SOL)).toEqual([OPUS]);
      expect(frontierJudgesFor(c.arms[0]!, NEON)).toEqual([ASTRA]);
    }
    expect(cellUsesParticle(s1Particle)).toBe(true);
    expect(s1Particle.configuration).toBe(BN10_AGENT_PARTICLE_CONFIGURATION);
    expect(s1Particle.block).toBe('BN10-agent-particle');
    expect(s1Particle.shards).toBe(10);
    expect(s1Particle.arms.map(a => [a.id, a.mode, a.readers])).toEqual([['whole-agent-particle', 'agent', [PARTICLE]]]);
    expect(frontierJudgesFor(s1Particle.arms[0]!, PARTICLE)).toEqual([OPUS]);
    expect(s1Particle.brain_snapshot_reuse).toEqual({ source_cell: 's1.gbrain-defaults.bn10-agent', read_only: true });
    expect(s1Particle.estimate.lines.ingest ?? 0).toBe(0);
    expect(s1Particle.estimate.lines.extraction ?? 0).toBe(0);
    expect(s1Particle.estimate.lines.fact_embeddings ?? 0).toBe(0);
    expect(cellUsesParticle(dryParticle)).toBe(true);
    expect(dryParticle.block).toBe('BN10-agent-particle-dry');
    expect(dryParticle.shards).toBe(1);
    expect(dryParticle.brain_snapshot_reuse).toEqual({ source_cell: 's2b-ingest.gbrain-defaults.bn10-agent', read_only: true });
    expect(dryParticle.estimate.lines.ingest ?? 0).toBe(0);
    expect(dryParticle.estimate.lines.extraction ?? 0).toBe(0);

    expect(s1Agent.configuration).toBe(BN10_AGENT_CONFIGURATION);
    expect(s1Agent.shards).toBe(10);
    expect(dryAgent.shards).toBe(1);
    for (const c of [s1Agent, s1Particle, dryAgent]) {
      expect(c.launch?.config).toBe('in-process');
      expect(c.launch?.env.GBRAIN_F6).toBe('1');
      expect(Number(c.launch?.env.GBRAIN_F6_EXTRACT_CAP_USD)).toBeGreaterThan(0);
      expect(c.launch?.env.GBRAIN_SHA).toBe(BN10_AGENT_ASSUMPTIONS.gbrain_sha);
      expect(c.launch?.env.GBRAIN_PACKAGE_SHA256).toBe(BN10_AGENT_ASSUMPTIONS.gbrain_package_sha256);
      expect(c.gbrain_build).toEqual({ release: BN10_AGENT_ASSUMPTIONS.gbrain_version, commit: BN10_AGENT_ASSUMPTIONS.gbrain_sha });
      expect(c.estimate.lines.agent).toBeGreaterThan(0);
      expect(c.estimate.lines.system_queries).toBeGreaterThan(0);
    }
    for (const c of [s1Agent, dryAgent]) {
      expect(c.estimate.lines.extraction).toBeGreaterThan(0);
    }
    // BN10-agent-dry leases ($14 + $10) sum cleanly to the $24 block cap and exceed each cell's estimate.
    expect(dryAgent.lease?.usd).toBe(BN10_AGENT_DRY_GBRAIN_LEASE_USD);
    expect(dryBase.lease?.usd).toBe(BN10_AGENT_DRY_BASELINE_LEASE_USD);
    expect(dryAgent.lease!.usd + dryBase.lease!.usd).toBe(BN10_AGENT_STAGE0_CAP_USD);
    expect(dryAgent.lease!.usd).toBeGreaterThanOrEqual(dryAgent.estimate.usd);
    expect(dryBase.lease!.usd).toBeGreaterThanOrEqual(dryBase.estimate.usd);
    const dryBlock = m.blocks.find(b => b.id === 'BN10-agent-dry')!;
    expect(dryBlock.cap_usd).toBe(BN10_AGENT_STAGE0_CAP_USD);
    expect(dryBlock.cap_usd).toBeLessThan(25);
    expect(dryBlock.estimate_usd).toBeLessThanOrEqual(dryBlock.cap_usd);
  });

  test('campaignManifest keeps PARTICLE_API_KEY off frontier units, raises extraction cap to 8192 for bn10-agent, and enforces --paid-window on particle units', async () => {
    expect(findCell('s1.gbrain-defaults.bn10-agent', undefined, 'bn10').id).toBe('s1.gbrain-defaults.bn10-agent');
    expect(findCell('s1.gbrain-defaults.bn10-agent-particle', undefined, 'bn10').id).toBe('s1.gbrain-defaults.bn10-agent-particle');
    expect(findCell('s2b-ingest.gbrain-defaults.bn10-agent', undefined, 'bn10').id).toBe('s2b-ingest.gbrain-defaults.bn10-agent');

    // Frontier dry-run units: zero particle key, $14/$10 leases, 8192 extraction output cap, pinned judge caps.
    const dryCamp = campaignManifest(m, { units: { campaign_id: 'q1-scoreboard-bn10-agent-dry', cap_usd: 24, units: ['s2b-ingest.gbrain-defaults.bn10-agent', 's2b-ingest.baseline-file-agent.baseline'], cell_manifest: 'bn10' } });
    expect(dryCamp.cells).toHaveLength(2);
    for (const u of dryCamp.cells) {
      expect(Number.isFinite(u.wave)).toBe(true);
      expect(u.providers).not.toContain('particle');
      expect(u.pass).not.toContain('PARTICLE_API_KEY');
    }
    expect(dryCamp.cells.reduce((s, u) => s + u.lease_usd, 0)).toBe(24);
    expect(dryCamp.output_caps?.['judge@openai:gpt-6.2-astra']).toBe(8000);
    expect(dryCamp.output_caps?.['judge@anthropic:claude-opus-5-5']).toBe(8000);

    // Particle cell: refused without paid_window; with paid_window, carries PARTICLE_API_KEY and --paid-window flag.
    expect(() => campaignManifest(m, { units: { campaign_id: 'q1-scoreboard-bn10-agent-p1', cap_usd: 50, units: ['s1.gbrain-defaults.bn10-agent-particle.c0'], cell_manifest: 'bn10' } })).toThrow(/paid_window/);
    const p1Camp = campaignManifest(m, { units: { campaign_id: 'q1-scoreboard-bn10-agent-p1', cap_usd: 50, units: ['s1.gbrain-defaults.bn10-agent-particle.c0'], cell_manifest: 'bn10', paid_window: 'bn10-p1-win' } });
    expect(p1Camp.cells).toHaveLength(1);
    expect(p1Camp.cells[0]!.providers).toContain('particle');
    expect(p1Camp.cells[0]!.pass).toContain('PARTICLE_API_KEY');
    expect(p1Camp.cells[0]!.command).toContain('--paid-window bn10-p1-win --window-cap-usd 50');

    // CLI upstream guard refuses paid particle cell without --paid-window.
    const p1Def = findCell('s1.gbrain-defaults.bn10-agent-particle', undefined, 'bn10');
    await expect(runUpstreamOptions(['run', '--cell', p1Def.id, '--manifest', 'bn10', '--paid'], p1Def, {})).rejects.toThrow(/paid-window|window/i);
  });
});
