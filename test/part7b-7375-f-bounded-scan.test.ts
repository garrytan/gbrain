/**
 * Addendum B for group f: doctor's `atom_fence_rows` bounds each of its two statements by PLAN_STATEMENT_MS. The typed members
 * (listAtomFenceCandidates, listPageTruths) must send that bound through the engine's own executeRaw, which is where Postgres
 * applies its statement deadline; a typed member that dropped it would let the scan run unbounded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { atomFenceRowsCheck } from '../src/commands/doctor/checks/atom-fence-rows.ts';
import { PLAN_STATEMENT_MS } from '../src/core/repair/visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const FENCE = '<!-- gbrain:facts:begin -->\n| # | claim |\n<!-- gbrain:facts:end -->';

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; }
  }, 120_000);
  afterAll(async () => { await close?.(); if (kind === 'pglite') await engine.disconnect(); });

  test(`atom_fence_rows sends PLAN_STATEMENT_MS with the candidate scan and the origin read (${kind})`, async () => {
    await engine.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: `intro\n${FENCE}` });
    await engine.putPage('atoms/a', { type: 'atom', title: 'A', compiled_truth: 'a claim', frontmatter: { visibility: 'world', source_slug: 'notes/origin' } });
    const bounds: Array<{ statement: string; timeoutMs: unknown }> = [];
    const original = engine.executeRaw.bind(engine);
    (engine as { executeRaw: unknown }).executeRaw = (sql: string, params?: unknown[], opts?: { timeoutMs?: number }) => {
      bounds.push({ statement: sql.includes('a.type=\'atom\'') ? 'candidates' : sql.includes('compiled_truth AS body') ? 'truths' : 'other', timeoutMs: opts?.timeoutMs });
      return original(sql, params, opts as never);
    };
    try { await atomFenceRowsCheck(engine, ['default']); } finally { delete (engine as { executeRaw?: unknown }).executeRaw; }
    expect(bounds.filter(b => b.statement !== 'other')).toEqual([{ statement: 'candidates', timeoutMs: PLAN_STATEMENT_MS }, { statement: 'truths', timeoutMs: PLAN_STATEMENT_MS }]);
  });
}
