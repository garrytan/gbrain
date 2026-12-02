import { describe, expect, test } from 'bun:test';
import { INDEX_VERSION_STAMP } from '../src/core/mentions/pass.ts';
import { mentionCoverageNotice, readMentionCoverage } from '../src/core/mentions/coverage.ts';
import { renderAction, cliRenderContext } from '../src/core/agent-output.ts';

const row = (source_id: string, pending: number) => ({
  source_id, state: 'pending', pending, counted_at: '2026-12-02T00:00:00.000000Z', last_pass_at: null, policy_fingerprint: `h;${INDEX_VERSION_STAMP}`,
});
const fakeEngine = (rows: ReturnType<typeof row>[]) => ({
  getConfig: async () => null,
  executeRaw: async (sql: string) => (sql.includes('FROM mention_index_status') ? rows : [{ n: 0 }]),
}) as never;

describe('mention_index notice fix scope', () => {
  test('the rendered fix names every source the count covers, despite a routing pin', async () => {
    const coverage = await readMentionCoverage(fakeEngine([row('default', 3), row('wiki', 5), row('clean', 0)]), ['default', 'wiki', 'clean']);
    expect(coverage.pending_pages).toBe(8);
    const fix = mentionCoverageNotice(coverage)!.fix!;
    const rendered = renderAction(fix, cliRenderContext({ routing: { source: 'default' } }));
    const argvs: string[][] = [];
    for (let a: typeof rendered | undefined = rendered; a; a = a.then) argvs.push(a.argv ?? []);
    const sources = argvs.map(v => v[v.indexOf('--source-id') + 1]);
    expect(sources.sort()).toEqual(['default', 'wiki']);
    for (const v of argvs) expect(v.filter(x => x === '--source-id').length).toBe(1);
  });
});
