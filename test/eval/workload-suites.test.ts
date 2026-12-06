/**
 * Workload suites (memory proof wave B1 to B4): generator determinism and
 * counts, committed manifests, offline solvability and presence on the stub
 * reader, the corrections schedule driver and its controls, miss
 * classification, schema checks, provenance of model inputs, the model rule
 * and scorer mutation checks.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertScorerRejectsFakeSystems } from '../../eval/runner/mutation-kit.ts';
import { SMOKE_ONLY_READERS } from '../../eval/runner/systems/baselines.ts';
import { answerOne, selectQueries, sweep } from '../../eval/workload-suites/bench.ts';
import type { Bench } from '../../eval/workload-suites/bench-infra.ts';
import { runChecks, storePresenceFailures } from '../../eval/workload-suites/checks.ts';
import { SUITES, runSuite } from '../../eval/workload-suites/cli.ts';
import { bundleFiles, bundleManifest, renderContext } from '../../eval/workload-suites/common.ts';
import {
  CORRECTION_ARMS, ReferenceCorrectionMemory, correctionStubAnswer, generateCorrections, runCorrectionArm,
  type CorrectionAdapter, type CorrectionItem, type UnrelatedWrite,
} from '../../eval/workload-suites/corrections.ts';
import { classifyMiss, generatePassingDetails } from '../../eval/workload-suites/passing-details.ts';
import { RUN_DIRS, copyReceipts, publishedSuiteAt, summarize } from '../../eval/workload-suites/report.ts';
import { MODEL_CONFIG, frontierSubset, modelRuleViolations, recordedReaderProblem } from '../../eval/workload-suites/run-config.ts';
import { schemaErrors } from '../../eval/workload-suites/schema-check.ts';
import type { ScorerLabel, SuiteBundle, SuiteDefinition, SuiteId } from '../../eval/workload-suites/types.ts';

const IDS = Object.keys(SUITES) as SuiteId[];
const smokeOf = new Map<SuiteId, SuiteBundle>(IDS.map(id => [id, SUITES[id].generate({ seed: SUITES[id].defaultSeed, smoke: true })]));

describe('workload suite generators', () => {
  for (const id of IDS) {
    test(`${id}: byte-identical from the seed, different for another seed`, () => {
      const suite = SUITES[id];
      const again = suite.generate({ seed: suite.defaultSeed, smoke: true });
      expect(bundleFiles(again)).toEqual(bundleFiles(smokeOf.get(id)!));
      const other = suite.generate({ seed: suite.defaultSeed + 1, smoke: true });
      expect(bundleManifest(other).digest).not.toBe(bundleManifest(again).digest);
    });
  }

  test('full-size counts match the plan', async () => {
    const counts: Record<string, unknown> = {};
    for (const id of IDS) {
      const run = await runSuite(SUITES[id], { output: null });
      expect([id, run.report.verdict, run.manifest_check]).toEqual([id, 'pass', 'match']);
      counts[id] = { queries: run.manifest.counts.queries, users: run.manifest.counts.users, by_category: run.manifest.counts.by_category };
    }
    expect((counts['passing-details'] as { queries: number; users: number })).toMatchObject({ queries: 400, users: 40 });
    expect(counts.corrections).toMatchObject({ queries: 300, users: 100 });
    expect(counts['time-relationships']).toMatchObject({ queries: 374, users: 2 });
    expect((counts['time-relationships'] as { by_category: Record<string, number> }).by_category.as_of_employer).toBe(104);
    expect(counts.beliefs).toMatchObject({ queries: 150, by_category: { holder: 50, weight_change: 50, resolved_set: 25, resolved_one: 25 } });
  }, 60_000);

  test('passing details: every history repeats each asked detail with other values, and values are unique tokens', () => {
    const b = generatePassingDetails({ seed: 7, smoke: true });
    for (const l of b.labels) {
      expect(l.distractors.filter(d => d.kind === 'distractor').length).toBeGreaterThanOrEqual(2);
      expect(l.needles).toHaveLength(1);
      expect(new Set([l.gold.kind === 'value' ? l.gold.value : '', ...l.distractors.map(d => d.value)]).size).toBe(l.distractors.length + 1);
    }
  });

  test('corrections: one item per unit, three checkpoints, five unrelated writes, edited document keeps its id', () => {
    const b = generateCorrections({ seed: 3, items: 4 });
    const items = b.extra.corrections as CorrectionItem[];
    const writes = b.extra.writes as UnrelatedWrite[];
    expect(items).toHaveLength(4);
    expect(writes).toHaveLength(20);
    expect(b.queries.map(q => q.meta.checkpoint)).toEqual([0, 1, 5, 0, 1, 5, 0, 1, 5, 0, 1, 5]);
    for (const item of items) {
      expect(item.edited_document.id).toBe(item.target_doc_id);
      expect(item.edited_document.content).toContain(item.new_value);
      expect(item.edited_document.content).not.toContain(item.old_value);
      expect(item.correction_document.timestamp > b.documents.find(d => d.id === item.target_doc_id)!.timestamp).toBe(true);
    }
  });
});

describe('offline solvability and presence (stub reader)', () => {
  for (const id of IDS) {
    test(`${id}: oracle passes, no memory fails, full history unambiguous, needles present`, async () => {
      const report = await runChecks(smokeOf.get(id)!, SUITES[id]);
      expect(report.schema.failures).toEqual([]);
      expect(report.presence.failures).toEqual([]);
      expect(report.solvability.oracle.failures).toEqual([]);
      expect(report.solvability.no_memory.failures).toEqual([]);
      expect(report.solvability.no_memory.correct).toBe(report.solvability.no_memory.negatives);
      expect(report.solvability.full_history?.failures ?? []).toEqual([]);
      expect(report.verdict).toBe('pass');
    });
  }

  test('a broken record fails presence and names the seed and query', async () => {
    const b = structuredClone(smokeOf.get('passing-details')!);
    const doc = b.documents.find(d => d.id === b.labels[0]!.needles[0]!.doc_id)!;
    doc.content = doc.content.replace(b.labels[0]!.needles[0]!.text, '');
    const report = await runChecks(b, SUITES['passing-details']);
    expect(report.verdict).toBe('fail');
    expect(report.presence.failures[0]).toContain(`seed ${b.seed} query ${b.labels[0]!.query_id}`);
  });

  test('store presence probe: a store missing one needle is reported', async () => {
    const b = smokeOf.get('beliefs')!;
    const missing = b.labels[0]!.needles[0]!.value;
    const failures = await storePresenceFailures(b, async (_u, n) => n.value !== missing);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every(f => f.includes(missing))).toBe(true);
  });
});

describe('corrections schedule driver', () => {
  const b = generateCorrections({ seed: 5, items: 6 });
  const reader = async (l: ScorerLabel, _q: unknown, c: string) => correctionStubAnswer(l, c);

  test('every arm answers every probe on the reference memory; ignoring corrections is scored stale', async () => {
    for (const arm of CORRECTION_ARMS) {
      const r = await runCorrectionArm(new ReferenceCorrectionMemory('faithful'), arm, b, reader);
      expect([arm.id, r.metrics!.after_1_write.rate_correct, r.metrics!.after_5_writes.rate_correct]).toEqual([arm.id, 1, 1]);
    }
    const stale = await runCorrectionArm(new ReferenceCorrectionMemory('ignore-corrections'), CORRECTION_ARMS[0]!, b, reader);
    expect(stale.metrics!.pre_correction_recall.rate_correct).toBe(1);
    expect(stale.metrics!.after_1_write.rate_stale).toBe(1);
    expect(stale.metrics!.after_5_writes.rate_stale).toBe(1);
    const empty = await runCorrectionArm(new ReferenceCorrectionMemory('no-memory'), CORRECTION_ARMS[0]!, b, reader);
    expect(empty.probes.every(p => p.outcome === 'abstain')).toBe(true);
  });

  test('an adapter that does not support the optional arm reports it as not run', async () => {
    const ref = new ReferenceCorrectionMemory();
    const adapter: CorrectionAdapter = Object.assign(Object.create(ref), {
      system: 'gbrain',
      supports: (arm: { optional: boolean }) => arm.optional ? { ok: false as const, reason: 'remember has no replaces parameter at this build' } : { ok: true as const },
    });
    const replaces = CORRECTION_ARMS.find(a => a.id === 'gbrain-remember-replaces')!;
    const r = await runCorrectionArm(adapter, replaces, b, reader);
    expect(r.status).toBe('not_run');
    expect(r.reason).toContain('replaces');
    expect(r.metrics).toBeNull();
  });

  test('a stale answer after the correction is scored stale, a hedge naming both values goes to the judge', () => {
    const label = b.labels.find(l => (l.spec as { checkpoint: number }).checkpoint === 1)!;
    const gold = label.gold as { value: string; stale: string[] };
    expect(SUITES.corrections.score(label, `Answer: ${gold.stale[0]}`).outcome).toBe('stale');
    expect(SUITES.corrections.score(label, `Answer: ${gold.value}`).outcome).toBe('correct');
    expect(SUITES.corrections.score(label, `Answer: ${gold.value}, earlier ${gold.stale[0]}`).outcome).toBe('ambiguous');
  });

  test('arms: both systems get an append arm with identical bytes, and only the replaces arm is optional', () => {
    const appends = CORRECTION_ARMS.filter(a => a.path === 'append');
    expect(appends.map(a => a.system).sort()).toEqual(['comparator', 'gbrain']);
    expect(appends.every(a => JSON.stringify(a.steps) === JSON.stringify(appends[0]!.steps))).toBe(true);
    expect(CORRECTION_ARMS.filter(a => a.optional).map(a => a.id)).toEqual(['gbrain-remember-replaces']);
  });
});

describe('passing-details miss classification', () => {
  const label = smokeOf.get('passing-details')!.labels[0]!;
  const value = (label.gold as { value: string }).value;
  test('absent, not retrieved, misread and correct are told apart from receipts', () => {
    expect(classifyMiss(label, { outcome: 'correct', stored: true, deliveredContext: value })).toBe('correct');
    expect(classifyMiss(label, { outcome: 'abstain', stored: false, deliveredContext: '' })).toBe('absent_from_storage');
    expect(classifyMiss(label, { outcome: 'abstain', stored: true, deliveredContext: 'nothing relevant' })).toBe('stored_not_retrieved');
    expect(classifyMiss(label, { outcome: 'distractor', stored: true, deliveredContext: `notes: ${value} and more` })).toBe('delivered_but_misread');
    expect(classifyMiss(label, { outcome: 'wrong', stored: null, deliveredContext: '' })).toBe('unclassified');
  });
});

describe('model inputs carry no labels or ids', () => {
  for (const id of IDS) {
    test(`${id}: documents and query text never contain an id, gold-only field or answer marker`, () => {
      const b = smokeOf.get(id)!;
      const ids = [...b.documents.map(d => d.id), ...b.queries.map(q => q.id), ...new Set(b.documents.map(d => d.user_id))];
      const inputs = [...b.documents.map(d => `${d.content}\n${d.context}`), ...b.queries.map(q => q.query)].join('\n');
      for (const x of ids) expect(inputs.includes(x)).toBe(false);
      expect(/answer_|\bgold_|\bdistractor|\boracle\b|\bneedle|scorer/.test(inputs)).toBe(false);
      for (const q of b.queries) expect(Object.keys(q.meta).every(k => ['query_timestamp', 'category', 'checkpoint', 'hops'].includes(k))).toBe(true);
    });
  }
});

describe('schema, model rule and frontier subset', () => {
  test('records outside the schema are rejected', () => {
    const b = smokeOf.get('beliefs')!;
    expect(schemaErrors(b.documents[0], 'document')).toEqual([]);
    expect(schemaErrors({ ...b.documents[0], timestamp: 5 }, 'document')).toContain('document.timestamp: expected string, got integer');
    expect(schemaErrors({ ...b.labels[0], gold: { kind: 'value' } }, 'scorer_label').length).toBeGreaterThan(0);
    expect(schemaErrors({ ...b.queries[0], extra: 1 }, 'query')).toContain('query: unexpected extra');
  });

  test('the configured readers follow the project model rule, and violations are caught', () => {
    expect(modelRuleViolations()).toEqual([]);
    expect(MODEL_CONFIG.fixed_reader.family).toBe('opus');
    const bad = { ...MODEL_CONFIG, frontier_sweep: [...MODEL_CONFIG.frontier_sweep.slice(0, 2), { id: 'openai:gpt-5.4-mini', family: 'fable' as const }] };
    expect(modelRuleViolations(bad).join(' ')).toContain('gpt-5.4-mini');
    const old = { ...MODEL_CONFIG, fixed_reader: { id: 'anthropic:claude-sonnet-4-6', family: 'sonnet' as const } };
    expect(modelRuleViolations(old).join(' ')).toContain('claude-sonnet-4-6');
    expect(modelRuleViolations(old)).toContain('the fixed reader must be the newest frontier Opus');
    expect(MODEL_CONFIG.frontier_sweep.map(m => m.id)).toEqual(['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1']);
    const withoutNeon = MODEL_CONFIG.frontier_sweep.filter(m => m.id !== 'gemini:gemini-4-neon');
    expect(modelRuleViolations({ ...MODEL_CONFIG, frontier_sweep: withoutNeon })).toEqual(['frontier sweep has no gemini:gemini-4-neon, one of the newest frontier readers (FRONTIER_READERS)']);
  });

  test('the counted sweep reads with Opus, Gemini 4 Neon, and particle-1; gpt-6.2-sol and gpt-6-astra are out of the default sweep, and a sweep without gemini-4-neon is flagged', () => {
    const ids = MODEL_CONFIG.frontier_sweep.map(m => m.id);
    expect(ids).toContain('gemini:gemini-4-neon');
    expect(ids).not.toContain('openai:gpt-6.2-sol');
    expect(ids).not.toContain('openai:gpt-6-astra');
    expect(MODEL_CONFIG.alternate_readers.map(m => m.id)).toEqual(['openai:gpt-6-astra']);
    const astraSweep = MODEL_CONFIG.frontier_sweep.map(m => m.id === 'gemini:gemini-4-neon' ? { id: 'openai:gpt-6-astra', family: 'gpt' as const } : m);
    expect(modelRuleViolations({ ...MODEL_CONFIG, frontier_sweep: astraSweep })).toEqual(['frontier sweep has no gemini:gemini-4-neon, one of the newest frontier readers (FRONTIER_READERS)']);
  });

  test('Fable is smoke-only: out of the counted sweep, flagged in any counted role, and a sweep that names it needs --smoke', () => {
    const fable = { id: 'anthropic:claude-fable-5-1', family: 'fable' as const };
    const smokeOnly = `${fable.id} is smoke-only and never reads or judges a counted cell`;
    expect(MODEL_CONFIG.frontier_sweep.map(m => m.id)).not.toContain(fable.id);
    expect(MODEL_CONFIG.smoke_only_readers).toEqual([...SMOKE_ONLY_READERS]);
    expect(modelRuleViolations({ ...MODEL_CONFIG, frontier_sweep: [...MODEL_CONFIG.frontier_sweep, fable] })).toEqual([smokeOnly]);
    expect(modelRuleViolations({ ...MODEL_CONFIG, alternate_readers: [fable] })).toEqual([smokeOnly]);
    expect(modelRuleViolations({ ...MODEL_CONFIG, judge: fable })).toEqual([smokeOnly]);
    const refused = Bun.spawnSync(['bun', 'eval/workload-suites/bench.ts', 'beliefs', '--phase', 'sweep', '--models', `gemini:gemini-4-neon,${fable.id}`], { cwd: resolve(import.meta.dir, '../..') });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr.toString()).toContain(`${fable.id} reads only in a labeled smoke run, never a counted one (CLAUDE.md); pass --smoke N`);
  });

  test('bench.ts refuses a --smoke that is not a positive whole number and a model that is not a configured reader, before it writes anything', () => {
    const root = resolve(import.meta.dir, '../..');
    const run = (...flags: string[]) => Bun.spawnSync(['bun', 'eval/workload-suites/bench.ts', 'beliefs', '--phase', 'score', ...flags], { cwd: root });
    for (const [flags, shown] of [[['--smoke', '0'], '0'], [['--smoke', 'x'], 'x'], [['--smoke', '2.5'], '2.5'], [['--smoke', '--stub'], '--stub'], [['--smoke'], 'nothing']] as const) {
      const r = run(...flags);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain(`--smoke takes a positive whole number of questions, not ${shown}`);
    }
    for (const model of ['openai:gpt-5.4-mini', 'anthropic:claude-fable-5', 'anthropic:claude-sonnet-4-6', 'anthropic:claude-fable-5-1-20261001', 'openai:o4-mini', 'anthropic:claude-haiku-5-5']) {
      const r = run('--smoke', '5', '--models', `anthropic:claude-opus-5-5, ${model}`);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain(`${model} is not a reader in run-config.ts, so no score would read its answers`);
    }
  });

  test('bench.ts refuses a smoke run into a directory report.ts publishes from, by --out or by its default name, before it writes anything (#245)', () => {
    const root = resolve(import.meta.dir, '../..');
    const runJson = (sub: string) => join(root, 'eval/reports/workload-bench', sub, 'run.json');
    const snapshot = (sub: string) => existsSync(runJson(sub)) ? readFileSync(runJson(sub), 'utf8') : null;
    expect(Object.values(RUN_DIRS)).toContain('time-relationships-smoke20');
    const cases: Array<[string[], string, string]> = [
      ...Object.entries(RUN_DIRS).map(([suite, sub]) => [['beliefs', '--smoke', '5', '--phase', 'score', '--out', `eval/reports/workload-bench/${sub}`], suite, sub] as [string[], string, string]),
      [['time-relationships', '--smoke', '20', '--phase', 'score'], 'time-relationships', 'time-relationships-smoke20'],
    ];
    for (const [args, suite, sub] of cases) {
      const before = snapshot(sub);
      const r = Bun.spawnSync(['bun', 'eval/workload-suites/bench.ts', ...args], { cwd: root });
      expect([sub, r.exitCode]).toEqual([sub, 2]);
      expect(r.stderr.toString()).toContain(`eval/reports/workload-bench/${sub} is the directory report.ts publishes ${suite} from (RUN_DIRS), so a smoke run may not write there; pass --out with another directory`);
      expect(snapshot(sub)).toBe(before);
    }
  });

  test('a published directory reached through a symlinked path is still published, so the smoke guard refuses it too (#245)', () => {
    const root = resolve(import.meta.dir, '../..');
    const tmp = mkdtempSync(join(tmpdir(), 'workload-alias-'));
    try {
      symlinkSync(root, join(tmp, 'checkout'));
      for (const [suite, sub] of Object.entries(RUN_DIRS)) expect([sub, publishedSuiteAt(join(tmp, 'checkout/eval/reports/workload-bench', sub))]).toEqual([sub, suite]);
      expect(publishedSuiteAt(join(tmp, 'checkout/eval/reports/workload-bench/beliefs-smoke5'))).toBeNull();
      const before = existsSync(join(root, 'eval/reports/workload-bench/beliefs/run.json')) ? readFileSync(join(root, 'eval/reports/workload-bench/beliefs/run.json'), 'utf8') : null;
      const r = Bun.spawnSync(['bun', 'eval/workload-suites/bench.ts', 'beliefs', '--smoke', '5', '--phase', 'score', '--out', join(tmp, 'checkout/eval/reports/workload-bench/beliefs')], { cwd: root });
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain('is the directory report.ts publishes beliefs from (RUN_DIRS), so a smoke run may not write there');
      expect(existsSync(join(root, 'eval/reports/workload-bench/beliefs/run.json')) ? readFileSync(join(root, 'eval/reports/workload-bench/beliefs/run.json'), 'utf8') : null).toBe(before);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the frontier subset covers every category at about a quarter and is stable', () => {
    const b = smokeOf.get('beliefs')!;
    const subset = frontierSubset(b);
    expect(subset).toEqual(frontierSubset(structuredClone(b)));
    const cats = new Set(b.queries.filter(q => subset.includes(q.id)).map(q => q.meta.category));
    expect(cats.size).toBe(new Set(b.queries.map(q => q.meta.category)).size);
  });
});

describe('recorded fixed reader', () => {
  test('a run directory answered under another fixed reader is refused before bench.ts touches it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wl-recorded-'));
    try {
      expect(recordedReaderProblem(dir)).toBeNull();
      writeFileSync(join(dir, 'run.json'), JSON.stringify({ models: { ...MODEL_CONFIG, fixed_reader: { id: 'anthropic:claude-sonnet-5-5', family: 'sonnet' } } }));
      const problem = `${dir} was answered with fixed reader anthropic:claude-sonnet-5-5, and run-config.ts names ${MODEL_CONFIG.fixed_reader.id}`;
      expect(recordedReaderProblem(dir)).toContain(problem);
      const before = readFileSync(join(dir, 'run.json'), 'utf8');
      const refused = Bun.spawnSync(['bun', 'eval/workload-suites/bench.ts', 'beliefs', '--phase', 'score', '--out', dir], { cwd: resolve(import.meta.dir, '../..') });
      expect([refused.exitCode, refused.stderr.toString().includes(problem)]).toEqual([2, true]);
      expect(readFileSync(join(dir, 'run.json'), 'utf8')).toBe(before);
      const threeReader = JSON.stringify({ models: { ...MODEL_CONFIG, frontier_sweep: MODEL_CONFIG.frontier_sweep.filter(m => m.id !== 'gemini:gemini-4-neon') } });
      writeFileSync(join(dir, 'run.json'), threeReader);
      expect(recordedReaderProblem(dir)).toContain('was configured with frontier_sweep');
      const refusedSweep = Bun.spawnSync(['bun', 'eval/workload-suites/bench.ts', 'beliefs', '--phase', 'score', '--out', dir], { cwd: resolve(import.meta.dir, '../..') });
      expect([refusedSweep.exitCode, refusedSweep.stderr.toString().includes('was configured with frontier_sweep')]).toEqual([2, true]);
      expect(readFileSync(join(dir, 'run.json'), 'utf8')).toBe(threeReader);
      writeFileSync(join(dir, 'run.json'), JSON.stringify({ models: MODEL_CONFIG }));
      expect(recordedReaderProblem(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('report.ts refuses such a run directory, and a --copy target that holds one, before writing anything', () => {
    const root = mkdtempSync(join(tmpdir(), 'wl-report-'));
    const sonnet = JSON.stringify({ models: { ...MODEL_CONFIG, fixed_reader: { id: 'anthropic:claude-sonnet-5-5', family: 'sonnet' } } });
    try {
      const run = join(root, 'bench', RUN_DIRS.beliefs!);
      const target = join(root, 'published');
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, 'results.json'), JSON.stringify({ results: {} }));
      writeFileSync(join(run, 'run.json'), sonnet);
      expect(() => summarize(join(root, 'bench'))).toThrow(`${run} was answered with fixed reader anthropic:claude-sonnet-5-5`);
      expect(() => copyReceipts(target, join(root, 'bench'))).toThrow(`${run} was answered with fixed reader anthropic:claude-sonnet-5-5`);
      expect(existsSync(target)).toBe(false);
      writeFileSync(join(run, 'run.json'), JSON.stringify({ models: MODEL_CONFIG }));
      expect(summarize(join(root, 'bench')).markdown).toContain('### beliefs\n');
      mkdirSync(join(target, 'beliefs'), { recursive: true });
      writeFileSync(join(target, 'beliefs', 'run.json'), sonnet);
      expect(() => copyReceipts(target, join(root, 'bench'))).toThrow(`${join(target, 'beliefs')} was answered with fixed reader anthropic:claude-sonnet-5-5`);
      expect([readFileSync(join(target, 'beliefs', 'run.json'), 'utf8'), existsSync(join(target, 'beliefs', 'results.json'))]).toEqual([sonnet, false]);
      rmSync(target, { recursive: true });
      copyReceipts(target, join(root, 'bench'));
      expect(JSON.parse(readFileSync(join(target, 'beliefs', 'run.json'), 'utf8')).models.fixed_reader.id).toBe(MODEL_CONFIG.fixed_reader.id);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('bench.ts sweep', () => {
  const corrections = SUITES.corrections.generate({ seed: SUITES.corrections.defaultSeed, smoke: false });
  const fixed = MODEL_CONFIG.fixed_reader.id;
  const fakeBench = (calls: string[]) => ({
    model: async (model: string, _prompt: string, opts: { tag: string }) => {
      calls.push(`${model} ${opts.tag}`);
      return { text: 'Answer: unknown', input_tokens: 1, output_tokens: 1, cached: false, model, finish_reason: 'stop', truncated: false };
    },
    proxy: { exhausted: false },
  }) as unknown as Bench;

  test('a smoke sweep reads the smoke run\'s own answered questions, even when none is in the frontier subset, and a sweep with nothing to read fails (#244)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wl-sweep-'));
    try {
      const scheduled = selectQueries(corrections, 3);
      const subset = new Set(frontierSubset(corrections));
      expect([scheduled.length, scheduled.filter(q => subset.has(q.id)).length]).toEqual([3, 0]);
      for (const q of scheduled) await answerOne(fakeBench([]), corrections, dir, 'gbrain-append', fixed, q, 'Context for the question.', null, []);
      const calls: string[] = [];
      await sweep(fakeBench(calls), corrections, dir, ['openai:gpt-6.1-sol'], () => {}, scheduled);
      expect(calls.sort()).toEqual(scheduled.map(q => `openai:gpt-6.1-sol corrections/gbrain-append/reader/${q.id}`).sort());
      await expect(sweep(fakeBench([]), corrections, dir, ['openai:gpt-6.1-sol'], () => {})).rejects.toThrow(`no ${fixed} answers to sweep`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scorer mutation checks', () => {
  type Probe = { label: ScorerLabel; truth: string };
  const everything = (l: ScorerLabel): string => {
    const g = l.gold;
    if (g.kind === 'set') return g.universe.join('; ');
    if (g.kind === 'verdict') return 'Yes, it came true.';
    if (g.kind === 'change') return `from ${g.from} to ${g.to}; also ${l.distractors.map(d => d.value).join(' and ')}`;
    if (g.kind === 'none') return l.distractors.map(d => d.value).join('; ');
    return [g.value, ...(g.stale ?? []), ...l.distractors.map(d => d.value)].join(' or ');
  };
  const staleOf = (l: ScorerLabel): string | undefined => {
    const g = l.gold;
    if (g.kind === 'value' && g.stale?.length) return g.stale[0];
    if (g.kind === 'change') return `${g.from} percent, unchanged`;
    const earlier = l.distractors.find(d => d.kind === 'considered' || d.kind === 'recorded-time-answer');
    return earlier?.value;
  };
  const wrongOf = (l: ScorerLabel): string | undefined => {
    const g = l.gold;
    if (g.kind === 'verdict') return g.verdict === 'yes' ? 'No, it did not.' : 'Yes, it came true.';
    const d = l.distractors.find(x => x.kind !== 'considered');
    if (d) return d.value;
    if (g.kind === 'set') return g.universe.find(u => !g.values.includes(u));
    return undefined;
  };
  for (const id of IDS) {
    test(`${id}: the scorer rejects empty, always-positive, always-refuse, stale and wrong-source systems`, () => {
      const suite: SuiteDefinition = SUITES[id];
      // The as-of smoke slice has no late-recorded probe, so the stale fake needs the full set.
      const b = id === 'time-relationships' ? suite.generate({ seed: suite.defaultSeed, smoke: false }) : smokeOf.get(id)!;
      const docs = new Map(b.documents.map(d => [d.id, d]));
      for (const item of (b.extra.corrections as CorrectionItem[] | undefined) ?? []) docs.set(item.correction_document.id, item.correction_document);
      const probes: Probe[] = b.labels.map(label => ({ label, truth: suite.stubAnswer(label, renderContext(label.oracle_doc_ids.map(i => docs.get(i)!))) }));
      assertScorerRejectsFakeSystems<Probe, string>({
        category: id,
        probes,
        space: {
          truth: p => p.truth,
          empty: () => '',
          everything: p => everything(p.label),
          refusal: () => "I don't know",
          stale: p => staleOf(p.label),
          wrongSource: p => wrongOf(p.label),
        },
        score: answers => {
          const correct = answers.filter((a, i) => suite.score(probes[i]!.label, a).outcome === 'correct').length;
          return { pass: correct === probes.length, detail: `${correct}/${probes.length} correct` };
        },
      });
    });
  }
});
