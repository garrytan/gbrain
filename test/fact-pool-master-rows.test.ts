/**
 * The typed fact-pool reads that query and recall call (engine-sql/facts-trust.ts and facts-recall.ts) return the rows,
 * in the order, that the old fact-relevance.ts statements returned, on PGLite and on Postgres.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: (1) the ended-facts clause the entity_ended read sends (`endedFactSql`) keeps exactly the facts the old
 *    caller's clause (`ENDED_FACT_SQL`) kept, over facts that reach every branch of it, in the same order; the rest of
 *    that statement is pinned to the old text by test/fact-relevance-sql-pin.test.ts. (2) The unbacked-key read sorts
 *    its keys by the database collation, as the old caller's `ORDER BY f.source_id, f.entity_slug` did, so on a
 *    database whose collation is not C (en_US) the keys `a-b`, `ab`, `a-c` come back in that order, and the LIMIT keeps
 *    the same keys.
 *  - Regression: the unbacked-key read sorted by COLLATE "C" (byte order: `a-b`, `a-c`, `ab`), so on a Postgres brain
 *    with a non-C collation `gbrain query` and `gbrain recall` read other unbacked name keys than before.
 *  - Why existing coverage misses it: the SQL pin compares statement text without a database, and the parity files
 *    compare arms with each other (PGLite sorts in byte order), not with the old statement.
 *  - Seam: none. Real engines; the old statements run through executeRaw.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { ENDED_FACT_SQL, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { endedFactSql } from '../src/core/engine-sql/facts-trust.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ENTITY = 'people/alice-example';
const SCOPE: FactPoolScope = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };

for (const kind of testBackends()) {
  describe(`fact pool reads keep the old statements' rows and order (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    async function fact(text: string, set = '', entity = ENTITY): Promise<number> {
      const [r] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('default', $1, $2, 'fact', 'world', 'fixture') RETURNING id`,
        [entity, text]);
      if (set) await engine.executeRaw(`UPDATE facts SET ${set} WHERE id = $1`, [Number(r!.id)]);
      return Number(r!.id);
    }
    const withdraw = (text: string, opts: { visibility?: string; subject?: string; v1?: boolean } = {}) => engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', $1, $2, ${opts.v1 ? 'gbrain_fact_fingerprint_v1' : 'gbrain_fact_fingerprint'}($3))`,
      [opts.visibility ?? 'world', opts.subject ?? '*', text]);

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      for (const slug of [ENTITY, 'notes/kept-page', 'notes/head-page']) {
        await importFromContent(engine, slug, `---\ntitle: ${slug}\n---\n# ${slug}\n\nBody.`, { sourceId: 'default', noEmbed: true });
      }
    }, 180_000);
    afterAll(async () => { await close(); });

    test('the ended-facts clause keeps the same facts, in the same order, as the old clause', async () => {
      const past = "valid_until = now() - interval '1 day'";
      const keeper = await fact('Alice prefers tea');
      await fact('Alice lived in town-a', `superseded_by = ${keeper}`);
      await fact('Alice worked at acme-example', past);
      await fact('Alice owned a red bike', `${past}, expired_at = now()`);
      for (const [text, w] of [
        ['Alice ran the chess club', {}],
        ['Alice taught piano', { v1: true }],
        ['Alice coached a team', { subject: ENTITY }],
        ['Alice wrote a column', { subject: 'people/bob-example' }],
        ['Alice sold widgets', { visibility: 'private' }],
      ] as const) { await fact(text, past); await withdraw(text, w); }
      await fact('Alice moved to town-b', `${past}, source_markdown_slug = 'notes/gone-page'`);
      await fact('Alice joined fund-a', `${past}, source_markdown_slug = 'notes/kept-page'`);
      await fact('Alice led the product team', `${past}, source_markdown_slug = 'notes/gone-page', dimension = 'role'`);
      await fact('Alice met widget-co', `${past}, source = 'mcp:put_page', context = 'notes/gone-page — line'`);
      await fact('Alice visited widget-co', `${past}, source = 'mcp:put_page', context = 'notes/head-page — line'`);
      await fact('Alice still prefers tea');
      const ids = async (clause: { text: string; params: unknown[] }) => (await engine.executeRaw<{ id: number | string }>(
        `SELECT f.id FROM facts f WHERE f.source_id = 'default' AND ${clause.text}
          ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC`,
        clause.params)).map(r => Number(r.id));
      const old = await ids({ text: ENDED_FACT_SQL, params: [] });
      const typed = await ids(renderFragment(endedFactSql()));
      expect(typed).toEqual(old);
      // The facts reach both sides of the clause: some ended facts are kept, some are not.
      expect(old.length).toBeGreaterThanOrEqual(5);
      expect(old.length).toBeLessThan(15);
    });

    test('unbacked keys come back in the database collation, as the old ORDER BY sorted them', async () => {
      const keys = ['ab', 'a-c', 'a-b'];
      for (const key of keys) await fact(`A note about ${key}`, '', key);
      const dbOrder = (await engine.executeRaw<{ entity_slug: string }>(
        `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE f.entity_slug = ANY($1::text[]) ORDER BY f.source_id, f.entity_slug`,
        [keys])).map(r => r.entity_slug);
      // Ask the database how it sorts, not its collation's name: C.UTF-8 sorts by code point, as C does. On a
      // linguistic collation (en_US) the two orders differ, so this case tells the old and byte orders apart there.
      const [{ linguistic }] = await engine.executeRaw<{ linguistic: boolean }>(`SELECT 'ab' < 'a-c' AS linguistic`);
      expect(dbOrder).toEqual(linguistic ? ['a-b', 'ab', 'a-c'] : ['a-b', 'a-c', 'ab']);
      const read = await engine.listPoolUnbackedKeys(SCOPE, keys, 10);
      expect(read.map(r => r.entity_slug)).toEqual(dbOrder);
      const firstTwo = await engine.listPoolUnbackedKeys(SCOPE, keys, 2);
      expect(firstTwo.map(r => r.entity_slug)).toEqual(dbOrder.slice(0, 2));
    });
  });
}
