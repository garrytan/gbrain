/**
 * The SOTA loop's leader rows (decision D5a, step 10), keyless: the two leader cells in the q1 manifest, the leader
 * spec, the narrowed run cell, and the import of q1's published answers and frontier judgments into the outcome cache,
 * from a real run-config (runConfigText) and synthetic records. No test reaches a provider: globalThis.fetch throws and
 * counts while these run, and nothing here opens a ledger run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Corpus } from '../../eval/runner/memory-qa/corpus.ts';
import { instrumentFor } from '../../eval/runner/memory-qa/instruments.ts';
import type { Outcome } from '../../eval/runner/memory-qa/outcomes.ts';
import { answerRecord, rawSha256, type AnswerRecord, type JudgmentRecord } from '../../eval/runner/memory-qa/records.ts';
import { judgeFor } from '../../eval/runner/nightly/adapters.ts';
import { qaPromptVersion } from '../../eval/runner/nightly/judge-cache.ts';
import { frontierInstrumentId, paidGuard, readerMaxTokens, requiredJudges, runCell, runConfigText } from '../../eval/runner/q1/cell.ts';
import { ALL_SETS, buildManifest, definitionProblems, estimateCell, frontierJudgeOf, frontierJudgesFor, loadManifest, SOTA_DEV_IDS, SOTA_LEADER_BEAM_CONVERSATIONS, SOTA_LEADER_BEAM_IDS, SOTA_LEADER_LME_IDS, type CellDefinition } from '../../eval/runner/q1/cells/definitions.ts';
import type { ScoreboardError } from '../../eval/runner/q1/scoreboard-errors.ts';
import { CACHE_SCHEMA, freshness, OutcomeCache, staleMessage, type Row } from '../../eval/runner/sota/cache.ts';
import { importLeader, LEADERS, leaderJudge, leaderRebuyUsd, leaderRows, leaderRunCell, leaderSpec, main, runLeader } from '../../eval/runner/sota/leader.ts';
import { poolItems } from '../../eval/runner/sota/oracle.ts';
import { AGENT_ARM_PARITY } from '../../eval/runner/systems/gbrain-agent.ts';

const ROOT = resolve(import.meta.dir, '../..');
const tmp = mkdtempSync(join(tmpdir(), 'sota-leader-'));
const realFetch = globalThis.fetch;
const network: string[] = [];
beforeAll(() => { globalThis.fetch = (async (input: string | URL | Request) => { network.push(String(input instanceof Request ? input.url : input)); throw new Error('no network in keyless tests'); }) as unknown as typeof fetch; });
afterAll(() => { globalThis.fetch = realFetch; rmSync(tmp, { recursive: true, force: true }); });

const OPUS = 'anthropic:claude-opus-5-5', SOL = 'openai:gpt-6.2-sol', NEON = 'gemini:gemini-4-neon', PARTICLE = 'particle:particle-1';
/** The BEAM judges rule's judge of Claude rows (q1 frontierJudgeOf), which the q1 leader cells keep (R116). */
const CLAUDE_ROW_JUDGE = 'openai:gpt-6.1-sol';
/** The nightly's QA judge of Claude rows (nightly/adapters.ts judgeFor), which leader rows are judged by. */
const NIGHTLY_CLAUDE_JUDGE = 'openai:gpt-6.2-astra';
const BEAM_CELL = 'sota-leader-beam.baseline-file-agent.baseline', LME_CELL = 'sota-leader-lme.baseline-full-context.baseline';
const DEV_GREP = 'sota-dev.baseline-file-agent.baseline', DEV_GBRAIN = 'sota-dev.gbrain-defaults.agent-tools';
const kinds = new Set((JSON.parse(readFileSync(join(ROOT, 'eval/systems/kinds.json'), 'utf8')) as { kinds: Array<{ id: string }> }).kinds.map(k => k.id));
const cellOf = (id: string) => buildManifest().addon_cells!.find(c => c.id === id)!;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let dirs = 0;
const fresh = (name: string) => { const d = join(tmp, `${name}-${dirs++}`); mkdirSync(d, { recursive: true }); return d; };

interface Answer { item: string; reader: string; outcome?: Outcome; text?: string; finish?: string | null; truncated?: boolean; replicate?: number; score?: number | null; judge?: string | null }

