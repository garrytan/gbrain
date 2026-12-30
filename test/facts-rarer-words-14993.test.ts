/**
 * #14993 (reported by @PropFunderBrett): the facts keyword arm ranked every fact that holds any word of the question, so a
 * question with a word a third of the facts hold (the owner's name) took seconds on a big brain. By the statistics of
 * `idx_facts_fts` a fact is now chosen by a rarer word or by two common ones, and every word still ranks them.
 *
 * The bound is 20,000 facts, so these tests read the real statistics of a small brain and report its size a thousand times larger.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { orTokenSharesSql, splitFactWords, type OrTokenShareRow } from '../src/core/search/keyword-or-narrow.ts';
import { collectFactCandidates, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const share = (token: string, value: number | null, rows = 1_000_000, lexemes = 1): OrTokenShareRow => ({ token, lexemes, share: value, rows, analyzed: true });

describe('splitFactWords', () => {
  const split = (...rows: OrTokenShareRow[]) => splitFactWords(async () => rows, rows.map(r => r.token), 'english');
  test('names the common words, and nothing when all fit or nothing is known', async () => {
    expect(await split(share('alice', 0.38), share('greenhouse', 0.002), share('zzqxv', null), share('the', null, 1_000_000, 0))).toEqual({ rarer: ['zzqxv', 'greenhouse'], common: ['alice'] });
    expect(await split(share('alice', 0.38), share('meeting', 0.2))).toEqual({ rarer: ['meeting'], common: ['alice'] });
    expect(await split(share('alice', 0.01), share('meeting', 0.01))).toBeNull();
    expect(await split(share('alice', 0.38, 10_000), share('meeting', 0.1, 10_000))).toBeNull();
    expect(await split({ ...share('alice', null), analyzed: false }, share('meeting', null))).toBeNull();
  });
  test('a question of one word asks for no statistics, and statistics that cannot be read leave out no word', async () => {
    const fail = async () => { throw new Error('no statistics'); };
    expect(await splitFactWords(fail, ['alice'], 'english')).toBeNull();
    expect(await splitFactWords(fail, ['alice', 'meeting'], 'english')).toBeNull();
  });
});

for (const backend of testBackends()) describe(`the facts keyword arm with a very common word #14993 (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const owner: FactPoolScope = { sourceIds: ['default', 'few'], worldOnly: false, excludePrivate: false };
  const reader: FactPoolScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };

  /** `engine` whose facts index reports `times` as many facts; `words` collects what each keyword statement matched. */
  function sized(times: number, words: Array<string | null>): BrainEngine {
    const wrap = (on: BrainEngine): BrainEngine => new Proxy(on, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'executeRaw') return async (sql: string, params: unknown[] = [], ...rest: unknown[]) => {
          const rows = await (value as (...a: unknown[]) => Promise<Array<Record<string, unknown>>>).call(target, sql, params, ...rest);
          if (sql.includes('pg_stats') && sql.includes('idx_facts_fts')) return rows.map(r => ({ ...r, rows: Number(r.rows) * times }));
          if (sql.includes('ts_rank_cd')) words.push(params.slice(params.findIndex(p => typeof p === 'number') + 1).join(' | ') || null);
          return rows;
        };
        if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>, opts?: Parameters<BrainEngine['transaction']>[1]) => target.transaction(tx => fn(wrap(tx)), opts);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return wrap(engine);
  }
  const pool = async (question: string, scope: FactPoolScope, times: number, keyword = 5) => {
    const words: Array<string | null> = [];
    const { candidates } = await collectFactCandidates(sized(times, words), question, scope, null, { depth: { keyword, cosine: 1, entity: 1 }, resolvedEntity: null });
    return { facts: candidates.map(c => c.fact), words };
  };

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('few', 'few'), ('words', 'words') ON CONFLICT (id) DO NOTHING`);
    // 1000 facts: 400 name Alice, 20 the greenhouse (every second one private), one of them both and the thermostat.
    await engine.executeRaw(`INSERT INTO facts (source_id, visibility, fact, kind, source, valid_from)
      SELECT 'default', CASE WHEN g % 50 = 1 AND g % 100 = 1 THEN 'private' ELSE 'world' END,
             CASE WHEN g = 951 THEN 'Alice wants a thermostat for the greenhouse' WHEN g % 50 = 1 THEN 'The greenhouse needs repair ' || g
                  WHEN g % 5 IN (0, 2) THEN 'Alice Alice called about item ' || g ELSE 'Entry number ' || g END, 'fact', 'notes', now() - g * interval '1 hour'
        FROM generate_series(1, 1000) g`);
    await engine.executeRaw(`INSERT INTO facts (source_id, visibility, fact, kind, source) VALUES ('few', 'world', 'Alice moved to the coast', 'fact', 'notes'), ('few', 'private', 'Alice sold the greenhouse', 'fact', 'notes')`);
    await engine.executeRaw(`INSERT INTO facts (source_id, visibility, fact, kind, source)
      SELECT 'words', 'world', CASE WHEN g <= 30 THEN 'The logo changed in 2025, version ' || g WHEN g <= 34 THEN 'Alice founded the company ' || g
        WHEN g % 2 = 0 THEN 'Alice paid invoice ' || g WHEN g % 3 = 0 THEN 'Another company wrote letter ' || g ELSE 'Entry ' || g END, 'fact', 'notes' FROM generate_series(1, 600) g`);
    await engine.executeRaw('ANALYZE facts');
  }, 240_000);
  afterAll(async () => { await close?.(); });

  test('the statistics of the facts index know how many facts hold a word', async () => {
    const rows = await engine.executeRaw<OrTokenShareRow>(orTokenSharesSql('english', 'idx_facts_fts'), [['alice', 'greenhouse', 'the']]);
    expect(rows[0]!.analyzed).toBe(true);
    expect(Number(rows[0]!.rows)).toBeGreaterThan(900);
    expect(Number(rows[0]!.share)).toBeGreaterThan(0.3);
    expect(Number(rows[1]!.share)).toBeLessThan(0.1);
    expect(rows[2]!.lexemes).toBe(0);
  });

  test('on a big brain the rarer words choose the facts, the fact that holds every word stays first, and a small brain reads as before', async () => {
    const small = await pool('Was Alice in the greenhouse?', owner, 1);
    expect(small.words).toEqual([null]);
    const big = await pool('Was Alice in the greenhouse?', owner, 1000);
    expect(big.words).toEqual(['greenhouse']);
    expect(big.facts).toHaveLength(5);
    expect(big.facts.every(f => f.includes('greenhouse'))).toBe(true);
    expect(new Set(big.facts.slice(0, 2))).toEqual(new Set(['Alice wants a thermostat for the greenhouse', 'Alice sold the greenhouse']));
    expect(new Set(small.facts.slice(0, 2))).toEqual(new Set(big.facts.slice(0, 2)));
  });

  test('a caller who may read too few of the rarer facts gets the whole question\'s facts, and never one more than before', async () => {
    for (const scope of [reader, { ...reader, sourceIds: ['few'] }]) for (const depth of [5, 30]) {
      const before = await pool('Was Alice in the greenhouse?', scope, 1, depth);
      const after = await pool('Was Alice in the greenhouse?', scope, 1000, depth);
      const enough = scope === reader && depth === 5;
      expect(after.words).toEqual(enough ? ['greenhouse'] : ['greenhouse', null]);
      if (!enough) expect(after.facts).toEqual(before.facts);
      expect(after.facts).toHaveLength(before.facts.length);
      expect(after.facts.filter(f => /repair \d*01$|sold/.test(f))).toEqual([]);
    }
  });

  test('a fact that holds two common words is still pooled, and a year or an auxiliary never chooses in their place', async () => {
    const words: FactPoolScope = { sourceIds: ['words'], worldOnly: false, excludePrivate: false };
    const three = await pool('Alice company logo', words, 1000, 20);
    expect(three.words).toEqual(['logo | alice | company']);
    expect(three.facts.filter(f => f.startsWith('Alice founded'))).toHaveLength(4);
    const dated = await pool('Which company would Alice found in 2025?', words, 1000, 20);
    expect(dated.words[0]).not.toContain('2025');
    expect(dated.facts.filter(f => f.startsWith('Alice founded'))).toHaveLength(4);
  });
});
