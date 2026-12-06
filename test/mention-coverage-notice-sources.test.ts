import { describe, expect, test } from 'bun:test';
import { INDEX_VERSION_STAMP } from '../src/core/mentions/pass.ts';
import { mentionCoverageNotice, readMentionCoverage } from '../src/core/mentions/coverage.ts';
import { cliRenderContext, renderAction } from '../src/core/agent-output.ts';

const row = (source_id: string, state: string, pending: number) => ({
  source_id,
  state,
  pending,
  counted_at: '2026-12-02T00:00:00.000000Z',
  last_pass_at: null,
  policy_fingerprint: `h;${INDEX_VERSION_STAMP}`,
});

const fakeEngine = (rows: ReturnType<typeof row>[]) => ({
  getConfig: async () => null,
  executeRaw: async (sql: string) => (sql.includes('FROM mention_index_status') ? rows : [{ n: 0 }]),
}) as never;

function collectArgvs(rendered: ReturnType<typeof renderAction>): string[][] {
  const argvs: string[][] = [];
  for (let cur: typeof rendered | undefined = rendered; cur; cur = cur.then) {
    argvs.push(cur.argv ?? []);
  }
  return argvs;
}

describe('mention_index notice names every degraded source (#10919)', () => {
  test('chains one --source-id catch-up per pending source despite a single routing pin', async () => {
    const coverage = await readMentionCoverage(
      fakeEngine([row('default', 'pending', 3), row('wiki', 'pending', 5), row('clean', 'complete', 0)]),
      ['default', 'wiki', 'clean'],
    );
    expect(coverage.pending_pages).toBe(8);
    const fix = mentionCoverageNotice(coverage)!.fix!;
    const rendered = renderAction(fix, cliRenderContext({ routing: { source: 'default' } }));
    const argvs = collectArgvs(rendered);
    const sources = argvs.map(v => v[v.indexOf('--source-id') + 1]);
    expect(sources.sort()).toEqual(['default', 'wiki']);
    for (const v of argvs) expect(v.filter(x => x === '--source-id').length).toBe(1);
  });

  test('names a non-routing pending source, unsettled zero-count pending source, and failed source', async () => {
    const coverage = await readMentionCoverage(
      fakeEngine([
        row('default', 'complete', 0),
        row('wiki', 'pending', 0),
        row('notes', 'failed', 0),
      ]),
      ['default', 'wiki', 'notes'],
    );
    expect(coverage.state).toBe('failed');
    // Survives object spread and JSON round-trip (no fragile hidden Symbol).
    const roundTripped = JSON.parse(JSON.stringify({ ...coverage }));
    const fix = mentionCoverageNotice(roundTripped)!.fix!;
    const rendered = renderAction(fix, cliRenderContext({ routing: { source: 'default' } }));
    const argvs = collectArgvs(rendered);
    const sources = argvs.map(v => v[v.indexOf('--source-id') + 1]);
    expect(sources.sort()).toEqual(['notes', 'wiki']);
  });
});
