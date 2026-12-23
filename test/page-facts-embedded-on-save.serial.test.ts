/**
 * GBRA-1974: facts saved with a page get their embedding when the page's own embedding work runs.
 *
 * 1. Protects: a fact written through a page's facts table is found by meaning as soon as the page is, with no sync,
 *    dream cycle or maintenance pass in between; each fact text goes to the embedder once.
 * 2. Fails when: the page's embedding effect covers only its text chunks, so its fact rows stay without a vector until
 *    somebody runs `gbrain embed --stale --facts`.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt). Serial: the gateway transport is process-wide.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { openAppendBrain, type AppendBrain } from './helpers/append-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../src/core/search/embedding-column.ts';
import { WORLD_PAGE_BODY, WORLD_ROW, PRIVATE_ROW } from './helpers/world-fence-page.ts';

for (const kind of testBackends()) {
  describe(`facts saved with a page are embedded with it (${kind})`, () => {
    let brain: AppendBrain;
    const settled = async () => (await brain.engine.executeRaw<{ n: number }>(
      "SELECT count(*)::int AS n FROM persistence_effects WHERE kind='embedding' AND state IN ('queued','running')"))[0]!.n === 0;
    const facts = (slug: string) => brain.engine.executeRaw<{ fact: string; embedded: boolean; current: boolean }>(
      `SELECT fact, embedding IS NOT NULL AS embedded, embedded_text_hash IS NOT DISTINCT FROM md5(fact) AS current
         FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY row_num`, [slug]);
    const save = async (slug: string, body: string) => {
      const saved = await brain.call('put_page', { slug, content: `---\ntype: note\ntitle: Launch review\n---\n${body}`, force: true, request_id: randomUUID() });
      expect(saved).toMatchObject({ isError: false });
      await waitFor(settled, { timeoutMs: 60_000, label: 'the embedding effect to settle' });
    };

    beforeAll(async () => { brain = await openAppendBrain(kind); }, 600_000);
    afterAll(() => brain.close(), 120_000);

    test('put_page: both fact rows have a vector for their current text once the page is embedded', async () => {
      await save('notes/launch', WORLD_PAGE_BODY);
      expect(await facts('notes/launch')).toEqual([
        { fact: WORLD_ROW, embedded: true, current: true },
        { fact: PRIVATE_ROW, embedded: true, current: true },
      ]);
      expect(brain.embedded.filter(text => text === WORLD_ROW)).toHaveLength(1);
      expect(brain.embedded.filter(text => text === PRIVATE_ROW)).toHaveLength(1);
    }, 120_000);

    test('a later save sends only the fact whose text changed, also when just a private row changed', async () => {
      const [before] = await brain.engine.executeRaw<{ v: string }>("SELECT embedded_at::text AS v FROM facts WHERE source_markdown_slug='notes/launch' AND row_num=1");
      brain.embedded.length = 0;
      const changed = `${PRIVATE_ROW} after the review`;
      await save('notes/launch', WORLD_PAGE_BODY.replace(PRIVATE_ROW, changed));
      expect((await facts('notes/launch')).every(row => row.embedded && row.current)).toBe(true);
      expect(brain.embedded.filter(text => text === changed)).toHaveLength(1);
      expect(brain.embedded.filter(text => text === WORLD_ROW)).toEqual([]);
      expect(await brain.engine.executeRaw("SELECT embedded_at::text AS v FROM facts WHERE source_markdown_slug='notes/launch' AND row_num=1")).toEqual([before]);
    }, 120_000);

    test('a page the import gate marks embed_skip keeps its facts away from the embedder', async () => {
      brain.embedded.length = 0;
      await brain.engine.setConfig('content_sanity.bytes_block', '1000');
      try { await save('notes/skipped', WORLD_PAGE_BODY); } finally { await brain.engine.unsetConfig('content_sanity.bytes_block'); }
      expect(await brain.engine.executeRaw("SELECT slug FROM pages WHERE slug='notes/skipped' AND frontmatter ? 'embed_skip'")).toHaveLength(1);
      expect((await facts('notes/skipped')).map(row => row.embedded)).toEqual([false, false]);
      expect(brain.embedded).toEqual([]);
    }, 120_000);

    test('with embedding switched off, nothing is sent and the save still settles', async () => {
      await brain.engine.setConfig('embedding_disabled', 'true');
      try {
        brain.embedded.length = 0;
        await save('notes/disabled', WORLD_PAGE_BODY);
        expect((await facts('notes/disabled')).map(row => row.embedded)).toEqual([false, false]);
        expect(brain.embedded).toEqual([]);
      } finally { await brain.engine.setConfig('embedding_disabled', 'false'); }
    }, 120_000);

    test('a fact the provider refuses leaves the page itself embedded', async () => {
      const dims = (await resolveActiveEmbeddingColumnFromEngine(brain.engine)).dimensions;
      const refused = 'Acme-example refuses this one fact';
      const slug = 'notes/refused';
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        if (values.includes(refused)) throw Object.assign(new Error('input rejected'), { statusCode: 400 });
        return { embeddings: values.map(() => Array.from({ length: dims }, (_, j) => (j === 0 ? 1 : 0))), usage: { tokens: values.length } };
      }) as never);
      await save(slug, WORLD_PAGE_BODY.replace(WORLD_ROW, refused));
      const [chunks] = await brain.engine.executeRaw<{ missing: number; total: number }>(
        `SELECT count(*) FILTER (WHERE cc.embedding IS NULL)::int AS missing, count(*)::int AS total
           FROM content_chunks cc JOIN pages p ON p.id=cc.page_id WHERE p.slug=$1`, [slug]);
      expect(chunks!.total).toBeGreaterThan(0);
      expect(chunks!.missing).toBe(0);
    }, 120_000);

    test('a provider that cannot be reached at first gets the facts again on the retry', async () => {
      const dims = (await resolveActiveEmbeddingColumnFromEngine(brain.engine)).dimensions;
      let calls = 0;
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        if (calls++ === 0) throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
        return { embeddings: values.map(() => Array.from({ length: dims }, (_, j) => (j === 0 ? 1 : 0))), usage: { tokens: values.length } };
      }) as never);
      await save('notes/unreachable', WORLD_PAGE_BODY);
      expect((await facts('notes/unreachable')).map(row => row.embedded)).toEqual([true, true]);
    }, 120_000);
  });
}
