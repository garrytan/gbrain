/**
 * The ontology-sql runner (eval/runner/ontology-sql/run.ts): the free CI slice end to end, the refusals that keep a
 * real model from running without a paid budget run, and the seeded unit order.
 *
 * Keyless: the CI slice runs the scripted fake model under a hermetic environment with network blocked, and the
 * refusal test blanks the provider keys and points the budget ledger at a temp path.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PaidArmRefusal } from '../../eval/runner/paid-arm.ts';
import { FAKE_MODEL, RunRefusal, parseArgs, runOntologySql, seededOrder } from '../../eval/runner/ontology-sql/run.ts';

const ROOT = resolve(import.meta.dir, '../..');
const STUB_SCORER = join(ROOT, 'test/eval/fixtures/ontology-sql/stub-score.py');
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'VOYAGE_API_KEY', 'GEMINI_API_KEY', 'EXA_API_KEY'];

let work: string;
beforeAll(() => { work = mkdtempSync(join(tmpdir(), 'osql-run-')); });
afterAll(() => rmSync(work, { recursive: true, force: true }));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
}

describe('the CI slice', () => {
  test('runs every arm on the fake model, keyless, and passes every gate', async () => {
    const output = join(work, 'ci');
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? work };
    const started = performance.now();
    const proc = Bun.spawn(['bun', 'eval/runner/ontology-sql/run.ts', '--ci-slice', '--output', output, '--scorer', STUB_SCORER], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const seconds = (performance.now() - started) / 1000;
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toContain('verdict: pass');
    expect(seconds).toBeLessThan(60);

    const receipt = JSON.parse(readFileSync(join(output, 'receipt.json'), 'utf8'));
    expect(receipt.verdict).toBe('pass');
    expect(receipt.resolved_config.gbrain.search).toStartWith('keyword-only');
    const searches = Object.values(receipt.resolved_config.gbrain.search_by_database) as Array<{ kind: string; embedding_model: string | null; reranker_enabled: boolean }>;
    expect(searches.length).toBeGreaterThan(0);
    for (const s of searches) expect(s).toMatchObject({ kind: 'keyword-only', embedding_model: null, reranker_enabled: false });
    const gates = Object.fromEntries(receipt.gates.map((g: { gate: string; outcome: string }) => [g.gate, g.outcome]));
    for (const gate of ['pilot-c2', 'pilot-gb', 'pilot-gbplus', 'no-network-request', 'every-unit-answered', 'gbrain-pages-every-gb-unit', 'every-prediction-scored', 'scripted-gold-scores-correct']) expect([gate, gates[gate]]).toEqual([gate, 'pass']);

    const predictions = readFileSync(join(output, 'predictions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(predictions).toHaveLength(18);
    expect(new Set(predictions.map(p => p.arm))).toEqual(new Set(['C2', 'GB', 'GBPLUS']));

    const gbTraces = walk(join(output, 'traces', 'GB')).map(f => JSON.parse(readFileSync(f, 'utf8')));
    expect(gbTraces.length).toBeGreaterThan(0);
    const pageReads = gbTraces.flatMap(t => t.events).filter((e: { tool: string }) => e.tool === 'get_page');
    expect(pageReads.some((e: { result: string }) => e.result.includes('tables/'))).toBe(true);
    const linkReads = gbTraces.flatMap(t => t.events).filter((e: { tool: string }) => e.tool === 'get_links');
    expect(linkReads.some((e: { result: string }) => e.result.includes('references'))).toBe(true);
    expect(walk(join(output, 'pages')).some(f => f.endsWith('.md'))).toBe(true);
  }, 120_000);
});

describe('no network without --paid', () => {
  const saved: Record<string, string | undefined> = {};
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  test('a real model without --paid refuses before any request', async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    const fetchSpy = spyOn(globalThis, 'fetch');
    try {
      const argv = ['--dataset', 'wwi', '--arm', 'C2', '--model', 'claude-opus-5-5', '--output', join(work, 'refused'), '--budget-ledger', join(work, 'ledger.sqlite')];
      await expect(runOntologySql(parseArgs(argv))).rejects.toBeInstanceOf(PaidArmRefusal);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });
});

describe('parseArgs refusals', () => {
  const refusal = (argv: string[]) => { try { parseArgs(argv); } catch (e) { return e instanceof RunRefusal ? e.code : String(e); } return 'accepted'; };
  const base = ['--dataset', 'wwi', '--output', '/tmp/osql-unused'];
  test('GB+ runs only on the confirmatory model', () => {
    expect(refusal([...base, '--arm', 'GBPLUS', '--model', 'gpt-6.2-sol'])).toBe('ARM_NOT_ALLOWED');
    expect(refusal([...base, '--arm', 'GBPLUS', '--model', 'particle:particle-1'])).toBe('ARM_NOT_ALLOWED');
    expect(refusal([...base, '--arm', 'GBPLUS', '--model', 'claude-opus-5-5'])).toBe('accepted');
  });
  test('the scripted fake never runs paid', () => {
    expect(refusal([...base, '--arm', 'C2', '--model', FAKE_MODEL, '--paid', '--budget-run-id', 'r1'])).toBe('USAGE');
  });
  test('models outside the preregistered set are refused', () => {
    for (const model of ['gpt-4o', 'gpt-4o-mini', 'gpt-5.4-mini']) expect(refusal([...base, '--arm', 'C2', '--model', model])).toBe('MODEL_NOT_ALLOWED');
  });
  test('usage errors', () => {
    expect(refusal(['--dataset', 'wwi', '--arm', 'C2', '--model', FAKE_MODEL])).toBe('USAGE');
    expect(refusal([...base, '--arm', 'C1', '--model', FAKE_MODEL])).toBe('USAGE');
    expect(refusal([...base, '--arm', 'C2', '--model', FAKE_MODEL, '--bogus'])).toBe('USAGE');
    expect(refusal(['--ci-slice', '--output', '/tmp/x', '--model', 'claude-opus-5-5'])).toBe('USAGE');
    expect(refusal([...base, '--arm', 'C2', '--model', FAKE_MODEL, '--limit', '0'])).toBe('USAGE');
  });
});

describe('seededOrder', () => {
  const items = Array.from({ length: 50 }, (_, i) => i);
  test('the same seed gives the same order, a different seed a different one, and nothing is lost', () => {
    expect(seededOrder(items, 1)).toEqual(seededOrder(items, 1));
    expect(seededOrder(items, 1)).not.toEqual(seededOrder(items, 2));
    expect(seededOrder(items, 1)).not.toEqual(items);
    expect([...seededOrder(items, 7)].sort((a, b) => a - b)).toEqual(items);
    expect(items[0]).toBe(0);
  });
});
