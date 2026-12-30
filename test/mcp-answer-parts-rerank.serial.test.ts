/**
 * #14956: the parts of one `search`, `query` or `recall` answer (`cursor: "rows:<n>"`) are sorted by one call to the reranker.
 *
 * 1. Protects: joined, the parts are one ranking: a reranker whose scores move between calls repeats no result and loses none, and the later parts cost
 *    nothing there. A failure of the first part counts for the others.
 * 2. Fails when: a later part asks the reranker again, another caller gets an order that was made for somebody else, or a question that is asked anew
 *    gets the old order.
 * 3. Seams: `dispatchToolCall` on in-memory PGLite, with stand-ins for the embedding model and the reranker.
 * Serial: the gateway is one for the whole process.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setEmbedTransportForTests, __setRerankTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { withEnv } from './helpers/with-env.ts';

type Row = { slug: string; chunk_text?: string };
type Answer = { content: Array<{ text: string }>; isError?: boolean; _meta?: { retrieval?: { degraded?: Array<{ stage: string }> } } };
const home = mkdtempSync(join(tmpdir(), 'parts-'));
let engine: PGLiteEngine;
/** What the reranker was sent, and whether it fails. */
let sent: string[] = [];
let fails: (call: number) => boolean = () => false;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');
  await engine.setConfig('search.long_page_unit', 'section');
  await asOwner(engine, async tx => {
    for (let i = 0; i < 24; i++) {
      const body = `# Ferry ${i}\n\nThe lantern ferry schedule for pier ${i} changed.\n\n${`Pier ${i} notes on the lantern ferry schedule, tides, crews and the ticket desk. `.repeat(25)}`;
      await importFromContent(tx, `notes/ferry-${i}`, serializeMarkdown({}, body, '', { type: 'note', title: `Ferry ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
    }
  });
  resetGateway();
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'not-a-key', VOYAGE_API_KEY: 'not-a-key' } });
  __setEmbedTransportForTests((async (args: { values: unknown[] }) => ({ embeddings: args.values.map(() => Array(1536).fill(0.1)) })) as never);
  // It turns its order round with every call.
  __setRerankTransportForTests(async (_url, init) => {
    const { documents } = JSON.parse(String(init?.body)) as { documents: string[] };
    sent.push(documents.join('\n'));
    if (fails(sent.length)) return new Response('no', { status: 401 });
    return Response.json({ results: documents.map((_, index) => ({ index, relevance_score: sent.length % 2 ? 0.1 + index / 100 : 0.9 - index / 100 })) });
  });
}, 180_000);
afterAll(async () => {
  __setEmbedTransportForTests(null);
  __setRerankTransportForTests(null);
  resetGateway();
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => { sent = []; fails = () => false; });

const agent = (clientId?: string) => ({ remote: true, transport: clientId ? 'http' : 'stdio', sourceId: 'default', ...(clientId ? { auth: { token: 't', clientId, scopes: ['read'], readsUnscoped: true } } : {}) }) as unknown as DispatchOpts;
const ask = (tool: string, args: object, who = agent()) => withEnv({ GBRAIN_AUDIT_DIR: home }, async () => {
  const answer = await dispatchToolCall(engine, tool, args as Record<string, unknown>, who) as Answer;
  expect(answer.isError, answer.content[0]?.text).toBeFalsy();
  return answer;
});
const rows = (answer: Answer) => { const said = JSON.parse(answer.content[0]!.text); return ((said.results ?? said) as Row[]).map(r => `${r.slug}|${r.chunk_text}`); };
const next = (tool: string, answer: Answer) => { const line = answer.content.map(c => c.text).find(t => t.includes(`Next part: ${tool} `)); return line ? JSON.parse(line.split(`Next part: ${tool} `)[1]!.split('\n')[0]!) as object : null; };
async function parts(tool: string, args: object): Promise<Answer[]> {
  const all: Answer[] = [];
  for (let call: object | null = args; call && all.length < 20; call = next(tool, all.at(-1)!)) all.push(await ask(tool, call));
  return all;
}

for (const [tool, args] of [['search', {}], ['query', { expand: false, limit: 20 }], ['recall', { limit: 20 }]] as const) {
  test(`the parts of ${tool} are sorted by one call to the reranker, and repeat nothing`, async () => {
    const all = await parts(tool, { query: 'lantern ferry schedule', ...args });
    const got = all.flatMap(rows);
    expect({ inParts: all.length > 1, calls: sent.length, twice: got.length - new Set(got).size }).toEqual({ inParts: true, calls: 1, twice: 0 });
    // Asked anew, the reranker sorts anew.
    await ask(tool, { query: 'lantern ferry schedule', ...args });
    expect(sent).toHaveLength(2);
  }, 120_000);
}

test('if the reranker fails for the first part, the others keep the plain order too, and each says so', async () => {
  fails = call => call === 1;
  const all = await parts('search', { query: 'lantern ferry schedule' });
  const got = all.flatMap(rows);
  expect({ inParts: all.length > 1, calls: sent.length, twice: got.length - new Set(got).size }).toEqual({ inParts: true, calls: 1, twice: 0 });
  for (const part of all) expect(part._meta!.retrieval!.degraded).toContainEqual(expect.objectContaining({ stage: 'rerank_failed' }));
}, 120_000);

test('nobody gets an order that was made for somebody else', async () => {
  const first = await ask('search', { query: 'lantern ferry schedule' }, agent('alice-example'));
  const call = next('search', first)!;
  await ask('search', call, agent('charlie-example'));
  expect(sent).toHaveLength(2);
  const second = await ask('search', call, agent('alice-example'));
  expect(sent).toHaveLength(2);
  expect(rows(second).filter(r => rows(first).includes(r))).toEqual([]);
}, 120_000);