/** Publishes one arm of a q1 cell as the runner does: its real run-config, answers, and canonical plus frontier judgments. */
function publish(out: string, def: CellDefinition, armId: string, answers: Answer[], patch?: (cfg: Record<string, any>) => void): void {
  const arm = def.arms.find(a => a.id === armId)!;
  const instrument = instrumentFor(def.canonical_instrument);
  const dataset = { name: 'synthetic', files: [], revision: 'repo', license: 'MIT' } as unknown as Corpus['source'];
  const cfg = JSON.parse(runConfigText(def, arm, { instrument, dataset, scheduledSha: '0'.repeat(64), limit: null })) as Record<string, any>;
  patch?.(cfg);
  const dir = join(out, 'cells', arm.cell_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'run-config.json'), JSON.stringify(cfg, null, 2) + '\n');
  const as: AnswerRecord[] = [], js: JudgmentRecord[] = [];
  const raw = ['yes'];
  for (const x of answers) {
    const a = answerRecord({ cell_id: arm.cell_id, realization_id: 'r0', question_id: x.item, conversation: x.item.includes(':') ? x.item.slice(0, x.item.indexOf(':')) : x.item, system: def.system, arm: arm.id,
      reader: x.reader, replicate: x.replicate ?? 0, effort: 'medium', context_sha256: sha(`context ${x.item}`) },
      { text: x.text ?? 'From the sessions: the answer.', outcome: x.outcome ?? 'scored', usage: { input: 1000, output: 50, cache_read: 0, cache_write: 0 }, latency_ms: 1, provider_input_tokens: 1000,
        ...(x.finish !== undefined || x.truncated !== undefined ? { finish: x.finish ?? null, truncated: x.truncated ?? false } : {}), ...(def.system === 'baseline-file-agent' ? { stop_reason: x.outcome ?? 'submitted' } : {}) });
    as.push(a);
    js.push({ answer_id: a.answer_id, instrument_id: instrument.id, instrument_sha256: instrument.sha256, judge: instrument.canonical_judge, judge_replicate: 0, temperature: 0, score: 1, parse_ok: true, raw_sha256: rawSha256(raw), outcome: 'scored' });
    if (x.judge === null) continue;
    const judge = x.judge ?? leaderJudge(x.reader);
    const score = x.score === undefined ? 1 : x.score;
    js.push({ answer_id: a.answer_id, instrument_id: frontierInstrumentId(instrument.id, judge), instrument_sha256: instrument.sha256, judge, judge_replicate: 0, temperature: null, score, parse_ok: score !== null, raw_sha256: rawSha256(raw), outcome: score === null ? 'judge_error' : 'scored' });
  }
  writeFileSync(join(dir, 'answers.ndjson'), as.map(a => JSON.stringify(a)).join('\n') + '\n');
  writeFileSync(join(dir, 'judgments.ndjson'), js.map(j => JSON.stringify(j)).join('\n') + '\n');
}

describe('leader cells in the q1 manifest', () => {
  test('two cells outside the counted list, one arm per nightly reader judged by the other family, on the BEAM-1M pool questions the dev test leaves out and the whole LongMemEval pool', () => {
    const m = buildManifest();
    const cells = m.addon_cells!.filter(c => c.block === 'SOTA-leader');
    expect(cells.map(c => c.id)).toEqual([BEAM_CELL, LME_CELL]);
    expect(loadManifest().addon_cells).toEqual(m.addon_cells);
    for (const c of cells) {
      expect(definitionProblems(c, kinds)).toEqual([]);
      expect(m.cells.some(x => x.id === c.id)).toBe(false);
      expect(c).toMatchObject({ runner: 'in-process', split: 'dev', probes: { sample: 0 } });
    }
    const [beam, lme] = cells as [CellDefinition, CellDefinition];
    expect(beam).toMatchObject({ set: 'SOTA-leader-beam', benchmark: 'beam-1m', system: 'baseline-file-agent', only_conversations: SOTA_LEADER_BEAM_CONVERSATIONS, selection: { kind: 'ids', ids: SOTA_LEADER_BEAM_IDS } });
    expect(lme).toMatchObject({ set: 'SOTA-leader-lme', benchmark: 'lme-s', system: 'baseline-full-context', selection: { kind: 'ids', ids: SOTA_LEADER_LME_IDS } });
    expect(lme.only_conversations).toBeUndefined();
    expect(beam.arms.map(a => [a.id, a.mode, a.readers, a.frontier?.judges, a.frontier?.per_reader])).toEqual([
      ['whole-agent-opus', 'agent', [OPUS], [CLAUDE_ROW_JUDGE], true],
      ['whole-agent-sol', 'agent', [SOL], [OPUS], true],
      ['whole-agent-neon', 'agent', [NEON], [OPUS], true],
    ]);
    expect(lme.arms.map(a => [a.id, a.mode, a.readers, a.frontier?.judges])).toEqual([
      ['whole-full-context-opus', 'full-context', [OPUS], [CLAUDE_ROW_JUDGE]],
      ['whole-full-context-sol', 'full-context', [SOL], [OPUS]],
      ['whole-full-context-neon', 'full-context', [NEON], [OPUS]],
    ]);
    const pool = poolItems('beam-1m');
    expect(SOTA_LEADER_BEAM_IDS).toHaveLength(60);
    expect(SOTA_LEADER_BEAM_IDS).toEqual(pool.filter(id => !SOTA_DEV_IDS.includes(id)).sort());
    expect(SOTA_LEADER_BEAM_CONVERSATIONS).toEqual([...new Set(SOTA_LEADER_BEAM_IDS.map(id => id.split(':')[0]))].sort());
    expect(SOTA_LEADER_LME_IDS).toEqual([...poolItems('lme-s')].sort());
    expect([ALL_SETS['SOTA-leader-beam'].questions, ALL_SETS['SOTA-leader-lme'].questions]).toEqual([60, 50]);
    expect([LEADERS['beam-1m']!.cell, LEADERS['lme-s']!.cell]).toEqual([BEAM_CELL, LME_CELL]);
  });
});

