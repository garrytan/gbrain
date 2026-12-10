// Throwaway probe (never committed): does master's stale-fact embedding backfill send a scope-page claim
// that a `memory/scope` withdrawal covers?
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { countStaleFactEmbeddings } from '../src/core/facts/embedding-identity.ts';
import { factWithdrawalSubjectSql, withdrawalCoversFactSql } from '../src/core/access/member-facts.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { testBackends } from './helpers/test-backends.ts';

const SOURCE = 'probe-scope-embed';
const MODEL = 'openai:text-embedding-3-small';
const CLAIM = 'the scope page secret claim';
let calls: string[][] = [];
let DIMS = 0;

for (const backend of testBackends()) describe('scope withdrawal vs embedding backfill (' + backend + ')', () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);
    DIMS = (await readFactsEmbeddingDim(engine)).dims!;
    await engine.setConfig('embedding_model', MODEL);
    await engine.setConfig('embedding_dimensions', String(DIMS));
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      calls.push([...values]);
      return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(DIMS).fill(0.25)) };
    }) as never);
  });
  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    if (backend === 'pglite') await engine.disconnect();
  });

  test('a scope-page claim covered by its memory/scope withdrawal', async () => {
    const row = await engine.insertFact({ fact: CLAIM, kind: 'fact', confidence: 1, source: 'notes', visibility: 'world', notability: 'medium' }, { source_id: SOURCE });
    await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/scope', entity_slug = NULL WHERE id = $1`, [row.id]);
    const [subj] = await engine.executeRaw<{ subject: string }>(`SELECT ${factWithdrawalSubjectSql('f')} AS subject FROM facts f WHERE f.id = $1`, [row.id]);
    console.log('forget subject for this fact:', subj.subject);
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', $2, gbrain_fact_fingerprint($3))`, [SOURCE, subj.subject, CLAIM]);
    const [state] = await engine.executeRaw<{ expired: boolean; covered: boolean }>(
      `SELECT f.expired_at IS NOT NULL AS expired, EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility
         AND w.fact_hash = gbrain_fact_fingerprint(f.fact) AND ${withdrawalCoversFactSql('w', 'f')}) AS covered FROM facts f WHERE f.id = $1`, [row.id]);
    console.log('fact expired:', state.expired, 'canonical coverage says withdrawn:', state.covered);
    const census = await countStaleFactEmbeddings(engine, MODEL, DIMS, SOURCE);
    console.log('master stale census count:', census.count);
    calls = [];
    const result = await embedStaleFacts(engine, { sourceId: SOURCE, yes: true, maxCostUsd: 1 } as never);
    console.log('embed result embedded:', (result as { embedded?: number }).embedded, 'provider inputs:', JSON.stringify(calls));
    expect(state.covered).toBe(true);
    expect(calls.flat()).not.toContain(CLAIM);
  });

  test('re-saving the claim on the scope page after the withdrawal leaves it active (insert guard)', async () => {
    const CLAIM2 = 'a second scope claim re-saved after forget';
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', 'memory/scope', gbrain_fact_fingerprint($2))`, [SOURCE, CLAIM2]);
    const [r] = await engine.executeRaw<{ id: string; expired: boolean }>(
      `INSERT INTO facts (source_id, fact, kind, confidence, source, visibility, notability, source_markdown_slug, entity_slug)
       VALUES ($1, $2, 'fact', 1, 'notes', 'world', 'medium', 'memory/scope', NULL) RETURNING id::text, expired_at IS NOT NULL AS expired`, [SOURCE, CLAIM2]);
    console.log('re-saved row expired by insert guard:', r.expired);
    calls = [];
    await embedStaleFacts(engine, { sourceId: SOURCE, yes: true, maxCostUsd: 1 } as never);
    console.log('provider inputs after re-save:', JSON.stringify(calls));
    expect(calls.flat()).not.toContain(CLAIM2);
  });
});
