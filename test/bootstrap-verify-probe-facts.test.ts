/**
 * Astra 6.3 P8-G1-5: verify's probe-fact cleanup (removeProbeFacts), in process on a repo-less brain
 * (in-memory PGLite; Postgres too when DATABASE_URL is set).
 *
 * 1. Protects: the cleanup deletes exactly the facts that sit on the probe page at DELETE time. Master ran one
 *    `DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug IN (...)`, so every row on the probe page went
 *    (a `cli:` conversation fact and a soft-expired legacy row included) and a row another session had already moved to
 *    a user page stayed.
 * 2. Fails when: the cleanup lists the probe page's fact ids first and deletes them by id, so a fact moved to a user
 *    page between the list and the delete (Postgres READ COMMITTED) is still deleted, and the rows the list leaves out
 *    (`cli:` source, soft-expired without a row number) are left behind.
 * 3. Existing coverage: test/bootstrap-verify.serial.test.ts (the probe pages, not their facts under a race).
 * 4. Real seam: removeProbeFacts, with a transaction wrapper that stands in for a second pool connection.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { removeProbeFacts } from '../src/core/bootstrap/verify.ts';
import { VERIFY_PROBE_SLUG } from '../src/core/bootstrap/verify-probe.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const USER_PAGE = 'notes/user-page';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });

for (const kind of testBackends()) {
  describe(`removeProbeFacts (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.putPage(VERIFY_PROBE_SLUG, note('Probe'));
      await engine.putPage(USER_PAGE, note('User page'));
    }, 120_000);

    afterAll(async () => { await close?.(); }, 60_000);

    const seed = async (slug: string, fact: string, extra: { rowNum: number | null; source: string; expired?: boolean }): Promise<string> => {
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO facts (source_id, fact, visibility, source, row_num, source_markdown_slug, expired_at)
         VALUES ('default', $1, 'world', $2, $3, $4, ${extra.expired ? 'now()' : 'NULL'}) RETURNING id::text AS id`,
        [fact, extra.source, extra.rowNum, slug]);
      return row!.id;
    };
    const slugOf = async (id: string): Promise<string | null | undefined> =>
      (await engine.executeRaw<{ slug: string | null }>(`SELECT source_markdown_slug AS slug FROM facts WHERE id = $1::bigint`, [id]))[0]?.slug;

    test('removes every fact row on the probe page, including a cli: fact and a soft-expired row without a row number, and keeps the user page', async () => {
      const fence = await seed(VERIFY_PROBE_SLUG, 'probe fence fact', { rowNum: 1, source: 'test' });
      const cli = await seed(VERIFY_PROBE_SLUG, 'probe cli fact', { rowNum: 2, source: 'cli:probe' });
      const expiredLegacy = await seed(VERIFY_PROBE_SLUG, 'probe expired legacy fact', { rowNum: null, source: 'test', expired: true });
      const user = await seed(USER_PAGE, 'user page fact', { rowNum: 1, source: 'test' });
      expect(await removeProbeFacts(engine, 'default', false, [VERIFY_PROBE_SLUG])).toEqual([]);
      expect([await slugOf(fence), await slugOf(cli), await slugOf(expiredLegacy)]).toEqual([undefined, undefined, undefined]);
      expect(await slugOf(user)).toBe(USER_PAGE);
    });

    // A second pool connection exists on Postgres only (PGLite has one connection).
    test.skipIf(kind !== 'postgres')('keeps a fact another session moved to a user page between the list and the delete', async () => {
      const moved = await seed(VERIFY_PROBE_SLUG, 'probe fence fact moved by another session', { rowNum: 3, source: 'test' });
      const moveFact = () => engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2 WHERE id = $1::bigint AND source_markdown_slug = $3`, [moved, USER_PAGE, VERIFY_PROBE_SLUG]);
      const wrapped = new Proxy(engine, { get(target, prop, recv) {
        if (prop !== 'transaction') return Reflect.get(target, prop, recv);
        return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(new Proxy(tx, { get(t, p, r) {
          const member = Reflect.get(t, p, r);
          // The other session commits its move after the cleanup has listed the probe page's facts, or just before the
          // cleanup's DELETE statement when it lists nothing first.
          if (p !== 'listFactsForPage' && p !== 'deleteProbePageFacts') return member;
          return async (...args: unknown[]) => {
            if (p === 'deleteProbePageFacts') await moveFact();
            const out = await (member as (...a: unknown[]) => Promise<unknown>).apply(t, args);
            if (p === 'listFactsForPage') await moveFact();
            return out;
          };
        } })));
      } });
      await removeProbeFacts(wrapped, 'default', false, [VERIFY_PROBE_SLUG]);
      expect(await slugOf(moved)).toBe(USER_PAGE);
    });
  });
}