describe('leaderSpec', () => {
  test('pins the leader code, the reader output limit each leader sends, the nightly\'s QA judge and the instrument and judge prompt versions, for the nightly frontier readers only', () => {
    for (const b of ['beam-1m', 'lme-s']) for (const r of [OPUS, SOL, NEON]) {
      const s = leaderSpec(b, r)!;
      expect(s).toMatchObject({ kind: 'leader', benchmark: b, reader: r, judge: judgeFor(r), pass_threshold: 0.5, effort: 'medium',
        judge_prompt: `${instrumentFor(b).sha256.slice(0, 16)}:${qaPromptVersion()}` });
      expect(s.judge.split(':')[0]).not.toBe(r.split(':')[0]);
    }
    expect([leaderSpec('beam-1m', OPUS)!.max_tokens, leaderSpec('beam-1m', SOL)!.max_tokens, leaderSpec('beam-1m', NEON)!.max_tokens]).toEqual([AGENT_ARM_PARITY.output_tokens.anthropic, AGENT_ARM_PARITY.output_tokens.openai, AGENT_ARM_PARITY.output_tokens.gemini]);
    expect([leaderSpec('lme-s', OPUS)!.max_tokens, leaderSpec('lme-s', SOL)!.max_tokens, leaderSpec('lme-s', NEON)!.max_tokens]).toEqual([readerMaxTokens(OPUS), readerMaxTokens(SOL), readerMaxTokens(NEON)]);
    expect([leaderSpec('beam-1m', OPUS)!.system, leaderSpec('lme-s', OPUS)!.system]).toEqual(['grep-agent', 'whole-history']);
    expect([leaderSpec('cat40-hard-m', OPUS), leaderSpec('beam-1m', PARTICLE), leaderSpec('lme-s', 'fake')]).toEqual([null, null, null]);
  });

  test('the leader judge is the nightly\'s QA judge for the reader\'s family, and q1\'s frontier judge stays as the frozen cells name it', () => {
    expect([leaderJudge(OPUS), leaderJudge(SOL), leaderJudge(NEON)]).toEqual([NIGHTLY_CLAUDE_JUDGE, OPUS, NIGHTLY_CLAUDE_JUDGE]);
    expect(frontierJudgeOf(NEON)).toBe(OPUS);
    for (const r of [OPUS, SOL]) expect(leaderJudge(r)).toBe(judgeFor(r));
    expect(leaderSpec('lme-s', OPUS)!.judge).toBe(NIGHTLY_CLAUDE_JUDGE);
    expect(frontierJudgeOf(OPUS)).toBe(CLAUDE_ROW_JUDGE);
  });

  test('the judge is part of the spec: a row judged by q1\'s gpt-6.1-sol is stale under the leader judge, never mixed in, and an answer with only that judgment writes no row', () => {
    const L = SOTA_LEADER_LME_IDS;
    const spec = leaderSpec('lme-s', OPUS)!;
    const cache = new OutcomeCache(fresh('judge-cache'));
    cache.put([{ ...spec, judge: CLAUDE_ROW_JUDGE, schema: CACHE_SCHEMA, item: L[0]!, context_digest: 'c', score: 1, pass: true, finish_reason: null, usage: null, at: '2026-11-16T00:00:00.000Z', source: 'old' }]);
    const f = freshness(cache, spec, [L[0]!]);
    expect([f.hits.size, f.stale.map(s => s.changed)]).toEqual([0, [['judge']]]);
    expect(staleMessage(f, 'items.txt', 'cache')).toContain(`changed judge: ${CLAUDE_ROW_JUDGE} -> ${NIGHTLY_CLAUDE_JUDGE} (1 rows)`);
    const out = fresh('old-judge');
    publish(out, cellOf(LME_CELL), 'whole-full-context-opus', [{ item: L[0]!, reader: OPUS, judge: CLAUDE_ROW_JUDGE }]);
    const read = leaderRows(out, LME_CELL);
    expect([read.rows, read.unknown]).toEqual([[], [{ item: L[0], reader: OPUS, outcome: `judged by ${CLAUDE_ROW_JUDGE}, not the leader judge ${NIGHTLY_CLAUDE_JUDGE}` }]]);
    const none = fresh('no-judge');
    publish(none, cellOf(LME_CELL), 'whole-full-context-opus', [{ item: L[0]!, reader: OPUS, judge: null }]);
    expect(leaderRows(none, LME_CELL).unknown).toEqual([{ item: L[0], reader: OPUS, outcome: 'no frontier judgment' }]);
  });

  test('the 2026-11-12 dev test\'s grep-agent rows: scored Claude answers name q1\'s judge, its gpt-6.1-sol reader is skipped, and only an agent out of turns imports', () => {
    const out = fresh('dev-old');
    const [a, b, c, d] = SOTA_DEV_IDS as [string, string, string, string];
    publish(out, cellOf(DEV_GREP), 'whole-agent', [{ item: a, reader: OPUS, judge: CLAUDE_ROW_JUDGE }, { item: b, reader: OPUS, judge: CLAUDE_ROW_JUDGE },
      { item: c, reader: OPUS, outcome: 'turn_cap', text: '', judge: CLAUDE_ROW_JUDGE }, { item: d, reader: OPUS, judge: CLAUDE_ROW_JUDGE, score: null }, { item: a, reader: 'openai:gpt-6.1-sol', judge: OPUS }]);
    const { rows, unknown, skipped } = leaderRows(out, DEV_GREP);
    expect([rows.map(r => [r.item, r.reader, r.score, r.finish_reason]), skipped]).toEqual([[[c, OPUS, 0, 'turn_cap']], 1]);
    expect(unknown).toEqual([...[a, b].map(item => ({ item, reader: OPUS, outcome: `judged by ${CLAUDE_ROW_JUDGE}, not the leader judge ${NIGHTLY_CLAUDE_JUDGE}` })), { item: d, reader: OPUS, outcome: 'no frontier judgment' }]);
  });
});

