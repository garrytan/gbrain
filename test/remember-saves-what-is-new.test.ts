/**
 * `remember` answers "already knew this" only when the saved fact already says everything the caller stated beside the
 * text (facts/restatement.ts). Protects: a month's figure is stored even when its sentence was saved for another month;
 * a stated date, end, value or unit is never dropped; a fact saved without an entity keeps its dates and claim when it is
 * linked; a corrected spelling, date or value named with `replaces` is saved and keeps the rest; a true repeat stays a
 * repeat; `forget` names the other facts its sentence ends; and the steps that fold copies of one text (fact reconcile, relink, duplicate repair, recall) keep them apart.
 * PGLite always, Postgres when DATABASE_URL is set; the local caller and a remote one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { collapseFactReads } from '../src/core/facts/capture-dedup.ts';
import { duplicateActiveFenceRows } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFence, renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { planFence, type UnfencedFactRow } from '../src/core/facts/unfenced-facts.ts';
import { mergePhantomFenceRows } from '../src/core/cycle/phantom-redirect.ts';
import { decideReplacement, decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { runFactsRelink } from '../src/core/facts/relink.ts';
import { restatementOf, statedDetails, type SavedFact } from '../src/core/facts/restatement.ts';
import { findDuplicateFacts } from '../src/core/repair/duplicate-facts.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type Row = { id: number; fact: string; entity_slug: string | null; metric: string | null; value: number | null; unit: string | null; period: string | null; from: string | null; until: string | null; active: boolean };
const DAY = 86_400_000;
const mrr = { claim_metric: 'mrr', claim_value: 40000, claim_unit: 'USD', claim_period: 'monthly' };

for (const backend of testBackends()) {
  describe(`${backend}: remember saves what is new`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let entity = '';
    let name = '';
    let n = 0;
    let remote = false;

    const call = async (tool: string, params: Record<string, unknown>, asRemote = remote) => {
      const res = await dispatchToolCall(engine, tool, params, asRemote ? { remote: true, takesHoldersAllowList: ['world'], sourceId: 'default' } : { remote: false });
      return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text!) as Record<string, any> };
    };
    const remember = async (fact: string, extra: Record<string, unknown> = {}) => {
      const res = await call('remember', { fact, provenance: 'call notes', entity, visibility: 'world', ...extra });
      expect(res).toMatchObject({ isError: false });
      return res.body;
    };
    /** Without an entity: the caller names none, and none is inferred. */
    const unlinked = (fact: string, extra: Record<string, unknown> = {}) => remember(fact, { entity: undefined, infer_entity: false, ...extra });
    const rows = async (text: string) => (await engine.executeRaw<Row & { from: Date | string | null; until: Date | string | null }>(
      `SELECT id::int AS id, fact, entity_slug, claim_metric AS metric, claim_value::float8 AS value, claim_unit AS unit, claim_period AS period, valid_from AS "from", valid_until AS until, expired_at IS NULL AS active
         FROM facts WHERE lower(fact) = lower($1) ORDER BY id`, [text])).map(r => ({ ...r, from: r.from && new Date(r.from).toISOString(), until: r.until && new Date(r.until).toISOString() }));
    const active = async (text: string) => (await rows(text)).filter(r => r.active);
    const reconcile = async () => {
      expect(await runExtractFacts(engine, { slugs: [entity], sourceId: 'default' })).toMatchObject({ pagesFailed: 0, pagesWithFacts: 1, guardTriggered: false });
    };
    const addPage = (slug: string, title: string) => call('put_page', { slug, content: `---\ntitle: ${title}\ntype: company\n---\n# ${title}\n\nA company.\n` }, false);

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
    }, 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close(); });
    beforeEach(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      remote = false;
      n++;
      name = `Newfact${n} Example`;
      entity = `companies/newfact${n}-example`;
      await addPage(entity, name);
    });

    for (const asRemote of [false, true]) {
      describe(asRemote ? 'remote caller' : 'local caller', () => {
        beforeEach(() => { remote = asRemote; });

        test('one sentence about three months is three figures, also after the page facts are rebuilt', async () => {
          const text = `${name} MRR is $40k.`;
          const months = ['2026-01-15', '2026-02-15', '2026-04-15'];
          for (const valid_from of months) expect((await remember(text, { ...mrr, valid_from })).status).toBe('inserted');
          for (const valid_from of months) expect((await remember(text, { ...mrr, valid_from })).status).toBe('duplicate');
          const stored = async () => (await active(text)).map(r => [r.from!.slice(0, 10), r.value]);
          const all = months.map(m => [m, 40000]);
          expect(await stored()).toEqual(all);
          await reconcile();
          expect(await stored()).toEqual(all);
          const page = await call('get_page', { slug: entity, include_content: true }, false);
          await call('put_page', { slug: entity, content: String(page.body.content ?? page.body.compiled_truth).replace('A company.', 'A software company.') }, false);
          await reconcile();
          expect(await stored()).toEqual(all);
          const recalled = (await call('recall', { entity })).body.facts as Array<Record<string, any>>;
          expect(recalled.map(f => f.valid_from.slice(0, 10)).sort()).toEqual(months);
        });

        test('linking a fact saved without an entity keeps its dates and its claim', async () => {
          const text = `The door code of ${name} is Hawk.`;
          const first = await unlinked(text, { valid_from: '2026-03-01', ttl: '5d' });
          const linked = await remember(text);
          expect(linked).toMatchObject({ status: 'superseded', superseded_fact_id: first.id, valid_until: first.valid_until });
          const figure = `${name} billed $40k.`;
          await unlinked(figure, { ...mrr, valid_from: '2026-03-01' });
          expect(await remember(figure)).toMatchObject({ status: 'superseded', ...mrr });
          await reconcile();
          expect(await active(text)).toMatchObject([{ entity_slug: entity, from: '2026-03-01T00:00:00.000Z', until: first.valid_until.replace(/\.\d+Z$/, '.000Z') }]);
          expect(await active(figure)).toMatchObject([{ entity_slug: entity, from: '2026-03-01T00:00:00.000Z', metric: 'mrr', value: 40000, unit: 'USD', period: 'monthly' }]);
        });

        test('a corrected spelling named with replaces is saved, and keeps the dates and the claim', async () => {
          const wrong = await remember(`${name} has a link of 8 Mb/s.`, { claim_metric: 'link_speed', claim_value: 8, valid_from: '2026-03-01', ttl: '30d' });
          const right = await remember(`${name} has a link of 8 MB/s.`, { replaces: wrong.id });
          expect(right).toMatchObject({ status: 'superseded', superseded_fact_id: wrong.id, valid_until: wrong.valid_until, claim_value: 8 });
          await reconcile();
          expect(await active(`${name} has a link of 8 MB/s.`)).toMatchObject([{ fact: `${name} has a link of 8 MB/s.`, from: '2026-03-01T00:00:00.000Z', value: 8 }]);
        });
      });
    }

    test('another value, unit, period or metric is new; another way to write the metric or the period is not', async () => {
      const text = `${name} reported the usual number.`;
      const claim = { ...mrr, valid_from: '2026-03-01' };
      expect((await remember(text, claim)).status).toBe('inserted');
      for (const change of [{ claim_value: 45000 }, { claim_unit: 'EUR' }, { claim_period: 'quarterly' }, { claim_metric: 'arr' }]) {
        expect((await remember(text, { ...claim, ...change })).status).toBe('inserted');
      }
      expect((await remember(text, { ...claim, claim_metric: 'Monthly Recurring Revenue', claim_period: 'Monthly' })).status).toBe('duplicate');
      expect((await remember(text)).status).toBe('duplicate');
      await reconcile();
      expect(await active(text)).toHaveLength(5);
    });

    test('a detail the saved fact lacks is added to it, and what it already said stays', async () => {
      const text = `${name} moved to Porto.`;
      const plain = await remember(text, { ttl: '2099-01-01' });
      const dated = await remember(text, { valid_from: '2026-03-01' });
      expect(dated).toMatchObject({ status: 'superseded', superseded_fact_id: plain.id, valid_until: '2099-01-01T00:00:00.000Z' });
      const typed = await remember(text, { claim_metric: 'offices', claim_value: 2 });
      expect(typed).toMatchObject({ status: 'superseded', superseded_fact_id: dated.id });
      expect(await active(text)).toMatchObject([{ id: Number(typed.id), from: '2026-03-01T00:00:00.000Z', until: '2099-01-01T00:00:00.000Z', metric: 'offices', value: 2 }]);
      expect((await remember(text, { valid_from: '2026-03-01', claim_metric: 'offices', claim_value: 2 })).status).toBe('duplicate');
    });

    test('a monthly figure said again without a date the next month is a new one', async () => {
      const text = `${name} MRR is $40k.`;
      const first = await remember(text, mrr);
      expect((await remember(text, mrr)).status).toBe('duplicate');
      await engine.executeRaw("UPDATE facts SET created_at = created_at - interval '40 days', valid_from = NULL WHERE id = $1", [Number(first.id)]);
      expect((await remember(text, mrr)).status).toBe('inserted');
      expect(await active(text)).toHaveLength(2);
      // The earlier figure is as of the month it was saved in, so another month does not take its place.
      expect((await remember(text, { ...mrr, valid_from: '2020-01-01' })).status).toBe('inserted');
      expect(await active(text)).toHaveLength(3);
    });

    test('an end said again is a repeat, a later one extends the fact, an earlier one ends nothing', async () => {
      const text = `${name} is closed for repairs.`;
      const first = await remember(text, { ttl: '10d' });
      expect(await remember(text, { ttl: '10d' })).toMatchObject({ status: 'duplicate', valid_until: first.valid_until });
      const longer = await remember(text, { ttl: '20d' });
      expect(longer).toMatchObject({ status: 'superseded', superseded_fact_id: first.id });
      const shorter = await remember(text, { ttl: '3d' });
      expect(shorter.status).toBe('inserted');
      expect(shorter.similar_facts.map((f: { fact_id: string }) => f.fact_id)).toEqual([longer.id]);
      expect((await active(text)).map(r => Math.round((Date.parse(r.until!) - Date.now()) / DAY))).toEqual([20, 3]);
      const forGood = `${name} answers email on weekdays.`;
      const lasting = await remember(forGood);
      await remember(forGood, { ttl: '3d' });
      expect((await active(forGood)).find(r => r.id === Number(lasting.id))).toMatchObject({ until: null });
      // The caller decides: with replaces the shorter one takes its place.
      const [, brief] = await active(forGood);
      expect(await remember(forGood, { ttl: '3d', replaces: lasting.id })).toMatchObject({ status: 'superseded', id: String(brief!.id), superseded_fact_id: lasting.id });
    });

    test('a corrected date or value named with replaces is saved', async () => {
      const text = `${name} signed the lease.`;
      const wrong = await remember(text, { valid_from: '2026-03-01', ttl: '2099-01-01', claim_metric: 'leases', claim_value: 1, claim_unit: 'contracts' });
      const date = await remember(text, { valid_from: '2026-03-02', replaces: wrong.id });
      expect(date).toMatchObject({ status: 'superseded', superseded_fact_id: wrong.id });
      const value = await remember(text, { claim_metric: 'leases', claim_value: 2, replaces: date.id });
      expect(await active(text)).toMatchObject([{ id: Number(value.id), from: '2026-03-02T00:00:00.000Z', until: '2099-01-01T00:00:00.000Z', value: 2, unit: 'contracts' }]);
      expect((await remember(text, { valid_from: '2026-03-02', replaces: value.id })).status).toBe('duplicate');
    });

    test('a different claim named with replaces takes over nothing from the old one', async () => {
      const old = await remember(`${name} rents 40 desks.`, { valid_from: '2026-03-01', ttl: '30d', claim_metric: 'desks', claim_value: 40 });
      await remember(`${name} owns its building.`, { replaces: old.id });
      expect(await active(`${name} owns its building.`)).toMatchObject([{ from: null, until: null, metric: null }]);
    });

    test('linking takes the copy that says the same, and leaves one that says something else', async () => {
      const text = `${name} MRR is $40k.`;
      const jan = await unlinked(text, { ...mrr, valid_from: '2026-01-15' });
      const feb = await unlinked(text, { ...mrr, valid_from: '2026-02-15' });
      expect(await remember(text, { ...mrr, valid_from: '2026-01-15' })).toMatchObject({ status: 'superseded', superseded_fact_id: jan.id });
      expect((await remember(text, { ...mrr, valid_from: '2026-04-15' })).status).toBe('inserted');
      expect((await active(text)).filter(r => r.entity_slug === null).map(r => r.id)).toEqual([Number(feb.id)]);
      expect(await remember(text)).toMatchObject({ status: 'superseded', superseded_fact_id: feb.id });
      expect((await active(text)).map(r => [r.entity_slug, r.from!.slice(0, 10)])).toEqual([[entity, '2026-01-15'], [entity, '2026-04-15'], [entity, '2026-02-15']]);
    });

    test('a batch saves each month, and a repeated request saves nothing twice', async () => {
      const text = `${name} MRR is $40k.`;
      const request = { provenance: 'call notes', entity, request_id: randomUUID(), items: ['2026-01-15', '2026-02-15'].map(valid_from => ({ fact: text, ...mrr, valid_from })) };
      const statuses = async () => ((await call('remember', request)).body.items as Array<{ status: string }>).map(i => i.status);
      expect(await statuses()).toEqual(['inserted', 'inserted']);
      expect(await statuses()).toEqual(['inserted', 'inserted']);
      expect(await active(text)).toHaveLength(2);
    });

    test('an inferred date does not end what the user said; both stay', async () => {
      const text = `${name} hired a new director.`;
      const said = await remember(text, { content_origin: 'user_said' });
      const inferred = await remember(text, { content_origin: 'inferred', valid_from: '2026-03-01' });
      expect(inferred.status).toBe('inserted');
      expect((await active(text)).map(r => r.id)).toEqual([Number(said.id), Number(inferred.id)]);
      const recalled = (await call('recall', { entity })).body.facts as Array<{ fact: string; fact_id: number | string }>;
      expect(recalled.filter(f => f.fact === text)).toHaveLength(2);
    });

    test('a fact that ran out and is true again survives the rebuild of the page facts', async () => {
      const text = `${name} is hiring.`;
      const old = await remember(text, { ttl: '1s' });
      await Bun.sleep(1_100);
      const again = await remember(text);
      expect(again).toMatchObject({ status: 'inserted' });
      expect(again.id).not.toBe(old.id);
      await reconcile();
      expect((await active(text)).filter(r => r.until === null).map(r => r.id)).toEqual([Number(again.id)]);
    });

    test('relinking keeps a month the page does not have, and folds one it has', async () => {
      const text = `${name} earned $40k.`;
      await remember(text, { ...mrr, valid_from: '2026-01-15' });
      const legacy = async (valid_from: string) => (await engine.insertFact({ fact: text, kind: 'fact', visibility: 'world', entity_slug: null, source: 'call notes', valid_from: new Date(valid_from), ...mrr }, { source_id: 'default' })).id;
      const known = await legacy('2026-01-15');
      const feb = await legacy('2026-02-15');
      const report = await runFactsRelink(engine, { sourceId: 'default', config: {} as never, llm: false });
      expect(report).toMatchObject({ linked: 1, deduped: 1 });
      await reconcile();
      expect((await active(text)).map(r => [r.entity_slug, r.from!.slice(0, 10)])).toEqual([[entity, '2026-01-15'], [entity, '2026-02-15']]);
      expect((await active(text)).map(r => r.id)).toContain(feb);
      expect((await active(text)).map(r => r.id)).not.toContain(known);
    });

    test('an undated monthly figure keeps its month through a rebuild and a link, and repeats add nothing', async () => {
      const text = `${name} MRR is $40k.`;
      const last = await remember(text, mrr);
      const lastMonth = new Date(Date.now() - 40 * DAY);
      await engine.executeRaw('UPDATE facts SET created_at = $2, valid_from = $2 WHERE id = $1', [Number(last.id), lastMonth.toISOString()]);
      await engine.executeRaw(`UPDATE pages SET compiled_truth = replace(compiled_truth, $2, $3) WHERE slug = $1`, [entity, new Date().toISOString().slice(0, 10), lastMonth.toISOString().slice(0, 10)]);
      expect(await remember(text, mrr)).toMatchObject({ status: 'inserted' });
      await reconcile();
      for (let i = 0; i < 2; i++) {
        expect(await remember(text, mrr)).toMatchObject({ status: 'duplicate' });
        await reconcile();
      }
      expect((await rows(text)).map(r => [r.active, r.from!.slice(0, 7)])).toEqual([[true, lastMonth.toISOString().slice(0, 7)], [true, new Date().toISOString().slice(0, 7)]]);
    });

    test('replacing a fact by itself changes nothing, also one that got its save moment as date', async () => {
      const text = `${name} moved out.`;
      for (const claim of [{}, mrr]) {
        const saved = await remember(text, claim);
        await engine.executeRaw('UPDATE facts SET valid_from = created_at WHERE id = $1', [Number(saved.id)]);
        expect(await remember(text, { ...claim, replaces: saved.id })).toMatchObject({ status: 'duplicate', id: saved.id });
      }
    });

    test('correcting or linking an undated figure from last month leaves it in that month', async () => {
      const lastMonth = new Date(Date.now() - 40 * DAY).toISOString();
      const legacy = async (fact: string, entity_slug: string | null) => (await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from, created_at, claim_metric, claim_value, claim_unit, claim_period)
        VALUES ('default', $1, $2, 'fact', 'world', 'call notes', NULL, $3, 'mrr', 40000, 'USD', 'monthly') RETURNING id::int AS id`, [entity_slug, fact, lastMonth]))[0]!.id;
      const spelled = `${name} mrr is $40k.`;
      const fixed = `${name} MRR is $40k.`;
      expect(await remember(fixed, { replaces: String(await legacy(spelled, entity)) })).toMatchObject({ status: 'superseded', ...mrr });
      const billed = `${name} billed $40k.`;
      await legacy(billed, null);
      expect(await remember(billed)).toMatchObject({ status: 'superseded', ...mrr });
      for (const text of [fixed, billed]) {
        expect((await active(text)).map(r => r.from!.slice(0, 10))).toEqual([lastMonth.slice(0, 10)]);
        expect(await remember(text, mrr)).toMatchObject({ status: 'inserted' });
      }
      const sold = `${name} sold 9.`;
      await remember(sold, mrr);
      const old = await legacy(sold, null);
      expect(await runFactsRelink(engine, { sourceId: 'default', config: {} as never, llm: false })).toMatchObject({ linked: 1 });
      await reconcile();
      expect((await active(sold)).map(r => [r.id === old, r.from!.slice(0, 10)])).toEqual([[false, new Date().toISOString().slice(0, 10)], [true, lastMonth.slice(0, 10)]]);
    });

    test('a start after the saved fact was already true is another stretch of time; both stay', async () => {
      const text = `${name} office is closed.`;
      const now = await remember(text, { ttl: '2098-02-01' });
      expect(await remember(text, { valid_from: '2099-01-01' })).toMatchObject({ status: 'inserted' });
      expect((await active(text)).map(r => [r.id === Number(now.id), r.from?.slice(0, 10) ?? null, r.until?.slice(0, 10) ?? null])).toEqual([[true, null, '2098-02-01'], [false, '2099-01-01', null]]);
      const restarted = `${name} server restarted.`;
      await remember(restarted, { valid_from: new Date().toISOString() });
      expect(await remember(restarted, { valid_from: '2026-01-01' })).toMatchObject({ status: 'inserted' });
      expect(await active(restarted)).toHaveLength(2);
    });

    test('metrics written in another script are not one metric, also after a rebuild', async () => {
      const text = `${name} closed the quarter at 30.`;
      const sales = { claim_metric: '売上', claim_value: 30 };
      await remember(text, sales);
      expect(await remember(text, { ...sales, claim_metric: '利益' })).toMatchObject({ status: 'inserted' });
      await reconcile();
      expect(await remember(text, sales)).toMatchObject({ status: 'duplicate' });
      expect(await remember(text, { ...sales, claim_value: 31 })).toMatchObject({ status: 'inserted' });
      expect((await active(text)).map(r => [r.metric, r.value])).toEqual([['売上', 30], ['利益', 30], ['売上', 31]]);
    });

    test('an unlinked fact in another spelling is not ended by a link', async () => {
      await unlinked(`${name} sends 8 Mb/s.`, { claim_metric: 'speed', claim_value: 8, claim_unit: 'Mb/s' });
      expect(await remember(`${name} sends 8 MB/s.`)).toMatchObject({ status: 'inserted' });
      expect((await active(`${name} sends 8 mb/s.`)).map(r => [r.fact, r.unit])).toEqual([[`${name} sends 8 Mb/s.`, 'Mb/s'], [`${name} sends 8 MB/s.`, null]]);
    });

    test('facts saved before their page existed all reach the page, each month once', async () => {
      const slug = `companies/later${n}-example`;
      const text = `Later${n} Example MRR is $40k.`;
      const row = async (valid_from: string) => engine.insertFact({ fact: text, kind: 'fact', visibility: 'world', entity_slug: slug, source: 'call notes', valid_from: new Date(valid_from), ...mrr }, { source_id: 'default' });
      for (const day of ['2026-01-15', '2026-02-15', '2026-02-15']) await row(day);
      await addPage(slug, `Later${n} Example`);
      const page = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth;
      const group = await engine.executeRaw<UnfencedFactRow>('SELECT f.*, f.id::text AS id FROM facts f WHERE entity_slug = $1 AND row_num IS NULL ORDER BY f.id', [slug]);
      const plan = await planFence(engine, 'default', slug, page, group);
      if ('warnings' in plan) throw new Error(plan.warnings.join());
      expect(plan.assignments.map(a => a.id)).toEqual([group[0]!.id, group[1]!.id]);
      expect(plan.rejected.map(r => r.reason)).toEqual(['duplicate_claim']);
    });

    test('a page row about another month that is not indexed yet is not overwritten', async () => {
      const slug = `companies/later${n}-example`;
      const text = `Later${n} Example MRR is $40k.`;
      await engine.insertFact({ fact: text, kind: 'fact', visibility: 'world', entity_slug: slug, source: 'call notes', valid_from: new Date('2026-01-15'), ...mrr }, { source_id: 'default' });
      const group = await engine.executeRaw<UnfencedFactRow>('SELECT f.*, f.id::text AS id FROM facts f WHERE entity_slug = $1 AND row_num IS NULL', [slug]);
      const page = (claims: ParsedFact[]) => `# Later\n\n## Facts\n\n${renderFactsTable(claims)}\n`;
      const feb = { rowNum: 1, active: true, claim: text, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'call notes', validFrom: '2026-02-15', claimMetric: 'mrr', claimValue: 41000, claimUnit: 'USD', claimPeriod: 'monthly' } as ParsedFact;
      const plan = async (cell: ParsedFact) => {
        const out = await planFence(engine, 'default', slug, page([cell]), group);
        if ('warnings' in out) throw new Error(out.warnings.join());
        return parseFactsFence(out.body).facts.map(f => [f.validFrom, f.claimValue]);
      };
      expect(await plan(feb)).toEqual([['2026-02-15', 41000], ['2026-01-15', 40000]]);
      expect(await plan({ ...feb, validFrom: '2026-01-15', claimValue: 40000 })).toEqual([['2026-01-15', 40000]]);
    });

    test('saving and linking one undated figure again and again adds nothing', async () => {
      const text = `${name} MRR is $40k.`;
      await remember(text, mrr);
      await Bun.sleep(1100);
      for (let i = 0; i < 2; i++) {
        await unlinked(text, mrr);
        expect(await remember(text, mrr)).toMatchObject({ status: 'duplicate' });
        await reconcile();
      }
      expect((await rows(text)).map(r => [r.entity_slug, r.active])).toEqual([[entity, true], [null, true]]);
      const short = `${name} trial MRR is $4k.`;
      const trial = { ...mrr, ttl: '30d' };
      await remember(short, trial);
      await Bun.sleep(1100);
      await unlinked(short, trial);
      expect(await remember(short, trial)).toMatchObject({ status: 'duplicate' });
      for (const claim of [{}, mrr]) {
        const onCall = `${name} is on call${claim === mrr ? ' for sales' : ''}.`;
        for (let i = 0; i < 3; i++) {
          await unlinked(onCall, { ...claim, ttl: '30d' });
          await remember(onCall, {});
          await Bun.sleep(1100);
        }
        const kept = await active(onCall);
        expect(kept.filter(r => r.entity_slug === entity)).toHaveLength(1);
        expect(kept.every(r => r.until !== null)).toBe(true);
        expect(kept.length).toBeLessThanOrEqual(2);
      }
      const over = `${name} ran at $40k.`;
      await remember(over, { ...mrr, ttl: '2026-01-01' });
      expect((await rows(over)).map(r => [r.from, r.until!.slice(0, 10)])).toEqual([[null, '2026-01-01']]);
    });

    test('recall shows two facts with one text and two dates', async () => {
      const text = `${name} office is closed.`;
      for (const valid_from of ['2026-01-15', '2026-02-15']) await remember(text, { valid_from });
      const res = await call('recall', { entity });
      expect(res.body.facts.filter((f: { fact: string }) => f.fact === text)).toHaveLength(2);
      const ends = async (gapMs: number) => {
        const at = new Date('2026-01-01T09:00:00Z');
        const row = (id: number, ms: number) => ({ id, source_id: 'default', visibility: 'world', fact: `${name} is on call.`, entity_slug: entity, attributed_to: null, source: 'mcp:remember',
          created_at: new Date(at.getTime() + ms), valid_from: null, valid_until: new Date(Date.UTC(2099, 0, 1) + ms) });
        return (await collapseFactReads(engine, [row(1, 0), row(2, gapMs)])).length;
      };
      expect(await ends(1_000)).toBe(1);
      expect(await ends(86_400_000)).toBe(2);
      const open = `${name} shop is closed.`;
      await remember(open);
      await remember(open, { valid_from: '2099-01-01' });
      expect((await call('recall', { entity })).body.facts.filter((f: { fact: string }) => f.fact === open)).toHaveLength(2);
    });

    test('forgetting one month ends the whole sentence, and the reply names the other months', async () => {
      const text = `${name} MRR is $40k.`;
      const [jan, feb, mar] = [await remember(text, { ...mrr, valid_from: '2026-01-15' }), await remember(text, { ...mrr, valid_from: '2026-02-15' }), await remember(text, { ...mrr, valid_from: '2026-03-15' })];
      const alone = await remember(`${name} is hiring.`);
      expect((await call('forget', { id: feb.id })).body).toMatchObject({ expired: true, also_expired: [jan.id, mar.id] });
      expect((await call('forget', { id: alone.id })).body.also_expired).toBeUndefined();
      expect(await active(text)).toEqual([]);
    });

    test('a decision says when the new fact only adds to the one it ends, and not when it corrects it', async () => {
      const text = `${name} moves to Hawk Street.`;
      const saved = await remember(text, { valid_from: '2026-03-01' });
      const input = { fact: text, kind: 'fact' as const, visibility: 'world' as const, entity_slug: entity };
      const single = async (stated: Record<string, unknown>, fact = text) => decideSingleFact(engine, 'default', { ...input, fact, stated: statedDetails(stated) }, null);
      const replacing = async (stated: Record<string, unknown>, fact = text) => decideReplacement(engine, 'default', { ...input, fact, stated: statedDetails(stated) }, Number(saved.id), { pageSlug: entity, remote: false });
      const adds = { claim_metric: 'rooms', claim_value: 4 };
      expect(await single(adds)).toMatchObject({ status: 'superseded', extends: true });
      expect(await replacing(adds)).toMatchObject({ status: 'superseded', extends: true });
      for (const corrected of [await replacing({ valid_from: '2026-04-01' }), await replacing({}, `${name} moves to hawk street.`), await replacing({}, `${name} stays where it is.`)]) {
        expect(corrected.status).toBe('superseded');
        expect(corrected.extends).toBeUndefined();
      }
      expect(await single({})).toMatchObject({ status: 'duplicate' });
    });

    test('duplicate repair offers a true copy, never another month, value or end', async () => {
      const text = `${name} MRR is $40k.`;
      const jan = await remember(text, { ...mrr, valid_from: '2026-01-15' });
      await remember(text, { ...mrr, valid_from: '2026-02-15' });
      await remember(text, { ...mrr, valid_from: '2026-02-15', claim_value: 41000 });
      const mine = async () => (await findDuplicateFacts(engine, ['default'])).filter(g => g.claim === text);
      expect(await mine()).toEqual([]);
      const copy = await engine.insertFact({ fact: text, kind: 'fact', visibility: 'world', entity_slug: entity, source: 'old import', valid_from: new Date('2026-01-15'), ...mrr }, { source_id: 'default' });
      expect((await mine()).map(g => [g.kept.id, g.retire.map(r => r.id)])).toEqual([[Number(jan.id), [copy.id]]]);
    });
  });
}

