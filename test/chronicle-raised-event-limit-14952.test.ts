/**
 * Protects: after `chronicle.max_events_per_page` is raised, a backfill asks again about a page whose extraction reached the
 * old limit, once, and about no other page; its events stay until an answer replaces them, and they still go when the page is
 * retired, whatever came of the second question.
 * Fails when: the backfill calls such a page done, pays for a page that dropped nothing, or leaves events of a retired page.
 * Existing coverage: chronicle-max-events-5329 pins the limit itself.
 * Seams: the phase's `judge` stands in for the chat model.
 */
import { expect, test } from 'bun:test';
import type { ChronicleEventProposal, ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DAY = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const meeting = (type = 'meeting') => `---\ntype: ${type}\ntitle: Quarter review\ndate: ${DAY}\n---\n\n${'Alice and Bob walked the whole quarter, one launch after another. '.repeat(3)}`;
const proposals: ChronicleEventProposal[] = Array.from({ length: 5 }, (_, i) => ({ when: DAY, who: ['people/alice-example'], what: `Decision ${i + 1}`, kind: 'decision' }));

const tools = (b: ManagedBrain) => {
  let calls = 0;
  return {
    engine: b.engine,
    limit: (n: number) => b.engine.setConfig('chronicle.max_events_per_page', String(n)),
    put: async (content: string, slug = 'meetings/quarter') => {
      const current = await b.engine.readPageSnapshot(slug, { sourceId: 'default' });
      await operationsByName.put_page.handler(b.ctx, { slug, content, ...(current ? { expected_revision: current.revision } : {}) });
    },
    /** One phase run; answers how often the model was asked. */
    extract: async (found: ChronicleJudgeResult = { events: proposals }) => {
      calls = 0;
      await b.engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'");
      await runPhaseChronicle(b.engine, { judge: async () => { calls++; return found; } });
      return calls;
    },
    backfill: async (opts: { dryRun?: boolean; yes?: boolean; maxUsd?: number; model?: string }) => {
      const { queued, already_done } = await runChronicleBackfill(b.engine, { sourceId: 'default', ...opts });
      return { queued, already_done };
    },
    live: async () => (await b.engine.executeRaw<{ what: string }>("SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY 1")).map(r => r.what),
  };
};
const ALL = proposals.map(p => p.what);

for (const backend of testBackends()) {
  const brain = (name: string, run: (b: ReturnType<typeof tools>) => Promise<void>) =>
    test(`${name} (${backend})`, () => managedBrain(b => run(tools(b)), backend === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {}), 120_000);

  brain('a raised limit brings in the events the old one dropped, once', async b => {
    await b.limit(2);
    await b.put(meeting());
    await b.extract();
    expect(await b.live()).toEqual(ALL.slice(0, 2));
    expect(await b.backfill({ dryRun: true })).toEqual({ queued: 0, already_done: 1 });
    await b.limit(10);
    expect(await b.backfill({ dryRun: true })).toEqual({ queued: 1, already_done: 0 });
    expect(await b.backfill({ yes: true })).toEqual({ queued: 1, already_done: 0 });
    expect(await b.live()).toEqual(ALL.slice(0, 2));
    expect(await b.extract()).toBe(1);
    expect(await b.live()).toEqual(ALL);
    expect(await b.backfill({ yes: true })).toEqual({ queued: 0, already_done: 1 });
  });

  brain('a backfill with a spending cap asks again too', async b => {
    await b.limit(2);
    await b.put(meeting());
    await b.extract();
    await b.limit(10);
    expect(await b.backfill({ yes: true, maxUsd: 20, model: 'anthropic:claude-opus-4-8' })).toEqual({ queued: 1, already_done: 0 });
  });

  brain('a page that dropped nothing is not paid for again', async b => {
    await b.limit(6);
    await b.put(meeting());
    await b.extract();
    await b.limit(10);
    expect(await b.backfill({ yes: true })).toEqual({ queued: 0, already_done: 1 });
  });

  for (const [name, answer] of [
    ['waits to be asked again', null],
    ['got no events the second time', { events: [] }],
    ['was refused the second time', { events: [], failure: 'refused' }],
  ] as const) {
    brain(`the events of a page that ${name} stay, and go when it is retired`, async b => {
      await b.limit(2);
      await b.put(meeting());
      await b.extract();
      await b.limit(10);
      await b.backfill({ yes: true });
      if (answer) expect(await b.extract({ ...answer, events: [] })).toBe(1);
      expect(await b.live()).toEqual(ALL.slice(0, 2));
      await b.put(`---\ntype: meeting\ntitle: Quarter review\ndate: ${DAY}\n---\n\nMoved.`);
      expect(await b.extract()).toBe(0);
      expect(await b.live()).toEqual([]);
    });
  }

  brain('a limit set back before the page is asked again costs nothing and keeps its events', async b => {
    await b.limit(2);
    await b.put(meeting());
    await b.extract();
    await b.limit(10);
    await b.backfill({ yes: true });
    await b.limit(2);
    expect(await b.extract()).toBe(0);
    expect(await b.live()).toEqual(ALL.slice(0, 2));
  });
}
