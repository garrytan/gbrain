/**
 * A segmented page's kept chunk rows are embedded again when a write changes their embedding input.
 *
 * 1. Protects: under a contextual mode (`title`, the default) every chunk's embedding input starts with the page title
 *    (`<context>Title</context>`). A write to a segmented page leaves the segments whose bytes did not change in place,
 *    chunk rows and vectors included. When the write changes the title, or turns a contextual mode on, the publication
 *    (persistence/segmented-apply.ts applySegmentedBody) clears the vectors of those kept rows, so the page's embedding
 *    pass embeds them again under the current input, as an inline page's projection rebuild does. A write that keeps
 *    the title and the mode sends only the chunks whose text it changed.
 * 2. Fails when: the kept rows keep vectors embedded under the old title (or with no title): after a retitle every
 *    vector of the page still carried the old title, and `embed --stale` found nothing to embed.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt). Stored inputs and counts, no timing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { openAppendBrain, type AppendBrain } from './helpers/append-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../src/core/search/embedding-column.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { chunkGenerationFilter } from '../src/core/search/safe-chunks.ts';

const words = (seed: number, n: number) => Array.from({ length: n }, (_, i) => `w${seed}x${i}${i % 13 === 12 ? '.' : ''}`).join(' ');
/** About 1.2 MB of sections: over the 1 MiB promotion bound, so the page is stored segmented. */
const BODY = Array.from({ length: 560 }, (_, i) => `## Part ${i}\n\n${words(100 + i, 250)}`).join('\n\n');
const page = (title: string, extra = '', body = BODY) => `---\ntitle: ${title}\ntype: note\n${extra}---\n\n${body}\n`;

for (const kind of testBackends()) {
  describe(`segmented kept rows follow their embedding input (${kind})`, () => {
    let brain: AppendBrain;
    /** Every input the fake embedder was sent; a vector stores its input's position in coordinate 1. */
    const inputs: string[] = [];

    beforeAll(async () => {
      brain = await openAppendBrain(kind);
      const dims = (await resolveActiveEmbeddingColumnFromEngine(brain.engine)).dimensions;
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map(value => {
          const id = inputs.push(value) - 1;
          return Array.from({ length: dims }, (_, j) => (j === 0 ? 1 : j === 1 ? id : 0));
        }),
        usage: { tokens: values.length },
      })) as never);
    }, 600_000);
    afterAll(() => brain.close(), 120_000);

    /** Until no persistence effect is queued or running, then a stale drain, as `gbrain embed --stale` runs it. */
    const settle = async () => {
      const idle = async () => (await brain.engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM persistence_effects WHERE state IN ('queued','running')"))[0]!.n === 0;
      for (let i = 0; i < 1200 && !(await idle()); i++) await Bun.sleep(50);
      await runEmbedCore(brain.engine, { stale: true, catchUp: true, quiet: true });
    };
    /** One write as the local CLI. The reply waits a bounded time, so the write's receipt is read until it ends. */
    const write = async (name: string, params: Record<string, unknown>) => {
      const request_id = randomUUID();
      await brain.call(name, { ...params, request_id });
      let receipt: Record<string, any> = {};
      for (let i = 0; i < 1500; i++) {
        receipt = (await brain.call('get_write_request', { request_id })).body;
        if (['committed', 'failed', 'conflict', 'cancelled'].includes(receipt.state)) break;
        await Bun.sleep(200);
      }
      expect(receipt.state).toBe('committed');
    };
    const revision = async (slug: string) => (await brain.engine.executeRaw<{ r: string }>(
      "SELECT knowledge_revision::text AS r FROM pages WHERE source_id='default' AND slug=$1", [slug]))[0]!.r;
    /** How many of the page's live chunk vectors were embedded under each title ('' for an input with no title). */
    const embeddedTitles = async (slug: string) => {
      const rows = await brain.engine.executeRaw<{ v: string | null }>(`SELECT c.embedding::text AS v FROM content_chunks c
        JOIN pages p ON p.id = c.page_id WHERE p.source_id='default' AND p.slug=$1 AND ${chunkGenerationFilter('p', 'c')}`, [slug]);
      const counts: Record<string, number> = {};
      for (const row of rows) {
        expect(row.v).not.toBeNull();
        const input = inputs[Math.round(JSON.parse(row.v!)[1])]!;
        const title = input.startsWith('<context>') ? input.slice('<context>'.length, input.indexOf('\n</context>\n')) : '';
        counts[title] = (counts[title] ?? 0) + 1;
      }
      return { rows: rows.length, counts };
    };
    const seed = async (slug: string, content: string) => {
      await brain.seed(slug, content);
      expect((await brain.body(slug)).storage).toBe('segmented');
      await settle();
    };

    test('a title change through put_page embeds every kept row again under the new title', async () => {
      const slug = 'notes/retitle-put';
      await seed(slug, page('Quarterly ledger'));
      const before = await embeddedTitles(slug);
      expect(before.rows).toBeGreaterThan(400);
      expect(before.counts).toEqual({ 'Quarterly ledger': before.rows });
      await write('put_page', { slug, expected_revision: await revision(slug), content: page('Annual ledger') });
      await settle();
      expect(await embeddedTitles(slug)).toEqual({ rows: before.rows, counts: { 'Annual ledger': before.rows } });
    }, 600_000);

    test('a title change through edit_page does too', async () => {
      const slug = 'notes/retitle-edit';
      await seed(slug, page('Quarterly ledger'));
      const { rows } = await embeddedTitles(slug);
      await write('edit_page', { slug, expected_revision: await revision(slug),
        edits: [{ old_text: 'title: Quarterly ledger', new_text: 'title: Annual ledger' }] });
      await settle();
      expect(await embeddedTitles(slug)).toEqual({ rows, counts: { 'Annual ledger': rows } });
    }, 600_000);

    test('turning the title mode on embeds the rows embedded without a title again', async () => {
      const slug = 'notes/mode-on';
      await seed(slug, page('Quarterly ledger', 'contextual_retrieval: none\n'));
      const before = await embeddedTitles(slug);
      expect(before.counts).toEqual({ '': before.rows });
      await write('put_page', { slug, expected_revision: await revision(slug), content: page('Quarterly ledger', 'contextual_retrieval: title\n') });
      await settle();
      expect(await embeddedTitles(slug)).toEqual({ rows: before.rows, counts: { 'Quarterly ledger': before.rows } });
    }, 600_000);

    test('a body edit that keeps the title sends only the edited chunk; every other row keeps its vector', async () => {
      const slug = 'notes/body-edit';
      await seed(slug, page('Quarterly ledger'));
      const { rows } = await embeddedTitles(slug);
      const sent = inputs.length;
      await write('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'w300x10 ', new_text: 'w300x10 amended ' }] });
      await settle();
      const fresh = inputs.length - sent;
      expect(fresh).toBeGreaterThan(0);
      expect(fresh).toBeLessThanOrEqual(2); // the edited chunk, and the next one when the edit sits in its overlap
      const vectors = await brain.engine.executeRaw<{ v: string }>(`SELECT c.embedding::text AS v FROM content_chunks c
        JOIN pages p ON p.id = c.page_id WHERE p.source_id='default' AND p.slug=$1 AND ${chunkGenerationFilter('p', 'c')}`, [slug]);
      expect(vectors.filter(row => Math.round(JSON.parse(row.v)[1]) < sent)).toHaveLength(rows - fresh);
      expect((await embeddedTitles(slug)).counts).toEqual({ 'Quarterly ledger': rows });
    }, 600_000);
  });
}
