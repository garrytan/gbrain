/**
 * #13022 clean-room regression: renaming a depth page (managed or classic) must
 * re-key its Life Chronicle state (`derived_generations.owner_key`,
 * `chronicle_page_state.slug` / `page_id`, and live owned event pages'
 * `frontmatter.event.depth` with synchronized `content_hash` / `event_hashes` /
 * `identity_hash`) as well as sibling `page:<slug>` generations (`fact_fence`,
 * `take_fence`, `extracted_facts`) while safely resolving partial unique index
 * collisions on reused slugs and leaving retired historical / operator-edited
 * events and `atom` lineage generations untouched.
 *
 * Runs on PGLite by default and on PostgreSQL 16 when `DATABASE_URL` is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { performSync } from '../src/commands/sync.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../src/core/chronicle/contract.ts';
import type { ChronicleJudge, ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import {
  CHRONICLE_EVENT_KIND,
  CHRONICLE_RETIRED_BY,
  eventHashesAsWritten,
  ownedEventHashes,
  ownsEventPage,
} from '../src/core/generations/adapters/chronicle-events.ts';
import { pageIdentityHash } from '../src/core/generations/adapters/page.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { movePageIdReferences } from '../src/core/page-state/rename-alias.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

const TODAY = new Date().toISOString().slice(0, 10);
const BODY = 'Alice Example and Bob Example reviewed the beta release checklist and confirmed every delivery milestone. '.repeat(3);
const TWO_EVENTS = ['Alice Example confirmed the beta launch window', 'Bob Example will publish the release checklist'];

function meetingMarkdown(title: string, body = BODY, extraFrontmatter = ''): string {
  return `---\ntype: meeting\ntitle: ${title}\ndate: ${TODAY}\n${extraFrontmatter}---\n\n${body}\n`;
}

function makeJudge(whats: string[]): { judge: ChronicleJudge; calls: () => number } {
  let count = 0;
  const judge: ChronicleJudge = async (): Promise<ChronicleJudgeResult> => {
    count++;
    return {
      events: whats.map(what => ({
        when: TODAY,
        who: ['people/alice-example'],
        what,
        kind: 'commitment',
      })),
    };
  };
  return { judge, calls: () => count };
}

async function runChronicle(engine: BrainEngine, whats = TWO_EVENTS, managed = false) {
  await engine.executeRaw(
    "UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'",
  );
  const { judge, calls } = makeJudge(whats);
  const res = await runPhaseChronicle(engine, { judge });
  if (managed) await settleManagedGitEffects(engine);
  const d = res.details as unknown as Record<string, number>;
  return { judged: d.judged, written: d.events_written, retired: d.events_retired, calls: calls() };
}

async function liveEventRows(engine: BrainEngine, sourceId = 'default') {
  return engine.executeRaw<{
    id: number;
    slug: string;
    type: string;
    title: string;
    compiled_truth: string | null;
    timeline: string | null;
    frontmatter: Record<string, unknown>;
    content_hash: string;
    trust_tier: string;
    depth: string | null;
    what: string | null;
  }>(
    `SELECT id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, trust_tier,
            frontmatter->'event'->>'depth' AS depth, frontmatter->'event'->>'what' AS what
       FROM pages
      WHERE source_id = $1 AND type = 'event' AND deleted_at IS NULL
      ORDER BY what, slug`,
    [sourceId],
  );
}

async function meetingTimelineSummaries(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<string[]> {
  const rows = await engine.executeRaw<{ summary: string }>(
    `SELECT t.summary
       FROM timeline_entries t
       JOIN pages p ON p.id = t.page_id
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
      ORDER BY t.summary`,
    [sourceId, slug],
  );
  return rows.map(r => r.summary);
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL! : undefined;

  const withManagedGit = (run: (b: ManagedBrain) => Promise<void>) =>
    managedBrain(run, {
      databaseUrl,
      setup: ({ root }) => {
        writeFileSync(join(root, '.gitignore'), '\n');
        durableGitRepo(root, ['.gitignore']);
      },
    });

  describe(`#13022 Life Chronicle and derived generation rename re-keying (${backend})`, () => {
    let sharedPglite: PGLiteEngine | null = null;

    beforeAll(async () => {
      if (backend === 'pglite') {
        sharedPglite = new PGLiteEngine();
        await sharedPglite.connect({});
        await sharedPglite.initSchema();
      }
    }, 120_000);

    afterAll(async () => {
      if (sharedPglite) await sharedPglite.disconnect();
    });

    async function openClassicBrain(_backend: TestBackend): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        await pg.engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        return pg;
      }
      await resetPgliteState(sharedPglite!);
      await sharedPglite!.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      return { engine: sharedPglite!, close: async () => undefined };
    }
    test('managed brain: single and double Git rename preserve events, timeline, ownership, trust, remote reads, and support later edit + delete', () =>
      withManagedGit(async ({ engine, ctx, root }) => {
        const OLD = 'meetings/launch-sync';
        const MID = 'meetings/2026-launch-sync';
        const FINAL = 'meetings/q4-launch-sync';

        await operationsByName.put_page.handler(ctx, { slug: OLD, content: meetingMarkdown('Launch sync') });
        await settleManagedGitEffects(engine);
        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        const initialPage = (await engine.getPage(OLD, { sourceId: 'default' }))!;

        const first = await runChronicle(engine, TWO_EVENTS, true);
        expect(first).toEqual({ judged: 1, written: 2, retired: 0, calls: 1 });
        const eventsBefore = await liveEventRows(engine);
        expect(eventsBefore.map(e => e.what)).toEqual(TWO_EVENTS);
        expect(eventsBefore.map(e => e.depth)).toEqual([OLD, OLD]);
        const trustBefore = eventsBefore.map(e => e.trust_tier);

        // First Git rename + sync
        await gitAsync(root, 'mv', `${OLD}.md`, `${MID}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename meeting once');
        const sync1 = await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        expect(sync1.renamed).toBe(1);
        const pageAfter1 = (await engine.getPage(MID, { sourceId: 'default' }))!;
        expect(pageAfter1.id).toBe(initialPage.id);

        // Next default-ON chronicle phase must NOT retire events or call the judge
        const afterRename1 = await runChronicle(engine, TWO_EVENTS, true);
        expect(afterRename1).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });

        const eventsAfter1 = await liveEventRows(engine);
        expect(eventsAfter1.map(e => e.what)).toEqual(TWO_EVENTS);
        expect(eventsAfter1.map(e => e.depth)).toEqual([MID, MID]);
        expect(eventsAfter1.map(e => e.trust_tier)).toEqual(trustBefore);
        expect(await meetingTimelineSummaries(engine, MID)).toEqual(TWO_EVENTS);

        // Verify derived_generations, derived_generation_items, chronicle_page_state, and ownsEventPage consistency
        const liveGens1 = await engine.executeRaw<{ id: number; owner_key: string }>(
          "SELECT id, owner_key FROM derived_generations WHERE source_id = 'default' AND kind = $1 AND state = 'live'",
          [CHRONICLE_EVENT_KIND],
        );
        expect(liveGens1.map(g => g.owner_key)).toEqual([`depth:${MID}`]);

        const ledger1 = await engine.executeRaw<{ slug: string; state: string }>(
          'SELECT slug, state FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2',
          ['default', initialPage.id],
        );
        expect(ledger1).toEqual([{ slug: MID, state: 'extracted' }]);

        const owned1 = await ownedEventHashes(engine, 'default', initialPage.id);
        const itemHashes1 = new Map(
          (await engine.executeRaw<{ item_key: string; identity_hash: string }>(
            "SELECT item_key, identity_hash FROM derived_generation_items WHERE generation_id = $1 AND action <> 'retired'",
            [liveGens1[0]!.id],
          )).map(r => [r.item_key, r.identity_hash]),
        );
        for (const ev of eventsAfter1) {
          const tags = await engine.getTags(ev.slug, { sourceId: 'default' });
          expect(ownsEventPage(ev, owned1, tags)).toBe(true);
          expect(eventHashesAsWritten(ev, tags).some(h => owned1.has(h))).toBe(true);
          expect(itemHashes1.get(ev.slug)).toBe(pageIdentityHash({ ...ev, tags }));
        }

        // Verify remote=true read surface sees the preserved timeline and events at the renamed slug
        const remoteCtx: OperationContext = {
          ...ctx,
          remote: true,
          auth: { token: 'test-token-1', clientId: 'reader-1', principal: { kind: 'oauth_client', id: 'reader-1' }, scopes: ['read'], allowedSources: ['default'] },
        };
        const dayRows = await operationsByName.chronicle_day.handler(remoteCtx, { date: TODAY }) as Array<{
          summary?: string;
          slug?: string;
          event_slug?: string;
        }>;
        expect(dayRows).toHaveLength(2);
        const daySummaries = dayRows.map(e => e.summary ?? '').sort();
        expect(daySummaries[0]).toContain(TWO_EVENTS[0]!);
        expect(daySummaries[1]).toContain(TWO_EVENTS[1]!);
        expect(daySummaries.every(s => s.includes(MID))).toBe(true);

        // Second Git rename + sync
        await gitAsync(root, 'mv', `${MID}.md`, `${FINAL}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename meeting twice');
        const sync2 = await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        expect(sync2.renamed).toBe(1);
        const afterRename2 = await runChronicle(engine, TWO_EVENTS, true);
        expect(afterRename2).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        const eventsAfter2 = await liveEventRows(engine);
        expect(eventsAfter2.map(e => e.depth)).toEqual([FINAL, FINAL]);
        expect(await meetingTimelineSummaries(engine, FINAL)).toEqual(TWO_EVENTS);

        // Round-trip normalize one event via put_page (#11370 compatibility), then edit meeting and re-extract
        const firstEvPage = (await engine.getPage(eventsAfter2[0]!.slug, { sourceId: 'default' }))!;
        const firstEvSnap = (await engine.readPageSnapshot(firstEvPage.slug, { sourceId: 'default' }))!;
        await operationsByName.put_page.handler(ctx, {
          slug: firstEvPage.slug,
          content: serializePageToMarkdown(firstEvPage, await engine.getTags(firstEvPage.slug, { sourceId: 'default' })),
          expected_revision: firstEvSnap.revision,
        });
        await settleManagedGitEffects(engine);

        const editedBody = `${BODY}\n\nFollow-up notes added after the second rename.`;
        writeFileSync(join(root, `${FINAL}.md`), meetingMarkdown('Launch sync', editedBody));
        await gitAsync(root, 'add', `${FINAL}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Edit renamed meeting');
        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });

        const updatedEvents = ['Alice Example confirmed the beta launch window', 'Charlie Example owns the rollout memo'];
        const afterEdit = await runChronicle(engine, updatedEvents, true);
        expect(afterEdit.judged).toBe(1);
        expect(afterEdit.written).toBe(2);
        expect(afterEdit.retired).toBe(2);
        expect((await liveEventRows(engine)).map(e => e.what)).toEqual(updatedEvents);
        expect(await meetingTimelineSummaries(engine, FINAL)).toEqual(updatedEvents);
        expect(
          await engine.executeRaw("SELECT 1 FROM derived_generations WHERE kind = $1 AND state = 'held'", [CHRONICLE_EVENT_KIND]),
        ).toEqual([]);

        // Finally, deleting the renamed meeting still retires its events cleanly via originGone
        await gitAsync(root, 'rm', `${FINAL}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Delete renamed meeting');
        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        const afterDelete = await runChronicle(engine, [], true);
        expect(afterDelete.retired).toBe(2);
        expect(afterDelete.calls).toBe(0);
        expect(await liveEventRows(engine)).toEqual([]);
        expect(await meetingTimelineSummaries(engine, FINAL)).toEqual([]);
      }), 180_000);

    test('classic (unmanaged) brain: Git rename + sync + chronicle phase preserves events, timeline, and re-keys all bindings', async () => {
      const { engine, close } = await openClassicBrain(backend);
      const root = mkdtempSync(join(tmpdir(), 'gbrain-classic-chronicle-rename-'));
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        mkdirSync(join(root, 'meetings'), { recursive: true });
        writeFileSync(join(root, 'meetings/classic-sync.md'), meetingMarkdown('Classic sync'));
        durableGitRepo(root, ['meetings/classic-sync.md']);
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);

        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default', concurrency: 1 });
        const pageBefore = (await engine.getPage('meetings/classic-sync', { sourceId: 'default' }))!;

        const extract = await runChronicle(engine, TWO_EVENTS, false);
        expect(extract).toEqual({ judged: 1, written: 2, retired: 0, calls: 1 });
        expect((await liveEventRows(engine)).map(e => e.depth)).toEqual(['meetings/classic-sync', 'meetings/classic-sync']);

        await gitAsync(root, 'mv', 'meetings/classic-sync.md', 'meetings/classic-renamed.md');
        await gitAsync(root, 'commit', '-q', '-m', 'Rename classic meeting');
        const syncRes = await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default', concurrency: 1 });
        expect(syncRes.renamed).toBe(1);
        const pageAfter = (await engine.getPage('meetings/classic-renamed', { sourceId: 'default' }))!;
        expect(pageAfter.id).toBe(pageBefore.id);

        const afterRename = await runChronicle(engine, TWO_EVENTS, false);
        expect(afterRename).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        expect((await liveEventRows(engine)).map(e => e.what)).toEqual(TWO_EVENTS);
        expect((await liveEventRows(engine)).map(e => e.depth)).toEqual(['meetings/classic-renamed', 'meetings/classic-renamed']);
        expect(await meetingTimelineSummaries(engine, 'meetings/classic-renamed')).toEqual(TWO_EVENTS);
        expect(
          await engine.executeRaw<{ owner_key: string }>(
            "SELECT owner_key FROM derived_generations WHERE source_id = 'default' AND kind = $1 AND state = 'live'",
            [CHRONICLE_EVENT_KIND],
          ),
        ).toEqual([{ owner_key: 'depth:meetings/classic-renamed' }]);
        expect(
          await engine.executeRaw<{ slug: string; state: string }>(
            'SELECT slug, state FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2',
            ['default', pageBefore.id],
          ),
        ).toEqual([{ slug: 'meetings/classic-renamed', state: 'extracted' }]);
      } finally {
        await close();
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);

    test('renaming onto a reused slug with stale live and held derived_generations rows resolves partial unique indexes without error', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());

        const OLD = 'meetings/active-slot';
        const REUSED = 'meetings/reused-slot';

        await maintenanceTransaction(engine, tx =>
          tx.putPage(OLD, { type: 'meeting', title: 'Active slot', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const active = (await engine.getPage(OLD, { sourceId: 'default' }))!;
        expect((await runChronicle(engine, TWO_EVENTS, false)).written).toBe(2);

        // Seed stale live + held rows at REUSED (as left by an earlier purged page) and held rows at OLD
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context)
           VALUES
             ('default', 'chronicle_event', $1, 3, 'live', 'stale-live-chronicle', NULL, 'hash-stale-c', NULL, NULL),
             ('default', 'chronicle_event', $1, 0, 'held', 'stale-held-chronicle', 'hold-stale-c', 'hash-stale-ch', 'shrunk', '{"owned":2}'::jsonb),
             ('default', 'chronicle_event', $2, 0, 'held', 'moving-held-chronicle', 'hold-moving-c', 'hash-moving-ch', 'shrunk', '{"owned":2}'::jsonb),
             ('default', 'fact_fence', $3, 2, 'live', 'stale-live-fence', NULL, 'hash-stale-f', NULL, NULL),
             ('default', 'fact_fence', $3, 0, 'held', 'stale-held-fence', 'hold-stale-f', 'hash-stale-fh', 'fence_absent', $5::text::jsonb),
             ('default', 'fact_fence', $4, 1, 'live', 'moving-live-fence', NULL, 'hash-moving-f', NULL, NULL),
             ('default', 'fact_fence', $4, 0, 'held', 'moving-held-fence', 'hold-moving-f', 'hash-moving-fh', 'fence_absent', $6::text::jsonb)`,
          [
            `depth:${REUSED}`,
            `depth:${OLD}`,
            `page:${REUSED}`,
            `page:${OLD}`,
            JSON.stringify({ slug: REUSED, fence: 'facts', rows: 1 }),
            JSON.stringify({ slug: OLD, fence: 'facts', rows: 3 }),
          ],
        );

        const outcome = await renamePageOntoSlug(engine, {
          sourceId: 'default',
          oldSlug: OLD,
          newSlug: REUSED,
          to: `${REUSED}.md`,
        });
        expect(outcome).toBe('renamed');

        // Verify sole live and held rows at REUSED belong to the moved page, with zero unique-index violations
        const chronicleRows = await engine.executeRaw<{ state: string; operation_id: string; superseded_by: number | null }>(
          "SELECT state, operation_id, superseded_by FROM derived_generations WHERE source_id = 'default' AND kind = 'chronicle_event' AND owner_key = $1 ORDER BY state, operation_id",
          [`depth:${REUSED}`],
        );
        expect(chronicleRows.filter(r => r.state === 'live')).toHaveLength(1);
        expect(chronicleRows.filter(r => r.state === 'live')[0]!.operation_id).not.toBe('stale-live-chronicle');
        expect(chronicleRows.filter(r => r.state === 'held').map(r => r.operation_id)).toEqual(['moving-held-chronicle']);
        expect(chronicleRows.filter(r => r.state === 'superseded' && r.operation_id === 'stale-live-chronicle')).toEqual([
          { state: 'superseded', operation_id: 'stale-live-chronicle', superseded_by: null },
        ]);

        const fenceRows = await engine.executeRaw<{ state: string; operation_id: string; held_slug: string | null }>(
          "SELECT state, operation_id, held_context->>'slug' AS held_slug FROM derived_generations WHERE source_id = 'default' AND kind = 'fact_fence' AND owner_key = $1 ORDER BY state, operation_id",
          [`page:${REUSED}`],
        );
        expect(fenceRows.filter(r => r.state === 'live').map(r => r.operation_id)).toEqual(['moving-live-fence']);
        expect(fenceRows.filter(r => r.state === 'held')).toEqual([
          { state: 'held', operation_id: 'moving-held-fence', held_slug: REUSED },
        ]);

        // Subsequent chronicle phase preserves active's events at REUSED
        const nextRun = await runChronicle(engine, TWO_EVENTS, false);
        expect(nextRun).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        expect((await liveEventRows(engine)).map(e => e.depth)).toEqual([REUSED, REUSED]);
        expect((await engine.getPage(REUSED, { sourceId: 'default' }))!.id).toBe(active.id);
      } finally {
        await close();
      }
    }, 120_000);

    test('retired historical events and operator-edited events at oldSlug are NOT re-pointed to newSlug', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());

        const OLD = 'meetings/weekly-standup';
        const NEW = 'meetings/weekly-standup-2026';

        // 1. Earlier meeting at OLD produces an event, is deleted, and chronicle retires its event via originGone
        await maintenanceTransaction(engine, tx =>
          tx.putPage(OLD, { type: 'meeting', title: 'Old standup', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        expect((await runChronicle(engine, ['Historical retired decision'], false)).written).toBe(1);
        const [histEvent] = await liveEventRows(engine);
        await maintenanceTransaction(engine, async tx => {
          await tx.softDeletePage(OLD, { sourceId: 'default' });
        });
        expect((await runChronicle(engine, [], false)).retired).toBe(1);
        const [histBefore] = await engine.executeRaw<{ depth: string; content_hash: string; deleted: boolean }>(
          "SELECT frontmatter->'event'->>'depth' AS depth, content_hash, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = $1",
          [histEvent!.id],
        );
        expect(histBefore).toMatchObject({ depth: OLD, deleted: true });

        // 2. New meeting takes OLD (via tombstone rekey or fresh slug after purge) and extracts 2 live events
        await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', OLD]);
        await maintenanceTransaction(engine, tx =>
          tx.putPage(OLD, { type: 'meeting', title: 'Current standup', compiled_truth: `${BODY} Fresh notes.`, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        expect((await runChronicle(engine, ['Live owned commitment', 'Operator edited commitment'], false)).written).toBe(2);
        const liveBefore = await liveEventRows(engine);
        const ownedEv = liveBefore.find(e => e.what === 'Live owned commitment')!;
        const manualEv = liveBefore.find(e => e.what === 'Operator edited commitment')!;

        // Operator manually edits manualEv so it is no longer extractor-owned
        await maintenanceTransaction(engine, tx =>
          tx.putPage(
            manualEv.slug,
            {
              type: 'event',
              title: manualEv.title,
              compiled_truth: `${manualEv.compiled_truth} Operator hand-edited details.`,
              frontmatter: manualEv.frontmatter,
            },
            { sourceId: 'default' },
          ),
        );
        const manualBefore = (await engine.getPage(manualEv.slug, { sourceId: 'default' }))!;

        // 3. Rename OLD -> NEW
        expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: OLD, newSlug: NEW, to: `${NEW}.md` })).toBe('renamed');

        // Owned live event IS re-pointed to NEW
        const [ownedAfter] = await engine.executeRaw<{ depth: string; deleted: boolean }>(
          "SELECT frontmatter->'event'->>'depth' AS depth, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = $1",
          [ownedEv.id],
        );
        expect(ownedAfter).toEqual({ depth: NEW, deleted: false });

        // Retired historical event from the earlier deleted meeting is NOT re-pointed
        const [histAfter] = await engine.executeRaw<{ depth: string; content_hash: string; deleted: boolean }>(
          "SELECT frontmatter->'event'->>'depth' AS depth, content_hash, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = $1",
          [histEvent!.id],
        );
        expect(histAfter).toEqual(histBefore);

        // Operator-edited event is NOT modified or re-pointed
        const manualAfter = (await engine.getPage(manualEv.slug, { sourceId: 'default' }))!;
        expect((manualAfter.frontmatter.event as { depth: string }).depth).toBe(OLD);
        expect(manualAfter.content_hash).toBe(manualBefore.content_hash);
        expect(manualAfter.compiled_truth).toBe(manualBefore.compiled_truth);

        // Next chronicle phase retires nothing
        expect(await runChronicle(engine, [], false)).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
      } finally {
        await close();
      }
    }, 120_000);

    test('sibling page:<slug> derived_generations, attempts/activations, and movePageIdReferences/carryRenameIdentity re-key cleanly while leaving atom lineage untouched', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());

        const OLD = 'meetings/sibling-old';
        const NEW = 'meetings/sibling-new';

        await maintenanceTransaction(engine, tx =>
          withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'test' } }, () =>
            tx.putPage(OLD, { type: 'meeting', title: 'Sibling test', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
          ),
        );
        const page = (await engine.getPage(OLD, { sourceId: 'default' }))!;

        // Seed sibling derived_generations rows across fact_fence, take_fence, extracted_facts, and atom
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context)
           VALUES
             ('default', 'fact_fence', $1, 1, 'live', 'op-ff', NULL, 'h-ff', NULL, NULL),
             ('default', 'take_fence', $1, 1, 'live', 'op-tf', NULL, 'h-tf', NULL, NULL),
             ('default', 'take_fence', $1, 0, 'held', 'op-tf-hold', 'hold-tf', 'h-tfh', 'fence_absent', $5::text::jsonb),
             ('default', 'extracted_facts', $2, 1, 'live', 'op-ef-conv', NULL, 'h-efc', NULL, NULL),
             ('default', 'extracted_facts', $3, 1, 'live', 'op-ef-back', NULL, 'h-efb', NULL, NULL),
             ('default', 'atom', $4, 1, 'live', 'op-atom', NULL, 'h-atom', NULL, NULL)`,
          [
            `page:${OLD}`,
            `page:${OLD}:conversation`,
            `page:${OLD}:backstop`,
            `source_slug:${OLD}`,
            JSON.stringify({ slug: OLD, fence: 'takes', rows: 2 }),
          ],
        );
        await engine.executeRaw(
          `INSERT INTO derived_generation_attempts (hold_id, source_id, kind, owner_key, attempts, codes)
           VALUES ('att-ff', 'default', 'fact_fence', $1, 1, '["err"]'::jsonb)`,
          [`page:${OLD}`],
        );
        await engine.executeRaw(
          `INSERT INTO derived_generation_activations (id, source_id, kind, owner_key, expected_generation, item_set_hash, state)
           VALUES ('act-ch', 'default', 'chronicle_event', $1, 0, 'h-act', 'activated')`,
          [`depth:${OLD}`],
        );

        await maintenanceTransaction(engine, tx => tx.updateSlug(OLD, NEW, { sourceId: 'default' }));

        const keys = await engine.executeRaw<{ kind: string; owner_key: string; state: string; held_slug: string | null }>(
          "SELECT kind, owner_key, state, held_context->>'slug' AS held_slug FROM derived_generations WHERE source_id = 'default' ORDER BY kind, state, owner_key",
        );
        expect(keys).toEqual([
          { kind: 'atom', owner_key: `source_slug:${OLD}`, state: 'live', held_slug: null },
          { kind: 'extracted_facts', owner_key: `page:${NEW}:backstop`, state: 'live', held_slug: null },
          { kind: 'extracted_facts', owner_key: `page:${NEW}:conversation`, state: 'live', held_slug: null },
          { kind: 'fact_fence', owner_key: `page:${NEW}`, state: 'live', held_slug: null },
          { kind: 'take_fence', owner_key: `page:${NEW}`, state: 'held', held_slug: NEW },
          { kind: 'take_fence', owner_key: `page:${NEW}`, state: 'live', held_slug: null },
        ]);
        expect(
          await engine.executeRaw<{ owner_key: string }>("SELECT owner_key FROM derived_generation_attempts WHERE hold_id = 'att-ff'"),
        ).toEqual([{ owner_key: `page:${NEW}` }]);
        expect(
          await engine.executeRaw<{ owner_key: string }>("SELECT owner_key FROM derived_generation_activations WHERE id = 'act-ch'"),
        ).toEqual([{ owner_key: `depth:${NEW}` }]);

        // Mark NEW as already skipped so runChronicle extracts only STALE below.
        const siblingRow = (await engine.getPage(NEW, { sourceId: 'default' }))!;
        await engine.executeRaw(
          `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger)
           VALUES ('default', $1, $2, $4, $3, 'skipped', 'auto') ON CONFLICT DO NOTHING`,
          [siblingRow.id, siblingRow.content_hash!, NEW, CHRONICLE_EXTRACTOR_VERSION],
        );

        // Now test fallback rename carry (carryRenameIdentity / movePageIdReferences) with chronicle_page_state collision
        const STALE = 'meetings/fallback-stale';
        const DEST = 'meetings/fallback-dest';
        await maintenanceTransaction(engine, tx =>
          tx.putPage(STALE, { type: 'meeting', title: 'Fallback meeting', compiled_truth: `${BODY} Fallback.`, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const stalePage = (await engine.getPage(STALE, { sourceId: 'default' }))!;
        expect((await runChronicle(engine, ['Fallback event preserved'], false)).written).toBe(1);

        // Materialize destination page row with same content hash and a pending chronicle_page_state row (simulating fallback add)
        await maintenanceTransaction(engine, tx =>
          tx.putPage(
            DEST,
            { type: 'meeting', title: 'Fallback meeting', compiled_truth: `${BODY} Fallback.`, frontmatter: { date: TODAY }, content_hash: stalePage.content_hash! },
            { sourceId: 'default' },
          ),
        );
        const destPage = (await engine.getPage(DEST, { sourceId: 'default' }))!;
        await engine.executeRaw(
          `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger)
           VALUES ('default', $1, $2, $4, $3, 'pending', 'auto')`,
          [destPage.id, stalePage.content_hash!, DEST, CHRONICLE_EXTRACTOR_VERSION],
        );

        await carryRenameIdentity(engine, 'default', STALE, DEST);
        await maintenanceTransaction(engine, tx => tx.softDeletePage(STALE, { sourceId: 'default' }));

        // Extracted row must survive on destPage.id (winning over pending) with updated slug and event_hashes
        const destLedger = await engine.executeRaw<{ page_id: number; slug: string; state: string; event_hashes: string[] }>(
          'SELECT page_id, slug, state, event_hashes FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2',
          ['default', destPage.id],
        );
        expect(destLedger).toHaveLength(1);
        expect(destLedger[0]).toMatchObject({ page_id: destPage.id, slug: DEST, state: 'extracted' });
        expect(
          await engine.executeRaw('SELECT 1 FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2', ['default', stalePage.id]),
        ).toEqual([]);

        // Next chronicle run preserves the fallback-renamed event with zero judge calls and zero retirements
        const afterCarry = await runChronicle(engine, ['Fallback event preserved'], false);
        expect(afterCarry).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        const [ev] = await liveEventRows(engine);
        expect(ev?.depth).toBe(DEST);
        expect(ownsEventPage(ev!, await ownedEventHashes(engine, 'default', destPage.id))).toBe(true);
        expect(await meetingTimelineSummaries(engine, DEST)).toEqual(['Fallback event preserved']);

        // Direct movePageIdReferences also merges distinct chronicle_page_state rows without PK error
        await engine.executeRaw(
          `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger)
           VALUES ('default', $1, 'old-hash-extra', $3, $2, 'skipped', 'auto')`,
          [page.id, NEW, CHRONICLE_EXTRACTOR_VERSION],
        );
        await maintenanceTransaction(engine, tx => movePageIdReferences(tx, page.id, destPage.id));
        const merged = await engine.executeRaw<{ content_hash: string; slug: string }>(
          'SELECT content_hash, slug FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2 AND content_hash = $3',
          ['default', destPage.id, 'old-hash-extra'],
        );
        expect(merged).toEqual([{ content_hash: 'old-hash-extra', slug: DEST }]);
      } finally {
        await close();
      }
    }, 120_000);

    test('managed brain: private meeting rename preserves remote=true isolation and rename-before-first-chronicle leaves zero stale bindings', () =>
      withManagedGit(async ({ engine, ctx, root }) => {
        const PRIV_OLD = 'meetings/private-board-old';
        const PRIV_NEW = 'meetings/private-board-new';
        const EARLY_OLD = 'meetings/unextracted-old';
        const EARLY_NEW = 'meetings/unextracted-new';

        await operationsByName.put_page.handler(ctx, { slug: PRIV_OLD, content: meetingMarkdown('Private Board Sync', `${BODY} Private runway review.`, 'visibility: private\n') });
        await operationsByName.put_page.handler(ctx, { slug: EARLY_OLD, content: meetingMarkdown('Unextracted Sync', `${BODY} Renamed before first chronicle.`) });
        await settleManagedGitEffects(engine);
        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });

        // Rename EARLY_OLD -> EARLY_NEW before any chronicle run has extracted it.
        await gitAsync(root, 'mv', `${EARLY_OLD}.md`, `${EARLY_NEW}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename before first chronicle');
        expect((await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' })).renamed).toBe(1);

        const first = await runChronicle(engine, ['Board runway target confirmed'], true);
        expect(first.retired).toBe(0);
        const eventsBefore = await liveEventRows(engine);
        const privEvBefore = eventsBefore.find(e => e.depth === PRIV_OLD);
        expect(privEvBefore).toBeDefined();

        // Now rename PRIV_OLD -> PRIV_NEW after extraction.
        await gitAsync(root, 'mv', `${PRIV_OLD}.md`, `${PRIV_NEW}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename private meeting');
        expect((await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' })).renamed).toBe(1);

        const after = await runChronicle(engine, [], true);
        expect(after.retired).toBe(0);

        const eventsAfter = await liveEventRows(engine);
        expect(eventsAfter.filter(e => e.depth === PRIV_OLD)).toHaveLength(0);
        const privEvAfter = eventsAfter.find(e => e.slug === privEvBefore!.slug);
        expect(privEvAfter?.depth).toBe(PRIV_NEW);

        // Remote non-owner caller must NOT see the renamed private meeting or its chronicle event.
        const remoteCtx: OperationContext = {
          ...ctx,
          remote: true,
          auth: { token: 'test-token-2', clientId: 'reader-2', principal: { kind: 'oauth_client', id: 'reader-2' }, scopes: ['read'], allowedSources: ['default'] },
        };
        const remoteDay = await operationsByName.chronicle_day.handler(remoteCtx, { date: TODAY }) as Array<{
          event_slug?: string;
          page_slug?: string;
          summary?: string;
        }>;
        const leaked = remoteDay.filter(r =>
          r.event_slug === privEvBefore!.slug || r.page_slug === PRIV_NEW || r.page_slug === PRIV_OLD
          || (r.summary ?? '').includes(PRIV_NEW) || (r.summary ?? '').includes(PRIV_OLD),
        );
        expect(leaked).toHaveLength(0);

        // EARLY_NEW has a live generation and EARLY_OLD has zero rows.
        expect(
          await engine.executeRaw("SELECT state FROM derived_generations WHERE source_id = 'default' AND kind = 'chronicle_event' AND owner_key = $1", [`depth:${EARLY_OLD}`]),
        ).toEqual([]);
        expect(
          await engine.executeRaw<{ state: string }>(
            "SELECT state FROM derived_generations WHERE source_id = 'default' AND kind = 'chronicle_event' AND owner_key = $1",
            [`depth:${EARLY_NEW}`],
          ),
        ).toEqual([{ state: 'live' }]);
      }), 120_000);

    test('renaming onto a soft-deleted tombstone with unretired events retires only tombstone events and preserves live renamed page events', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        const TOMBSTONE = 'meetings/tombstone-target';
        const LIVE_SRC = 'meetings/live-mover';
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage(TOMBSTONE, { type: 'meeting', title: 'Tombstone Meeting', compiled_truth: `${BODY} Tombstone.`, frontmatter: { date: TODAY } }, { sourceId: 'default' });
          await tx.putPage(LIVE_SRC, { type: 'meeting', title: 'Live Mover', compiled_truth: `${BODY} Live mover.`, frontmatter: { date: TODAY } }, { sourceId: 'default' });
        });

        await engine.executeRaw(
          "UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'",
        );
        const judge: ChronicleJudge = async (input) => {
          const what = input.title.includes('Tombstone') ? 'Tombstone commitment' : 'Live mover commitment';
          return { events: [{ when: TODAY, who: ['people/alice-example'], what, kind: 'commitment' }] };
        };
        const initial = await runPhaseChronicle(engine, { judge });
        expect((initial.details as unknown as Record<string, number>).events_written).toBe(2);

        const before = await liveEventRows(engine);
        const tombstoneEv = before.find(e => e.depth === TOMBSTONE)!;
        const liveEv = before.find(e => e.depth === LIVE_SRC)!;
        expect(tombstoneEv).toBeDefined();
        expect(liveEv).toBeDefined();

        // Soft-delete TOMBSTONE before chronicle runs originGone().
        await maintenanceTransaction(engine, tx => tx.softDeletePage(TOMBSTONE, { sourceId: 'default' }));

        // Rename LIVE_SRC onto TOMBSTONE via renamePageOntoSlug (moves tombstone to ~purged-<id>, then moves LIVE_SRC in).
        const { renamePageOntoSlug } = await import('../src/commands/sync/rename-collision.ts');
        const outcome = await renamePageOntoSlug(engine, {
          sourceId: 'default',
          oldSlug: LIVE_SRC,
          newSlug: TOMBSTONE,
          to: `${TOMBSTONE}.md`,
        });
        expect(outcome).toBe('renamed');

        // Next chronicle run must retire ONLY the tombstone's orphaned event and keep LIVE_SRC's event live.
        const sweep = await runChronicle(engine, [], false);
        expect(sweep.retired).toBe(1);

        const surviving = await liveEventRows(engine);
        expect(surviving.map(e => e.slug)).toEqual([liveEv.slug]);
        expect(surviving[0]?.depth).toBe(TOMBSTONE);
        const [tombstoneDeleted] = await engine.executeRaw<{ deleted_at: string | null }>(
          "SELECT deleted_at::text FROM pages WHERE source_id = 'default' AND slug = $1",
          [tombstoneEv.slug],
        );
        expect(tombstoneDeleted?.deleted_at).not.toBeNull();
      } finally {
        await close();
      }
    }, 120_000);

    test('multi-source isolation: renaming a slug in source-a leaves identical slug bindings in source-b untouched', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        const SLUG = 'meetings/weekly-sync';
        const RENAMED = 'meetings/weekly-sync-a';
        await engine.executeRaw(
          "INSERT INTO sources (id, name, local_path) VALUES ('source-a', 'Source A', '/tmp/sa'), ('source-b', 'Source B', '/tmp/sb') ON CONFLICT (id) DO NOTHING",
        );
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage(SLUG, { type: 'meeting', title: 'Weekly Sync A', compiled_truth: `${BODY} Source A.`, frontmatter: { date: TODAY } }, { sourceId: 'source-a' });
          await tx.putPage(SLUG, { type: 'meeting', title: 'Weekly Sync B', compiled_truth: `${BODY} Source B.`, frontmatter: { date: TODAY } }, { sourceId: 'source-b' });
        });

        await engine.executeRaw(
          "UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'",
        );
        const judge: ChronicleJudge = async (input) => ({
          events: [{ when: TODAY, who: ['people/alice-example'], what: `Commitment for ${input.title}`, kind: 'commitment' }],
        });
        await runPhaseChronicle(engine, { judge });

        await maintenanceTransaction(engine, tx => tx.updateSlug(SLUG, RENAMED, { sourceId: 'source-a' }));

        expect(
          await engine.executeRaw<{ owner_key: string }>(
            "SELECT owner_key FROM derived_generations WHERE source_id = 'source-a' AND kind = 'chronicle_event' AND state = 'live'",
          ),
        ).toEqual([{ owner_key: `depth:${RENAMED}` }]);
        expect((await liveEventRows(engine, 'source-a')).map(e => e.depth)).toEqual([RENAMED]);

        expect(
          await engine.executeRaw<{ owner_key: string }>(
            "SELECT owner_key FROM derived_generations WHERE source_id = 'source-b' AND kind = 'chronicle_event' AND state = 'live'",
          ),
        ).toEqual([{ owner_key: `depth:${SLUG}` }]);
        expect((await liveEventRows(engine, 'source-b')).map(e => e.depth)).toEqual([SLUG]);
      } finally {
        await close();
      }
    }, 120_000);
  });
}
