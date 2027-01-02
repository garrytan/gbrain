/**
 * What a drift report quoted from an event leaves with that event.
 *
 * 1. Protects: somebody who purges an event page: a report that was written from the event's entry on another page's
 *    timeline goes out of sight with it, like every other page made from the purged one.
 * 2. Fails when: the report stays readable. The entry belongs to the other page, so the purge missed it as an input.
 * 3. Real seams: delete_page with purge, the drift phase; managed writing on and off, PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { keptBrain, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const DATE = '2031-04-14', REPORT = `reports/drift-${DATE}`, PERSON = 'people/alice-example', EVENT = 'life/events/2031-04-10-example';

async function report(at: KeptBrain, visibility: string): Promise<{ hidden: boolean; visibility?: string }> {
  const [row] = await at.engine.executeRaw<{ hidden: boolean; visibility?: string }>("SELECT deleted_at IS NOT NULL AS hidden, frontmatter->>'visibility' AS visibility FROM pages WHERE slug = $1", [REPORT]);
  expect(row, visibility).toBeDefined();
  return row!;
}

for (const backend of testBackends()) for (const managed of [true, false]) for (const visibility of ['world', 'private']) {
  test(`${backend}, managed writing ${managed ? 'on' : 'off'}: a report from a ${visibility} event goes with the event`, () => keptBrain(backend, managed, async at => {
    await at.put(PERSON, '---\ntitle: Alice Example\ntype: person\nvisibility: world\n---\nA person at Acme.\n');
    await at.put(EVENT, `---\ntitle: Launch slipped\ntype: event\nvisibility: ${visibility}\n---\nThe widget launch slipped.\n`);
    await at.raw(async () => {
      await at.engine.addTakesBatch([{ page_id: await at.id(PERSON), row_num: 1, claim: 'Acme will ship the widget this year', kind: 'take', holder: 'world', weight: 0.6 }]);
      await at.engine.upsertEventProjection({ depthSlug: PERSON, eventSlug: EVENT, date: '2031-04-10', summary: 'The widget launch slipped' });
    });
    await at.engine.setConfig('dream.drift.enabled', 'true');
    await at.engine.setConfig('dream.drift.budget', '1.0');
    await at.engine.setConfig('models.drift', 'anthropic:claude-opus-5-6');
    const dir = mkdtempSync(join(tmpdir(), 'event-report-'));
    try {
      const result = await runPhaseDrift(at.engine, { dryRun: false, forceEnabled: true, cycleDate: DATE, auditPath: join(dir, 'audit.jsonl'),
        judge: async ({ evidence }) => ({ drifted: true, confidence: 0.9, reasoning: evidence }) });
      expect(result.status, result.detail).toBe('complete');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const before = await report(at, visibility);
    expect(before.hidden).toBe(false);
    if (visibility === 'private') expect(before.visibility).toBe('private');

    const { revision } = (await at.engine.readPageSnapshot(EVENT, { sourceId: 'default' }))!;
    await at.call('delete_page', { slug: EVENT, purge: true, expected_revision: revision, request_id: randomUUID() });
    expect((await report(at, visibility)).hidden).toBe(true);
    expect((await at.engine.getPage(PERSON))?.slug).toBe(PERSON);
  }), 240_000);
}
