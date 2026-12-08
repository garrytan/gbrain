/**
 * Unit tests for the functional-area-resolver A/B eval harness.
 * Run with: bun test evals/functional-area-resolver/harness-runner.test.ts
 *
 * Covers every pure function so contributors can debug without spending
 * money on every iteration. main() smoke test is omitted in this slice
 * (it would require mocking gateway transport + filesystem; the harness's
 * --limit 1 mode is a sufficient real smoke check at ~$0.01 per run).
 */

import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  parseFixtures,
  buildPrompt,
  parseModelResponse,
  scoreFixture,
  scoreFixtureLenient,
  parseDispatcherLists,
  meanAndCI95,
  estimateCost,
  effectiveMaxOutputTokens,
  formatCostEstimate,
  summarizeRuns,
  hashContent,
  parseArgs,
  resolveModel,
  ADAPTIVE_CLASSIFIER_MAX_TOKENS,
  buildCallModelOpts,
  isTruncatedTrial,
  PROMPT_TEMPLATE,
  MODEL_ID,
  MODEL_ALIASES,
  type RunRow,
  type ReceiptRow,
} from './harness-runner.ts';

test('parseFixtures: parses valid JSONL', () => {
  const raw = `{"intent":"foo","expected_skill":"bar"}\n{"intent":"baz","expected_skill":"qux"}\n`;
  const out = parseFixtures(raw);
  expect(out).toEqual([
    { intent: 'foo', expected_skill: 'bar' },
    { intent: 'baz', expected_skill: 'qux' },
  ]);
});

test('parseFixtures: skips // comments and blank lines', () => {
  const raw = `// header comment\n{"intent":"a","expected_skill":"b"}\n\n// another comment\n{"intent":"c","expected_skill":"d"}\n`;
  const out = parseFixtures(raw);
  expect(out).toHaveLength(2);
  expect(out[0].intent).toBe('a');
});

test('parseFixtures: throws on missing required fields', () => {
  expect(() => parseFixtures(`{"intent":"foo"}\n`)).toThrow(/missing required fields/);
});

test('parseFixtures: throws on invalid JSON', () => {
  expect(() => parseFixtures(`{not json}\n`)).toThrow(/Bad fixture JSON/);
});

test('buildPrompt: injects variant content and intent', () => {
  const prompt = buildPrompt('RESOLVER X', 'INTENT Y');
  expect(prompt).toContain('RESOLVER X');
  expect(prompt).toContain('INTENT Y');
  expect(prompt).not.toContain('<<<RESOLVER_CONTENT>>>');
  expect(prompt).not.toContain('<<<INTENT>>>');
});

test('parseModelResponse: bare slug', () => {
  expect(parseModelResponse('enrich')).toBe('enrich');
});

test('parseModelResponse: strips fenced output', () => {
  expect(parseModelResponse('```\nenrich\n```')).toBe('enrich');
  expect(parseModelResponse('```text\nenrich\n```')).toBe('enrich');
});

test('parseModelResponse: extracts from JSON object', () => {
  expect(parseModelResponse('{"skill": "book-mirror"}')).toBe('book-mirror');
  expect(parseModelResponse('{"skill_slug": "query"}')).toBe('query');
});

test('parseModelResponse: strips quotes and backticks', () => {
  expect(parseModelResponse('"enrich"')).toBe('enrich');
  expect(parseModelResponse('`enrich`')).toBe('enrich');
});

test('parseModelResponse: picks first slug-shaped token if model prefaces with prose', () => {
  expect(parseModelResponse('The skill is enrich.')).toBe('the');  // first token wins; documents permissive matcher
  expect(parseModelResponse('enrich is the answer')).toBe('enrich');
});

test('parseModelResponse: lowercases output', () => {
  expect(parseModelResponse('ENRICH')).toBe('enrich');
});

test('scoreFixture: exact match returns 1', () => {
  expect(scoreFixture('enrich', 'enrich')).toBe(1);
});

test('scoreFixture: mismatch returns 0', () => {
  expect(scoreFixture('enrich', 'query')).toBe(0);
});

test('scoreFixture: case-sensitive at this layer (caller lowercases via parseModelResponse)', () => {
  expect(scoreFixture('Enrich', 'enrich')).toBe(0);
});

