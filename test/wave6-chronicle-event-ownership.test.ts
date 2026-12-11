/**
 * GST-6166 clean-room regression for #11370:
 * - Unmanaged writeEventPage stops storing parser-reserved `type` in frontmatter.
 * - Unchanged rewrites (JSONB key reorder, trust_tier re-stamp, legacy reserved `type` removal)
 *   keep chronicle event pages owned on both managed and unmanaged brains, including retirement.
 * - Real operator body edits remain protected.
 * - Key-ordering helper uses Object.hasOwn (no prototype key leakage).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { eventHashesAsWritten } from '../src/core/chronicle/publish.ts';
import { ownedEventHashes, ownsEventPage, verifiedChronicleRetirement } from '../src/core/generations/adapters/chronicle-events.ts';
import type { ChronicleEventProposal } from '../src/core/chronicle/extract-events.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
const withManaged = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl });

const PAGE_DAY = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const BODY = 'Alice Example and Bob Example reviewed the release schedule and confirmed every milestone. ';
const meetingDoc = (extra = '') => `---\ntype: meeting\ntitle: Release review\ndate: ${PAGE_DAY}\n---\n\n${BODY.repeat(3)}${extra}`;
const PROPOSAL: ChronicleEventProposal = {
  when: PAGE_DAY,
  who: ['people/alice-example'],
  what: 'Confirmed release milestone for Friday',
  kind: 'decision',
};
const singleJudge = async () => ({ events: [PROPOSAL] });

async function put(ctx: OperationContext, slug: string, content: string, expected_revision?: string) {
  return operationsByName.put_page.handler(ctx, { slug, content, ...(expected_revision ? { expected_revision } : {}) });
}

async function rewrite(engine: BrainEngine, ctx: OperationContext, slug: string, content: string) {
  const snap = await engine.readPageSnapshot(slug, {});
  return put(ctx, slug, content, snap?.revision);
}

async function settlePending(engine: BrainEngine) {
  await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'");
}

async function liveEvents(engine: BrainEngine) {
  return engine.executeRaw<{ slug: string; content_hash: string; has_reserved_type: boolean }>(
    "SELECT slug, content_hash, frontmatter ? 'type' AS has_reserved_type FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY slug",
  );
}

async function heldGenerations(engine: BrainEngine): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM derived_generations WHERE kind='chronicle_event' AND state='held'");
  return Number(row?.n ?? 0);
}

describe('#11370 chronicle event ownership survives normalizing rewrites', () => {
  test('managed brain: published event has no reserved type key and survives put_page round-trip rewrite', () => withManaged(async ({ engine, ctx }) => {
    await put(ctx, 'meetings/release', meetingDoc());
    await settlePending(engine);
    await runPhaseChronicle(engine, { judge: singleJudge });

    const [ev] = await liveEvents(engine);
    expect(ev).toBeDefined();
    expect(ev!.has_reserved_type).toBe(false);

    const page = (await engine.getPage(ev!.slug))!;
    await rewrite(engine, ctx, ev!.slug, serializePageToMarkdown(page, await engine.getTags(ev!.slug)));

    await rewrite(engine, ctx, 'meetings/release', meetingDoc('\n\nAdded follow-up notes from Bob Example.'));
    await settlePending(engine);
    await runPhaseChronicle(engine, { judge: singleJudge });

    expect(await heldGenerations(engine)).toBe(0);
    expect((await liveEvents(engine)).map(e => e.slug)).toEqual([ev!.slug]);
  }), 120_000);

  describe('unmanaged brain (classic persistence)', () => {
    let engine: PGLiteEngine;

    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    });

    afterAll(async () => {
      await engine.disconnect();
    });

    beforeEach(async () => {
      await resetPgliteState(engine);
    });

    async function runUnmanaged(mode: 'clean' | 'normalize' | 'legacy_stamp' | 'operator_edit') {
      const today = new Date().toISOString().slice(0, 10);
      await engine.setConfig('chronicle.auto_settle_seconds', '0');
      await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
      const makeMeeting = (extra = '') => ({
        type: 'meeting' as const,
        title: 'Release review',
        compiled_truth: BODY.repeat(3) + extra,
        frontmatter: { date: today },
      });
      const judge = async () => ({
        events: [{ when: today, who: ['people/alice-example'], what: 'Agreed on beta launch date', kind: 'commitment' }],
      });

      await engine.putPage('meetings/release', makeMeeting());
      await runPhaseChronicle(engine, { judge });

      const [ev] = await engine.executeRaw<{
        slug: string; content_hash: string; frontmatter: Record<string, unknown>; title: string; compiled_truth: string; has_reserved_type: boolean;
      }>("SELECT slug, content_hash, frontmatter, title, compiled_truth, frontmatter ? 'type' AS has_reserved_type FROM pages WHERE type='event' AND deleted_at IS NULL");
      expect(ev).toBeDefined();

      const [depth] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='meetings/release'");
      const ownedBefore = (await ownedEventHashes(engine, 'default', Number(depth!.id))).has(ev!.content_hash);

      if (mode === 'legacy_stamp') {
        const rawEv = ev!.frontmatter.event as Record<string, unknown>;
        const legacyEvent = {
          when: rawEv.when, who: rawEv.who, what: rawEv.what, where: rawEv.where, kind: rawEv.kind, depth: rawEv.depth,
        };
        const legacyFm = {
          type: 'event',
          event: legacyEvent,
          event_date: ev!.frontmatter.event_date,
          captured_via: ev!.frontmatter.captured_via,
          visibility: ev!.frontmatter.visibility,
          chronicle_depth_hash: ev!.frontmatter.chronicle_depth_hash,
        };
        const legacyWritten = await engine.putPage(ev!.slug, {
          type: 'event',
          title: ev!.title,
          compiled_truth: ev!.compiled_truth,
          frontmatter: legacyFm,
        });
        await engine.executeRaw('UPDATE chronicle_page_state SET event_hashes = ARRAY[$1::text] WHERE page_id = $2', [legacyWritten.content_hash, depth!.id]);
        const { type: _dropped, ...rest } = ev!.frontmatter;
        await engine.putPage(ev!.slug, {
          type: 'event',
          title: ev!.title,
          compiled_truth: ev!.compiled_truth,
          frontmatter: { ...rest, trust_tier: 'external_untrusted' },
        });
      } else if (mode === 'normalize' || mode === 'operator_edit') {
        const { type: _dropped, ...rest } = ev!.frontmatter;
        const body = mode === 'operator_edit' ? `${ev!.compiled_truth} Operator note: confirmed.` : ev!.compiled_truth;
        await engine.putPage(ev!.slug, {
          type: 'event',
          title: ev!.title,
          compiled_truth: body,
          frontmatter: { ...rest, trust_tier: 'external_untrusted' },
        });
      }

      await engine.executeRaw("UPDATE chronicle_page_state SET decided_at = now() - interval '1 second', next_attempt_at = now() - interval '1 second'");
      await engine.putPage('meetings/release', makeMeeting(' Extra closing summary.'));
      await runPhaseChronicle(engine, { judge });

      const [after] = await engine.executeRaw<{ compiled_truth: string }>(
        'SELECT compiled_truth FROM pages WHERE slug=$1 AND deleted_at IS NULL', [ev!.slug],
      );
      return {
        hasReservedTypeAtPublish: ev!.has_reserved_type,
        ownedBefore,
        held: await heldGenerations(engine),
        body: String(after?.compiled_truth ?? ''),
      };
    }

    test('control: clean event has no reserved type key and re-judges without a hold', async () => {
      const clean = await runUnmanaged('clean');
      expect(clean.hasReservedTypeAtPublish).toBe(false);
      expect(clean.ownedBefore).toBe(true);
      expect(clean.held).toBe(0);
    }, 60_000);

    test('normalizing rewrite (JSONB reorder + trust_tier) keeps event owned', async () => {
      expect((await runUnmanaged('normalize')).held).toBe(0);
    }, 60_000);

    test('legacy pre-fix event (frontmatter.type stripped + trust_tier added) keeps event owned', async () => {
      expect((await runUnmanaged('legacy_stamp')).held).toBe(0);
    }, 60_000);

    test('real operator edit to event body stays protected', async () => {
      expect((await runUnmanaged('operator_edit')).body).toContain('Operator note: confirmed.');
    }, 60_000);

    test('readEventItems still recognizes a normalized event so a re-judge can retire it', async () => {
      const today = new Date().toISOString().slice(0, 10);
      await engine.setConfig('chronicle.auto_settle_seconds', '0');
      await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
      const makeMeeting = (extra = '') => ({
        type: 'meeting' as const,
        title: 'Release review',
        compiled_truth: BODY.repeat(3) + extra,
        frontmatter: { date: today },
      });
      const twoEvents = [
        { when: today, who: ['people/alice-example'], what: 'Confirmed beta ship date', kind: 'decision' },
        { when: today, who: ['people/bob-example'], what: 'Scheduled dry run rehearsal', kind: 'commitment' },
      ];
      await engine.putPage('meetings/retire-check', makeMeeting());
      await runPhaseChronicle(engine, { judge: async () => ({ events: twoEvents }) });

      const initial = await engine.executeRaw<{ slug: string; title: string; compiled_truth: string; frontmatter: Record<string, unknown> }>(
        "SELECT slug, title, compiled_truth, frontmatter FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY slug",
      );
      expect(initial).toHaveLength(2);
      const toRetire = initial.find(e => e.compiled_truth.includes('rehearsal'))!;
      await engine.putPage(toRetire.slug, {
        type: 'event',
        title: toRetire.title,
        compiled_truth: toRetire.compiled_truth,
        frontmatter: { ...toRetire.frontmatter, trust_tier: 'external_untrusted' },
      });

      await engine.executeRaw("UPDATE chronicle_page_state SET decided_at = now() - interval '1 second', next_attempt_at = now() - interval '1 second'");
      await engine.putPage('meetings/retire-check', makeMeeting(' Rehearsal moved to next week.'));
      await runPhaseChronicle(engine, { judge: async () => ({ events: [twoEvents[0]!] }) });

      expect(await heldGenerations(engine)).toBe(0);
      const remaining = await liveEvents(engine);
      expect(remaining.map(e => e.slug)).not.toContain(toRetire.slug);
      expect(remaining).toHaveLength(1);
    }, 60_000);

    test('verifiedChronicleRetirement strips reserved retirement stamps when checking pre-ledger retired events', async () => {
      const today = new Date().toISOString().slice(0, 10);
      await engine.setConfig('chronicle.auto_settle_seconds', '0');
      await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
      await engine.putPage('meetings/retired-restore', {
        type: 'meeting',
        title: 'Release review',
        compiled_truth: BODY.repeat(3),
        frontmatter: { date: today },
      });
      await runPhaseChronicle(engine, {
        judge: async () => ({
          events: [{ when: today, who: ['people/alice-example'], what: 'Confirmed pre-ledger retirement recovery', kind: 'decision' }],
        }),
      });
      const [ev] = await engine.executeRaw<{
        slug: string; type: string; title: string; compiled_truth: string; timeline: string; content_hash: string; frontmatter: Record<string, unknown>;
      }>("SELECT slug, type, title, compiled_truth, timeline, content_hash, frontmatter FROM pages WHERE type='event' AND deleted_at IS NULL");
      expect(ev).toBeDefined();

      // Simulate a pre-generation-ledger retired event whose content_hash changed after trust_tier normalization and retirement stamping.
      await engine.executeRaw('DELETE FROM derived_generation_items');
      await engine.executeRaw('DELETE FROM derived_generations');
      const stamped = {
        ...ev!,
        content_hash: 'rewritten-after-retirement',
        frontmatter: {
          ...ev!.frontmatter,
          trust_tier: 'external_untrusted',
          retired_by: 'life-chronicle',
          retired_at: new Date().toISOString(),
        },
      };
      expect(await verifiedChronicleRetirement(engine, 'default', stamped, [])).toBe(true);
    }, 60_000);
  });

  test('eventHashesAsWritten and ownsEventPage do not touch body getters on segmented pages', () => {
    const segmented: Record<string, unknown> = {
      type: 'event',
      title: 'Segmented event',
      body_storage: 'segmented',
      content_hash: 'non-owned-hash',
      frontmatter: {},
    };
    Object.defineProperty(segmented, 'compiled_truth', {
      enumerable: true,
      get() { throw new Error('page_body_segmented'); },
    });
    expect(eventHashesAsWritten(segmented as never, ['tag-a'])).toEqual([]);
    expect(ownsEventPage(segmented as never, new Set(['other']), ['tag-a'])).toBe(false);
    expect(ownsEventPage(segmented as never, new Set(['non-owned-hash']), ['tag-a'])).toBe(true);
  });

  test('eventHashesAsWritten ignores prototype property names via Object.hasOwn', () => {
    const hashes = eventHashesAsWritten({
      type: 'event',
      title: 'Proto check',
      compiled_truth: 'Body text',
      timeline: '',
      frontmatter: {
        event: { when: '2026-12-01', who: ['people/alice-example'], what: 'Checked', where: null, kind: 'decision', depth: 'meetings/x' },
        event_date: '2026-12-01',
        captured_via: 'life-chronicle:v1',
        visibility: 'world',
        chronicle_depth_hash: 'abc123',
      },
      tags: [],
    });
    expect(hashes.length).toBe(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });
});