describe('leaderRunCell', () => {
  test('narrows the leader cell to the items, their conversations and the reader\'s arm, and stays a valid definition', () => {
    const items = [SOTA_LEADER_BEAM_IDS[5]!, SOTA_DEV_IDS[0]!];
    const beam = leaderRunCell('beam-1m', SOL, items);
    expect(beam.selection).toEqual({ kind: 'ids', ids: [...items].sort() });
    expect(beam.only_conversations).toEqual([...new Set(items.map(id => id.split(':')[0]))].sort());
    expect(beam.arms.map(a => a.id)).toEqual(['whole-agent-sol']);
    expect(definitionProblems(beam, kinds)).toEqual([]);
    const opus = leaderRunCell('beam-1m', OPUS, items);
    expect([frontierJudgesFor(opus.arms[0]!, OPUS), opus.arms[0]!.frontier!.judges, frontierJudgesFor(beam.arms[0]!, SOL)]).toEqual([[NIGHTLY_CLAUDE_JUDGE], [NIGHTLY_CLAUDE_JUDGE], [OPUS]]);
    expect(definitionProblems(opus, kinds)).toEqual([]);
    const lme = leaderRunCell('lme-s', OPUS, [SOTA_LEADER_LME_IDS[3]!]);
    expect([lme.arms.map(a => a.id), lme.only_conversations, lme.selection]).toEqual([['whole-full-context-opus'], undefined, { kind: 'ids', ids: [SOTA_LEADER_LME_IDS[3]] }]);
    expect(definitionProblems(lme, kinds)).toEqual([]);
    const { estimate, ...rest } = lme;
    const atQ1Judge = estimateCell(rest);
    expect(estimate).toEqual(atQ1Judge);
    const { judge_by_reader: _leaderJudge, ...q1Frontier } = rest.arms[0]!.frontier!;
    const q1Priced = estimateCell({ ...rest, arms: [{ ...rest.arms[0]!, frontier: q1Frontier }] });
    expect(estimate.lines.frontier_judges).toBeCloseTo(4 * q1Priced.lines.frontier_judges!, 1);
    const { estimate: solEstimate, ...solRest } = leaderRunCell('lme-s', SOL, [SOTA_LEADER_LME_IDS[3]!]);
    expect(solEstimate).toEqual(estimateCell(solRest));
    const { estimate: neonEstimate, ...neonRest } = leaderRunCell('lme-s', NEON, [SOTA_LEADER_LME_IDS[3]!]);
    expect(neonEstimate).toEqual(estimateCell(neonRest));
    const { judge_by_reader: _neonLeaderJudge, ...neonQ1Frontier } = neonRest.arms[0]!.frontier!;
    const neonQ1Priced = estimateCell({ ...neonRest, arms: [{ ...neonRest.arms[0]!, frontier: neonQ1Frontier }] });
    expect(q1Priced.usd + solEstimate.usd + neonQ1Priced.usd).toBeCloseTo(cellOf(LME_CELL).estimate.usd, 1);
    expect(() => leaderRunCell('lme-s', PARTICLE, [SOTA_LEADER_LME_IDS[0]!])).toThrow(/no arm for particle/);
    expect(() => leaderRunCell('cat40-hard-m', OPUS, ['x'])).toThrow(/has no leader/);
    expect(() => leaderRunCell('lme-s', OPUS, [])).toThrow(/no items/);
  });
});