test('meanAndCI95: empty array returns zeros', () => {
  expect(meanAndCI95([])).toEqual({ mean: 0, halfWidthCI: 0 });
});

test('meanAndCI95: single value returns mean with zero CI', () => {
  expect(meanAndCI95([0.95])).toEqual({ mean: 0.95, halfWidthCI: 0 });
});

test('meanAndCI95: three equal values returns mean with zero CI', () => {
  const r = meanAndCI95([1, 1, 1]);
  expect(r.mean).toBe(1);
  expect(r.halfWidthCI).toBe(0);
});

test('meanAndCI95: three different values returns plausible CI', () => {
  const r = meanAndCI95([0.8, 0.9, 1.0]);
  expect(r.mean).toBeCloseTo(0.9, 5);
  expect(r.halfWidthCI).toBeGreaterThan(0);
  expect(r.halfWidthCI).toBeLessThan(0.5);
});

test('estimateCost: uses default Opus pricing by default', () => {
  const cost = estimateCost(100, undefined, 1000, 50);
  expect(cost).not.toBeNull();
  expect(cost!).toBeGreaterThan(0);
  expect(cost!).toBeCloseTo(estimateCost(100, resolveModel('opus').bare, 1000, 50)!, 6);
});

test('estimateCost: Sonnet pricing differs from Opus', () => {
  const opus = estimateCost(100, resolveModel('opus').bare, 1000, 50)!;
  const sonnet = estimateCost(100, resolveModel('sonnet').bare, 1000, 50)!;
  const haiku = estimateCost(100, resolveModel('haiku').bare, 1000, 50)!;
  expect(sonnet).toBeLessThan(opus);
  expect(haiku).toBeLessThan(sonnet);
});

test('estimateCost: zero calls returns zero for a priced model', () => {
  expect(estimateCost(0)).toBe(0);
});

test('estimateCost: unknown model returns null instead of $0.00', () => {
  expect(estimateCost(100, 'unknown-model')).toBeNull();
  const formatted = formatCostEstimate(225, 'custom:unpriced-model');
  expect(formatted.costUsd).toBeNull();
  expect(formatted.line).toMatch(/unknown/i);
  expect(formatted.line).not.toContain('$0.00');
});

test('estimateCost + formatCostEstimate price the effective output cap across providers', () => {
  expect(effectiveMaxOutputTokens('google:gemini-4-neon')).toBe(32000);
  expect(effectiveMaxOutputTokens('anthropic:claude-opus-5-5')).toBe(ADAPTIVE_CLASSIFIER_MAX_TOKENS);
  expect(effectiveMaxOutputTokens('openai:gpt-6.2-sol')).toBe(64);

  const neon = formatCostEstimate(225, 'google:gemini-4-neon');
  expect(neon.effectiveMaxTokens).toBe(32000);
  expect(neon.costUsd).not.toBeNull();
  expect(neon.costUsd!).toBeCloseTo(108.675, 3);
  expect(neon.line).toContain(`$${neon.costUsd!.toFixed(2)}`);
  expect(neon.line).toContain('32000');

  const opus = formatCostEstimate(225, 'anthropic:claude-opus-5-5');
  expect(opus.effectiveMaxTokens).toBe(ADAPTIVE_CLASSIFIER_MAX_TOKENS);
  expect(opus.costUsd!).toBeCloseTo(10.116, 3);
  expect(opus.line).toContain('$10.12');

  const sol = formatCostEstimate(225, 'openai:gpt-6.2-sol');
  expect(sol.effectiveMaxTokens).toBe(64);
  expect(sol.costUsd!).toBeCloseTo(0.594, 3);
  expect(sol.line).toContain('~1000 input');
  expect(sol.line).not.toContain('worst-case');

  const solLargePrompt = formatCostEstimate(225, 'openai:gpt-6.2-sol', 2000);
  expect(solLargePrompt.costUsd!).toBeCloseTo(1.044, 3);
  expect(solLargePrompt.line).toContain('~2000 input');
});

test('hashContent: produces stable 16-char hex prefix', () => {
  const h1 = hashContent('hello world');
  const h2 = hashContent('hello world');
  expect(h1).toBe(h2);
  expect(h1).toHaveLength(16);
  expect(h1).toMatch(/^[0-9a-f]+$/);
});

