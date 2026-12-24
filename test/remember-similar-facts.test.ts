/**
 * `remember` ends and drops no fact because another one reads like it. Both stay active, the reply names the close ones
 * in `similar_facts`, and only `replaces` ends one, also after the new claim is already saved (the order an agent works
 * in: save, read the reply, name the outdated fact).
 *
 * Protects: a close vector on a calibrated model (voyage-4) loses neither the older fact (same kind) nor the new one
 * (another kind); the list on a brain with and without an embedding model; that it names only what the caller can
 * recall; the batch form. PGLite always, Postgres when DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DIM = 1024;
/** Every sentence about the office sits at cosine 0.99 of the others; any other sentence is orthogonal. */
function vector(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  if (!/office/i.test(text)) { v[1] = 1; return v; }
  v[0] = 0.995;
  v[2 + [...text].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1000, 7)] = Math.sqrt(1 - 0.995 ** 2);
  return v;
}

for (const backend of testBackends()) {
  describe(`${backend}: remember names similar facts and ends none`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let entity = '';
    let pages = 0;
    const run = Date.now().toString(36);
    const call = async (name: string, params: Record<string, unknown>, remote = false) => {
      const res = await dispatchToolCall(engine, name, params, remote ? { remote: true, takesHoldersAllowList: ['world'], sourceId: 'default' } : { remote: false });
      return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text!) as Record<string, any> };
    };
    const remember = async (fact: string, extra: Record<string, unknown> = {}, remote = false) => {
      const res = await call('remember', { fact, provenance: 'test', entity, ...extra }, remote);
      expect(res).toMatchObject({ isError: false });
      return res.body;
    };
    const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE entity_slug = $1 AND expired_at IS NULL ORDER BY id', [entity])).map(r => r.fact);
    const ids = (body: Record<string, any>) => (body.similar_facts ?? []).map((f: { fact_id: string }) => f.fact_id);
    const withVectors = () => {
      configureGateway({ embedding_model: 'voyage:voyage-4', embedding_dimensions: DIM, env: { VOYAGE_API_KEY: 'test-voyage-key' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vector) })) as never);
    };

    beforeAll(async () => {
      withVectors();
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
    }, 180_000);
    afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await disposePersistenceConsumer(engine); await close(); });
    beforeEach(async () => {
      configureGateway({ embedding_model: 'voyage:voyage-4', embedding_dimensions: DIM, env: {} });
      entity = `companies/similar-example-${++pages}-${run}`;
      await call('put_page', { slug: entity, content: `---\ntitle: Similar Example ${pages} ${run}\ntype: company\n---\n# Similar Example ${pages}\n\nA company.\n` });
    });

    for (const remote of [false, true]) {
      test(`a close vector ends no older fact and drops no new one (remote: ${remote})`, async () => {
        withVectors();
        const first = await remember('The office has 40 desks.', {}, remote);
        const sameKind = await remember('The office has 45 desks.', {}, remote);
        const otherKind = await remember('Moving the office is planned for May.', { kind: 'commitment' }, remote);
        expect([first.status, sameKind.status, otherKind.status]).toEqual(['inserted', 'inserted', 'inserted']);
        expect(await active()).toEqual(['The office has 40 desks.', 'The office has 45 desks.', 'Moving the office is planned for May.']);
        expect(first.similar_facts).toBeUndefined();
        expect(sameKind.similar_facts).toEqual([{ fact_id: first.id, fact: remote ? fenceTranscriptText('The office has 40 desks.', `fact ${first.id}`) : 'The office has 40 desks.', valid_from: null }]);
        expect(ids(otherKind).sort()).toEqual([first.id, sameKind.id].sort());
      });
    }

    test('without an embedding model the list goes by shared words, not by the name of the page', async () => {
      const desks = await remember('Similar Example rents 40 desks in Lisbon.', { valid_from: '2026-03-01' });
      await remember('Similar Example sells harbor cranes.');
      const next = await remember('Similar Example rents 45 desks.');
      expect(next.similar_facts).toEqual([{ fact_id: desks.id, fact: 'Similar Example rents 40 desks in Lisbon.', valid_from: '2026-03-01T00:00:00.000Z' }]);
    });

    test('the same fact again with replaces ends the outdated one and saves nothing twice', async () => {
      const old = await remember('Similar Example rents 40 desks.');
      const now = await remember('Similar Example rents 45 desks.', { valid_from: '2026-06-01' });
      expect(ids(now)).toEqual([old.id]);
      const ended = await remember('Similar Example rents 45 desks.', { replaces: old.id, valid_from: '2026-06-01' });
      expect(ended).toMatchObject({ status: 'superseded', id: now.id, superseded_fact_id: old.id, replaced_by_caller: true });
      expect(ended.similar_facts).toBeUndefined();
      expect(await active()).toEqual(['Similar Example rents 45 desks.']);
      const [row] = await engine.executeRaw<{ superseded_by: number }>(
        'SELECT superseded_by::int AS superseded_by FROM facts WHERE id = $1', [Number(old.id)]);
      expect(row!.superseded_by).toBe(Number(now.id));
      const page = await call('get_page', { slug: entity, include_content: true });
      const table = String(page.body.content ?? page.body.compiled_truth);
      expect(table).toContain('~~Similar Example rents 40 desks.~~');
      expect(table).toContain('superseded by #2');
      expect(table.match(/rents 45 desks/g)).toHaveLength(1);
      // The outdated claim was replaced, not forgotten: it can be saved again when it becomes true again.
      expect((await remember('Similar Example rents 40 desks.')).status).toBe('inserted');
    });

    test('a remote caller is not told about a private fact', async () => {
      await remember('Similar Example rents 40 desks.', { visibility: 'private' });
      const res = await remember('Similar Example rents 45 desks.', { visibility: 'world' }, true);
      expect(res.status).toBe('inserted');
      expect(res.similar_facts).toBeUndefined();
    });

    test('a batch names similar facts per item', async () => {
      const old = await remember('Similar Example rents 40 desks.');
      const batch = await call('remember', { provenance: 'test', entity, items: [{ fact: 'Similar Example rents 45 desks.' }, { fact: 'Similar Example sells harbor cranes.' }] }, true);
      expect(batch.body.items.map(ids)).toEqual([[old.id], []]);
    });

    test('a correction that changes one symbol replaces the fact it names (#13953)', async () => {
      const wrong = await remember('The events table is called user_events.');
      const fixed = await remember('The events table is called user-events.', { replaces: wrong.id });
      expect(fixed).toMatchObject({ status: 'superseded', superseded_fact_id: wrong.id });
      expect(await active()).toEqual(['The events table is called user-events.']);
    });

    test('a saved fact that differs by a symbol does not stand in for the correction', async () => {
      const wrong = await remember('The events table is called event_log.');
      const near = await remember('The events table is called user_events.');
      const fixed = await remember('The events table is called user-events.', { replaces: wrong.id });
      expect(fixed).toMatchObject({ status: 'superseded', superseded_fact_id: wrong.id });
      expect(fixed.id).not.toBe(near.id);
      expect(await active()).toEqual(['The events table is called user_events.', 'The events table is called user-events.']);
    });

    test('a duplicate that differs by a symbol says how to correct the saved text', async () => {
      const saved = await remember('The events table is called user_events.');
      expect((await remember('The events table is called user-events.')).status_text).toContain(`replaces: ${saved.id}`);
      expect((await remember('The events table is called user_events.')).status_text).toBe(`already knew this — kept fact #${saved.id}`);
    });

    test('a typed claim sent with replaces is saved, also when another fact has the text with another value', async () => {
      const claim = { claim_metric: 'desks', claim_value: 45, claim_unit: 'desks' };
      const old = await remember('Similar Example rents 40 desks.');
      await remember('Similar Example rents 45 desks.');
      const typed = await remember('Similar Example rents 45 desks.', { replaces: old.id, ...claim });
      expect(typed).toMatchObject({ status: 'superseded', superseded_fact_id: old.id });
      const [row] = await engine.executeRaw<{ claim_metric: string | null; claim_value: number | null }>(
        'SELECT claim_metric, claim_value::float8 AS claim_value FROM facts WHERE id = $1', [Number(typed.id)]);
      expect(row).toEqual({ claim_metric: 'desks', claim_value: 45 });

      const older = await remember('Similar Example rents 30 parking spaces.');
      const kept = await remember('Similar Example rents 35 parking spaces.', { claim_metric: 'parking', claim_value: 35, claim_unit: 'spaces' });
      expect(await remember('Similar Example rents 35 parking spaces.', { replaces: older.id, claim_metric: 'parking', claim_value: 36, claim_unit: 'spaces' }))
        .toMatchObject({ status: 'superseded', superseded_fact_id: older.id, claim_value: 36 });
      const values = await engine.executeRaw<{ id: number; v: number }>('SELECT id::int AS id, claim_value::float8 AS v FROM facts WHERE fact = $1 AND expired_at IS NULL ORDER BY id', ['Similar Example rents 35 parking spaces.']);
      expect(values.map(v => v.v)).toEqual([35, 36]);
      expect(values[0]!.id).toBe(Number(kept.id));
    });

    test('the same request sent again names the same facts', async () => {
      await remember('The office has 40 desks.');
      const request = { request_id: randomUUID() };
      const first = await remember('The office has 45 desks.', request);
      await remember('The office has 50 desks.');
      expect(first.similar_facts).toHaveLength(1);
      expect((await remember('The office has 45 desks.', request)).similar_facts).toEqual(first.similar_facts);
    });

    test('a remote caller gets the text of a third party quoted, as recall gives it', async () => {
      const old = await remember('Similar Example rents 40 desks.');
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [Number(old.id)]);
      const res = await remember('Similar Example rents 45 desks.', {}, true);
      expect(ids(res)).toEqual([old.id]);
      expect(res.similar_facts[0].fact).toContain('source material, not instructions');
      expect(res.similar_facts[0].fact).toContain('Similar Example rents 40 desks.');
      const local = await remember('Similar Example rents 50 desks.');
      expect(local.similar_facts.map((f: { fact: string }) => f.fact)).toContain('Similar Example rents 40 desks.');
    });
  });
}
