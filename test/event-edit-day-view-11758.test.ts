/**
 * #11758: a Life Chronicle event page has one row in the day view (`timeline_entries.event_page_id`). Correcting the
 * page must correct that row: its text from `event.what`, its day from `event.when` in chronicle.tz.
 *
 * Protects: getTimelineForDate shows a corrected event once, on its new day, with its new text and the same event page;
 * its siblings stay; saving a page that was corrected on an earlier release again refreshes its row.
 * Fails when: a write of an event page leaves its row behind, adds a second one, or takes a date it can't read.
 * Seams: the phase's `judge` stands in for the chat model.
 */
import { describe, expect, test } from 'bun:test';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';
import type { BrainEngine } from '../src/core/engine.ts';

/** PGLite in the unit lane; the Postgres arm reruns every case on an isolated database. */
const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
const [MONDAY, TUESDAY] = [day(3), day(2)];
const events = [{ when: MONDAY, what: 'Approved release', who: ['Alice Example'], kind: 'decision' }, { when: MONDAY, what: 'Budget review started', who: [], kind: 'event' }];
const BODY = 'Alice and Bob went through the release and the budget and wrote down what was settled on that day. '.repeat(3);

async function extract(engine: BrainEngine) {
  await engine.executeRaw(`UPDATE chronicle_page_state SET decided_at=now()-interval '1 hour', next_attempt_at=now()-interval '1 second' WHERE state='pending'`);
  await engine.setConfig('chronicle.auto_settle_seconds', '0');
  await runPhaseChronicle(engine, { judge: async () => ({ events }) });
}
type Row = [summary: string, eventSlug: string | null];
const shown = async (engine: BrainEngine, date: string) => (await engine.getTimelineForDate(date)).map((r): Row => [r.summary, r.event_slug]).sort();
async function extracted(engine: BrainEngine) {
  const rows = await engine.getTimelineForDate(MONDAY);
  expect(rows.map(r => r.summary).sort()).toEqual(['Approved release', 'Budget review started']);
  const slug = (what: string) => rows.find(r => r.summary === what)!.event_slug!;
  return { slug: slug('Approved release'), sibling: ['Budget review started', slug('Budget review started')] as Row };
}
/** The event page as an agent would save it back, with `event` changed. */
async function corrected(engine: BrainEngine, slug: string, change: Record<string, unknown>) {
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const event = { ...page.frontmatter!.event as Record<string, unknown>, ...change };
  return { page, frontmatter: { ...page.frontmatter, event, event_date: event.when }, what: String(event.what) };
}

const managed = (run: (b: ManagedBrain & { slug: string; sibling: Row }) => Promise<void>) => managedBrain(async b => {
  await operationsByName.put_page.handler(b.ctx, { slug: 'meetings/release', content: `---\ntype: meeting\ntitle: Release\ndate: ${TUESDAY}\n---\n\n${BODY}\n` });
  await extract(b.engine);
  await run({ ...b, ...await extracted(b.engine) });
}, { databaseUrl });
async function content(engine: BrainEngine, slug: string, change: Record<string, unknown>) {
  const { frontmatter, what } = await corrected(engine, slug, change);
  return `---\n${JSON.stringify({ type: 'event', title: what, ...frontmatter })}\n---\n\n${what} — see [[meetings/release]].\n`;
}
const put = async ({ engine, ctx }: ManagedBrain, slug: string, text: string) => operationsByName.put_page.handler(ctx, { slug, content: text,
  expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision }) as Promise<Record<string, unknown>>;

