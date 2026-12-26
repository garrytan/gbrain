/**
 * #11881: the unwithdrawn-facts classification fingerprints a page's active facts once, not once per candidate.
 * Seam: a recording db stub captures the statement; a correlated per-candidate fingerprint of `facts` is what made
 * the in-publication re-classification exceed the statement budget on fact-heavy pages.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { classifyUnwithdrawnFacts } from '../src/core/repair/unwithdrawn-facts.ts';

describe('classifyUnwithdrawnFacts active-duplicate lookup', () => {
  test('does not fingerprint facts inside the per-candidate EXISTS subquery', async () => {
    const statements: string[] = [];
    const db = { executeRaw: async (sql: string) => { statements.push(sql); return []; } } as unknown as BrainEngine;
    // The stub has no managed-mode row, so the call ends in an error after the statement is captured; the outcome is the statement.
    await classifyUnwithdrawnFacts(db, ['default'], { slug: 'people/example' }).catch(() => undefined);
    const sql = statements[0]!;
    const exists = sql.slice(sql.indexOf('EXISTS (SELECT 1 FROM'));
    const subquery = exists.slice(0, exists.indexOf('AS active_duplicate'));
    expect(subquery).not.toContain('gbrain_fact_fingerprint(');
  });
});
