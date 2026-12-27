/** #13824: keyless Chinese questions, including a literal hit competing with answers. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { SearchResult } from '../src/core/types.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`Chinese questions (${backend})`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const question = '展馆的开放时间是什么时候？';
  const notes = {
    release: '雾港首发平台改为桌面端。触屏操作会挡住书架。',
    review: '雾港的下次项目复盘定在星期四。',
    other: '灯塔项目复盘安排在星期五。',
    traditional: '藍橋展覽的預算已經通過。',
    faq: question + ' 每周五开放。',
    faq2: '请查看公告。' + question + ' 展馆展馆展馆，开放时间。',
    hours: '展馆开放时间为九点到五点。',
    noise: '展馆开放'.repeat(10),
    budget: '明年的预算定在三十万。',
    dentist: '牙医预约在周二上午。',
    meeting: '明天的会议时间改到中午。',
    owner: '合同的跟进由财务负责。',
    othermeeting: '会议'.repeat(20),
    stone: '青石的合同已签，预算由两家平分。',
    generic: '项目合同预算清单，预算另计。',
    fee: '服务费调整至20%，合同已签。',
    fixed: '服务费调整至200元。',
    mixed: 'API配额用完了吗？先查看账户。',
    mixedanswer: 'api的配额可以申请上调。',
    destination: '本次出行的目的地为杭州。',
    road: '从北京到上海，驾车约十二小时。',
    rail: '从北京到上海，高铁约四小时。',
    rate: '昨天的汇率已归档。',
    current: '现在公布的汇率为一比七。',
    news: '现在开始播报，现在请留意。',
    invoice: '凭订单可以开票。',
    consent: '是否同意需要再确认。',
    stock: '这款商品还有货。',
    admission: '公园门票每张五元。',
    broadcast: '现在公园开始广播。',
  };
  beforeAll(async () => {
    if (backend === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      closePostgres = pg.close;
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.setConfig('embedding_disabled', 'true');
    for (const [slug, text] of Object.entries(notes)) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }]);
    }
  }, 120_000);
  afterAll(async () => {
    if (closePostgres) await closePostgres();
    else await engine.disconnect();
  });

  test('keyless search finds the answer and labels partial evidence honestly', async () => {
    const ctx: OperationContext = {
      engine, sourceId: 'default', remote: false, config: { engine: backend }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    };
    for (const [q, expected] of [
      ['雾港首发平台最后定在哪？', 'release'],
      ['雾港下次项目复盘安排在哪天？', 'review'],
      ['灯塔项目什么时候复盘', 'other'],
      ['藍橋展覽的預算是多少？', 'traditional'],
      ['藍橋展覽的預算是甚麼', 'traditional'],
      ['明年的预算定为多少？', 'budget'],
      ['牙医的预约是什么时候？', 'dentist'],
      ['告诉我明天的会议时间', 'meeting'],
      ['谁负责跟进这笔合同', 'owner'],
    ] as const) {
      const hits = await operationsByName.query!.handler(ctx, { query: q, expand: false, limit: 5 }) as SearchResult[];
      expect([q, hits[0]?.slug, hits[0]?.evidence]).toEqual([q, expected, 'weak_keyword']);
    }
  });

  test('destination and duration questions retrieve the relevant note', async () => {
    for (const [query, slug] of [['目的地是哪里？', 'destination'], ['北京到上海的高铁要多久', 'rail']] as const) {
      const hits = await engine.searchKeyword(query, { orFallback: true, limit: 1 });
      expect([query, hits[0]?.slug, hits[0]?.keyword_relaxed]).toEqual([query, slug, true]);
    }
  });

  test('a modifier can rank a short question but cannot match it on its own', async () => {
    for (const config of [{}, { cjkKeyword: { deadlineMs: 3000, pgliteCappedChunks: 0 } }]) {
      const slugs = async (q: string) =>
        (await engine.searchKeyword(q, { ...config, orFallback: true })).map(row => row.slug);
      expect(await slugs('现在的汇率是多少')).toEqual(['current', 'rate']);
      expect(await slugs('是否开票？')).toEqual(['invoice']);
      expect(await slugs('是否缺货？')).toEqual([]);
      expect(await slugs('是否有货？')).toEqual(['stock']);
      expect(await slugs('现在有货吗？')).toEqual(['stock']);
      expect((await slugs('现在的公园门票多少钱'))[0]).toBe('admission');
    }
  });

  test('when overlap ties, a repeated generic term does not crowd out the subject', async () => {
    const rows = await engine.searchKeyword('青石项目的合同预算如何分配', { orFallback: true });
    expect(rows.slice(0, 2).map(r => r.slug)).toEqual(['stone', 'generic']);
  });

  test('a modifier or a single common word cannot exhaust the candidate cap', async () => {
    for (const [query, slug] of [
      ['明天部门会议时间安排在哪天？', 'meeting'],
      ['现在有货吗？', 'stock'],
      ['是否开票？', 'invoice'],
    ] as const) {
      let incomplete: boolean | undefined;
      const rows = await engine.searchKeyword(query, {
        orFallback: true,
        cjkKeyword: {
          deadlineMs: 3000, pgliteCappedChunks: 0, candidateCap: 1,
          onMeta: meta => { incomplete = meta.incomplete; },
        },
      });
      expect(incomplete).toBe(false);
      expect(rows.map(r => r.slug)).toEqual([slug]);
    }
  });

  test('a percentage is a literal word, never a wildcard', async () => {
    const q = '服务费为什么变成20%？';
    expect(await engine.countKeywordPages(q)).toBe(0);
    const rows = await engine.searchKeyword(q, { orFallback: true });
    expect(rows.map(r => r.slug)).toEqual(['fee']);
  });

  test('literal matching still folds ASCII case and only the partial row is relaxed', async () => {
    const rows = await engine.searchKeyword('api配额用完了吗？', { orFallback: true });
    expect(rows.map(r => [r.slug, !!r.keyword_relaxed])).toEqual([['mixed', false], ['mixedanswer', true]]);
  });

  test('strict matches lead the same relaxed order across offsets, even beside high-frequency partial hits', async () => {
    const page = async (limit: number, offset: number) =>
      (await engine.searchKeyword(question, { limit, offset, orFallback: true })).map(r => r.slug);
    const all = await page(10, 0);
    expect(all).toEqual(['faq', 'faq2', 'hours', 'noise']);
    expect([...(await page(2, 0)), ...(await page(2, 2)), ...(await page(2, 4))]).toEqual(all);
    const bounded = await engine.searchKeyword(question, { orFallback: true, cjkKeyword: { deadlineMs: 3000, pgliteCappedChunks: 0 } });
    expect(bounded.map(r => r.slug)).toEqual(all);
    expect(bounded.map(r => !!r.keyword_relaxed)).toEqual([false, false, true, true]);
  });

  test('strict counts, quoted phrases, names, operators and filters keep their meaning', async () => {
    expect(await engine.countKeywordPages(question)).toBe(2);
    expect((await engine.searchKeywordPages(question, undefined, { limit: 10 })).length).toBe(2);
    expect((await engine.searchKeyword(question)).map(r => r.slug)).toEqual(['faq', 'faq2']);
    for (const q of ['"雾港为什么改变首发平台？"', '＂明年的预算定为多少？＂', '雾港灯塔', '项目复盘手册', '"雾港复盘" OR "展馆位置"']) {
      expect(await engine.searchKeyword(q, { orFallback: true })).toEqual([]);
    }
    expect(await engine.searchKeyword('火星车的故障如何处理？', { orFallback: true })).toEqual([]);
    expect(await engine.searchKeyword('雾港首发平台最后定在哪？', { orFallback: false })).toEqual([]);
    expect(await engine.searchKeyword('牙医的预约是什么时候？', { orFallback: true, type: 'person' })).toEqual([]);
    expect(await engine.searchKeyword('牙医的预约是什么时候？', { orFallback: true, sourceId: 'side' })).toEqual([]);
    const scoped = await engine.searchKeyword('灯塔项目什么时候复盘？', { orFallback: true, exclude_slugs: ['other'] });
    expect(scoped.map(r => r.slug)).toEqual(['review']);
  });
});
