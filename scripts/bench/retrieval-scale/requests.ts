/** Request builders for the retrieval-scale harness: cold (CLI argv) and warm (MCP tool call). */
export interface RequestSource {
  q: (i: number) => string;
  opBase: (op: string) => number;
  pk: (i: number) => { slug: string; source_id: string };
}

export function buildCliRequests(s: RequestSource): Record<string, (i: number) => string[]> {
  return {
    search: i => ['search', s.q(i + s.opBase('search')), '--json'],
    query: i => ['query', s.q(i + s.opBase('query')), '--json'],
    get: i => ['get', s.pk(i).slug, '--source', s.pk(i).source_id],
    // The bare positional of `recall` is an entity name (saved facts only); --query also searches pages, like the warm tool call.
    recall: i => ['recall', '--query', s.q(i + s.opBase('recall')), '--json'],
  };
}

export function buildToolRequests(s: RequestSource): Record<string, (i: number) => [string, Record<string, unknown>]> {
  return {
    search: i => ['search', { query: s.q(i + s.opBase('search')) }],
    query: i => ['query', { query: s.q(i + s.opBase('query')) }],
    get: i => ['get_page', { slug: s.pk(i).slug, source_id: s.pk(i).source_id }],
    recall: i => ['recall', { query: s.q(i + s.opBase('recall')) }],
  };
}
