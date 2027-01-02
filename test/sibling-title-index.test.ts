/**
 * On Postgres the identity siblings of a page are found through the title index, not by reading every person and company
 * of the source. PGLite keeps the plain statement: there the index made a card with 20,000 pages a fifth slower.
 *
 * 1. Protects: the first card or session start after a quiet spell. `readIdentitySiblings` runs for every card, and
 *    reading each typed page of a large source from a cold disk took seconds.
 * 2. Fails when: the statement can no longer use `idx_pages_trgm` on Postgres, PGLite is sent the title index's condition, or the condition added for it drops a sibling the
 *    title comparison finds (capitals, a `Company: Name` title, `%`, `_` or `\` in a name).
 * 3. Seams: the statement the real read sends, explained on the engine that ran it. Made-up names only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readIdentitySiblings } from '../src/core/mentions/siblings.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAIRS: Array<[string, string]> = [
  ['Acme Example', 'CRM: Acme Example'], ['WIDGET-CO Example', 'CRM: widget-co EXAMPLE'],
  ['100% Example', 'CRM: 100% Example'], ['snake_case example', 'CRM: Snake_Case Example'], ['Zoë Example', 'CRM: ZOË Example'],
];

for (const kind of testBackends()) {
  describe(`identity siblings by title (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      const add = (slug: string, title: string) => engine.putPage(slug, { type: 'company', title, compiled_truth: `About ${title}.` }, { sourceId: 'default' });
      for (const [i, [a, b]] of PAIRS.entries()) { await add(`companies/pair-${i}-a`, a); await add(`companies/pair-${i}-b`, b); }
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) SELECT 'default', 'companies/other-' || i, 'company', md5(i::text) || ' Co', repeat(md5(i::text), 20) FROM generate_series(1, 4000) i`);
      await engine.executeRaw('ANALYZE pages');
    }, 180_000);
    afterAll(async () => { await close?.(); });

    test('every pair the titles name is found', async () => {
      const found = [];
      for (const [i, [title]] of PAIRS.entries()) found.push((await readIdentitySiblings(engine, 'default', { slug: `companies/pair-${i}-a`, title }, { excludePrivate: false })).pages.map(p => p.slug));
      expect(found).toEqual(PAIRS.map((_, i) => [`companies/pair-${i}-b`]));
    }, 60_000);

    test(kind === 'postgres' ? 'the read uses the title index' : 'PGLite reads without the title index', async () => {
      const sent: Array<[string, unknown[]]> = [];
      const seen = new Proxy(engine, { get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return prop === 'executeRaw' ? (sql: string, params: unknown[] = [], ...rest: unknown[]) => { sent.push([sql, params]); return value.call(target, sql, params, ...rest); } : value.bind(target);
      } });
      await readIdentitySiblings(seen, 'default', { slug: 'companies/pair-0-a', title: 'Acme Example' }, { excludePrivate: true });
      const [sql, params] = sent.find(([s]) => /lower\(title\) LIKE/.test(s))!;
      if (kind !== 'postgres') { expect(sql).not.toContain('ILIKE'); return; }
      const plan = await engine.executeRaw<Record<string, string>>(`EXPLAIN ${sql}`, params);
      expect(plan.map(r => Object.values(r)[0]).join('\n')).toContain('idx_pages_trgm');
    }, 60_000);
  });
}
