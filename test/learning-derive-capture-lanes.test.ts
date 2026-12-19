/**
 * Protects: learning_derive records high-notability facts from the capture lanes (sweep:corpus, hook:compact,
 * hook:writeback) as fact_added, and leaves lower-notability capture facts and unrelated sources out.
 * Fails when: the fact_added producer matches only extract_facts and conversation-facts sources.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';

describe('learning_derive capture lanes', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); }, 60_000);

  test('high-notability capture-lane facts become fact_added items', async () => {
    const add = (fact: string, source: string, notability: string) => engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, notability) VALUES ('default', NULL, $1, 'fact', 'private', $2, $3)`,
      [fact, source, notability]);
    await add('corpus high', 'sweep:corpus', 'high');
    await add('compact high', 'hook:compact', 'high');
    await add('writeback high', 'hook:writeback', 'high');
    await add('corpus medium', 'sweep:corpus', 'medium');
    await add('other high', 'fixture', 'high');
    const phase = await runPhaseLearningDerive(engine, { runId: '00000000-0000-4000-8000-000000000000', dryRun: false });
    const rows = await engine.executeRaw<{ fact: string }>(
      `SELECT f.fact FROM learning_items li JOIN facts f ON f.id = li.target_id WHERE li.kind = 'fact_added' ORDER BY f.fact`);
    expect(phase.status).toBe('ok');
    expect(rows.map(r => r.fact)).toEqual(['compact high', 'corpus high', 'writeback high']);
  });
});
