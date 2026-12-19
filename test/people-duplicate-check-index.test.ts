/**
 * `gbrain people` lists up to 200 candidates and runs `duplicateCheck` on each (the consented people phase does too).
 * Its page match is an OR of three arms that each have an index (basename, the lower(title) hash, (source_id, slug)),
 * but the alias arm was a correlated EXISTS, so the OR could not be a BitmapOr and every page of the source was read
 * per candidate. The page match must now plan through the page indexes, with the same answers.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { duplicateCheck } from '../src/core/people/candidates.ts';
import { normalizeAlias } from '../src/core/search/alias-normalize.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

setDefaultTimeout(180_000);

const SRC = 'default';
type Candidate = Parameters<typeof duplicateCheck>[1];
const candidate = (key: string, name: string, kind: Candidate['kind'] = 'first_name_only'): Candidate => ({ source_id: SRC, key, name, kind });

async function seed(engine: BrainEngine): Promise<void> {
  // 60,000 person pages with bodies of about 1 KB, so reading the whole source costs what it costs in a real brain. The
  // filler skips the per-row page triggers (their side tables play no part in these reads); the named pages use them.
  await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER USER');
  try {
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT '${SRC}', 'people/filler-' || i, 'person', 'Filler ' || md5(i::text),
        (SELECT string_agg(md5(i::text || '-' || g), ' ') FROM generate_series(1, 30) g) FROM generate_series(1, 60000) i`);
  } finally {
    await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER USER');
  }
  for (const [slug, title] of [
    ['people/rowan-quill', 'Rowan Quill'], ['notes/mira-saltz-profile', 'MIRA SALTZ'], ['people/t-oduya', 'T. Oduya'],
  ]) await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'person', $3, 'x')`, [SRC, slug, title]);
  await engine.setPageAliases('people/t-oduya', SRC, [normalizeAlias('Tobi Oduya')]);
  await engine.executeRaw('ANALYZE pages');
  await engine.executeRaw('ANALYZE page_aliases');
}

function suite(label: string, open: () => Promise<{ engine: BrainEngine; close: () => Promise<void> }>) {
  describe(label, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      ({ engine, close } = await open());
      await seed(engine);
    });
    afterAll(async () => { await close?.(); });

    test('the page match of a new name plans through the page indexes', async () => {
      const sent: Array<{ sql: string; params: unknown[] }> = [];
      const spy = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'executeRaw') return (sql: string, params?: unknown[], ...rest: unknown[]) => {
            sent.push({ sql, params: params ?? [] });
            return (target.executeRaw as (...a: unknown[]) => Promise<unknown>)(sql, params, ...rest);
          };
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(await duplicateCheck(spy, candidate('people/zarnel-quistobb', 'Zarnel Quistobb'))).toEqual({ status: 'new', pages: [] });
      const match = sent.find(s => s.sql.includes('regexp_replace(p.slug'));
      expect(match).toBeDefined();
      const plan = (await engine.executeRaw<Record<string, string>>(`EXPLAIN ${match!.sql}`, match!.params)).map(r => r['QUERY PLAN']).join('\n');
      expect(plan).toContain('idx_pages_title_lower_hash');
      expect(plan).toContain('idx_pages_slug_basename');
      expect(plan).not.toContain('Seq Scan on pages');
    });

    test('basename, title in another case and alias still name the existing page', async () => {
      expect(await duplicateCheck(engine, candidate('people/rowan-quill', 'Rowan Quill')))
        .toEqual({ status: 'merge_suggestion', pages: ['people/rowan-quill'] });
      expect(await duplicateCheck(engine, candidate('people/mira-saltz', 'Mira Saltz')))
        .toEqual({ status: 'merge_suggestion', pages: ['notes/mira-saltz-profile'] });
      expect(await duplicateCheck(engine, candidate('people/tobi-oduya', 'Tobi Oduya')))
        .toEqual({ status: 'merge_suggestion', pages: ['people/t-oduya'] });
    });
  });
}

suite('people duplicate check (pglite)', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
});

if (process.env.DATABASE_URL) {
  suite('people duplicate check (postgres)', async () => {
    const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!) as { engine: PostgresEngine; close: () => Promise<void> };
    return { engine, close };
  });
}