test('hashContent: different inputs produce different hashes', () => {
  expect(hashContent('a')).not.toBe(hashContent('b'));
});

test('parseArgs: defaults are sensible', () => {
  expect(parseArgs([])).toEqual({
    limit: null,
    parallel: 1,
    output: null,
    help: false,
    yes: false,
    model: MODEL_ID,
    variantsDir: 'variants',
    variantFiles: null,
  });
});

test('parseArgs: --model alias', () => {
  expect(parseArgs(['--model', 'sonnet']).model).toBe('sonnet');
  expect(parseArgs(['--model', MODEL_ALIASES.haiku!]).model).toBe(MODEL_ALIASES.haiku!);
});

test('parseArgs: --variants comma-list', () => {
  expect(parseArgs(['--variants', 'a,b,c']).variantFiles).toEqual(['a', 'b', 'c']);
});

test('parseArgs: --variants-dir', () => {
  expect(parseArgs(['--variants-dir', 'variants-sweep']).variantsDir).toBe('variants-sweep');
});

test('resolveModel: aliases', () => {
  expect(resolveModel('opus')).toEqual({ full: MODEL_ALIASES.opus!, bare: MODEL_ALIASES.opus!.replace(/^anthropic:/, '') });
  expect(resolveModel('sonnet')).toEqual({ full: MODEL_ALIASES.sonnet!, bare: MODEL_ALIASES.sonnet!.replace(/^anthropic:/, '') });
  expect(resolveModel('haiku').full).toBe(MODEL_ALIASES.haiku);
});

test('resolveModel: passthrough for full id', () => {
  expect(resolveModel(MODEL_ID).bare).toBe(MODEL_ID.replace(/^anthropic:/, ''));
  expect(resolveModel('anthropic:claude-something-future').bare).toBe('claude-something-future');
});

test('resolveModel: non-anthropic provider passes through unchanged', () => {
  expect(resolveModel('openai:gpt-6.2-sol')).toEqual({ full: 'openai:gpt-6.2-sol', bare: 'openai:gpt-6.2-sol' });
});

test('parseDispatcherLists: extracts dispatcher → sub-skills', () => {
  const variant = `
- **Brain**: foo bar → \`brain-ops\` (dispatcher for: enrich, query, citation-fixer)
- **Comms**: email → \`exec-assist\` (dispatcher for: gmail, slack)
- Bare row → \`bare-skill\`
`;
  const m = parseDispatcherLists(variant);
  expect(m.size).toBe(2);
  expect(m.get('brain-ops')).toEqual(new Set(['brain-ops', 'enrich', 'query', 'citation-fixer']));
  expect(m.get('exec-assist')).toEqual(new Set(['exec-assist', 'gmail', 'slack']));
});

test('parseDispatcherLists: accepts ASCII -> arrow (SKILL.md template format)', () => {
  // Codex review P2-2: SKILL.md Step 4 documents the template with `->`,
  // but the production variants use Unicode `→`. The regex must match
  // both or downstream users following the template silently fall through
  // to strict-only scoring.
  const variant = `
- **Brain**: foo bar -> \`brain-ops\` (dispatcher for: enrich, query)
- **Comms**: email -> \`exec-assist\` (dispatcher for: gmail)
`;
  const m = parseDispatcherLists(variant);
  expect(m.size).toBe(2);
  expect(m.get('brain-ops')).toEqual(new Set(['brain-ops', 'enrich', 'query']));
  expect(m.get('exec-assist')).toEqual(new Set(['exec-assist', 'gmail']));
});

test('parseDispatcherLists: mixed Unicode + ASCII arrows in same file', () => {
  // A real-world fork could migrate gradually; harness must handle both.
  const variant = `
- **Brain**: foo → \`brain-ops\` (dispatcher for: enrich, query)
- **Comms**: email -> \`exec-assist\` (dispatcher for: gmail, slack)
`;
  const m = parseDispatcherLists(variant);
  expect(m.size).toBe(2);
  expect(m.get('brain-ops')?.has('enrich')).toBe(true);
  expect(m.get('exec-assist')?.has('gmail')).toBe(true);
});

test('parseDispatcherLists: zero dispatchers when no clauses present', () => {
  const variant = `
- Row 1 → \`alpha\`
- Row 2 → \`beta\`
`;
  expect(parseDispatcherLists(variant).size).toBe(0);
});

