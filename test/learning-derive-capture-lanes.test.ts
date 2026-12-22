import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.putPage('people/alice-example', {
    type: 'person',
    title: 'Alice Example',
    compiled_truth: 'Alice Example profile.',
    timeline: '',
  });
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11893: learning_derive surfaces high-notability CAPTURE_LANES facts', () => {
  test('includes high-notability capture-lane facts and excludes low/medium notability capture facts', async () => {
    await engine.executeRaw(
      `INSERT INTO facts (entity_slug, source_id, fact, kind, confidence, visibility, notability, source)
       VALUES
         ('people/alice-example', 'default', 'High notability hook writeback fact', 'fact', 0.9, 'world', 'high', 'hook:writeback'),
         ('people/alice-example', 'default', 'High notability sweep corpus fact', 'fact', 0.9, 'world', 'high', 'sweep:corpus'),
         ('people/alice-example', 'default', 'Medium notability hook writeback fact', 'fact', 0.9, 'world', 'medium', 'hook:writeback'),
         ('people/alice-example', 'default', 'Low notability hook compact fact', 'fact', 0.9, 'world', 'low', 'hook:compact')`,
    );

    await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
    const learned = await engine.executeRaw<{ fact: string }>(
      `SELECT f.fact FROM learning_items li JOIN facts f ON f.id = li.target_id WHERE li.kind = 'fact_added' AND li.target_table = 'facts'`,
    );
    const facts = learned.map(r => r.fact);
    expect(facts).toContain('High notability hook writeback fact');
    expect(facts).toContain('High notability sweep corpus fact');
    expect(facts).not.toContain('Medium notability hook writeback fact');
    expect(facts).not.toContain('Low notability hook compact fact');
  }, 60_000);
});
