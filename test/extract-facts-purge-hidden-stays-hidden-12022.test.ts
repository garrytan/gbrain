/**
 * #12022: a fact row a page purge hid (hideDerivedRows: expired and marked needs_rederive) because its input page was
 * purged stays hidden when the next extract_facts cycle reconciles the fence that still states the claim.
 *
 * Real PGLite, no provider calls.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { hideDerivedRows } from '../src/core/facts/derivation-inputs.ts';

let engine: PGLiteEngine;

const body = `# Acme

Body.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Acme's contract ends in March | fact | 1.0 | world | medium | 2024-01-01 |  | chat |  |
<!--- gbrain:facts:end -->
`;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

describe('extract_facts after a purge hid a derived fact', () => {
  test('the reconcile keeps the hidden fact expired', async () => {
    const slug = 'clients/acme';
    await engine.putPage(slug, { title: slug, type: 'company', compiled_truth: body, frontmatter: {}, timeline: '' });
    await runExtractFacts(engine, { slugs: [slug] });
    const [created] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id='default' AND source_markdown_slug=$1`, [slug]);
    expect(created).toBeDefined();
    await hideDerivedRows(engine, [{ table: 'facts', id: String(created.id), depth: 1 }], { sourceId: 'default', requestId: null, reason: 'page purge' });
    await runExtractFacts(engine, { slugs: [slug] });
    const after = await engine.executeRaw<{ id: number; expired: boolean }>(
      `SELECT id, expired_at IS NOT NULL AS expired FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND id=$2`, [slug, created.id]);
    expect(after.map(r => r.expired)).toEqual([true]);
    const active = await engine.executeRaw(`SELECT id FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND expired_at IS NULL`, [slug]);
    expect(active.length).toBe(0);
  });
});