test('scoreFixtureLenient: exact match = 1', () => {
  expect(scoreFixtureLenient('enrich', 'enrich', new Map())).toBe(1);
});

test('scoreFixtureLenient: same-area sub-skill = 1', () => {
  const lists = new Map([['brain-ops', new Set(['brain-ops', 'enrich', 'query'])]]);
  expect(scoreFixtureLenient('enrich', 'query', lists)).toBe(1);
  expect(scoreFixtureLenient('brain-ops', 'enrich', lists)).toBe(1);
  expect(scoreFixtureLenient('enrich', 'brain-ops', lists)).toBe(1);
});

test('scoreFixtureLenient: cross-area = 0', () => {
  const lists = new Map([
    ['brain-ops', new Set(['brain-ops', 'enrich'])],
    ['comms',     new Set(['comms', 'gmail'])],
  ]);
  expect(scoreFixtureLenient('enrich', 'gmail', lists)).toBe(0);
});

test('scoreFixtureLenient: no dispatcher map = falls back to strict', () => {
  expect(scoreFixtureLenient('foo', 'bar', new Map())).toBe(0);
});

test('parseArgs: --limit', () => {
  expect(parseArgs(['--limit', '5']).limit).toBe(5);
});

test('parseArgs: --limit rejects non-positive', () => {
  expect(() => parseArgs(['--limit', '0'])).toThrow();
  expect(() => parseArgs(['--limit', '-3'])).toThrow();
  expect(() => parseArgs(['--limit', 'foo'])).toThrow();
});

test('parseArgs: --parallel', () => {
  expect(parseArgs(['--parallel', '4']).parallel).toBe(4);
});

test('parseArgs: --output', () => {
  expect(parseArgs(['--output', '/tmp/x.jsonl']).output).toBe('/tmp/x.jsonl');
});

test('parseArgs: --help and --yes', () => {
  expect(parseArgs(['--help']).help).toBe(true);
  expect(parseArgs(['--yes']).yes).toBe(true);
});

test('parseArgs: rejects unknown flags', () => {
  expect(() => parseArgs(['--bogus'])).toThrow(/Unknown flag/);
});

test('MODEL_ID matches the default opus alias', () => {
  expect(MODEL_ID).toBe(MODEL_ALIASES.opus);
});

test('buildCallModelOpts gives adaptive-only Opus 5.5 headroom and low effort', () => {
  expect(buildCallModelOpts('anthropic:claude-opus-5-5')).toEqual({
    maxTokens: ADAPTIVE_CLASSIFIER_MAX_TOKENS,
    providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort: 'low' } },
  });
  expect(buildCallModelOpts('anthropic:claude-sonnet-5-5')).toEqual({
    maxTokens: 64,
    thinking: 'off',
  });
});

test('isTruncatedTrial flags length-truncated empty replies without misclassifying normal slugs', () => {
  expect(isTruncatedTrial('length', '')).toBe(true);
  expect(isTruncatedTrial('stop', '')).toBe(false);
  expect(isTruncatedTrial('length', 'enrich')).toBe(false);
});

