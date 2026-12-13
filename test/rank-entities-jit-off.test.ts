/**
 * rank_entities' ranking statement must run with Postgres JIT off. Its materialized CTEs make the planner
 * estimate ~115M rows where ~25k exist on a 20k-page brain, which crosses jit_optimize_above_cost: LLVM then
 * compiled for ~590 of ~680 ms on a ranking that executes in ~90 ms (EXPLAIN ANALYZE, pgvector pg16, 0.60.846.0).
 *
 * Protects: the ranking statement is sent with jitOff: true next to its timeoutMs, for the trusted local caller
 * and for a remote one, and the ranking still answers. Fails when the option is dropped.
 * PGLite has no JIT and ignores the option; the spy reads what the op asks for.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { RANK_ENTITIES_STATEMENT_MS } from '../src/core/ops/graph-rank.ts';

type RawOpts = { timeoutMs?: number; jitOff?: boolean };
let engine: PGLiteEngine;
const seen: RawOpts[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const local = { remote: false, transport: 'stdio', sourceId: 'default' } as never;
  await dispatchToolCall(engine, 'put_page', { slug: 'people/alice-example', content: '---\ntitle: Alice Example\ntype: person\n---\nAlice works at [[companies/acme-example]].' }, local);
  await dispatchToolCall(engine, 'put_page', { slug: 'people/bob-example', content: '---\ntitle: Bob Example\ntype: person\n---\nBob reports to [[people/alice-example]].' }, local);
  await dispatchToolCall(engine, 'put_page', { slug: 'companies/acme-example', content: '---\ntitle: Acme Example\ntype: company\n---\nCEO is [[people/alice-example]].' }, local);
  // Unbound on purpose: a transaction-scoped engine inherits this method, and `this` must stay that engine,
  // or its statements would run outside the transaction and wait on its lock.
  const original = Object.getPrototypeOf(engine).executeRaw as BrainEngine['executeRaw'];
  (engine as unknown as { executeRaw: BrainEngine['executeRaw'] }).executeRaw = function (this: BrainEngine, sql: string, params?: unknown[], opts?: RawOpts) {
    if (sql.includes('WITH RECURSIVE readable')) seen.push({ ...opts });
    return original.call(this, sql, params, opts as never);
  } as BrainEngine['executeRaw'];
});
afterAll(async () => { await engine.disconnect(); });

describe('rank_entities runs its ranking with JIT off', () => {
  for (const remote of [false, true]) {
    test(`${remote ? 'remote' : 'trusted local'} caller`, async () => {
      seen.length = 0;
      const res = await dispatchToolCall(engine, 'rank_entities', { types: ['person', 'company'] }, { remote, transport: 'stdio', sourceId: 'default' } as never);
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content[0] as { text: string }).text);
      expect(JSON.stringify(body)).toContain('people/alice-example');
      expect(seen).toHaveLength(1);
      expect(seen[0]!.jitOff).toBe(true);
      expect(seen[0]!.timeoutMs).toBe(RANK_ENTITIES_STATEMENT_MS);
    });
  }
});
