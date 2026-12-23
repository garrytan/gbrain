/**
 * A pinned question that names its period (`since`, `until`) reads only pages
 * dated inside it, for a plain question and for one scoped to an entity whose
 * newest pages are read first. A relative bound is worked out at each refresh,
 * and a new period on an answered pin makes the next cycle refresh it. An answer
 * citing something outside the current period is stale, also when only time passed.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { questionSlug } from '../src/core/questions/identity.ts';
import { evaluateAnswer, newEvidenceSinceWatermark } from '../src/core/questions/freshness.ts';
import { runPhaseStandingQuestions } from '../src/core/questions/phase.ts';
import { buildPrompt, retrieveEvidence } from '../src/core/questions/refresh.ts';
import { getPin, insertPin, updatePinState, type PinRow } from '../src/core/questions/store.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

let engine: PGLiteEngine;
let sourceId: string;
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  sourceId = await newSource(engine);
  await putPage(engine, sourceId, 'companies/acme-example', page('company', 'Acme example', 'Acme example builds widgets.', 'date: 2024-01-05\n'));
  for (const [slug, date] of [['february', '2026-02-10'], ['march', '2026-03-10'], ['april', '2026-04-10'], ['recent', day(10)], ['older', day(60)]] as const) {
    await putPage(engine, sourceId, `notes/${slug}`, page('note', `Widget review ${slug}`, `The widget review with acme-example went through the ${slug} numbers.`, `date: ${date}\n`));
  }
}, 120_000);
afterAll(async () => { await engine?.disconnect(); }, 60_000);

async function pin(question: string, over: { entity?: string; slugPrefix?: string; since?: string; until?: string }): Promise<PinRow> {
  const scope = { source: sourceId, ...(over.entity ? { entity: over.entity } : {}), ...(over.slugPrefix ? { slug_prefix: over.slugPrefix } : {}) };
  return (await insertPin(engine, { sourceId, slug: questionSlug(question, scope), question, scope, since: over.since, until: over.until,
    state: 'active', inactiveReason: null, publishMode: 'publish', createdBy: 'cli' })).row;
}
const pages = async (row: PinRow) => [...new Set((await retrieveEvidence(engine, row)).filter(i => i.kind === 'page').map(i => i.page_slug))].sort();

describe('a pinned question with a period', () => {
  test('without one, pages of every date are evidence', async () => {
    expect(await pages(await pin('What came out of the widget review', {}))).toEqual(expect.arrayContaining(['notes/april', 'notes/february', 'notes/march']));
  });

  test('reads only pages dated inside since and until', async () => {
    const row = await pin('What did the widget review say in March?', { since: '2026-03-01', until: '2026-03-31' });
    expect(await pages(row)).toEqual(['notes/march']);
    expect(buildPrompt(row, [], [], null)).toContain('Period: evidence pages dated from 2026-03-01 and before 2026-04-01');
  });

  test('an entity scope reads the entity\'s pages from that period only', async () => {
    expect(await pages(await pin('What happened with acme-example?', { entity: 'companies/acme-example', since: '2026-03-01', until: '2026-03-31' }))).toEqual(['notes/march']);
  });

  test('30d is kept as written and counts back from the refresh', async () => {
    const row = await pin('What is new in the widget review?', { since: '30d' });
    expect(row.since).toBe('30d');
    expect(await pages(row)).toEqual(['notes/recent']);
  });

  test('a new period on an answered pin asks for a refresh; other state changes leave the period alone', async () => {
    const row = await pin('Who attended the widget review?', {});
    const [{ generation }] = await engine.executeRaw<{ generation: string }>('SELECT max(generation) AS generation FROM pages');
    await engine.executeRaw('UPDATE pinned_questions SET answer_revision = 1, watermark_generation = $2 WHERE id = $1', [row.id, generation]);
    const answered = (await getPin(engine, sourceId, row.slug))!;
    expect(await newEvidenceSinceWatermark(engine, answered)).toBe(false);
    const dated = await updatePinState(engine, row.id, { since: '2026-03-01' });
    expect(await newEvidenceSinceWatermark(engine, dated)).toBe(true);
    expect((await updatePinState(engine, row.id, { state: 'archived' })).since).toBe('2026-03-01');
  });

  test('notes from the period are found behind more newer notes than the anchor reads', async () => {
    for (let i = 0; i < 12; i++) {
      await putPage(engine, sourceId, `log/later-${i}`, page('note', `Later ${i}`, 'Another entry about globex-example.', `date: 2026-05-${10 + i}\n`));
    }
    await putPage(engine, sourceId, 'log/early', page('note', 'Early', 'An entry about globex-example.', 'date: 2026-03-12\n'));
    await putPage(engine, sourceId, 'companies/globex-example', page('company', 'Globex example', 'Globex example.', 'date: 2024-01-05\n'));
    const march = { since: '2026-03-01', until: '2026-03-31' };
    expect(await pages(await pin('Zyx qwv?', { entity: 'companies/globex-example', ...march }))).toEqual(['log/early']);
    expect(await pages(await pin('Zyx qwv?', { slugPrefix: 'log/', ...march }))).toEqual(['log/early']);
  });

  test('facts count under the date of the page they came from', async () => {
    const entity = 'companies/acme-example';
    for (const [fact, slug] of [['Signed in March', 'notes/march'], ['Cancelled in April', 'notes/april']] as const) {
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, source_markdown_slug)
        VALUES ($1, $2, $3, 'fact', 'test', 'world', 1, $4)`, [sourceId, entity, fact, slug]);
    }
    const facts = async (over: { since?: string; until?: string }) => (await retrieveEvidence(engine, await pin(`Where does the contract stand ${JSON.stringify(over)}?`, { entity, ...over })))
      .filter(i => i.kind === 'fact').map(i => i.text.replace(/^\[.*?\] /, '')).sort();
    expect(await facts({})).toEqual(['Cancelled in April', 'Signed in March']);
    expect(await facts({ since: '2026-03-01', until: '2026-03-31' })).toEqual(['Signed in March']);
  });

  async function answeredFrom(slug: string, over: { since?: string; until?: string }): Promise<PinRow> {
    const row = await pin(`What does ${slug} say ${JSON.stringify(over)}?`, over);
    const item = (await retrieveEvidence(engine, row)).find(i => i.page_slug === slug)!;
    await engine.executeRaw(`INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, page_id, page_slug, page_generation, page_revision, content_hash)
      VALUES ($1, 1, 's-1', 'page', $2, $3, $4, $5, $6, $7)`, [row.id, sourceId, item.page_id, slug, item.page_generation, item.page_revision, item.content_hash]);
    await engine.executeRaw(`UPDATE pinned_questions SET answer_revision = 1, answer = $2, watermark_generation = (SELECT max(generation) FROM pages), last_attempt_at = now() - interval '3 days' WHERE id = $1`,
      [row.id, JSON.stringify([{ id: 's-1', text: 'The widget review went through the numbers.', origin: 'model' }])]);
    return (await getPin(engine, sourceId, row.slug))!;
  }
  const reasons = async (row: PinRow) => (await evaluateAnswer(engine, row, { readableSources: null, worldFactsOnly: false })).sentences.map(s => s.reasons);

  test('an answer from outside a new period is stale before anything refreshes it', async () => {
    const row = await answeredFrom('notes/april', {});
    expect(await reasons(row)).toEqual([[]]);
    expect(await reasons(await updatePinState(engine, row.id, { until: '2026-03-31' }))).toEqual([['outside_period']]);
    expect(await reasons(await updatePinState(engine, row.id, { until: '2026-04-30' }))).toEqual([[]]);
  });

  test('a rolling period makes its answer stale and due once the note is too old, with no write to the brain', async () => {
    await engine.setConfig('cycle.standing_questions.max_per_cycle', '100');
    const row = await answeredFrom('notes/recent', { since: '30d' });
    const due = async () => JSON.stringify((await runPhaseStandingQuestions(engine, { dryRun: true })).details).includes(row.slug);
    expect(await reasons(row)).toEqual([[]]);
    expect(await due()).toBe(false);
    try {
      setSystemTime(new Date(Date.now() + 25 * 86_400_000));
      expect(await reasons(row)).toEqual([['outside_period']]);
      expect(await due()).toBe(true);
    } finally { setSystemTime(); }
  });
});
