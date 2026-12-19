/**
 * search_exact re-reads a page for a remote caller when the page has more
 * matching chunks than the snippets it returns, and locates the phrase with a
 * JavaScript fold of each chunk: one UTF-16 unit at a time, `toLowerCase()`.
 * The phrase went through `toLowerCase()` as a whole string instead, which
 * turns a final capital sigma into ς while the per-unit fold of the same text
 * gives σ. A remote caller searching ΟΔΥΣΣΕΥΣ lost the page that the database
 * matched and a local caller saw, and the answer still said complete: true.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const PARAGRAPH = (i: number) => `Paragraph ${i}. ` + Array.from({ length: 260 }, (_, k) => `word${k}`).join(' ') + ' The ship of ΟΔΥΣΣΕΥΣ sails at dawn.';
const LONG = Array.from({ length: 16 }, (_, i) => PARAGRAPH(i)).join('\n\n');

interface Out { matches: Array<{ slug: string; matching_chunks: number }>; complete: boolean }

for (const kind of testBackends()) {
  describe(`search_exact with a final capital sigma (${kind})`, () => {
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
      await importFromContent(engine, 'notes/voyage', `---\ntitle: voyage\ntype: note\n---\n${LONG}\n`, { noEmbed: true });
      await importFromContent(engine, 'notes/short', '---\ntitle: short\ntype: note\n---\nThe ship of ΟΔΥΣΣΕΥΣ sails at dawn.\n', { noEmbed: true });
    }, 180_000);

    afterAll(async () => {
      await close?.();
    }, 180_000);

    const ctx = (remote: boolean) => ({
      engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'default',
      ...(remote ? { transport: 'stdio', auth: { allowedSources: ['default'] } } : {}),
    }) as unknown as OperationContext;
    const exact = async (phrase: string, remote: boolean) => await operationsByName.search_exact!.handler(ctx(remote), { phrase }) as Out;
    const pages = (o: Out) => o.matches.map(m => `${m.slug}:${m.matching_chunks}`).sort();

    test('the long page has more matching chunks than snippets, so a remote call re-reads it', async () => {
      const local = await exact('ΟΔΥΣΣΕΥΣ', false);
      expect(pages(local)).toEqual(['notes/short:1', 'notes/voyage:16']);
    });

    test('a remote caller finds what a local caller finds for a phrase ending in a capital sigma', async () => {
      const local = await exact('ΟΔΥΣΣΕΥΣ', false);
      const remote = await exact('ΟΔΥΣΣΕΥΣ', true);
      expect(pages(remote)).toEqual(pages(local));
      expect(remote.complete).toBe(true);
    });

    test('a remote caller also matches a lowercase sigma, and a capital sigma ending a word inside the phrase', async () => {
      expect(pages(await exact('οδυσσευσ', true))).toEqual(['notes/short:1', 'notes/voyage:16']);
      expect(pages(await exact('ΟΔΥΣΣΕΥΣ sails', true))).toEqual(['notes/short:1', 'notes/voyage:16']);
    });
  });
}
