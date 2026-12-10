/**
 * #11370: a chronicle event page stays the chronicle's after a write that only normalizes its frontmatter.
 *
 * Protects: an event page rewritten with unchanged content (a provenance re-stamp, `repair frontmatter-keys`, any
 * put_page round trip that moves the parser-reserved `type` key out of the frontmatter) is still owned when its
 * depth page is re-judged, so the new generation publishes instead of being held `no_proof` as `operator_edited`.
 * Fails when: writeEventPage stores a reserved key in the frontmatter whose normalization changes the content hash,
 * or judgeTarget compares only the raw stored hash.
 * Seams: injected judge (`runPhaseChronicle({ judge })`), put_page round trip via `serializePageToMarkdown`.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import type { ChronicleEventProposal } from '../src/core/chronicle/extract-events.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

/** PGLite in the unit lane; the e2e wrapper reruns every case on an isolated Postgres database. */
const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl });

const PAGE_DAY = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const BODY = 'Alice and Bob reviewed the launch plan, checked every open risk and agreed on the date. ';
const meeting = (extra = '') => `---\ntype: meeting\ntitle: Launch review\ndate: ${PAGE_DAY}\n---\n\n${BODY.repeat(3)}${extra}`;
const proposal: ChronicleEventProposal = { when: PAGE_DAY, who: ['people/alice-example'], what: 'Decided to ship the launch on Friday', kind: 'decision' };
const judge = async () => ({ events: [proposal] });

async function put(ctx: OperationContext, slug: string, content: string, expected_revision?: string) {
  return operationsByName.put_page.handler(ctx, { slug, content, ...(expected_revision ? { expected_revision } : {}) });
}
async function rewrite(engine: BrainEngine, ctx: OperationContext, slug: string, content: string) {
  const snap = await engine.readPageSnapshot(slug, {});
  return put(ctx, slug, content, snap?.revision);
}
async function settle(engine: BrainEngine) {
  await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'");
}
async function eventRows(engine: BrainEngine) {
  return engine.executeRaw<{ slug: string; content_hash: string; reserved_type: boolean }>(
    "SELECT slug, content_hash, frontmatter ? 'type' AS reserved_type FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY slug");
}
async function heldCount(engine: BrainEngine): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM derived_generations WHERE kind='chronicle_event' AND state='held'");
  return Number(row?.n ?? 0);
}

describe('#11370 chronicle event ownership survives frontmatter normalization', () => {
  test('a published event page keeps no parser-reserved type key in its frontmatter', () => brain(async ({ engine, ctx }) => {
    await put(ctx, 'meetings/launch', meeting());
    await settle(engine);
    await runPhaseChronicle(engine, { judge });
    const events = await eventRows(engine);
    expect(events).toHaveLength(1);
    expect(events[0]!.reserved_type).toBe(false);
  }));

  test('an unchanged put_page round trip of the event page leaves it owned: the re-judged generation publishes, nothing is held', () => brain(async ({ engine, ctx }) => {
    await put(ctx, 'meetings/launch', meeting());
    await settle(engine);
    await runPhaseChronicle(engine, { judge });
    const [event] = await eventRows(engine);
    expect(event).toBeDefined();

    // A write that changes nothing but normalizes the frontmatter, as a provenance re-stamp or a reserved-key sweep does.
    const page = (await engine.getPage(event!.slug))!;
    await rewrite(engine, ctx, event!.slug, serializePageToMarkdown(page, await engine.getTags(event!.slug)));
    const [after] = await eventRows(engine);
    console.log(`[11370] event hash before ${event!.content_hash.slice(0, 12)} after round trip ${after!.content_hash.slice(0, 12)}`);

    // The depth page changes, so the chronicle re-judges it and proposes the same event.
    await rewrite(engine, ctx, 'meetings/launch', meeting('\n\nCarol joined for the last ten minutes.'));
    await settle(engine);
    await runPhaseChronicle(engine, { judge });

    expect(await heldCount(engine)).toBe(0);
    expect((await eventRows(engine)).map((e) => e.slug)).toEqual([event!.slug]);
  }));
});

/** One unmanaged-brain run: publish an event, optionally rewrite it the way a normalizing writer does, re-judge. */
async function unmanagedScenario(normalize: boolean | 'edit'): Promise<{ ownedAtPublish: boolean; held: number; body: string }> {
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  const { ownedEventHashes } = await import('../src/core/chronicle/publish.ts');
  const engine = new PGLiteEngine();
  await engine.connect({}); await engine.initSchema();
  try {
    const today = new Date().toISOString().slice(0, 10);
    const body = 'Alice and Bob reviewed the launch plan and agreed on the next steps for the beta. '.repeat(3);
    await engine.setConfig('chronicle.auto_settle_seconds', '0');
    await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
    const meetingPage = (extra = '') => ({ type: 'meeting' as const, title: 'Launch review', compiled_truth: body + extra, frontmatter: { date: today } });
    const unmanagedJudge = async () => ({ events: [{ when: today, who: ['people/alice-example'], what: 'Alice agreed to ship the beta', kind: 'commitment' }] });
    await engine.putPage('meetings/launch', meetingPage());
    await runPhaseChronicle(engine, { judge: unmanagedJudge });
    const [event] = await engine.executeRaw<{ slug: string; content_hash: string; frontmatter: Record<string, unknown>; title: string; compiled_truth: string }>(
      "SELECT slug, content_hash, frontmatter, title, compiled_truth FROM pages WHERE type='event' AND deleted_at IS NULL");
    const [depth] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='meetings/launch'");
    const ownedAtPublish = (await ownedEventHashes(engine, 'default', Number(depth!.id))).has(event!.content_hash);
    if (normalize) {
      // A normalizing writer: same title and body, frontmatter without the reserved key, plus a trust marker.
      // 'edit' is the same rewrite plus a real operator edit of the body, which must stay protected.
      const { type: _reserved, ...rest } = event!.frontmatter;
      const body = normalize === 'edit' ? `${event!.compiled_truth} Operator note: confirmed by email.` : event!.compiled_truth;
      await engine.putPage(event!.slug, { type: 'event', title: event!.title, compiled_truth: body, frontmatter: { ...rest, trust_tier: 'external_untrusted' } });
    }
    await Bun.sleep(20);
    await engine.putPage('meetings/launch', meetingPage(' Carol joined for the last ten minutes.'));
    await runPhaseChronicle(engine, { judge: unmanagedJudge });
    const [held] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM derived_generations WHERE kind='chronicle_event' AND state='held'");
    const [after] = await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE slug=$1 AND deleted_at IS NULL', [event!.slug]);
    return { ownedAtPublish, held: Number(held!.n), body: String(after?.compiled_truth ?? '') };
  } finally {
    await engine.disconnect();
  }
}

describe('#11370 on an unmanaged brain (classic persistence)', () => {
  test('control: an untouched event page is owned at publish and re-judges without a hold', async () => {
    expect(await unmanagedScenario(false)).toMatchObject({ ownedAtPublish: true, held: 0 });
  }, 120_000);

  test('a normalizing rewrite of the event page (reserved type key dropped, trust marker added) keeps it owned', async () => {
    expect((await unmanagedScenario(true)).held).toBe(0);
  }, 120_000);

  test('a real operator edit of the event body is still protected: the re-judge never overwrites it', async () => {
    expect((await unmanagedScenario('edit')).body).toContain('Operator note: confirmed by email.');
  }, 120_000);
});
