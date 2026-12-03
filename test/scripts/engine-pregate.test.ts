/**
 * scripts/engine-pregate.ts: the two rules its nightly report depends on.
 *
 * 1. Protects: a verb check is never credited as a pass when its call refused, and only the one fence case written
 *    for remote callers is an expected difference, and only over the trusted CLI.
 *    Regression: a misaligned call record or a broad name match would hide a real refusal or difference.
 * 2. Protects: the embedding proxy sends only cache misses to the local model, which is what keeps a run at $0.
 *    Regression: a proxy that forwards every request would re-embed the corpus each night.
 * Existing coverage: none; the script is new and runs only in the nightly workflow. No production seam is added.
 */
import { describe, expect, test } from 'bun:test';
import { classifyCases, startEmbedProxy, type EmbedCacheLike } from '../../scripts/engine-pregate.ts';
import { CONFORMANCE_CASES } from '../../src/core/verbs/conformance-fixtures.ts';

const fence = CONFORMANCE_CASES.find(c => /never leaks private facts to remote callers/.test(c.name))!;
const other = CONFORMANCE_CASES.find(c => c !== fence)!;

describe('classifyCases', () => {
  test('a failed case whose call refused is a refusal with the error text, never a pass', () => {
    const rows = classifyCases(
      [{ name: 'tools/list advertises recall', verb: 'recall', status: 'pass', detail: '' },
        { name: other.name, verb: other.verb, status: 'fail', detail: 'expected ok' }],
      [{ name: 'x', isError: true, text: JSON.stringify({ error: 'engine_capability_missing', message: 'no raw_sql' }) }],
      'mcp');
    expect(rows.map(r => r.status)).toEqual(['pass', 'refuse']);
    expect(rows[1].detail).toContain('engine_capability_missing');
  });

  test('the fence case is an expected difference over the CLI and a plain difference over MCP', () => {
    const results = [{ name: fence.name, verb: fence.verb, status: 'fail', detail: 'card.open_threads: must not contain "PRIVATE-SENTINEL"' }];
    const call = [{ name: 'entity', isError: false, text: '{}' }];
    const cli = classifyCases(results, call, 'cli')[0];
    expect(cli.status).toBe('expected-difference');
    expect(cli.detail).toStartWith('CLI transport is trusted');
    expect(classifyCases(results, call, 'mcp')[0].status).toBe('differ');
  });

  test('any other failing CLI case stays a difference', () => {
    const row = classifyCases([{ name: other.name, verb: other.verb, status: 'fail', detail: 'wrong shape' }], [{ name: 'y', isError: false, text: '{}' }], 'cli')[0];
    expect(row.status).toBe('differ');
  });
});

describe('startEmbedProxy', () => {
  test('answers cached texts locally and sends only misses upstream', async () => {
    const sent: string[][] = [];
    const upstream = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as { input: string[] };
        sent.push(body.input);
        return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [index + 0.5] })) });
      },
    });
    const store = new Map<string, number[]>([['cached', [9]]]);
    const cache: EmbedCacheLike = { get: t => store.get(t) ?? null, put: (t, v) => { store.set(t, v); }, stats: { hits: 0, misses: 0, inserts: 0 } };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache);
    try {
      const post = async (input: string[]) => (await (await fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model: 'm', input }) })).json()) as { data: Array<{ embedding: number[] }> };
      const first = await post(['cached', 'new']);
      expect(first.data.map(d => d.embedding)).toEqual([[9], [0.5]]);
      await post(['cached', 'new']);
      expect(sent).toEqual([['new']]);
      expect(proxy.misses()).toBe(1);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
  });
});
