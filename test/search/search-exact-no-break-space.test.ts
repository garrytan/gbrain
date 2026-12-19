/**
 * search_exact joined the phrase's words with `[[:space:]]+`. That class
 * follows the database's ctype, and on Postgres and PGLite alike it leaves out
 * the no-break spaces U+00A0, U+2007 and U+202F. Text pasted from a web page,
 * or a number written "10 000", separates its words with them, so the scan
 * missed those pages and still answered complete: true. A phrase copied from
 * the page missed it too: the phrase is split on JavaScript whitespace, which
 * includes them. The added spaces are ARE escapes, so the pattern stays ASCII
 * and a LATIN1 database still takes it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { phrasePattern } from '../../src/core/search/exact-scan.ts';
import { encodedPostgres, isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const PAGES: Record<string, string> = {
  'notes/plain': 'We meet in New York on Friday.',
  'notes/nbsp': 'We meet in New\u00A0York on Friday.',
  'notes/narrow': 'The fee is 10\u202F000 euro, paid in New\u202FYork.',
  'notes/figure': 'Room 12\u2007345 is in New\u2007York.',
  'notes/joined': 'NewYork is one word here.',
};

interface Out { matches: Array<{ slug: string; snippets: Array<{ text: string }> }>; complete: boolean }

for (const kind of testBackends()) {
  describe(`search_exact across no-break spaces (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      __resetPrivateVisibilityCacheForTests();
      for (const [slug, body] of Object.entries(PAGES)) {
        await importFromContent(engine, slug, `---\ntitle: ${slug.split('/')[1]}\ntype: note\n---\n${body}\n`, { noEmbed: true });
      }
    }, 180_000);

    afterAll(async () => {
      await close?.();
    }, 180_000);

    const ctx = (remote: boolean) => ({
      engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'default',
      ...(remote ? { transport: 'stdio', auth: { allowedSources: ['default'] } } : {}),
    }) as unknown as OperationContext;
    const exact = async (phrase: string, remote = false) => await operationsByName.search_exact!.handler(ctx(remote), { phrase }) as Out;
    const slugs = (o: Out) => o.matches.map(m => m.slug).sort();

    test('a phrase typed with plain spaces finds the pages whose words a no-break space separates', async () => {
      for (const remote of [false, true]) {
        const out = await exact('New York', remote);
        expect(slugs(out)).toEqual(['notes/figure', 'notes/narrow', 'notes/nbsp', 'notes/plain']);
        expect(out.complete).toBe(true);
      }
    });

    test('a phrase copied from a page finds that page', async () => {
      expect(slugs(await exact('New\u00A0York'))).toContain('notes/nbsp');
      expect(slugs(await exact('10\u202F000'))).toEqual(['notes/narrow']);
      expect(slugs(await exact('12\u2007345'))).toEqual(['notes/figure']);
    });

    test('a number written with a thin no-break space matches the same number typed with a space', async () => {
      const out = await exact('10 000');
      expect(slugs(out)).toEqual(['notes/narrow']);
      expect(out.matches[0]!.snippets[0]!.text).toContain('10\u202F000');
    });

    test('the words still need a gap between them', async () => {
      expect(slugs(await exact('New York'))).not.toContain('notes/joined');
      expect(slugs(await exact('NewYork'))).toEqual(['notes/joined']);
    });

    if (kind === 'postgres') {
      test('a LATIN1 database takes the pattern, and its no-break space separates words', async () => {
        const regex = phrasePattern('New York')!.regex;
        expect(regex).toMatch(/^[\x20-\x7e]+$/);
        const latin1 = await encodedPostgres(process.env.DATABASE_URL!, 'LATIN1');
        try {
          const [row] = await latin1.engine.executeRaw<{ plain: boolean; nbsp: boolean; joined: boolean }>(
            "SELECT 'New York' ~* $1 AS plain, ('New' || chr(160) || 'York') ~* $1 AS nbsp, 'NewYork' ~* $1 AS joined", [regex]);
          expect(row).toEqual({ plain: true, nbsp: true, joined: false });
        } finally {
          await latin1.close();
        }
      }, 180_000);
    }
  });
}
