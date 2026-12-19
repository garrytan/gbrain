/**
 * `think --save` writes `synthesis/<slugified-question>-<date>`. The slug kept only ASCII letters, digits and spaces
 * and its first 60 characters, so two different questions saved the same day could get the same slug: every Japanese,
 * Chinese, Russian or Greek question is `synthesis/untitled-<date>`, and two English questions that share their first
 * 60 slug characters collide too. The second save replaced the first synthesis page, and the first answer's
 * synthesis_evidence rows stayed on the page that now holds the second answer.
 *
 * Protects: a slug that dropped letters or was cut carries a short hash of the question's words, so distinct
 * questions get distinct pages; the same question saved again still lands on its own page; a short ASCII question
 * keeps the slug it always had. Seam: `persistSynthesis` on a PGLite brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { persistSynthesis, type ThinkResult } from '../src/core/think/index.ts';

let engine: PGLiteEngine;
let aliceId: number;

function synthesis(question: string, answer: string, rows: number[] = []): ThinkResult {
  return {
    question, answer, gaps: [], modelUsed: 'stub', pagesGathered: 1, takesGathered: rows.length, warnings: [], synthesisOk: true,
    citations: rows.map((row_num, i) => ({ page_slug: 'people/alice-example', row_num, citation_index: i + 1 })),
  } as unknown as ThinkResult;
}

async function page(slug: string): Promise<{ question: string | null; body: string; evidence: number[] }> {
  const rows = await engine.executeRaw<{ id: number; question: string | null; compiled_truth: string }>(
    `SELECT id, frontmatter->>'question' AS question, compiled_truth FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug]);
  expect(rows.length).toBe(1);
  const evidence = await engine.executeRaw<{ take_row_num: number }>(
    'SELECT take_row_num FROM synthesis_evidence WHERE synthesis_page_id = $1 ORDER BY take_row_num', [rows[0]!.id]);
  return { question: rows[0]!.question, body: rows[0]!.compiled_truth, evidence: evidence.map((e) => Number(e.take_row_num)) };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  aliceId = (await engine.putPage('people/alice-example', { title: 'Alice Example', type: 'person', compiled_truth: 'Alice.' })).id;
  await engine.addTakesBatch([
    { page_id: aliceId, row_num: 1, claim: 'Alice leads the Acme Example account', kind: 'fact', holder: 'world', weight: 1 },
    { page_id: aliceId, row_num: 2, claim: 'Alice owns the Q3 budget', kind: 'fact', holder: 'world', weight: 1 },
  ]);
}, 60_000);

afterAll(async () => { await engine.disconnect(); }, 60_000);

describe('think --save gives each question its own synthesis page', () => {
  test('two Japanese questions saved the same day keep both answers', async () => {
    const first = await persistSynthesis(engine, synthesis('アリスの担当は何ですか', 'アリスはAcmeの担当です [people/alice-example#1]。', [1]));
    const second = await persistSynthesis(engine, synthesis('ボブの予算はいくらですか', 'データがありません。'));
    expect(second.slug).not.toBe(first.slug);
    expect(await page(first.slug)).toMatchObject({ question: 'アリスの担当は何ですか', evidence: [1] });
    expect(await page(second.slug)).toMatchObject({ question: 'ボブの予算はいくらですか', evidence: [] });
  });

  test('two English questions that share their first 60 slug characters keep both answers', async () => {
    const stem = 'what did we decide about the acme example renewal pricing during the';
    const q3 = await persistSynthesis(engine, synthesis(`${stem} Q3 review?`, 'They kept the price [people/alice-example#1].', [1]));
    const q4 = await persistSynthesis(engine, synthesis(`${stem} Q4 review?`, 'They raised it [people/alice-example#2].', [2]));
    expect(q4.slug).not.toBe(q3.slug);
    expect(await page(q3.slug)).toMatchObject({ question: `${stem} Q3 review?`, evidence: [1] });
    expect(await page(q4.slug)).toMatchObject({ question: `${stem} Q4 review?`, evidence: [2] });
  });

  test('two questions whose only difference is a word in another script keep both answers', async () => {
    const tokyo = await persistSynthesis(engine, synthesis('Status of the 東京 office?', 'Open [people/alice-example#1].', [1]));
    const osaka = await persistSynthesis(engine, synthesis('Status of the 大阪 office?', 'No data.'));
    expect(osaka.slug).not.toBe(tokyo.slug);
    expect(await page(tokyo.slug)).toMatchObject({ question: 'Status of the 東京 office?', evidence: [1] });
  });

  test('the same question saved again still replaces its own page', async () => {
    const a = await persistSynthesis(engine, synthesis('Квартальный бюджет Алисы?', 'Первый ответ.'));
    const b = await persistSynthesis(engine, synthesis('Квартальный бюджет Алисы?', 'Второй ответ.'));
    expect(b.slug).toBe(a.slug);
    expect((await page(b.slug)).body).toContain('Второй ответ.');
  });

  test('a short ASCII question keeps the slug it always had', async () => {
    const saved = await persistSynthesis(engine, synthesis('Who leads the Acme Example account?', 'Alice [people/alice-example#1].', [1]));
    expect(saved.slug).toMatch(/^synthesis\/who-leads-the-acme-example-account-\d{4}-\d{2}-\d{2}$/);
  });
});
