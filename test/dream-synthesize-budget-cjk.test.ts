/**
 * The dream cycle's spend checks count a CJK character as a token, as gbrain's `estimateTokens` does.
 *
 * Protects: a Japanese transcript whose prompt is about 115,000 tokens (over Haiku 5.5's 100,000-token long-prompt
 * threshold) is priced at that size, so under `dream.synthesize.budget_usd` 0.03 it is skipped as
 * `over_budget_alone` instead of being submitted; an English transcript of the same length (about 38,000 tokens) is
 * still submitted under the same cap. Regression it catches: synthesize priced every prompt at `length / 4` tokens,
 * so the Japanese transcript was estimated at about 38,000 tokens on the short-prompt tier (under $0.01) and submitted
 * although it costs about $0.08.
 * Seams: `runPhaseSynthesize` on PGLite with a seeded triage verdict; the queue's claim is stubbed so no child runs.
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
import { runPhaseSynthesize, TRIAGE_VERSION } from '../src/core/cycle/synthesize.ts';
import { TIER_DEFAULTS } from '../src/core/model-config.ts';

let engine: PGLiteEngine;
let schemaVersion: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  schemaVersion = (await engine.getConfig('version')) ?? '7';
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('version', schemaVersion);
});

/** One synthesize run over one transcript of about 150,000 characters; the subagent jobs it queued and its skips. */
async function synthesizeOne(name: string, line: string): Promise<{ queued: number; skips: Array<{ filePath: string; reason: string }> }> {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-cjk-brain-'));
  const corpusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-cjk-corpus-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-cjk-home-'));
  await engine.setConfig('dream.synthesize.enabled', 'true');
  await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);
  await engine.setConfig('models.dream.synthesize', 'anthropic:claude-haiku-5-5');
  await engine.setConfig('dream.synthesize.mode', 'oneshot');
  await engine.setConfig('agent.max_output_tokens', '8192');
  await engine.setConfig('dream.synthesize.budget_usd', '0.03');
  const content = line.repeat(Math.ceil(150_000 / line.length));
  const filePath = path.join(corpusDir, `2026-12-10-${name}.txt`);
  fs.writeFileSync(filePath, content);
  await engine.putDreamVerdict(filePath, createHash('sha256').update(content, 'utf8').digest('hex'), {
    worth_processing: true, reasons: ['seed'], score: 0.9, content_type: null, segments: [], entities: [],
    model: TIER_DEFAULTS.utility, triage_version: TRIAGE_VERSION,
  });
  let queued = 0;
  const realClaim = MinionQueue.prototype.claim;
  MinionQueue.prototype.claim = async function (this: MinionQueue) {
    queued = (await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE name = 'subagent'`)).length;
    await engine.executeRaw(
      `UPDATE minion_jobs SET status = 'cancelled', finished_at = now(), error_text = 'test: stop before run' WHERE name = 'subagent' AND status = 'waiting'`,
    );
    return null;
  };
  try {
    const result = await withEnv({ ANTHROPIC_API_KEY: undefined, GBRAIN_HOME: tmpHome }, () =>
      runPhaseSynthesize(engine, { brainDir, dryRun: false }));
    return { queued, skips: (result.details as { skips?: Array<{ filePath: string; reason: string }> }).skips ?? [] };
  } finally {
    MinionQueue.prototype.claim = realClaim;
    for (const d of [brainDir, corpusDir, tmpHome]) fs.rmSync(d, { recursive: true, force: true });
  }
}

describe('runPhaseSynthesize prices a CJK transcript at its token count', () => {
  test('a Japanese transcript over the cap at its real size is skipped, not submitted', async () => {
    const { queued, skips } = await synthesizeOne('japanese',
      '[user] 来期の予算について確認したいです。資料の数字を教えてください。\n[assistant] 承知しました。予算案の数字を確認して、決定事項をまとめます。\n');
    expect(queued).toBe(0);
    expect(skips).toHaveLength(1);
    expect(skips[0]!.reason).toMatch(/^over_budget_alone: \$0\.0[5-9]\d* > \$0\.03$/);
  });

  test('an English transcript of the same length is still submitted under the same cap', async () => {
    const { queued, skips } = await synthesizeOne('english',
      '[user] Discuss the budget for next quarter and the figures in the deck.\n[assistant] Noted the figures and the decisions for the team.\n');
    expect(skips).toEqual([]);
    expect(queued).toBe(1);
  });
});
