/**
 * `think --save` binds each take citation (`[slug#row]`) to a page in the think's sources and writes it to
 * synthesis_evidence, whose (take_page_id, take_row_num) references takes(page_id, row_num).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: `persistSynthesis` saves the synthesis page and one evidence row per take citation whose row a page
 *     in scope holds; a citation of a row its page does not have is skipped with CITATION_TAKE_NOT_IN_BRAIN and never
 *     fails the save. In a federated think the page that holds the row wins over a same-slug page of the think's own
 *     source that does not; with the row in both, the own source still wins (#5426).
 *  2. Regression: the citation was bound to a page by slug alone. A row the page does not have (the model's
 *     `[people/alice-example#7]` for a page with two takes, or the own source's same-slug page while another source
 *     holds the take) failed the evidence INSERT with a foreign-key violation after the synthesis page was published:
 *     `gbrain think --save` printed the raw error and exited 1, the page saved and none of its evidence. Fails on master.
 *  3. Existing coverage: think-save-source (#5426) binds by source with a take at row 1 on every page; think-pipeline
 *     persists citations of rows that exist. None cites a row its page lacks.
 *  4. Seam: `persistSynthesis` with a ThinkResult literal (no model), on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { persistSynthesis, type ThinkResult } from '../src/core/think/index.ts';
import { testBackends } from './helpers/test-backends.ts';

function synthesis(question: string, cited: Array<[string, number]>): ThinkResult {
  return {
    question, answer: `Answer ${cited.map(([slug, row]) => `[${slug}#${row}]`).join(' ')}.`, gaps: [], modelUsed: 'stub',
    pagesGathered: 1, takesGathered: cited.length, warnings: [], synthesisOk: true,
    citations: cited.map(([page_slug, row_num], i) => ({ page_slug, row_num, citation_index: i + 1 })),
  } as unknown as ThinkResult;
}

for (const backend of testBackends()) describe(`think --save take citations (${backend})`, () => {
  let engine: BrainEngine;
  const ids: Record<string, number> = {};

  async function evidence(slug: string, sourceId = 'default'): Promise<Array<[number, number]>> {
    const rows = await engine.executeRaw<{ take_page_id: number; take_row_num: number }>(
      `SELECT e.take_page_id, e.take_row_num FROM synthesis_evidence e JOIN pages p ON p.id = e.synthesis_page_id
        WHERE p.slug = $1 AND p.source_id = $2 ORDER BY e.citation_index`, [slug, sourceId]);
    return rows.map((r) => [Number(r.take_page_id), Number(r.take_row_num)]);
  }

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('cite-alpha', 'Alpha'), ('cite-beta', 'Beta') ON CONFLICT (id) DO NOTHING`);
    const page = async (key: string, slug: string, sourceId: string, takes: number[]) => {
      ids[key] = (await engine.putPage(slug, { title: slug, type: 'person', compiled_truth: `${key}.` }, { sourceId })).id;
      if (takes.length) await engine.addTakesBatch(takes.map((row_num) => ({ page_id: ids[key]!, row_num, claim: `${key} claim ${row_num}`, kind: 'fact', holder: 'world', weight: 1 })));
    };
    await page('alice', 'people/alice-cite-example', 'default', [1, 2]);
    await page('bobAlpha', 'people/bob-cite-example', 'cite-alpha', [1]);
    await page('bobBeta', 'people/bob-cite-example', 'cite-beta', []);
    await page('carolAlpha', 'people/carol-cite-example', 'cite-alpha', [1]);
    await page('carolBeta', 'people/carol-cite-example', 'cite-beta', [1]);
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('a cited row the page does not have is skipped and the rest of the evidence is saved', async () => {
    const saved = await persistSynthesis(engine, synthesis('who leads the cite example account',
      [['people/alice-cite-example', 1], ['people/alice-cite-example', 7], ['people/alice-cite-example', 2]]));
    expect(saved.slug).toStartWith('synthesis/who-leads-the-cite-example-account-');
    expect(saved.warnings).toEqual(['CITATION_TAKE_NOT_IN_BRAIN: people/alice-cite-example#7']);
    expect(saved.evidenceInserted).toBe(2);
    expect(await evidence(saved.slug)).toEqual([[ids.alice!, 1], [ids.alice!, 2]]);
  });

  test('a federated think binds the citation to the source that holds the take', async () => {
    const saved = await persistSynthesis(engine, synthesis('what does bob cite example own', [['people/bob-cite-example', 1]]),
      { sourceId: 'cite-beta', allowedSources: ['cite-beta', 'cite-alpha'] });
    expect(saved.warnings).toEqual([]);
    expect(await evidence(saved.slug, 'cite-beta')).toEqual([[ids.bobAlpha!, 1]]);
  });

  test('with the row in both sources the think\'s own source still wins', async () => {
    const saved = await persistSynthesis(engine, synthesis('what does carol cite example own', [['people/carol-cite-example', 1]]),
      { sourceId: 'cite-beta', allowedSources: ['cite-beta', 'cite-alpha'] });
    expect(await evidence(saved.slug, 'cite-beta')).toEqual([[ids.carolBeta!, 1]]);
  });

  test('a row only another source holds, outside the think\'s sources, is not bound', async () => {
    const saved = await persistSynthesis(engine, synthesis('what does bob cite example own in beta', [['people/bob-cite-example', 1]]),
      { sourceId: 'cite-beta' });
    expect(saved.warnings).toEqual(['CITATION_TAKE_NOT_IN_BRAIN: people/bob-cite-example#1']);
    expect(await evidence(saved.slug, 'cite-beta')).toEqual([]);
  });

  test('a row number no take can have is skipped, not sent to the integer column', async () => {
    const saved = await persistSynthesis(engine, synthesis('how many takes does alice cite example have',
      [['people/alice-cite-example', 2.5], ['people/alice-cite-example', 1e12], ['people/alice-cite-example', 1]]));
    expect(saved.warnings).toEqual([
      'CITATION_TAKE_NOT_IN_BRAIN: people/alice-cite-example#2.5', 'CITATION_TAKE_NOT_IN_BRAIN: people/alice-cite-example#1000000000000']);
    expect(await evidence(saved.slug)).toEqual([[ids.alice!, 1]]);
  });
});
