/**
 * Regression test for aggregate synthesis budget pricing (PR #11473 review finding):
 * When synthesize checks a whole transcript atomically across multiple chunks or
 * agentic turns, each request below the model's long_prompt threshold must be
 * priced at its own prompt tier rather than letting the summed token count
 * falsely trigger long_prompt pricing and skip an affordable transcript.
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

describe('runPhaseSynthesize — per-request long_prompt budget pricing', () => {
  test('Haiku 5.5 multi-turn agentic transcript below 100K per turn is not inflated 5x and skipped', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-bpr-brain-'));
    const corpusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-bpr-corpus-'));
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-bpr-home-'));
    await engine.setConfig('dream.synthesize.enabled', 'true');
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);
    await engine.setConfig('models.dream.synthesize', 'anthropic:claude-haiku-5-5');
    await engine.setConfig('dream.synthesize.mode', 'agentic');
    await engine.setConfig('dream.synthesize.max_turns', '5');
    await engine.setConfig('agent.max_output_tokens', '8192');
    // ~120K chars -> ~30K tokens per prompt (<=100K Haiku 5.5 threshold),
    // x 5 agentic turns = ~155K aggregate tokens (>100K threshold).
    // True per-request cost at $0.10/$0.50: ~$0.036.
    // Inflated 5x aggregate cost at $0.50/$2.50: ~$0.180.
    // A $0.08 budget sits squarely between them.
    await engine.setConfig('dream.synthesize.budget_usd', '0.08');

    const content = ('[user] Discuss architecture and quarterly milestones in detail.\n' +
      '[assistant] Captured concrete milestones and follow-up decisions.\n').repeat(950);
    const filePath = path.join(corpusDir, '2026-12-10-multi-turn.txt');
    fs.writeFileSync(filePath, content);
    await engine.putDreamVerdict(filePath, createHash('sha256').update(content, 'utf8').digest('hex'), {
      worth_processing: true, reasons: ['seed'], score: 0.9, content_type: null, segments: [], entities: [],
      model: TIER_DEFAULTS.utility, triage_version: TRIAGE_VERSION,
    });

    let queuedAtDrain = 0;
    const realClaim = MinionQueue.prototype.claim;
    MinionQueue.prototype.claim = async function (this: MinionQueue) {
      const rows = await engine.executeRaw<{ status: string }>(
        `SELECT status FROM minion_jobs WHERE name = 'subagent'`,
      );
      queuedAtDrain = rows.length;
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'cancelled', finished_at = now(), error_text = 'test: stop before run' WHERE name = 'subagent' AND status = 'waiting'`,
      );
      return null;
    };

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await withEnv({ ANTHROPIC_API_KEY: undefined, GBRAIN_HOME: tmpHome }, () =>
        runPhaseSynthesize(engine, { brainDir, dryRun: false }));
    } finally {
      MinionQueue.prototype.claim = realClaim;
      for (const d of [brainDir, corpusDir, tmpHome]) fs.rmSync(d, { recursive: true, force: true });
    }

    const skips = (result.details as { skips?: Array<{ filePath: string; reason: string }> }).skips ?? [];
    expect(skips).toEqual([]);
    expect(queuedAtDrain).toBe(1);
  });

  test('Haiku 5.5 multi-chunk oneshot transcript below 100K per chunk is not inflated 5x and skipped', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-bpr2-brain-'));
    const corpusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-bpr2-corpus-'));
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-synth-bpr2-home-'));
    await engine.setConfig('dream.synthesize.enabled', 'true');
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);
    await engine.setConfig('models.dream.synthesize', 'anthropic:claude-haiku-5-5');
    await engine.setConfig('dream.synthesize.mode', 'oneshot');
    await engine.setConfig('dream.synthesize.max_prompt_tokens', '60000');
    await engine.setConfig('agent.max_output_tokens', '8192');
    // ~460K chars split at 60K prompt tokens -> 3 chunks, each ~40-60K tokens (<=100K),
    // aggregate >115K tokens (>100K).
    // True per-request cost at $0.10/$0.50: ~$0.024.
    // Inflated 5x aggregate cost at $0.50/$2.50: ~$0.120.
    // A $0.06 budget sits squarely between them.
    await engine.setConfig('dream.synthesize.budget_usd', '0.06');

    const content = ('[user] Segment notes covering roadmap, metrics, and engineering reviews.\n' +
      '[assistant] Recorded the summary and action items for the team.\n').repeat(3400);
    const filePath = path.join(corpusDir, '2026-12-10-multi-chunk.txt');
    fs.writeFileSync(filePath, content);
    await engine.putDreamVerdict(filePath, createHash('sha256').update(content, 'utf8').digest('hex'), {
      worth_processing: true, reasons: ['seed'], score: 0.9, content_type: null, segments: [], entities: [],
      model: TIER_DEFAULTS.utility, triage_version: TRIAGE_VERSION,
    });

    let queuedAtDrain = 0;
    const realClaim = MinionQueue.prototype.claim;
    MinionQueue.prototype.claim = async function (this: MinionQueue) {
      const rows = await engine.executeRaw<{ status: string }>(
        `SELECT status FROM minion_jobs WHERE name = 'subagent'`,
      );
      queuedAtDrain = rows.length;
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'cancelled', finished_at = now(), error_text = 'test: stop before run' WHERE name = 'subagent' AND status = 'waiting'`,
      );
      return null;
    };

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await withEnv({ ANTHROPIC_API_KEY: undefined, GBRAIN_HOME: tmpHome }, () =>
        runPhaseSynthesize(engine, { brainDir, dryRun: false }));
    } finally {
      MinionQueue.prototype.claim = realClaim;
      for (const d of [brainDir, corpusDir, tmpHome]) fs.rmSync(d, { recursive: true, force: true });
    }

    const skips = (result.details as { skips?: Array<{ filePath: string; reason: string }> }).skips ?? [];
    expect(skips).toEqual([]);
    expect(queuedAtDrain).toBeGreaterThanOrEqual(2);
  });
});