test('summarizeRuns counts truncated trials as misses and matches rescore.mjs on the identical receipt', () => {
  const receipt: ReceiptRow = {
    kind: 'receipt',
    model: 'anthropic:claude-opus-5-5',
    prompt_template_hash: 'abcd0000deadbeef',
    fixtures_hash: 'bcde1111cafebabe',
    fixtures_held_out_hash: 'cdef2222feedface',
    harness_sha: null,
    ts: '2026-12-03T00:00:00.000Z',
    cmd_args: [],
  };
  const runRows: RunRow[] = [
    {
      kind: 'run',
      fixture_id: 0,
      corpus: 'held_out',
      variant: 'baseline',
      seed: 1,
      predicted: 'enrich',
      expected: 'enrich',
      correct: 1,
      correct_lenient: 1,
      stop_reason: 'stop',
      model: 'anthropic:claude-opus-5-5',
      input_tokens: 100,
      output_tokens: 5,
      latency_ms: 10,
      ts: '2026-12-03T00:00:01.000Z',
    },
    {
      kind: 'run',
      fixture_id: 1,
      corpus: 'held_out',
      variant: 'baseline',
      seed: 1,
      predicted: '',
      expected: 'enrich',
      correct: 0,
      correct_lenient: 0,
      stop_reason: 'length',
      truncated: true,
      model: 'anthropic:claude-opus-5-5',
      input_tokens: 100,
      output_tokens: 2048,
      latency_ms: 20,
      ts: '2026-12-03T00:00:02.000Z',
    },
  ];

  const summary = summarizeRuns(runRows, ['baseline']);
  expect(summary.strictSummary.baseline.held_out).toEqual([0.5]);
  expect(summary.lenientSummary.baseline.held_out).toEqual([0.5]);
  expect(summary.truncatedTotal).toBe(1);
  expect(summary.truncatedByVariant.baseline).toBe(1);

  const dir = mkdtempSync(join(tmpdir(), 'gbrain-far-rescore-'));
  try {
    const file = join(dir, 'run.jsonl');
    writeFileSync(file, [receipt, ...runRows].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const evalDir = dirname(fileURLToPath(import.meta.url));
    const res = spawnSync('node', [join(evalDir, 'rescore.mjs'), file], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const baselineLine = res.stdout.split('\n').find(l => l.startsWith('baseline')) ?? '';
    const cells = baselineLine.split('|').map(c => c.trim());
    // cells: [variant, strict held-out, strict training, lenient held-out, lenient training]
    expect(cells[1]).toBe('50.0% ± 0.0%');
    expect(cells[3]).toBe('50.0% ± 0.0%');

    // ASCII '->' dispatcher variant: same-area lenient hit + truncated miss must match 0% strict / 50% lenient in both live and rescore.mjs.
    const asciiVariantContent = '- **Brain ops**: manage pages -> `brain-ops` (dispatcher for: enrich, query)\n';
    writeFileSync(join(dir, 'ascii-area.md'), asciiVariantContent, 'utf8');
    const dispatcherLists = parseDispatcherLists(asciiVariantContent);
    const asciiRows: RunRow[] = [
      {
        kind: 'run',
        fixture_id: 0,
        corpus: 'held_out',
        variant: 'ascii-area' as RunRow['variant'],
        seed: 1,
        predicted: 'query',
        expected: 'enrich',
        correct: scoreFixture('query', 'enrich'),
        correct_lenient: scoreFixtureLenient('query', 'enrich', dispatcherLists),
        stop_reason: 'stop',
        model: 'anthropic:claude-opus-5-5',
        input_tokens: 100,
        output_tokens: 5,
        latency_ms: 10,
        ts: '2026-12-03T00:00:03.000Z',
      },
      {
        kind: 'run',
        fixture_id: 1,
        corpus: 'held_out',
        variant: 'ascii-area' as RunRow['variant'],
        seed: 1,
        predicted: '',
        expected: 'enrich',
        correct: 0,
        correct_lenient: 0,
        stop_reason: 'length',
        truncated: true,
        model: 'anthropic:claude-opus-5-5',
        input_tokens: 100,
        output_tokens: 2048,
        latency_ms: 20,
        ts: '2026-12-03T00:00:04.000Z',
      },
    ];
    const asciiSummary = summarizeRuns(asciiRows, ['ascii-area']);
    expect(asciiSummary.strictSummary['ascii-area'].held_out).toEqual([0]);
    expect(asciiSummary.lenientSummary['ascii-area'].held_out).toEqual([0.5]);

    const asciiFile = join(dir, 'run-ascii.jsonl');
    writeFileSync(asciiFile, [receipt, ...asciiRows].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const asciiRes = spawnSync('node', [join(evalDir, 'rescore.mjs'), asciiFile, dir], { encoding: 'utf8' });
    expect(asciiRes.status).toBe(0);
    const asciiLine = asciiRes.stdout.split('\n').find(l => l.startsWith('ascii-area')) ?? '';
    const asciiCells = asciiLine.split('|').map(c => c.trim());
    expect(asciiCells[1]).toBe('0.0% ± 0.0%');
    expect(asciiCells[3]).toBe('50.0% ± 0.0%');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PROMPT_TEMPLATE contains both placeholders', () => {
  expect(PROMPT_TEMPLATE).toContain('<<<RESOLVER_CONTENT>>>');
  expect(PROMPT_TEMPLATE).toContain('<<<INTENT>>>');
});