describe('leaderRebuyUsd', () => {
  /** The estimate q1's paid guard asks the ledger to cover for these items, read keylessly from its refusal without --paid. */
  const guardUsd = (def: CellDefinition, n: number) => {
    try { paidGuard([], def, n); } catch (e) { return (e as ScoreboardError).op.state!.estimate_usd as number; }
    throw new Error('the paid guard admitted a run without --paid');
  };
  const staleRows = (benchmark: string, reader: string, items: string[]): Row[] => items.map(item => ({ ...leaderSpec(benchmark, reader)!, harness_digest: 'older', schema: CACHE_SCHEMA, item,
    context_digest: 'c', score: 1, pass: true, finish_reason: null, usage: { reader_input: 16, reader_output: 300, judge_input: 0, judge_output: 0 }, at: '2026-11-16T00:00:00.000Z', source: 'old' }));

  test('a stale re-buy\'s window request is q1\'s cell estimate for those items plus 25%, never the rows\' uncached input', () => {
    for (const [benchmark, n] of [['beam-1m', 37], ['lme-s', 19]] as const) for (const reader of [OPUS, SOL]) {
      const items = poolItems(benchmark).slice(0, n);
      const guard = guardUsd(leaderRunCell(benchmark, reader, items), items.length);
      const cap = leaderRebuyUsd(leaderSpec(benchmark, reader)!, items);
      expect(cap).toBeGreaterThanOrEqual(guard * 1.25 - 0.01);
      expect(cap).toBeLessThanOrEqual(guard * 1.25 + 0.02);
      const cache = new OutcomeCache(fresh('rebuy'));
      cache.put(staleRows(benchmark, reader, items));
      const f = freshness(cache, leaderSpec(benchmark, reader)!, items);
      expect(f.stale).toHaveLength(n);
      const unit = `SOTA-REBUY-LEADER-${benchmark.toUpperCase()}`;
      expect(staleMessage(f, 'items.txt', 'cache', leaderRebuyUsd)).toContain(`PAID WINDOW REQUEST ${unit} ${cap.toFixed(2)} (${n} rows; q1's estimate for the leader cell on these items, plus 25%)`);
      expect(staleMessage(f, 'items.txt', 'cache')).toContain(`PAID WINDOW REQUEST ${unit} <cap> (${n} rows; leader rows record no cached input or judge tokens`);
    }
  });

  test('keeps scaling past the leader cell\'s 60 questions, since BEAM-1M leader rows cover the whole 126-question pool', () => {
    const pool = poolItems('beam-1m');
    expect([pool.length, ALL_SETS['SOTA-leader-beam'].questions]).toEqual([126, 60]);
    const def = leaderRunCell('beam-1m', OPUS, pool);
    const all = leaderRebuyUsd(leaderSpec('beam-1m', OPUS)!, pool), sixty = leaderRebuyUsd(leaderSpec('beam-1m', OPUS)!, pool.slice(0, 60));
    expect(all).toBeCloseTo(def.estimate.usd * 126 / 60 * 1.25, 1);
    expect(all).toBeGreaterThan(sixty * 2);
  });
});

