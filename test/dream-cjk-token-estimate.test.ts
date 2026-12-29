/**
 * The dream cycle counts Japanese, Chinese and Korean text at its real size (#12678, #12685).
 *
 * Protects: the spend caps price a CJK prompt with the shared script-aware estimate and at the long-prompt rate it
 * reaches, a CJK transcript chunk stays inside the model's token budget, and English prices and splits as before.
 * Fails when: a phase counts four characters per token, so a cap is passed or a chunk overflows the model.
 * Seams: the queue's claim is stubbed so no job runs; no provider is called.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { computeChunkCharBudget, runPhaseSynthesize, splitTranscriptByBudget, TRIAGE_VERSION } from '../src/core/cycle/synthesize.ts';
import { estimateTokens } from '../src/core/search/token-budget.ts';
import { TIER_DEFAULTS } from '../src/core/model-config.ts';

const JA = 'ユーザー：来期の予算について確認したいです。\nアシスタント：承知しました。資料を確認します。\n';
const EN = 'User: please confirm the budget for next year.\nAssistant: understood, checking the sheet.\n';
const fill = (line: string, chars: number) => line.repeat(Math.ceil(chars / line.length));

describe('transcript chunks (#12685)', () => {
  const HASH = 'cafebabedeadbeef';
  const budget = 180_000;
  const maxChars = computeChunkCharBudget('anthropic:claude-sonnet-4-6', null);
  const half = fill(EN, 500_000);
  for (const [name, content] of [
    ['Japanese', fill(JA, 400_000)],
    ['half English, half Japanese', fill(EN + JA, 700_000)],
    ['English first, then Japanese', half + fill(JA, 400_000)],
    ['Japanese first, then English', fill(JA, 400_000) + half],
  ] as const) {
    test(`${name}: every chunk fits the token budget and the chunks rejoin`, () => {
      const chunks = splitTranscriptByBudget(content, HASH, maxChars);
      expect(Math.max(...chunks.map(estimateTokens))).toBeLessThanOrEqual(budget);
      expect(chunks.join('')).toBe(content);
      expect(splitTranscriptByBudget(content, HASH, maxChars)).toEqual(chunks);
    });
  }
  test('English splits as before: two chunks of at most the character budget', () => {
    const chunks = splitTranscriptByBudget(fill(EN, 1_000_000), HASH, maxChars);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.length).toBeLessThanOrEqual(maxChars);
  });
});

describe('dream.synthesize.budget_usd (#12678)', () => {
  let engine: PGLiteEngine;
  let schemaVersion: string;
  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ database_url: '' }); await engine.initSchema();
    schemaVersion = (await engine.getConfig('version')) ?? '7';
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); await engine.setConfig('version', schemaVersion); });

  async function synthesize(content: string, settings: Record<string, string> = {}, finished: (hash16: string) => string[] = () => []) {
    const [brainDir, corpusDir, home] = ['brain', 'corpus', 'home'].map(n => fs.mkdtempSync(path.join(os.tmpdir(), `gbrain-cjk-${n}-`))) as [string, string, string];
    for (const [k, v] of Object.entries({ 'dream.synthesize.enabled': 'true', 'dream.synthesize.session_corpus_dir': corpusDir, 'models.dream.synthesize': 'anthropic:claude-haiku-5-5',
      'dream.synthesize.mode': 'oneshot', 'agent.max_output_tokens': '8192', 'dream.synthesize.budget_usd': '0.03', ...settings })) await engine.setConfig(k, v);
    const file = path.join(corpusDir, '2026-12-10-session.txt');
    fs.writeFileSync(file, content);
    await engine.putDreamVerdict(file, createHash('sha256').update(content, 'utf8').digest('hex'), { worth_processing: true, reasons: ['seed'], score: 0.9,
      content_type: null, segments: [], entities: [], model: TIER_DEFAULTS.utility, triage_version: TRIAGE_VERSION });
    const hash16 = createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
    for (const chunk of finished(hash16)) await engine.executeRaw("INSERT INTO minion_jobs (submission_authority, name, queue, status, idempotency_key, data, finished_at) VALUES ('{\"version\":1,\"kind\":\"application\"}'::jsonb, 'subagent', 'dream-inline-old-run', 'completed', $1, '{\"source_id\":\"default\"}'::jsonb, now())",
      [`dream:synth-v2:default:filename:2026-12-10-session.txt:${hash16}${chunk}`]);
    const claim = MinionQueue.prototype.claim;
    MinionQueue.prototype.claim = async () => {
      await engine.executeRaw("UPDATE minion_jobs SET status = 'cancelled', finished_at = now() WHERE name = 'subagent' AND status = 'waiting'");
      return null;
    };
    try {
      const result = await withEnv({ ANTHROPIC_API_KEY: undefined, GBRAIN_HOME: home }, () => runPhaseSynthesize(engine, { brainDir, dryRun: false }));
      const jobs = await engine.executeRaw("SELECT id FROM minion_jobs WHERE name = 'subagent' AND status <> 'completed'");
      return { submitted: jobs.length, skips: ((result.details as { skips?: Array<{ reason: string }> }).skips ?? []).map(s => s.reason) };
    } finally {
      MinionQueue.prototype.claim = claim;
      for (const d of [brainDir, corpusDir, home]) fs.rmSync(d, { recursive: true, force: true });
    }
  }

  test('a Japanese transcript that costs more than the cap is not submitted', async () => {
    const run = await synthesize(fill(JA, 150_000));
    expect(run.submitted).toBe(0);
    expect(run.skips.join()).toContain('over_budget_alone');
  }, 60_000);
  const chunked = { 'dream.synthesize.budget_usd': '5', 'dream.synthesize.max_prompt_tokens': '100000' };
  test('#12685: after the split changed, a chunk finished under the old split is not taken for one of the new split', async () => {
    const mixed = 'a'.repeat(300_000) + '漢'.repeat(90_000);
    expect(await synthesize(mixed, chunked, () => [':c1of2'])).toEqual({ submitted: 2, skips: [] });
  }, 60_000);
  test('#12685: a transcript finished in full under either split is not synthesized again', async () => {
    const mixed = 'a'.repeat(300_000) + '漢'.repeat(90_000);
    for (const set of [[':c0of2', ':c1of2'], [':c0of2t350000', ':c1of2t350000']]) {
      expect(await synthesize(mixed, chunked, () => set)).toEqual({ submitted: 0, skips: ['already_synthesized_v2_chunked'] });
      await resetPgliteState(engine);
      await engine.setConfig('version', schemaVersion);
    }
  }, 60_000);
  test('#12685: a chunk finished under another token budget is not taken for one of this split', async () => {
    const han = '漢'.repeat(150_000);
    expect(await synthesize(han, chunked)).toEqual({ submitted: 2, skips: [] });
    await engine.executeRaw("UPDATE minion_jobs SET status = 'completed' WHERE name = 'subagent' AND idempotency_key LIKE '%:c0of2%'");
    await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'subagent' AND status = 'cancelled'");
    expect(await synthesize(han, { ...chunked, 'dream.synthesize.max_prompt_tokens': '120000' })).toEqual({ submitted: 2, skips: [] });
  }, 60_000);
  test('#12685: a chunk finished under another token budget that cuts in the same places is not bought again', async () => {
    const han = `${'漢'.repeat(80_000)}\n${'漢'.repeat(70_000)}`;
    expect(await synthesize(han, chunked)).toEqual({ submitted: 2, skips: [] });
    await engine.executeRaw("UPDATE minion_jobs SET status = 'completed' WHERE name = 'subagent' AND idempotency_key LIKE '%:c0of2%'");
    await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'subagent' AND status = 'cancelled'");
    expect(await synthesize(han, { ...chunked, 'dream.synthesize.max_prompt_tokens': '120000' })).toEqual({ submitted: 1, skips: [] });
  }, 60_000);
  test('#12685: a transcript whose split did not move reuses the chunk an earlier run finished, Chinese text or not', async () => {
    expect(await synthesize('a'.repeat(350_000) + '漢漢', chunked, () => [':c0of2'])).toEqual({ submitted: 1, skips: [] });
  }, 60_000);
  test('#12685: an English transcript still reuses the chunk an earlier run finished', async () => {
    expect(await synthesize(fill(EN, 500_000), chunked, () => [':c1of2'])).toEqual({ submitted: 1, skips: [] });
  }, 60_000);
  test('an English transcript of the same length is still submitted', async () => {
    expect(await synthesize(fill(EN, 150_000))).toEqual({ submitted: 1, skips: [] });
  }, 60_000);
});
