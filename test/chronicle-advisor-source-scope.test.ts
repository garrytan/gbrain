/** #11294: the coverage-gap fix must scan the source whose pages it counts. */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { collectChronicle } from '../src/core/advisor/collect-chronicle.ts';
import type { AdvisorContext } from '../src/core/advisor/types.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('team-notes', 'team-notes') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('team-notes', 'meetings/standup', 'meeting', 'standup', $1)`,
    ['x'.repeat(120)],
  );
});
afterAll(async () => { await engine.disconnect(); });

describe('chronicle_coverage_gap source scope', () => {
  test('a gap in a named source points the backfill at that source', async () => {
    const findings = await collectChronicle.collect({ engine, remote: false } as unknown as AdvisorContext);
    const gaps = findings.filter((f) => f.id.startsWith('chronicle_coverage_gap'));
    expect(gaps.length).toBe(1);
    const argv = gaps[0]!.fix.command_argv ?? [];
    expect(argv.slice(2, 4)).toEqual(['--source', 'team-notes']);
  });
});
