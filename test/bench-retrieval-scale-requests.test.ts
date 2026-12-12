import { describe, test, expect } from 'bun:test';

const src = { q: (i: number) => `query-${i}`, opBase: () => 0, pk: () => ({ slug: 's', source_id: 'default' }) };

describe('retrieval-scale recall requests', () => {
  test('cold recall passes the text via --query, matching the warm query call', async () => {
    const requests = import('../scripts/bench/retrieval-scale/requests.ts');
    await expect(requests).resolves.toBeDefined();
    const { buildCliRequests, buildToolRequests } = await requests;
    const argv = buildCliRequests(src).recall!(3);
    const i = argv.indexOf('--query');
    expect(i).toBeGreaterThan(0);
    expect(argv[i + 1]).toBe('query-3');
    expect(argv[0]).toBe('recall');
    expect(buildToolRequests(src).recall!(3)).toEqual(['recall', { query: 'query-3' }]);
  });
});