describe('leaderRows and importLeader', () => {
  const L = SOTA_LEADER_LME_IDS;
  test('the whole-history cell: the frontier judgment decides, a history that does not fit fails, and cut-off, empty, unjudged or harness answers stay unknown', () => {
    const out = fresh('lme');
    const def = cellOf(LME_CELL);
    publish(out, def, 'whole-full-context-opus', [
      { item: L[0]!, reader: OPUS, score: 1 },
      { item: L[1]!, reader: OPUS, score: 0 },
      { item: L[2]!, reader: OPUS, score: 0.4 },
      { item: L[3]!, reader: OPUS, outcome: 'does_not_fit', text: '' },
      { item: L[4]!, reader: OPUS, finish: 'max_tokens', truncated: false },
      { item: L[5]!, reader: OPUS, text: '  ' },
      { item: L[6]!, reader: OPUS, outcome: 'harness_invalid', text: '' },
      { item: L[7]!, reader: OPUS, score: null },
      { item: L[8]!, reader: OPUS, judge: null },
      { item: L[9]!, reader: OPUS, judge: OPUS },
      { item: L[10]!, reader: OPUS, replicate: 1 },
    ]);
    publish(out, def, 'whole-full-context-sol', [{ item: L[0]!, reader: SOL, score: 0.5 }, { item: L[1]!, reader: SOL, finish: 'length', truncated: true }]);
    const { rows, unknown, skipped } = leaderRows(out, LME_CELL, '2026-11-12T00:00:00.000Z');
    expect(rows.map(r => [r.item, r.reader, r.score, r.pass, r.finish_reason])).toEqual([
      [L[0], OPUS, 1, true, null], [L[1], OPUS, 0, false, null], [L[2], OPUS, 0.4, false, null], [L[3], OPUS, 0, false, 'does_not_fit'], [L[0], SOL, 0.5, true, null]]);
    for (const r of rows) {
      const { kind, benchmark, system, reader, system_version, effort, max_tokens, judge, judge_prompt, pass_threshold, dataset, validator_version, harness_digest } = r;
      expect({ kind, benchmark, system, reader, system_version, effort, max_tokens, judge, judge_prompt, pass_threshold, dataset, validator_version, harness_digest }).toEqual(leaderSpec('lme-s', r.reader)!);
      expect(r).toMatchObject({ schema: 'sota-cache/1', context_digest: sha(`context ${r.item}`), usage: { reader_input: 1000, reader_output: 50, judge_input: 0, judge_output: 0 }, source: `q1 ${LME_CELL}.whole-full-context-${r.reader === OPUS ? 'opus' : 'sol'}` });
    }
    expect(unknown).toEqual([
      { item: L[4], reader: OPUS, outcome: 'cut off at its output limit' }, { item: L[5], reader: OPUS, outcome: 'empty answer' }, { item: L[6], reader: OPUS, outcome: 'harness_invalid' },
      { item: L[7], reader: OPUS, outcome: 'no frontier judgment' }, { item: L[8], reader: OPUS, outcome: 'no frontier judgment' }, { item: L[9], reader: OPUS, outcome: `judged by ${OPUS}, not the leader judge ${NIGHTLY_CLAUDE_JUDGE}` },
      { item: L[1], reader: SOL, outcome: 'cut off at its output limit' }]);
    expect(skipped).toBe(1);

    const cache = new OutcomeCache(fresh('cache'));
    expect(importLeader(cache, rows)).toBe(5);
    expect(importLeader(cache, rows)).toBe(0);
    const f = freshness(cache, leaderSpec('lme-s', OPUS)!, L.slice(0, 6));
    expect([[...f.hits.keys()].sort(), f.unknown, f.stale]).toEqual([L.slice(0, 4).sort(), [L[4], L[5]], []]);
    expect(freshness(cache, leaderSpec('lme-s', SOL)!, [L[0]!]).hits.get(L[0]!)?.pass).toBe(true);
  });

  test('the dev test\'s grep-agent rows are BEAM-1M leader rows for both nightly readers; an agent out of turns or context fails, particle-1 and a degraded ingest are left out', () => {
    const out = fresh('dev');
    const def = cellOf(DEV_GREP);
    const [a, b, c, d] = SOTA_DEV_IDS as [string, string, string, string];
    publish(out, def, 'whole-agent', [
      { item: a, reader: OPUS, score: 1 }, { item: a, reader: SOL, score: 0 }, { item: b, reader: OPUS, outcome: 'turn_cap', text: '' }, { item: c, reader: SOL, outcome: 'context_overflow', text: '' },
      { item: d, reader: OPUS, outcome: 'ingest_degraded' }]);
    publish(out, def, 'whole-agent-particle', [{ item: a, reader: PARTICLE, score: 1 }]);
    const { rows, unknown, skipped } = leaderRows(out, DEV_GREP);
    expect(rows.map(r => [r.item, r.reader, r.system, r.score, r.pass, r.finish_reason])).toEqual([
      [a, OPUS, 'grep-agent', 1, true, 'submitted'], [a, SOL, 'grep-agent', 0, false, 'submitted'], [b, OPUS, 'grep-agent', 0, false, 'turn_cap'], [c, SOL, 'grep-agent', 0, false, 'context_overflow']]);
    expect(rows.map(r => r.max_tokens)).toEqual([8192, 16_000, 8192, 16_000]);
    expect(unknown).toEqual([{ item: d, reader: OPUS, outcome: 'ingest_degraded' }]);
    expect(skipped).toBe(1);
  });

  test('refuses an arm that is not a leader, ran on another prompt or instrument, names another cell, or answered outside the dev pool', () => {
    const gbrain = fresh('gbrain');
    publish(gbrain, cellOf(DEV_GBRAIN), 'whole-agent', [{ item: SOTA_DEV_IDS[0]!, reader: OPUS }]);
    expect(() => leaderRows(gbrain, DEV_GBRAIN)).toThrow(/gbrain-defaults \(agent\) on beam-1m is not a leader/);
    const prompt = fresh('prompt');
    publish(prompt, cellOf(LME_CELL), 'whole-full-context-opus', [{ item: L[0]!, reader: OPUS }], cfg => { cfg.reader.prompt_sha256 = 'f'.repeat(64); });
    expect(() => leaderRows(prompt, LME_CELL)).toThrow(/read with prompt ffffffffffffffff.*buy them again/);
    const instrument = fresh('instrument');
    publish(instrument, cellOf(LME_CELL), 'whole-full-context-opus', [{ item: L[0]!, reader: OPUS }], cfg => { cfg.instrument.sha256 = 'e'.repeat(64); });
    expect(() => leaderRows(instrument, LME_CELL)).toThrow(/judged with instrument eeeeeeeeeeeeeeee/);
    const renamed = fresh('renamed');
    publish(renamed, cellOf(LME_CELL), 'whole-full-context-opus', [{ item: L[0]!, reader: OPUS }], cfg => { cfg.run_cell = 'sota-leader-lme.other'; });
    expect(() => leaderRows(renamed, LME_CELL)).toThrow(/names cell sota-leader-lme.other/);
    const outside = fresh('outside');
    publish(outside, cellOf(LME_CELL), 'whole-full-context-opus', [{ item: 'not-in-the-pool', reader: OPUS }]);
    expect(() => leaderRows(outside, LME_CELL)).toThrow(/not-in-the-pool is not in the lme-s dev pool/);
    expect(() => leaderRows(fresh('empty'), LME_CELL)).toThrow(/no published arm/);
  });
});

