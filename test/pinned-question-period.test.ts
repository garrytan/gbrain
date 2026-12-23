/**
 * A pinned question that names its period (`since`, `until`) reads only pages
 * dated inside it, for a plain question and for one scoped to an entity whose
 * newest pages are read first. A relative bound is worked out at each refresh,
 * and a new period on an answered pin makes the next cycle refresh it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { questionSlug } from '../src/core/questions/identity.ts';
import { newEvidenceSinceWatermark } from '../src/core/questions/freshness.ts';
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

async function pin(question: string, over: { entity?: string; since?: string; until?: string }): Promise<PinRow> {
  const scope = { source: sourceId, ...(over.entity ? { entity: over.entity } : {}) };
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
});
