import { describe, expect, test } from 'bun:test';
import { operationsByName } from '../src/core/operations.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';
import type { ChronicleEventProposal } from '../src/core/chronicle/extract-events.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl });

const DAY = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const BODY = 'Alice and Bob walked the whole quarter: every launch, every hire, every decision, one after another. '.repeat(3);
const meeting = `---\ntype: meeting\ntitle: Quarter review\ndate: ${DAY}\n---\n\n${BODY}`;
const proposals = (n: number): ChronicleEventProposal[] =>
  Array.from({ length: n }, (_, i) => ({
    when: DAY,
    who: ['people/alice-example'],
    what: `Decision ${i + 1}`,
    kind: 'decision',
  }));

async function extractWithCap(b: ManagedBrain, cap: string) {
  await b.engine.setConfig('chronicle.max_events_per_page', cap);
  await b.engine.executeRaw(
    "UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'",
  );
  return runPhaseChronicle(b.engine, { judge: async () => ({ events: proposals(5) }) });
}

const backfill = (b: ManagedBrain) => runChronicleBackfill(b.engine, { sourceId: 'default', dryRun: true });

describe('chronicle backfill after raising max_events_per_page', () => {
  test('re-queues pages that dropped over_cap events under a lower limit', () => brain(async b => {
    await operationsByName.put_page!.handler(b.ctx, { slug: 'meetings/quarter', content: meeting });
    const first = await extractWithCap(b, '2');
    expect(first.details).toMatchObject({ extracted: 1, events_written: 2, events_dropped: { over_cap: 3 } });
    await b.engine.setConfig('chronicle.max_events_per_page', '10');
    const after = await backfill(b);
    expect({ eligible: after.eligible, queued: after.queued, already_done: after.already_done }).toEqual({
      eligible: 1,
      queued: 1,
      already_done: 0,
    });
    const queued = await runChronicleBackfill(b.engine, { sourceId: 'default', yes: true });
    expect(queued.queued).toBe(1);
    await b.engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second' WHERE state='pending'");
    const second = await runPhaseChronicle(b.engine, { judge: async () => ({ events: proposals(5) }) });
    expect(second.details).toMatchObject({ extracted: 1, events_written: 5 });
    const live = await b.engine.executeRaw<{ what: string }>(
      "SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY what",
    );
    expect(live.map(r => r.what)).toEqual(proposals(5).map(p => p.what));
    expect((await backfill(b)).already_done).toBe(1);
  }), 120_000);

  test('control: page extracted without hitting the cap stays done under a higher limit', () => brain(async b => {
    await operationsByName.put_page!.handler(b.ctx, { slug: 'meetings/quarter', content: meeting });
    const first = await extractWithCap(b, '10');
    expect(first.details).toMatchObject({ extracted: 1, events_written: 5 });
    const after = await backfill(b);
    expect({ queued: after.queued, already_done: after.already_done }).toEqual({ queued: 0, already_done: 1 });
  }), 120_000);
});