describe('restatementOf', () => {
  const saved = (over: Partial<SavedFact> = {}): SavedFact => ({ fact: 'A claim.', valid_from: null, valid_until: null, created_at: new Date('2026-05-10T12:00:00Z'), claim_metric: null, claim_value: null, claim_unit: null, claim_period: null, ...over });
  const now = Date.now();
  const cases: Array<[string, Partial<SavedFact>, Record<string, unknown>, string]> = [
    ['nothing stated', { valid_from: new Date('2026-01-01'), valid_until: new Date('2099-01-01') }, {}, 'repeat'],
    ['the same instant in another zone', { valid_from: new Date('2026-01-01T08:00:00Z') }, { valid_from: '2026-01-01T09:00:00+01:00' }, 'repeat'],
    ['another time on the same day', { valid_from: new Date('2026-01-01T08:00:00Z') }, { valid_from: '2026-01-01T15:00:00Z' }, 'differs'],
    ['another day of the same month', { valid_from: new Date('2026-01-01'), claim_metric: 'mrr', claim_period: 'monthly' }, { valid_from: '2026-01-31', claim_metric: 'mrr', claim_period: 'monthly' }, 'differs'],
    ['a date for an undated fact', {}, { valid_from: '2026-01-01' }, 'covers'],
    ['a date for a fact that got its save moment as date', { valid_from: new Date('2026-05-10T12:00:00Z') }, { valid_from: '2026-01-01' }, 'covers'],
    ['a later start for a fact already true when it was saved', {}, { valid_from: '2026-05-11' }, 'differs'],
    ['a start in the second it was saved is a stated one', { valid_from: new Date('2026-05-10T12:00:00.010Z') }, { valid_from: '2026-01-01' }, 'differs'],
    ['a date for an undated figure saved on another day', { claim_metric: 'headcount', claim_value: 4 }, { valid_from: '2026-01-01' }, 'differs'],
    ['a figure with no period said again later', { claim_metric: 'headcount', claim_value: 4 }, { claim_metric: 'headcount', claim_value: 4 }, 'repeat'],
    ['an end for a lasting fact', {}, { valid_until: '2099-01-01' }, 'differs'],
    ['a later end', { valid_until: new Date('2098-01-01') }, { valid_until: '2099-01-01' }, 'covers'],
    ['an earlier end', { valid_until: new Date('2099-01-01') }, { valid_until: '2098-01-01' }, 'differs'],
    ['a ttl said again an hour later', { valid_until: new Date(now + 5 * DAY) }, { valid_until: new Date(now + 5 * DAY + 3_600_000).toISOString(), ttl: '5d' }, 'repeat'],
    ['a ttl said again a day later', { valid_until: new Date(now + 5 * DAY) }, { valid_until: new Date(now + 6 * DAY).toISOString(), ttl: '5d' }, 'covers'],
    ['a short ttl said again near its end', { valid_until: new Date(now + 600_000) }, { valid_until: new Date(now + 3_600_000).toISOString(), ttl: '1h' }, 'covers'],
    ['a value of zero against one', { claim_metric: 'debt', claim_value: 0 }, { claim_metric: 'debt', claim_value: 1 }, 'differs'],
    ['a value the saved claim lacks', { claim_metric: 'debt' }, { claim_metric: 'debt', claim_value: 0 }, 'covers'],
  ];
  for (const [what, over, stated, expected] of cases) test(`${what}: ${expected}`, () => { expect(restatementOf(saved(over), 'A claim.', statedDetails(stated))).toBe(expected as never); });

  test('another spelling with a new detail ends nothing', () => {
    expect(restatementOf(saved(), 'a CLAIM.', statedDetails({ valid_from: '2026-01-01' }))).toBe('differs');
  });
});

test('merging two pages keeps two values of one sentence', () => {
  const cell = (rowNum: number, value: number) => ({ rowNum, active: true, claim: 'A claim.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'call notes', claimMetric: 'mrr', claimValue: value }) as ParsedFact;
  const body = mergePhantomFenceRows('# Page\n', [cell(1, 1), cell(2, 2), cell(3, 2)], 0);
  expect(parseFactsFence(body.body!).facts.map(f => f.claimValue)).toEqual([1, 2]);
  expect([...body.renumber.values()]).toEqual([1, 2, 2]);
});

test('fence rows gbrain extracted itself still index once whatever their dates', () => {
  const table = (source: string) => parseFactsFence(`<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Same claim | fact | 1.0 | world | medium | 2026-01-01 |  | ${source} |  |
| 2 | Same claim | fact | 1.0 | world | medium | 2026-02-01 |  | ${source} |  |
| 3 | Same claim | fact | 1.0 | world | medium |  |  | ${source} |  |
<!--- gbrain:facts:end -->`).facts;
  expect([...duplicateActiveFenceRows(table('mcp:put_page'))]).toEqual([2, 3]);
  expect([...duplicateActiveFenceRows(table('call notes'))]).toEqual([3]);
});