describe('the command line', () => {
  test('plan lists what to buy per benchmark and reader, import writes rows, and run refuses without --paid, outside the pool and on a wrong leader before any spend', async () => {
    const cacheDir = fresh('cli-cache');
    const lines: string[] = [];
    expect(await main(['plan', '--cache', cacheDir], s => lines.push(s))).toBe(0);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^beam-1m grep-agent anthropic:claude-opus-5-5: 126 items, 0 fresh, 126 unknown, 0 stale; to buy: /);
    expect(readFileSync(join(cacheDir, 'plan', 'leader-lme-s-openai_gpt-6.2-sol.txt'), 'utf8').trim().split('\n')).toEqual([...poolItems('lme-s')].sort());
    expect(readFileSync(join(cacheDir, 'plan', 'leader-lme-s-gemini_gemini-4-neon.txt'), 'utf8').trim().split('\n')).toEqual([...poolItems('lme-s')].sort());

    const out = fresh('cli-out');
    publish(out, cellOf(LME_CELL), 'whole-full-context-sol', [{ item: SOTA_LEADER_LME_IDS[0]!, reader: SOL, score: 1 }, { item: SOTA_LEADER_LME_IDS[1]!, reader: SOL, outcome: 'reader_error', text: '' }]);
    lines.length = 0;
    expect(await main(['import', '--from', out, '--cell', LME_CELL, '--cache', cacheDir], s => lines.push(s))).toBe(0);
    expect(lines).toEqual([`import: 1 rows written, 1 read; 1 left unknown: ${SOTA_LEADER_LME_IDS[1]} openai:gpt-6.2-sol (reader_error)`]);
    lines.length = 0;
    await main(['plan', '--cache', cacheDir], s => lines.push(s));
    expect(lines.find(l => l.startsWith('lme-s whole-history openai:gpt-6.2-sol:'))).toMatch(/^lme-s whole-history openai:gpt-6.2-sol: 50 items, 1 fresh, 49 unknown, 0 stale/);

    const items = join(cacheDir, 'items.txt');
    writeFileSync(items, `${SOTA_LEADER_LME_IDS[0]}\n`);
    await expect(main(['run', '--benchmark', 'lme-s', '--system', 'whole-history', '--reader', SOL, '--items', items, '--cache', cacheDir, '--work', fresh('work')])).rejects.toThrow(/pass --paid/);
    const fromRun = await runLeader({ benchmark: 'lme-s', system: 'whole-history', reader: SOL, items: [SOTA_LEADER_LME_IDS[0]!], cache: cacheDir, work: fresh('work'), argv: [] });
    expect(fromRun).toEqual({ bought: 0, fresh: 1, unknown: [] });
    await expect(runLeader({ benchmark: 'lme-s', system: 'grep-agent', reader: SOL, items: [SOTA_LEADER_LME_IDS[0]!], cache: cacheDir, work: fresh('work'), argv: [] })).rejects.toThrow(/leader is whole-history, not grep-agent/);
    await expect(runLeader({ benchmark: 'lme-s', system: 'whole-history', reader: SOL, items: ['not-in-the-pool'], cache: cacheDir, work: fresh('work'), argv: [] })).rejects.toThrow(/1 items are not in the lme-s dev pool/);
    await expect(runLeader({ benchmark: 'lme-s', system: 'whole-history', reader: SOL, items: [SOTA_LEADER_LME_IDS[2]!], cache: cacheDir, work: fresh('work'), argv: [] })).rejects.toThrow(/--paid|PAID|paid/);
    expect(existsSync(join(cacheDir, 'leader', 'beam-1m.ndjson'))).toBe(false);
    expect(network).toEqual([]);
  });
});