describe('correcting an event page corrects the day view (#11758)', () => {
  test('through the engine, on a brain without a managed checkout', async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 86_400_000).toISOString());
      await engine.putPage('meetings/release', { type: 'meeting', title: 'Release', compiled_truth: BODY, frontmatter: { date: TUESDAY }, effective_date: new Date(TUESDAY), effective_date_source: 'date' });
      await extract(engine);
      await extract(engine);
      const { slug, sibling } = await extracted(engine);
      const save = async (change: Record<string, unknown>) => {
        const { page, frontmatter, what } = await corrected(engine, slug, change);
        await engine.putPage(slug, { type: 'event', title: what, compiled_truth: page.compiled_truth, frontmatter });
      };
      await save({ what: 'Proposed release' });
      expect(await shown(engine, MONDAY)).toEqual([sibling, ['Proposed release', slug]]);
      for (let i = 0; i < 2; i++) {
        await save({ when: TUESDAY });
        expect(await shown(engine, MONDAY)).toEqual([sibling]);
        expect(await shown(engine, TUESDAY)).toEqual([['Proposed release', slug]]);
      }
    } finally { await close(); }
  }, 120_000);

  test('through put_page on a managed brain: text, day and siblings, and the next night leaves it alone', () => managed(async b => {
    await put(b, b.slug, await content(b.engine, b.slug, { what: 'Proposed release', when: TUESDAY }));
    expect(await shown(b.engine, MONDAY)).toEqual([b.sibling]);
    expect(await shown(b.engine, TUESDAY)).toEqual([['Proposed release', b.slug]]);
    await extract(b.engine);
    expect(await shown(b.engine, TUESDAY)).toEqual([['Proposed release', b.slug]]);
  }), 120_000);

  test('through put_page by a remote agent', () => managed(async b => {
    const writer = await registerLocalWriter(b.engine, 'stdio', { sourceIds: ['default'], operations: null, scopes: ['read', 'write'], slugPrefixes: null });
    const text = await content(b.engine, b.slug, { what: 'Proposed release' });
    const { revision } = (await b.engine.readPageSnapshot(b.slug, { sourceId: 'default' }))!;
    const answer = await withVerifiedLocalRegistration(b.engine, writer, () => dispatchToolCall(b.engine, 'put_page', { slug: b.slug, content: text, expected_revision: revision, wait_ms: 30_000 },
      { remote: true, config: b.ctx.config, sourceId: 'default', logger: b.ctx.logger, auth: { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default' } }));
    if (answer.isError) throw new Error(JSON.stringify(answer.content));
    expect(await shown(b.engine, MONDAY)).toEqual([b.sibling, ['Proposed release', b.slug]]);
  }), 120_000);

  test('saving a page an earlier release left behind once more refreshes it', () => managed(async b => {
    const text = await content(b.engine, b.slug, { what: 'Proposed release', when: TUESDAY });
    await put(b, b.slug, text);
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE timeline_entries SET date=$1::date, summary='Approved release'
      WHERE event_page_id=(SELECT id FROM pages WHERE slug=$2)`, [MONDAY, b.slug]), { requestId: null, principal: { kind: 'local_cli', id: 'fixture' } }));
    expect((await shown(b.engine, MONDAY)).length).toBe(2);
    expect(await put(b, b.slug, text)).toMatchObject({ status: 'skipped' });
    expect(await shown(b.engine, MONDAY)).toEqual([b.sibling]);
    expect(await shown(b.engine, TUESDAY)).toEqual([['Proposed release', b.slug]]);
  }), 120_000);

  test('a time counts on its day in chronicle.tz; a plain date is that day everywhere', () => managed(async b => {
    await b.engine.setConfig('chronicle.tz', 'America/Los_Angeles');
    await put(b, b.slug, await content(b.engine, b.slug, { when: `${TUESDAY}T03:00:00Z` }));
    expect(await shown(b.engine, MONDAY)).toEqual([['Approved release', b.slug], b.sibling]);
    const plain = (await content(b.engine, b.slug, { when: 'PLAIN' })).replaceAll('"PLAIN"', TUESDAY);
    expect(plain).toContain(`:${TUESDAY},`);
    await put(b, b.slug, plain);
    expect(await shown(b.engine, TUESDAY)).toEqual([['Approved release', b.slug]]);
  }), 120_000);

  test('a date nobody can read, or an empty text, keeps what the row has', () => managed(async b => {
    for (const change of [{ when: 'next week' }, { when: '2026-02-30' }, { when: '0000-01-01' }, { when: MONDAY, what: ' ' }]) {
      await put(b, b.slug, await content(b.engine, b.slug, change));
      expect(await shown(b.engine, MONDAY)).toEqual([['Approved release', b.slug], b.sibling]);
    }
  }), 120_000);
});
