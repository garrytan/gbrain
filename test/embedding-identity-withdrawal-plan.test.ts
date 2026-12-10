/**
 * #11350: the stale-fact census must not merge-join fact_withdrawals on visibility
 * alone (the fingerprint would then run once per fact x withdrawal pair).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { eligibleFactEmbedding, staleFactEmbedding } from '../src/core/facts/embedding-identity.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('census plan has no merge join keyed on visibility', async () => {
  // Rule out the other join methods so the plan shows which clause the merge join is keyed on.
  await engine.executeRaw(`SET enable_hashjoin = off`);
  await engine.executeRaw(`SET enable_nestloop = off`);
  const rows = await engine.executeRaw<Record<string, string>>(
    `EXPLAIN SELECT count(*) FROM facts f WHERE f.source_id=$1 AND ${eligibleFactEmbedding} AND ${staleFactEmbedding}`,
    ['default', ['audit'], 'm', 1536]);
  await engine.executeRaw(`RESET enable_hashjoin`);
  await engine.executeRaw(`RESET enable_nestloop`);
  const plan = rows.map(r => Object.values(r).join(' ')).join('\n');
  expect(plan).not.toMatch(/Merge Cond: \(f\.visibility = /);
});