describe('no canonical instrument judge in the SOTA loop', () => {
  test('every SOTA dev and leader cell, and every leader run cell, names no gpt-4o or gpt-4.1-mini in any role (R116)', () => {
    const banned = /gpt-4o|gpt-4\.1-mini/;
    const sota = buildManifest().addon_cells!.filter(c => c.set.startsWith('SOTA-'));
    const runCells = [OPUS, SOL].flatMap(r => [leaderRunCell('beam-1m', r, [SOTA_LEADER_BEAM_IDS[0]!]), leaderRunCell('lme-s', r, [SOTA_LEADER_LME_IDS[0]!])]);
    expect(sota.map(c => c.id).sort()).toEqual([BEAM_CELL, LME_CELL, 'sota-dev.baseline-file-agent.baseline', 'sota-dev.gbrain-defaults.agent-tools'].sort());
    for (const c of [...sota, ...runCells]) {
      const instrument = instrumentFor(c.canonical_instrument);
      const judges = c.arms.flatMap(a => a.readers.flatMap(r => requiredJudges(a, { reader: r, replicate: 0 }, instrument, c).map(j => j.judge)));
      expect([c.id, c.descriptive_view, judges.length > 0, judges.filter(j => banned.test(j)), c.estimate.lines.judges]).toEqual([c.id, false, true, [], undefined]);
      expect(JSON.stringify(c)).not.toMatch(banned);
      expect(definitionProblems(c, kinds)).toEqual([]);
    }
  });

  test('a run without the per-reader judge, or a replicated reader, is refused, since nothing else would grade those answers', async () => {
    const lme = cellOf(LME_CELL);
    const out = mkdtempSync(join(tmpdir(), 'sota-no-frontier-'));
    try {
      const e = await runCell(lme, { out, frontier: false }).then(() => null, (x: ScoreboardError) => x);
      expect(e?.message).toMatch(/--no-frontier .* would leave every answer ungraded/);
      expect(e?.op.fix).toEqual({ next: 'ask_user', user_message: 'rerun your original command without --no-frontier, keeping every other flag' });
    }
    finally { rmSync(out, { recursive: true, force: true }); }
    const replicated = { ...lme, arms: lme.arms.map((a, i) => i === 0 ? { ...a, reader_replicates: { [a.readers[0]!]: 2 } } : a) };
    expect(definitionProblems(replicated, kinds).join(' ')).toContain('one replicate each');
  });
});
