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
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { AITransientError } from '../src/core/ai/errors.ts';
import { attachPartialEmbedProgress } from '../src/core/ai/embed-batch-plan.ts';
import { embedPageFacts, PAGE_FACTS_PER_EFFECT } from '../src/core/persistence/effect-page-facts.ts';
import type { PersistenceEffect } from '../src/core/persistence/effect-model.ts';
import { factsTheBackfillLeaves } from '../src/core/facts/embedding-identity.ts';
import { runAutopilotSearchUpkeep } from '../src/core/maintenance/run.ts';
import { pageEmbeddingLeaseProbe } from '../src/core/page-embedding-lease.ts';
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

    test('autopilot upkeep embeds the facts a save left behind, but not those of an embed_skip page', async () => {
      brain.embedded.length = 0;
      const steps = await runAutopilotSearchUpkeep(brain.engine, { embedding: true });
      expect(steps).toContainEqual({ name: 'embed_facts', scope: 'global', status: 'ok' });
      expect((await facts('notes/disabled')).map(row => row.embedded)).toEqual([true, true]);
      expect((await facts('notes/skipped')).map(row => row.embedded)).toEqual([false, false]);
      expect(brain.embedded.filter(text => text === WORLD_ROW)).toHaveLength(1);
    }, 120_000);

    /** Saves a page with the facts `row` and `PRIVATE_ROW` while embedding is off, so both wait for a vector. */
    const saveUnembedded = async (slug: string, row: string) => {
      await brain.engine.setConfig('embedding_disabled', 'true');
      try { await save(slug, WORLD_PAGE_BODY.replace(WORLD_ROW, row)); } finally { await brain.engine.setConfig('embedding_disabled', 'false'); }
    };
    /** Holds the first provider call that carries `text` until `release`, and counts how often `text` is sent. */
    const holdFirst = async (text: string) => {
      const dims = (await resolveActiveEmbeddingColumnFromEngine(brain.engine)).dimensions;
      let release = () => {};
      const released = new Promise<void>(resolve => { release = resolve; });
      const seen = { sent: 0, release: () => release() };
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        if (values.includes(text) && seen.sent++ === 0) await released;
        return { embeddings: values.map(() => Array.from({ length: dims }, (_, j) => (j === 0 ? 1 : 0))), usage: { tokens: values.length } };
      }) as never);
      return seen;
    };
    const resave = (slug: string, row: string) => brain.call('put_page', { slug, force: true, request_id: randomUUID(),
      content: `---\ntype: note\ntitle: Launch review\n---\nA new first line.\n${WORLD_PAGE_BODY.replace(WORLD_ROW, row)}` });

    test('a save during a fact backfill waits for its batch, so each fact is sent once', async () => {
      const row = 'Acme-example renewed the lease in the overlap';
      await saveUnembedded('notes/overlap', row);
      const seen = await holdFirst(row);
      let waiting = false;
      pageEmbeddingLeaseProbe.factsContended = () => { waiting = true; };
      try {
        const backfill = embedStaleFacts(brain.engine, { sourceId: 'default', yes: true, maxCostUsd: 1 });
        await waitFor(() => seen.sent === 1, { timeoutMs: 60_000, label: 'the backfill to call the provider' });
        expect(await resave('notes/overlap', row)).toMatchObject({ isError: false });
        await waitFor(async () => waiting || await settled(), { timeoutMs: 60_000, label: 'the page effect to reach its facts' });
        seen.release();
        await backfill;
        await waitFor(settled, { timeoutMs: 60_000, label: 'the embedding effect to settle' });
      } finally { delete pageEmbeddingLeaseProbe.factsContended; seen.release(); }
      expect(seen.sent).toBe(1);
      expect((await facts('notes/overlap')).every(fact => fact.embedded && fact.current)).toBe(true);
    }, 180_000);

    test('a fact backfill during a save leaves the page\'s facts to it, so each fact is sent once', async () => {
      const row = 'Acme-example moved the office in the overlap';
      await saveUnembedded('notes/running', row);
      const seen = await holdFirst(row);
      try {
        expect(await resave('notes/running', row)).toMatchObject({ isError: false });
        await waitFor(() => seen.sent === 1, { timeoutMs: 60_000, label: 'the page effect to call the provider' });
        await embedStaleFacts(brain.engine, { sourceId: 'default', yes: true, maxCostUsd: 1 });
        expect(seen.sent).toBe(1);
      } finally { seen.release(); }
      await waitFor(settled, { timeoutMs: 60_000, label: 'the embedding effect to settle' });
      expect(seen.sent).toBe(1);
      expect((await facts('notes/running')).every(fact => fact.embedded && fact.current)).toBe(true);
    }, 180_000);

    test('a fact backfill leaves alone the facts of every page an embedding effect names, companions included', async () => {
      const row = 'Acme-example named a companion page';
      await saveUnembedded('notes/companion', row);
      const [page] = await brain.engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='notes/companion'");
      const [fact] = await brain.engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM facts WHERE source_markdown_slug='notes/companion'");
      const leaves = async (data: Record<string, unknown>) => {
        let left = new Set<string>();
        await brain.engine.transaction(async tx => {
          await tx.executeRaw(`UPDATE persistence_effects SET state='running', data=$1::text::jsonb
            WHERE id=(SELECT max(id) FROM persistence_effects WHERE kind='embedding' AND source_id='default')`, [JSON.stringify(data)]);
          left = await factsTheBackfillLeaves(tx, 'default', [fact!.id], false);
          throw new Error('roll back');
        }).catch((error: Error) => { if (error.message !== 'roll back') throw error; });
        return [...left];
      };
      expect(await leaves({ targets: [{ slug: 'notes/companion', page_id: Number(page!.id) }] })).toEqual([fact!.id]);
      expect(await leaves({ page_id: Number(page!.id) })).toEqual([fact!.id]);
      expect(await leaves({ targets: [{ slug: 'notes/other', page_id: -1 }] })).toEqual([]);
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

    /** `embedPageFacts` for a saved page as one effect worker runs it, with `embed` in place of the provider. */
    const embedFacts = async (slug: string, embed: (texts: string[]) => Promise<Float32Array[]>) => {
      const [page] = await brain.engine.executeRaw<{ id: number; source_id: string; incarnation: string }>(
        'SELECT p.id, p.source_id, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.slug=$1', [slug]);
      const model = await brain.engine.getConfig('embedding_model'), dims = await brain.engine.getConfig('embedding_dimensions');
      return embedPageFacts(brain.engine, { source_id: page!.source_id, source_incarnation: page!.incarnation } as PersistenceEffect, { id: Number(page!.id), slug },
        { signature: `${model}:${dims}`, embedding: { embed }, beforeCall: async () => {}, whileWaiting: async () => {}, assertOwned: async () => {} });
    };
    const vector = async () => {
      const { dimensions } = await resolveActiveEmbeddingColumnFromEngine(brain.engine);
      return () => { const v = new Float32Array(dimensions); v[0] = 1; return v; };
    };

    test('two workers with an effect each for the same page send its facts once', async () => {
      await saveUnembedded('notes/twice', 'Acme-example signed two saves in a row');
      const one = await vector();
      const sent: string[] = [];
      let release = () => {};
      const released = new Promise<void>(resolve => { release = resolve; });
      let waiting = false;
      pageEmbeddingLeaseProbe.contended = () => { waiting = true; release(); };
      try {
        const embed = async (texts: string[]) => { sent.push(...texts); await released; return texts.map(one); };
        const first = embedFacts('notes/twice', embed);
        await waitFor(() => sent.length > 0, { timeoutMs: 60_000, label: 'the first worker to call the provider' });
        const second = embedFacts('notes/twice', async texts => { release(); return embed(texts); });
        expect(await Promise.all([first, second])).toEqual([2, 0]);
      } finally { delete pageEmbeddingLeaseProbe.contended; release(); }
      expect(waiting).toBe(true);
      expect(sent).toHaveLength(2);
    }, 120_000);

    test('a call that fails in the middle keeps the vectors it paid for, and the retry sends only the rest', async () => {
      await saveUnembedded('notes/partial', 'Acme-example paid for the first half');
      const one = await vector();
      const sent: string[][] = [];
      const failure = new AITransientError('rate limited');
      await expect(embedFacts('notes/partial', async texts => {
        sent.push(texts);
        attachPartialEmbedProgress(failure, { vectors: [one(), ...texts.slice(1).map(() => null)], completed: 1 });
        throw failure;
      })).rejects.toBe(failure);
      expect(await embedFacts('notes/partial', async texts => { sent.push(texts); return texts.map(one); })).toBe(1);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]!.slice(1));
      expect((await facts('notes/partial')).every(fact => fact.embedded && fact.current)).toBe(true);
    }, 120_000);

    test('a fact touched while its vector was being made keeps the vector, by the page effect and by the backfill', async () => {
      const one = await vector();
      const { dimensions } = await resolveActiveEmbeddingColumnFromEngine(brain.engine);
      for (const [slug, viaEffect] of [['notes/touched-effect', true], ['notes/touched-backfill', false]] as const) {
        const row = `Acme-example was touched in ${slug}`;
        await saveUnembedded(slug, row);
        const touch = () => brain.engine.executeRaw("UPDATE facts SET context='touched' WHERE source_markdown_slug=$1", [slug]);
        if (viaEffect) expect(await embedFacts(slug, async texts => { await touch(); return texts.map(one); })).toBe(2);
        else {
          __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
            await touch();
            return { embeddings: values.map(() => Array.from({ length: dimensions }, (_, k) => (k === 0 ? 1 : 0))), usage: { tokens: values.length } };
          }) as never);
          expect(await embedStaleFacts(brain.engine, { sourceId: 'default', yes: true, maxCostUsd: 1 })).toMatchObject({ failures: 0 });
        }
        expect((await facts(slug)).every(fact => fact.embedded && fact.current)).toBe(true);
      }
    }, 120_000);

    test('an install waits for the page before it locks a fact, so it cannot deadlock with an extraction of that page', async () => {
      if (kind === 'pglite') return;
      const one = await vector();
      const row = 'Acme-example waits for the page';
      await saveUnembedded('notes/ordered', row);
      let held!: () => void;
      const holding = new Promise<void>(resolve => { held = resolve; });
      const extraction = brain.engine.transaction(async tx => {
        await tx.lockPageKeys([{ sourceId: 'default', slug: 'notes/ordered' }]);
        held();
        await waitFor(async () => {
          await tx.executeRaw('SELECT pg_stat_clear_snapshot()');
          const [waiting] = await tx.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%page_write_guards%' AND pid<>pg_backend_pid()");
          return waiting!.n > 0;
        }, { timeoutMs: 30_000, label: 'the install to wait for the page' });
        await tx.executeRaw("SET LOCAL lock_timeout='2s'");
        return tx.executeRaw("UPDATE facts SET context='re-anchored' WHERE source_markdown_slug='notes/ordered' RETURNING id");
      });
      await holding;
      const install = embedFacts('notes/ordered', async texts => texts.map(one));
      expect(await extraction).not.toHaveLength(0);
      expect(await install).toBeGreaterThan(0);
      expect((await facts('notes/ordered')).every(fact => fact.embedded && fact.current)).toBe(true);
    }, 120_000);

    test('a page with more waiting facts than one effect embeds gets its newest ones first and the rest later', async () => {
      const count = PAGE_FACTS_PER_EFFECT + 1;
      const row = (i: number) => `| ${i} | Acme-example logged item ${i} | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |`;
      const body = WORLD_PAGE_BODY.replace(/\| 1 \| Acme-example ships[^\n]*\n\| 2 [^\n]*/, Array.from({ length: count }, (_, i) => row(i + 1)).join('\n'));
      await brain.engine.setConfig('embedding_disabled', 'true');
      try { await save('notes/many', body); } finally { await brain.engine.setConfig('embedding_disabled', 'false'); }
      const one = await vector();
      const embed = async (texts: string[]) => texts.map(one);
      expect(await embedFacts('notes/many', embed)).toBe(PAGE_FACTS_PER_EFFECT);
      const [left] = await brain.engine.executeRaw<{ n: number; newest_left: boolean }>(
        `SELECT count(*) FILTER (WHERE embedding IS NULL)::int AS n, bool_or(embedding IS NULL AND id=(SELECT max(id) FROM facts WHERE source_markdown_slug='notes/many')) AS newest_left
           FROM facts WHERE source_markdown_slug='notes/many'`);
      expect(left).toEqual({ n: 1, newest_left: false });
      expect(await embedFacts('notes/many', embed)).toBe(1);
    }, 180_000);
  });
}
