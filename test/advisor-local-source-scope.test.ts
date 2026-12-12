/**
 * The advisor op reads its source scope for the trusted local caller from the call's own source. A local run on one
 * source of a multi-source brain reports that source only (it must not enumerate the brain's other sources), as it did
 * before the `--as` preview scoping; the `--as` preview keeps the member's floor, and a remote grant keeps its grant.
 * Synthetic fixtures; keyless PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

type Report = { findings: Array<{ id: string }> };

describe('advisor source scope for the trusted local caller', () => {
  let engine: PGLiteEngine;
  const advisor = operationsByName['advisor']!;
  const ctx = (over: Partial<OperationContext>): OperationContext => ({
    engine, config: {} as OperationContext['config'], logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
    dryRun: false, ...over,
  } as OperationContext);
  const gapIds = async (over: Partial<OperationContext>) =>
    ((await advisor.handler(ctx(over), {})) as Report).findings.map(f => f.id).filter(id => id.startsWith('chronicle_coverage_gap')).sort();

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('mcp.publish_advisor', 'true');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a', 'Source A'), ('source-b', 'Source B')");
    for (const sourceId of ['source-a', 'source-b']) {
      await engine.putPage(`meetings/${sourceId}-1`, { type: 'meeting', title: `Meeting ${sourceId}`, compiled_truth: 'x'.repeat(140), frontmatter: { date: '2026-12-07' } }, { sourceId });
    }
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('a local run on one source reports that source and not the brain\'s other sources', async () => {
    const ids = await gapIds({ remote: false, sourceId: 'source-a' });
    expect(ids).toContain('chronicle_coverage_gap:source-a');
    expect(ids).not.toContain('chronicle_coverage_gap:source-b');
  });

  test('a remote grant keeps reporting only its granted sources', async () => {
    const ids = await gapIds({ remote: true, transport: 'http', sourceId: 'source-a', auth: { allowedSources: ['source-a'] } as unknown as OperationContext['auth'] });
    expect(ids).toEqual(['chronicle_coverage_gap:source-a']);
  });
});
