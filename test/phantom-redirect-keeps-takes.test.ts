/**
 * The phantom redirect (src/core/cycle/phantom-redirect.ts, the managed pass shares its gate) folds an
 * unprefixed stub page (`alice`) into its canonical page and soft-deletes it, moving only the phantom's
 * fact rows; `phantomHasResidue` keeps every page that holds anything else.
 *
 * Protects: a phantom that holds a take is not redirected: unmanaged `consolidate` stores the take it
 * promotes from the phantom's facts in the database only, so the phantom's file and body look like a
 * bare stub; the page, its file and the take stay as they were. A bare stub with no take is still redirected.
 * Fails when: the residue gate counts timeline rows but not takes rows: the redirect soft-deletes the
 * phantom with its take on it, so the take disappears from every read and the facts it was promoted from
 * move to the canonical page still marked consolidated.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const stub = (name: string) => `# ${name}

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Founded a company | fact | 1.0 | world | high | 2017-01-01 |  | notes |  |
<!--- gbrain:facts:end -->
`;

for (const backend of testBackends()) {
  describe(`${backend}: the phantom redirect keeps a phantom that holds a take`, () => {
    let engine: BrainEngine;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-phantom-takes-'));
    const brainDir = path.join(root, 'brain');
    const env = { GBRAIN_AUDIT_DIR: path.join(root, 'audit') };

    const seed = async (phantom: string, canonical: string) => {
      await engine.putPage(canonical, { title: path.basename(canonical), type: 'person' as never, compiled_truth: `# ${path.basename(canonical)}\n`, frontmatter: {}, timeline: '' });
      fs.mkdirSync(path.join(brainDir, path.dirname(canonical)), { recursive: true });
      fs.writeFileSync(path.join(brainDir, `${canonical}.md`), `---\ntype: person\ntitle: ${path.basename(canonical)}\n---\n\n# ${path.basename(canonical)}\n`);
      const page = await engine.putPage(phantom, { title: phantom, type: 'person' as never, compiled_truth: stub(phantom), frontmatter: {}, timeline: '' });
      fs.writeFileSync(path.join(brainDir, `${phantom}.md`), stub(phantom));
      return page.id;
    };
    const redirect = async (phantom: string) =>
      withEnv(env, async () => tryRedirectPhantom(engine, (await engine.getPage(phantom, { sourceId: 'default' }))!, 'default', brainDir, false));

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      fs.mkdirSync(path.join(root, 'audit'), { recursive: true });
      fs.mkdirSync(brainDir, { recursive: true });
    }, 120_000);

    afterAll(async () => {
      for (const slug of ['carolina', 'people/carolina-example', 'dmitri', 'people/dmitri-example']) {
        await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
      }
      await engine.disconnect();
      fs.rmSync(root, { recursive: true, force: true });
    });

    test('a phantom whose take lives only in the database stays, with its take and its file', async () => {
      const phantomId = await seed('carolina', 'people/carolina-example');
      // What unmanaged consolidate writes for the bucket (default, carolina): the take, in the database only.
      await engine.addTakesBatch([{ page_id: phantomId, row_num: 2, claim: 'Carolina prefers async meetings', kind: 'fact', holder: 'self', weight: 0.8, since_date: '2026-02-01', source: 'session-1' }]);
      expect((await redirect('carolina')).outcome).toBe('not_phantom');
      expect(await engine.getPage('carolina', { sourceId: 'default' })).not.toBeNull();
      expect(fs.existsSync(path.join(brainDir, 'carolina.md'))).toBe(true);
      expect((await engine.listTakes({ page_slug: 'carolina', eligibility: {} })).map(t => t.claim)).toEqual(['Carolina prefers async meetings']);
    });

    test('a bare phantom with no take is still redirected', async () => {
      await seed('dmitri', 'people/dmitri-example');
      expect(await redirect('dmitri')).toMatchObject({ outcome: 'redirected', canonical: 'people/dmitri-example' });
      expect(await engine.getPage('dmitri', { sourceId: 'default' })).toBeNull();
    });
  });
}
