/**
 * #13022 clean-room regression: a renamed page keeps its Life Chronicle events and timeline rows.
 *
 * The rename moves the page's `chronicle_page_state.slug` and its `depth:<slug>` event generations, leaves the
 * ledger's dates and the `life/events/*` pages as they are, and readers resolve a renamed `event.depth` through
 * `slug_aliases` and `slug_rename_history`. Covers managed and classic brains, fallback renames, reused, deleted
 * and purged slugs, held results, brains whose schema predates the tables, and remote privacy after a rename.
 *
 * Runs on PGLite by default and on PostgreSQL 16 when `DATABASE_URL` is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { performSync } from '../src/commands/sync.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { derivedVisibilityCheck } from '../src/commands/doctor/checks/derived-visibility.ts';
import { scanBeliefDrift } from '../src/core/belief/coverage-report.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { recordOnTracker } from '../src/core/ai/budget-record.ts';
import { configureGateway, getCurrentBudgetTracker, resetGateway } from '../src/core/ai/gateway.ts';
import { campaignSpentUsd, queueCampaignRow } from '../src/core/chronicle/campaign.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../src/core/chronicle/contract.ts';
import type { ChronicleJudge, ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import {
  CHRONICLE_EVENT_KIND,
  eventHashesAsWritten,
  ownedEventHashes,
  ownsEventPage,
  verifiedChronicleRetirement,
} from '../src/core/generations/adapters/chronicle-events.ts';
import { EXTRACTED_FACTS_KIND, publishExtractedFacts } from '../src/core/generations/adapters/extracted-facts.ts';
import { moveChronicleGenerations } from '../src/core/engine-sql/rename-derived-bindings.ts';
import { pageIdentityHash } from '../src/core/generations/adapters/page.ts';
import { generationsRepair } from '../src/core/generations/repair.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { rebuildPendingPageProjections } from '../src/core/page-state/projections.ts';
import { moveSlugBindings } from '../src/core/page-state/rename-alias.ts';
import { dependentsSql } from '../src/core/repair/private-labels.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renameIdentityRepair } from '../src/core/repair/rename-identity.ts';
import { visibilityRepair } from '../src/core/repair/visibility.ts';
import { __resetPrivateVisibilityCacheForTests, privatePagesFilterForCaller, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { relowerClaimedRows, runTrustBackfill } from '../src/core/trust/backfill.ts';
import { CHRONICLE_CAPTURED_VIA } from '../src/core/trust/channel.ts';
import { liftClaimedSources, recordSourceClaims } from '../src/core/trust/claim.ts';
import { WRITE_GATE_SCAN_BASELINE_KEY } from '../src/core/write-gate-schema.ts';
import { WRITE_MAP } from '../src/shadow/write-map.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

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
    knowledge_revision: string;
    text_projection_revision: string | null;
    trust_tier: string;
    depth: string | null;
    what: string | null;
  }>(
    `SELECT id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash,
            knowledge_revision::text AS knowledge_revision,
            text_projection_revision::text AS text_projection_revision,
            trust_tier, frontmatter->'event'->>'depth' AS depth, frontmatter->'event'->>'what' AS what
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

function localOpCtx(engine: BrainEngine, remote = false): OperationContext {
  return {
    engine,
    remote,
    sourceId: 'default',
    config: { engine: 'pglite', embedding_disabled: true },
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
    ...(remote
      ? { auth: { token: 'test-token-remote', clientId: 'reader-remote', principal: { kind: 'oauth_client', id: 'reader-remote' }, scopes: ['read'], allowedSources: ['default'] } }
      : {}),
  } as unknown as OperationContext;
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
      __resetPrivateVisibilityCacheForTests();
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        await pg.engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        return pg;
      }
      await resetPgliteState(sharedPglite!);
      await sharedPglite!.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      return { engine: sharedPglite!, close: async () => undefined };
    }

    test('managed brain: single and double Git rename preserve events, timeline, belief certification, searchability, trust, remote reads, and later edit + delete', () =>
      withManagedGit(async ({ engine, ctx, root }) => {
        __resetPrivateVisibilityCacheForTests();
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
        const revBefore = eventsBefore.map(e => e.knowledge_revision);
        const hashBefore = eventsBefore.map(e => e.content_hash);

        // First Git rename + sync
        await gitAsync(root, 'mv', `${OLD}.md`, `${MID}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename meeting once');
        const sync1 = await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        expect(sync1.renamed).toBe(1);
        const pageAfter1 = (await engine.getPage(MID, { sourceId: 'default' }))!;
        expect(pageAfter1.id).toBe(initialPage.id);

        // Event pages are untouched on rename: zero belief drift, sealed text projection preserved
        const drift1 = await scanBeliefDrift(engine, 'default');
        expect(drift1.drifted).toEqual([]);
        const eventsAfter1 = await liveEventRows(engine);
        expect(eventsAfter1.map(e => e.knowledge_revision)).toEqual(revBefore);
        expect(eventsAfter1.map(e => e.content_hash)).toEqual(hashBefore);
        expect(eventsAfter1.map(e => e.trust_tier)).toEqual(trustBefore);
        expect(eventsAfter1.every(e => e.text_projection_revision === e.knowledge_revision)).toBe(true);

        // Next default-ON chronicle phase must NOT retire events or call the judge
        const afterRename1 = await runChronicle(engine, TWO_EVENTS, true);
        expect(afterRename1).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        expect((await liveEventRows(engine)).map(e => e.what)).toEqual(TWO_EVENTS);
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

        // Verify remote=true read surface sees preserved timeline, get_page, and search after rename
        const remoteCtx: OperationContext = {
          ...ctx,
          remote: true,
          auth: { token: 'test-token-1', clientId: 'reader-1', principal: { kind: 'oauth_client', id: 'reader-1' }, scopes: ['read'], allowedSources: ['default'] },
        };
        const dayRows = await operationsByName.chronicle_day.handler(remoteCtx, { date: TODAY }) as Array<{ summary?: string }>;
        expect(dayRows).toHaveLength(2);
        const daySummaries = dayRows.map(e => e.summary ?? '').sort();
        expect(daySummaries[0]).toContain(TWO_EVENTS[0]!);
        expect(daySummaries[1]).toContain(TWO_EVENTS[1]!);
        expect(daySummaries.every(s => s.includes(MID))).toBe(true);

        const remotePage = await operationsByName.get_page.handler(remoteCtx, { slug: eventsAfter1[0]!.slug }) as { slug: string };
        expect(remotePage.slug).toBe(eventsAfter1[0]!.slug);
        const remoteSearch = await operationsByName.search.handler(remoteCtx, { query: 'beta launch window' }) as Array<{ slug: string }>;
        expect(remoteSearch.map(h => h.slug)).toContain(eventsAfter1[0]!.slug);

        // Second Git rename + sync
        await gitAsync(root, 'mv', `${MID}.md`, `${FINAL}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename meeting twice');
        const sync2 = await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        expect(sync2.renamed).toBe(1);
        expect((await scanBeliefDrift(engine, 'default')).drifted).toEqual([]);
        const afterRename2 = await runChronicle(engine, TWO_EVENTS, true);
        expect(afterRename2).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        expect(await meetingTimelineSummaries(engine, FINAL)).toEqual(TWO_EVENTS);
        expect((await operationsByName.get_page.handler(remoteCtx, { slug: eventsAfter1[0]!.slug }) as { slug: string }).slug).toBe(eventsAfter1[0]!.slug);

        // Round-trip normalize one event via put_page (#11370 compatibility), then edit meeting and re-extract
        const eventsAfter2 = await liveEventRows(engine);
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
        const postEditEvents = await liveEventRows(engine);
        expect(postEditEvents.map(e => e.what)).toEqual(updatedEvents);
        expect(postEditEvents.map(e => e.depth)).toEqual([FINAL, FINAL]);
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

    test('classic (unmanaged) brain: Git rename preserves events, timeline, keyword searchability (sealed text projection), and zero belief drift', async () => {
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

        const uniqueEvent = 'ZephyrProtocolAlpha milestone approved by Alice Example';
        const extract = await runChronicle(engine, [uniqueEvent, TWO_EVENTS[1]!], false);
        expect(extract).toEqual({ judged: 1, written: 2, retired: 0, calls: 1 });
        // Seal event text projections once before rename (as indexing/import does), then NEVER rebuild after rename
        await rebuildPendingPageProjections(engine, 100);
        const eventsBefore = await liveEventRows(engine);
        const searchBefore = await engine.searchKeyword('ZephyrProtocolAlpha', { limit: 10, sourceIds: ['default'] });
        expect(searchBefore.map(r => r.slug)).toContain(eventsBefore.find(e => e.what === uniqueEvent)!.slug);

        await gitAsync(root, 'mv', 'meetings/classic-sync.md', 'meetings/classic-renamed.md');
        await gitAsync(root, 'commit', '-q', '-m', 'Rename classic meeting');
        const syncRes = await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default', concurrency: 1 });
        expect(syncRes.renamed).toBe(1);
        const pageAfter = (await engine.getPage('meetings/classic-renamed', { sourceId: 'default' }))!;
        expect(pageAfter.id).toBe(pageBefore.id);

        // Event pages stay sealed and searchable immediately after rename (zero projection unsealing or belief drift)
        const eventsAfter = await liveEventRows(engine);
        expect(eventsAfter.every(e => e.text_projection_revision === e.knowledge_revision)).toBe(true);
        const searchAfter = await engine.searchKeyword('ZephyrProtocolAlpha', { limit: 10, sourceIds: ['default'] });
        expect(searchAfter.map(r => r.slug)).toContain(eventsBefore.find(e => e.what === uniqueEvent)!.slug);
        const remoteHits = await operationsByName.search.handler(localOpCtx(engine, true), { query: 'ZephyrProtocolAlpha' }) as Array<{ slug: string }>;
        expect(remoteHits.map(r => r.slug)).toContain(eventsBefore.find(e => e.what === uniqueEvent)!.slug);
        expect((await scanBeliefDrift(engine, 'default')).drifted).toEqual([]);

        const afterRename = await runChronicle(engine, [uniqueEvent, TWO_EVENTS[1]!], false);
        expect(afterRename).toEqual({ judged: 0, written: 0, retired: 0, calls: 0 });
        expect((await liveEventRows(engine)).map(e => e.what)).toEqual([TWO_EVENTS[1]!, uniqueEvent]);
        expect(await meetingTimelineSummaries(engine, 'meetings/classic-renamed')).toEqual([TWO_EVENTS[1]!, uniqueEvent]);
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

        // Deleting renamed classic meeting retires its events cleanly even though event.depth holds the original slug
        await gitAsync(root, 'rm', 'meetings/classic-renamed.md');
        await gitAsync(root, 'commit', '-q', '-m', 'Delete renamed classic meeting');
        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default', concurrency: 1 });
        const afterDelete = await runChronicle(engine, [], false);
        expect(afterDelete.retired).toBe(2);
        expect(await liveEventRows(engine)).toEqual([]);
      } finally {
        await close();
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);

    test('repair generations --kind chronicle_event --mode restore works after rename for kept, retired, and added/modified events', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        const OLD = 'meetings/restore-old';
        const NEW = 'meetings/restore-new';

        // Gen 1: three events on OLD (kept, retired-in-gen2, and replaced-in-gen2)
        await maintenanceTransaction(engine, tx =>
          tx.putPage(OLD, { type: 'meeting', title: 'Restore test', compiled_truth: `${BODY} Gen 1.`, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const keepEv = 'Alice Example kept commitment from gen one';
        const retireEv = 'Bob Example retired commitment from gen one';
        const modEvV1 = 'Charlie Example signed initial milestone v1';
        const gen1Judge: ChronicleJudge = async () => ({
          events: [
            { when: TODAY, who: ['people/alice-example'], what: keepEv, kind: 'commitment' },
            { when: TODAY, who: ['people/bob-example'], what: retireEv, kind: 'decision' },
            { when: TODAY, who: ['people/charlie-example'], what: modEvV1, kind: 'milestone', where: 'hq' },
          ],
        });
        await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'");
        expect(((await runPhaseChronicle(engine, { judge: gen1Judge })).details as unknown as Record<string, number>).events_written).toBe(3);

        // Gen 2: edit OLD -> keepEv unchanged, retireEv retired, modEvV1 replaced by new milestone + added event
        await maintenanceTransaction(engine, tx =>
          tx.putPage(OLD, { type: 'meeting', title: 'Restore test', compiled_truth: `${BODY} Gen 2 edited.`, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const modEvV2 = 'Charlie Example updated milestone v2';
        const addedEv = 'Dana Example joined beta launch';
        const gen2Judge: ChronicleJudge = async () => ({
          events: [
            { when: TODAY, who: ['people/alice-example'], what: keepEv, kind: 'commitment' },
            { when: TODAY, who: ['people/charlie-example'], what: modEvV2, kind: 'milestone', where: 'hq' },
            { when: TODAY, who: ['people/dana-example'], what: addedEv, kind: 'commitment' },
          ],
        });
        await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'");
        expect(((await runPhaseChronicle(engine, { judge: gen2Judge })).details as unknown as Record<string, number>).events_written).toBe(3);

        // Rename OLD -> NEW after Gen 2 is live and Gen 1 is superseded
        expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: OLD, newSlug: NEW, to: `${NEW}.md` })).toBe('renamed');

        // Preview and apply restore back to Gen 1 on NEW: zero refused, zero generation_live_conflict
        const scope = { brain_id: 'test', source_ids: ['default'] };
        const preview = await generationsRepair.plan(engine, scope, null, {
          apply: false,
          generations: { kind: CHRONICLE_EVENT_KIND, mode: 'restore', key: `depth:${NEW}` },
        });
        expect(preview.residuals).toEqual({ keys: 1, refused: 0 });
        expect(preview.items).toHaveLength(1);

        const approved = await generationsRepair.plan(engine, scope, null, {
          apply: true,
          expect: preview.preview_hash,
          generations: { kind: CHRONICLE_EVENT_KIND, mode: 'restore', key: `depth:${NEW}` },
        });
        const outcome = await generationsRepair.apply(localOpCtx(engine, false), approved.items[0]!);
        expect(outcome).toMatchObject({ applied: true, outcome: 'restored' });

        // All three Gen 1 events are live again and projected onto NEW's timeline; Gen 2-only events retired
        expect((await liveEventRows(engine)).map(e => e.what)).toEqual([keepEv, retireEv, modEvV1]);
        expect(await meetingTimelineSummaries(engine, NEW)).toEqual([keepEv, retireEv, modEvV1]);
      } finally {
        await close();
      }
    }, 120_000);

    test('held results are dropped on both slugs, and a generation a gone page left at the new slug is parked where no page can own it', async () => {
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

        // What a purged page left at REUSED (live and held), and a held result at OLD.
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal)
           VALUES
             ('default', 'chronicle_event', $1, 3, 'live', 'stale-live-chronicle', NULL, 'hash-stale-c', NULL, NULL, NULL),
             ('default', 'chronicle_event', $1, 2, 'superseded', 'stale-old-chronicle', NULL, 'hash-stale-o', NULL, NULL, NULL),
             ('default', 'chronicle_event', $1, 0, 'held', 'stale-held-chronicle', 'hold-stale-c', 'hash-stale-ch', 'shrunk', '{"owned":2}'::jsonb, '[]'::jsonb),
             ('default', 'chronicle_event', $2, 0, 'held', 'moving-held-chronicle', 'hold-moving-c', 'hash-moving-ch', 'shrunk', '{"owned":2}'::jsonb, '[]'::jsonb)`,
          [`depth:${REUSED}`, `depth:${OLD}`],
        );

        const outcome = await renamePageOntoSlug(engine, {
          sourceId: 'default',
          oldSlug: OLD,
          newSlug: REUSED,
          to: `${REUSED}.md`,
        });
        expect(outcome).toBe('renamed');

        const rows = await engine.executeRaw<{ owner_key: string; state: string; operation_id: string }>(
          "SELECT owner_key, state, operation_id FROM derived_generations WHERE source_id = 'default' AND kind = 'chronicle_event' ORDER BY id",
        );
        expect(rows.filter(r => r.state === 'held')).toEqual([]);
        expect(rows.filter(r => r.owner_key === `depth:${REUSED}`)).toEqual([expect.objectContaining({ state: 'live' })]);
        const parked = rows.filter(r => r.operation_id.startsWith('stale-'));
        expect(parked.map(r => r.state)).toEqual(['live', 'superseded']);
        expect(new Set(parked.map(r => r.owner_key)).size).toBe(1);
        expect(parked[0]!.owner_key).toStartWith(`depth:${REUSED}~displaced-`);
        expect(rows).toHaveLength(3);

        // release-held on REUSED must succeed cleanly (0 stale holds, never throwing generation_live_conflict)
        const releasePreview = await generationsRepair.plan(engine, { brain_id: 'test', source_ids: ['default'] }, null, {
          apply: false,
          generations: { kind: CHRONICLE_EVENT_KIND, mode: 'release-held', key: `depth:${REUSED}` },
        });
        expect(releasePreview.items).toEqual([]);

        // Subsequent chronicle phase preserves active's events at REUSED
        const nextRun = await runChronicle(engine, TWO_EVENTS, false);
        expect(nextRun.retired).toBe(0);
        expect((await engine.getPage(REUSED, { sourceId: 'default' }))!.id).toBe(active.id);
      } finally {
        await close();
      }
    }, 120_000);

    test('retired historical events and operator-edited events remain untouched and protected across rename and subsequent re-extraction', async () => {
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

        // 2. New meeting takes OLD after purge and extracts 2 live events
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

        // Retired historical event is untouched
        const [histAfter] = await engine.executeRaw<{ depth: string; content_hash: string; deleted: boolean }>(
          "SELECT frontmatter->'event'->>'depth' AS depth, content_hash, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = $1",
          [histEvent!.id],
        );
        expect(histAfter).toEqual(histBefore);

        // Operator-edited event is untouched (never re-stamped with extractor hash)
        const manualAfter = (await engine.getPage(manualEv.slug, { sourceId: 'default' }))!;
        expect(manualAfter.content_hash).toBe(manualBefore.content_hash);
        expect(manualAfter.compiled_truth).toBe(manualBefore.compiled_truth);

        // Deleting NEW retires ONLY ownedEv; operator-edited manualEv stays live and untouched!
        await maintenanceTransaction(engine, tx => tx.softDeletePage(NEW, { sourceId: 'default' }));
        const afterDelete = await runChronicle(engine, [], false);
        expect(afterDelete.retired).toBe(1);
        const remaining = await liveEventRows(engine);
        expect(remaining.map(e => e.slug)).toEqual([manualEv.slug]);
        expect(remaining[0]!.compiled_truth).toBe(manualBefore.compiled_truth);
        expect((await engine.getPage(ownedEv.slug, { sourceId: 'default' }))).toBeNull();
      } finally {
        await close();
      }
    }, 120_000);

    test('privacy parity (#8920): private rename stays hidden even if a world page reuses oldSlug; world rename flipped to private hides remotely and flags doctor + repair visibility', () =>
      withManagedGit(async ({ engine, ctx, root }) => {
        __resetPrivateVisibilityCacheForTests();
        const PRIV_OLD = 'meetings/private-board-old';
        const PRIV_NEW = 'meetings/private-board-new';
        const WORLD_OLD = 'meetings/public-roadmap-old';
        const WORLD_NEW = 'meetings/public-roadmap-new';

        await operationsByName.put_page.handler(ctx, { slug: PRIV_OLD, content: meetingMarkdown('Private Board Sync', `${BODY} SecretRunwayToken.`, 'visibility: private\n') });
        await operationsByName.put_page.handler(ctx, { slug: WORLD_OLD, content: meetingMarkdown('Public Roadmap Sync', `${BODY} PublicRoadmapToken.`, 'visibility: world\n') });
        await settleManagedGitEffects(engine);
        await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });

        await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'");
        const judge: ChronicleJudge = async (input) => ({
          events: [{ when: TODAY, who: ['people/alice-example'], what: input.title.includes('Private') ? 'SecretBoardRunway confirmed' : 'PublicRoadmapShip confirmed', kind: 'decision' }],
        });
        const first = await runPhaseChronicle(engine, { judge });
        await settleManagedGitEffects(engine);
        expect((first.details as unknown as Record<string, number>).events_written).toBe(2);

        const eventsBefore = await liveEventRows(engine);
        const privEv = eventsBefore.find(e => e.depth === PRIV_OLD)!;
        const worldEv = eventsBefore.find(e => e.depth === WORLD_OLD)!;
        expect(privEv).toBeDefined();
        expect(worldEv).toBeDefined();

        // Rename both meetings
        await gitAsync(root, 'mv', `${PRIV_OLD}.md`, `${PRIV_NEW}.md`);
        await gitAsync(root, 'mv', `${WORLD_OLD}.md`, `${WORLD_NEW}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'Rename private and world meetings');
        expect((await performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' })).renamed).toBe(2);

        // #8920 attack: create a brand-new WORLD page at PRIV_OLD!
        await operationsByName.put_page.handler(ctx, { slug: PRIV_OLD, content: meetingMarkdown('Decoy Public Meeting', `${BODY} Public decoy.`, 'visibility: world\n') });
        await settleManagedGitEffects(engine);

        const remoteCtx: OperationContext = {
          ...ctx,
          remote: true,
          auth: { token: 'test-token-priv', clientId: 'reader-priv', principal: { kind: 'oauth_client', id: 'reader-priv' }, scopes: ['read'], allowedSources: ['default'] },
        };

        // Private meeting's event MUST stay hidden from remote get_page, search, and chronicle_day even with a world decoy at PRIV_OLD
        await expect(operationsByName.get_page.handler(remoteCtx, { slug: privEv.slug })).rejects.toThrow();
        const privSearch = await operationsByName.search.handler(remoteCtx, { query: 'SecretBoardRunway' }) as Array<{ slug: string }>;
        expect(privSearch.map(r => r.slug)).not.toContain(privEv.slug);
        const remoteDay = await operationsByName.chronicle_day.handler(remoteCtx, { date: TODAY }) as Array<{ summary?: string; page_slug?: string; event_slug?: string }>;
        expect(remoteDay.filter(r => (r.summary ?? '').includes('SecretBoardRunway'))).toHaveLength(0);

        // Renamed world meeting's event IS readable remotely and has 0 looser_events in doctor
        expect((await operationsByName.get_page.handler(remoteCtx, { slug: worldEv.slug }) as { slug: string }).slug).toBe(worldEv.slug);
        expect(((await derivedVisibilityCheck(engine, 'default')).details as { looser_events: number }).looser_events).toBe(0);

        // Now flip WORLD_NEW to visibility: private -> remote reads IMMEDIATELY hide worldEv AND doctor + repair visibility flag it!
        const worldNewSnap = (await engine.readPageSnapshot(WORLD_NEW, { sourceId: 'default' }))!;
        await operationsByName.put_page.handler(ctx, {
          slug: WORLD_NEW,
          content: meetingMarkdown('Public Roadmap Sync', `${BODY} PublicRoadmapToken.`, 'visibility: private\n'),
          expected_revision: worldNewSnap.revision,
        });
        await settleManagedGitEffects(engine);

        await expect(operationsByName.get_page.handler(remoteCtx, { slug: worldEv.slug })).rejects.toThrow();
        expect(((await derivedVisibilityCheck(engine, 'default')).details as { looser_events: number }).looser_events).toBe(1);
        const visPlan = await visibilityRepair.plan(engine, { brain_id: 'test', source_ids: ['default'] }, null, { apply: false, driftClass: 'events' });
        expect(visPlan.items.map(i => i.slug)).toContain(worldEv.slug);

        // #8920 purge-carry check: if a world decoy reuses WORLD_OLD while WORLD_NEW is private,
        // dependentsSql('remove') for purging WORLD_NEW must still catch worldEv so origin-carry stamps it private.
        await operationsByName.put_page.handler(ctx, { slug: WORLD_OLD, content: meetingMarkdown('Decoy Roadmap', 'Public decoy at reused slug.', 'visibility: world\n') });
        await settleManagedGitEffects(engine);
        await expect(operationsByName.get_page.handler(remoteCtx, { slug: worldEv.slug })).rejects.toThrow();
        const purgeDeps = await engine.executeRaw<{ id: number; cleared_id: number; category: string }>(
          dependentsSql('remove'),
          [[Number(worldNewSnap.page.id)], ['default'], [WORLD_NEW], ['']],
        );
        expect(purgeDeps).toContainEqual({ id: Number(worldEv.id), cleared_id: Number(worldNewSnap.page.id), category: 'life_chronicle' });
      }), 180_000);

    describe('pre-v248 schema compatibility', () => {
      let legacyEng: BrainEngine;
      let teardownLegacy: () => Promise<void>;
      beforeAll(async () => {
        if (backend === 'postgres') {
          const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
          legacyEng = pg.engine;
          teardownLegacy = pg.close;
        } else {
          const pgl = new PGLiteEngine();
          await pgl.connect({});
          await pgl.initSchema();
          legacyEng = pgl;
          teardownLegacy = () => pgl.disconnect();
        }
      }, 120_000);
      afterAll(async () => {
        await teardownLegacy();
      });

      test('moveSlugBindings succeeds when derived_generations, chronicle_page_state, and pages.body_storage/body_bytes do not exist', async () => {
        await legacyEng.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await maintenanceTransaction(legacyEng, tx =>
          tx.putPage('notes/legacy-old', { type: 'note', title: 'Legacy', compiled_truth: 'Pre-v248 body.' }, { sourceId: 'default' }),
        );
        for (const ddl of [
          'DROP TABLE IF EXISTS derived_generation_activations CASCADE',
          'DROP TABLE IF EXISTS derived_generation_attempts CASCADE',
          'DROP TABLE IF EXISTS derived_generation_items CASCADE',
          'DROP TABLE IF EXISTS derived_generations CASCADE',
          'DROP TABLE IF EXISTS chronicle_page_state CASCADE',
          'ALTER TABLE pages DROP COLUMN IF EXISTS body_storage CASCADE',
          'ALTER TABLE pages DROP COLUMN IF EXISTS body_bytes CASCADE',
        ]) {
          await legacyEng.executeRaw(ddl);
        }
        await expect(
          maintenanceTransaction(legacyEng, tx => moveSlugBindings(tx, 'default', 'notes/legacy-old', 'notes/legacy-new')),
        ).resolves.toBeUndefined();
      }, 120_000);
    });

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
        expect(
          await engine.executeRaw<{ slug: string }>(
            "SELECT slug FROM chronicle_page_state WHERE source_id = 'source-a' AND state = 'extracted'",
          ),
        ).toEqual([{ slug: RENAMED }]);

        expect(
          await engine.executeRaw<{ owner_key: string }>(
            "SELECT owner_key FROM derived_generations WHERE source_id = 'source-b' AND kind = 'chronicle_event' AND state = 'live'",
          ),
        ).toEqual([{ owner_key: `depth:${SLUG}` }]);
        expect(
          await engine.executeRaw<{ slug: string }>(
            "SELECT slug FROM chronicle_page_state WHERE source_id = 'source-b' AND state = 'extracted'",
          ),
        ).toEqual([{ slug: SLUG }]);
      } finally {
        await close();
      }
    }, 120_000);

    test('privacy parity: reused depth slug fail-closed, moved_to derived_from declared lineage, and dependentsSql clear/remove across renames', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        __resetPrivateVisibilityCacheForTests();
        const remoteVisible = async (slug: string): Promise<boolean> => {
          const filter = withCallerAccess(
            { remotePolicy: { privacyRelaxed: false, restricted: true } },
            () => privatePagesFilterForCaller('p'),
          );
          const rows = await engine.executeRaw<{ slug: string }>(
            `SELECT p.slug FROM pages p WHERE p.source_id = 'default' AND p.slug = $1 AND ${filter}`,
            [slug],
          );
          return rows.length > 0;
        };

        await maintenanceTransaction(engine, async tx => {
          // 1a. Reused depth slug: private depth moved old->new, then world decoy takes old (dropping rename alias).
          await tx.putPage('meetings/reused-priv-old', { type: 'meeting', title: 'Secret', compiled_truth: BODY, frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
          await tx.putPage('life/events/ev-reused-priv', { type: 'event', title: 'Ev 1', compiled_truth: 'ev1', frontmatter: { visibility: 'world', captured_via: 'life-chronicle:meeting', event: { depth: 'meetings/reused-priv-old' } } }, { sourceId: 'default' });
          await tx.updateSlug('meetings/reused-priv-old', 'meetings/reused-priv-new', { sourceId: 'default' });
          await tx.executeRaw("DELETE FROM slug_aliases WHERE source_id = 'default' AND alias_slug = 'meetings/reused-priv-old'");
          await tx.putPage('meetings/reused-priv-old', { type: 'meeting', title: 'World Decoy', compiled_truth: BODY, frontmatter: { visibility: 'world' } }, { sourceId: 'default' });

          // 1b. Reverse reused depth slug: world page moves old->new (alias intact), then NEW private page takes old.
          await tx.putPage('meetings/reused-rev-old', { type: 'meeting', title: 'World Orig', compiled_truth: BODY, frontmatter: { visibility: 'world' } }, { sourceId: 'default' });
          await tx.updateSlug('meetings/reused-rev-old', 'meetings/reused-rev-new', { sourceId: 'default' });
          await tx.putPage('meetings/reused-rev-old', { type: 'meeting', title: 'New Private At Old', compiled_truth: BODY, frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
          await tx.putPage('life/events/ev-reused-rev', { type: 'event', title: 'Ev 1b', compiled_truth: 'ev1b', frontmatter: { visibility: 'world', captured_via: 'life-chronicle:meeting', event: { depth: 'meetings/reused-rev-old' } } }, { sourceId: 'default' });

          // 2. moved_to derived_from private declared lineage (both active rename alias and decoy reuse).
          await tx.putPage('secrets/root-priv', { type: 'note', title: 'Root Secret', compiled_truth: 'classified', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
          await tx.putPage('meetings/lineage-old', { type: 'meeting', title: 'Derived', compiled_truth: BODY, frontmatter: { visibility: 'world', derived_from: ['secrets/root-priv'] } }, { sourceId: 'default' });
          await tx.putPage('life/events/ev-lineage-renamed', { type: 'event', title: 'Ev 2', compiled_truth: 'ev2', frontmatter: { visibility: 'world', captured_via: 'life-chronicle:meeting', event: { depth: 'meetings/lineage-old' } } }, { sourceId: 'default' });
          await tx.updateSlug('meetings/lineage-old', 'meetings/lineage-new', { sourceId: 'default' });

          await tx.putPage('meetings/lineage-decoy-old', { type: 'meeting', title: 'Derived 2', compiled_truth: BODY, frontmatter: { visibility: 'world', derived_from: ['secrets/root-priv'] } }, { sourceId: 'default' });
          await tx.putPage('life/events/ev-lineage-decoy', { type: 'event', title: 'Ev 3', compiled_truth: 'ev3', frontmatter: { visibility: 'world', captured_via: 'life-chronicle:meeting', event: { depth: 'meetings/lineage-decoy-old' } } }, { sourceId: 'default' });
          await tx.updateSlug('meetings/lineage-decoy-old', 'meetings/lineage-decoy-new', { sourceId: 'default' });
          await tx.putPage('meetings/lineage-decoy-old', { type: 'meeting', title: 'World Decoy 2', compiled_truth: BODY, frontmatter: { visibility: 'world' } }, { sourceId: 'default' });

          // 3. Direct renamed private depth page for clear dependents test.
          await tx.putPage('meetings/clear-old', { type: 'meeting', title: 'Clear Me', compiled_truth: BODY, frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
          await tx.putPage('life/events/ev-clear', { type: 'event', title: 'Ev 4', compiled_truth: 'ev4', frontmatter: { visibility: 'world', captured_via: 'life-chronicle:meeting', event: { depth: 'meetings/clear-old' } } }, { sourceId: 'default' });
          await tx.updateSlug('meetings/clear-old', 'meetings/clear-new', { sourceId: 'default' });
        });

        expect(await remoteVisible('life/events/ev-reused-priv')).toBe(false);
        expect(await remoteVisible('life/events/ev-reused-rev')).toBe(false);
        expect(await remoteVisible('life/events/ev-lineage-renamed')).toBe(false);
        expect(await remoteVisible('life/events/ev-lineage-decoy')).toBe(false);
        expect(await remoteVisible('life/events/ev-clear')).toBe(false);

        // dependentsSql('clear') reports ev-clear when clearing visibility on meetings/clear-new
        const clearTarget = (await engine.getPage('meetings/clear-new', { sourceId: 'default' }))!;
        const clearEvent = (await engine.getPage('life/events/ev-clear', { sourceId: 'default' }))!;
        const clearDeps = await engine.executeRaw<{ id: number; cleared_id: number; category: string }>(
          dependentsSql('clear'),
          [[clearTarget.id], ['default'], ['meetings/clear-new'], ['visibility']],
        );
        expect(clearDeps.some(d => Number(d.id) === clearEvent.id && Number(d.cleared_id) === clearTarget.id && d.category === 'life_chronicle')).toBe(true);

        // dependentsSql('remove') reports ev-lineage-renamed when removing secrets/root-priv (via renamed derived_from depth meetings/lineage-new)
        const secretRoot = (await engine.getPage('secrets/root-priv', { sourceId: 'default' }))!;
        const lineageEvent = (await engine.getPage('life/events/ev-lineage-renamed', { sourceId: 'default' }))!;
        const removeDeps = await engine.executeRaw<{ id: number; cleared_id: number; category: string }>(
          dependentsSql('remove'),
          [[secretRoot.id], ['default'], ['secrets/root-priv'], ['']],
        );
        expect(removeDeps.some(d => Number(d.id) === lineageEvent.id && Number(d.cleared_id) === secretRoot.id && d.category === 'life_chronicle')).toBe(true);
      } finally {
        await close();
      }
    }, 120_000);

    test('trust backfill/relower on renamed untrusted depth and shadow WRITE_MAP.updateSlug', async () => {
      // 1. Shadow WRITE_MAP.updateSlug covers chronicle_page_state and derived_generations
      expect(WRITE_MAP.updateSlug.tables).toEqual(expect.arrayContaining(['chronicle_page_state', 'derived_generations']));
      const planTargets = WRITE_MAP.updateSlug.plan?.(['meetings/old', 'meetings/new', { sourceId: 'default' }]) ?? [];
      expect(planTargets.map(t => t.relation)).toEqual(expect.arrayContaining(['chronicle_page_state', 'derived_generations']));

      const { engine, close } = await openClassicBrain(backend);
      try {
        // 2. Trust backfill + --relower cap Life Chronicle events at their renamed untrusted depth page (even after decoy reuse!)
        await engine.executeRaw("UPDATE sources SET local_path = '/tmp/claimed-trust-src' WHERE id = 'default'");
        await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [
          WRITE_GATE_SCAN_BASELINE_KEY,
          JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } }),
        ]);
        await recordSourceClaims(engine, ['default']);
        await maintenanceTransaction(engine, async tx => {
          await withWriteTrust(tx, { tier: 'external_untrusted', origin: { channel: 'test' } }, () =>
            tx.putPage('meetings/untrusted-old', { type: 'meeting', title: 'Untrusted', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
          );
          await withWriteTrust(tx, { tier: 'unknown', origin: { channel: 'test' } }, () =>
            tx.putPage('life/events/ev-trust-cap', { type: 'event', title: 'Ev Trust', compiled_truth: 'ev', frontmatter: { captured_via: CHRONICLE_CAPTURED_VIA, event: { depth: 'meetings/untrusted-old' } } }, { sourceId: 'default' }),
          );
          await tx.updateSlug('meetings/untrusted-old', 'meetings/untrusted-new', { sourceId: 'default' });
          await withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'test' } }, () =>
            tx.putPage('meetings/untrusted-old', { type: 'meeting', title: 'Trusted Decoy', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
          );
          await tx.executeRaw("UPDATE pages SET write_origin = NULL WHERE source_id = 'default' AND slug = 'life/events/ev-trust-cap'");
        });
        await runTrustBackfill(engine, { log: () => {} });
        await liftClaimedSources(engine);
        const [evAfterBackfill] = await engine.executeRaw<{ trust_tier: string }>(
          "SELECT trust_tier FROM pages WHERE source_id = 'default' AND slug = 'life/events/ev-trust-cap'",
        );
        expect(evAfterBackfill!.trust_tier).toBe('external_untrusted');

        await maintenanceTransaction(engine, async tx => {
          await withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'test' } }, () =>
            tx.putPage('meetings/relower-old', { type: 'meeting', title: 'Relower', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
          );
          await withWriteTrust(tx, { tier: 'unknown', origin: { channel: 'test' } }, () =>
            tx.putPage('life/events/ev-relower', { type: 'event', title: 'Ev Relower', compiled_truth: 'ev', frontmatter: { captured_via: CHRONICLE_CAPTURED_VIA, event: { depth: 'meetings/relower-old' } } }, { sourceId: 'default' }),
          );
          await tx.updateSlug('meetings/relower-old', 'meetings/relower-new', { sourceId: 'default' });
          await tx.executeRaw("UPDATE pages SET write_origin = NULL WHERE source_id = 'default' AND slug = 'life/events/ev-relower'");
        });
        await runTrustBackfill(engine, { log: () => {} });
        await liftClaimedSources(engine);
        const [evBeforeRelower] = await engine.executeRaw<{ trust_tier: string }>(
          "SELECT trust_tier FROM pages WHERE source_id = 'default' AND slug = 'life/events/ev-relower'",
        );
        expect(evBeforeRelower!.trust_tier).toBe('agent_written');
        await engine.executeRaw("UPDATE pages SET trust_tier = 'external_untrusted' WHERE source_id = 'default' AND slug = 'meetings/relower-new'");
        await relowerClaimedRows(engine, { sources: ['default'] });
        const [evAfterRelower] = await engine.executeRaw<{ trust_tier: string }>(
          "SELECT trust_tier FROM pages WHERE source_id = 'default' AND slug = 'life/events/ev-relower'",
        );
        expect(evAfterRelower!.trust_tier).toBe('external_untrusted');

      } finally {
        await close();
      }
    }, 120_000);

    test('windowCoversLiveEvents reused-slug scoping and truncated-window non-retirement', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        const LONG_BODY = 'Alice Example and Bob Example discussed quarterly roadmap milestones and concrete ship dates in detail. '.repeat(260);
        expect(LONG_BODY.length).toBeGreaterThan(24_000);
        await maintenanceTransaction(engine, tx =>
          tx.putPage('meetings/long-old', { type: 'meeting', title: 'Long Meeting', compiled_truth: LONG_BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const firstLong = await runChronicle(engine, ['Milestone from long meeting'], false);
        expect(firstLong.written).toBe(1);
        await maintenanceTransaction(engine, tx => tx.updateSlug('meetings/long-old', 'meetings/long-new', { sourceId: 'default' }));
        await maintenanceTransaction(engine, tx =>
          tx.putPage('meetings/long-old', { type: 'meeting', title: 'Reused Long', compiled_truth: LONG_BODY + ' Reused tail.', frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const reusedEmpty = await runChronicle(engine, [], false);
        expect(reusedEmpty.retired).toBe(0);
        const movedLong = (await engine.getPage('meetings/long-new', { sourceId: 'default' }))!;
        await engine.executeRaw(
          "UPDATE chronicle_page_state SET judge_window_hash = $2 WHERE source_id = 'default' AND page_id = $1",
          [movedLong.id, sha256('mismatched-prior-window')],
        );
        await maintenanceTransaction(engine, tx =>
          tx.putPage('meetings/long-new', { type: 'meeting', title: 'Long Meeting Edited', compiled_truth: LONG_BODY + ' Updated section.', frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const editedEmpty = await runChronicle(engine, [], false);
        expect(editedEmpty.retired).toBe(0);
        expect((await liveEventRows(engine)).some(e => e.what === 'Milestone from long meeting')).toBe(true);

        // When the renamed depth page is edited to a short (untruncated) body with zero events, verifiedChronicleRetirement DOES retire the owned event cleanly
        await maintenanceTransaction(engine, tx =>
          tx.putPage('meetings/long-new', { type: 'meeting', title: 'Long Meeting Cleared', compiled_truth: 'Brief status check with no decisions or commitments recorded today.', frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const retiredEmpty = await runChronicle(engine, [], false);
        expect(retiredEmpty.retired).toBe(1);
        expect((await liveEventRows(engine)).some(e => e.what === 'Milestone from long meeting')).toBe(false);
      } finally {
        await close();
      }
    }, 120_000);

    const meeting = (engine: BrainEngine, slug: string, title: string, body = BODY, date = TODAY) =>
      maintenanceTransaction(engine, tx => tx.putPage(slug, { type: 'meeting', title, compiled_truth: body, frontmatter: { date } }, { sourceId: 'default' }));
    const chronicleOn = async (engine: BrainEngine) => {
      await engine.setConfig('chronicle.auto_settle_seconds', '0');
      await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
    };
    /** One phase whose judge names each page's own event, so two pages never share one. */
    const runTitled = async (engine: BrainEngine, managed = false) => {
      await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'");
      const judge: ChronicleJudge = async input => ({ events: [{ when: TODAY, who: ['people/alice-example'], what: `Commitment for ${input.title}`, kind: 'commitment' }] });
      const d = (await runPhaseChronicle(engine, { judge })).details as unknown as Record<string, number>;
      if (managed) await settleManagedGitEffects(engine);
      return { judged: d.judged, written: d.events_written, retired: d.events_retired };
    };
    const liveWhats = async (engine: BrainEngine) => (await liveEventRows(engine)).map(e => e.what);
    const rename = (engine: BrainEngine, oldSlug: string, newSlug: string) => renamePageOntoSlug(engine, { sourceId: 'default', oldSlug, newSlug, to: `${newSlug}.md` });

    test('a rename keeps ledger timestamps: text put back after a rename is extracted again, and old spend stays in its week', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/undo', 'Undo');
        expect(await runTitled(engine)).toMatchObject({ written: 1 });
        await meeting(engine, 'meetings/undo', 'Undo', 'Too short');
        expect(await runTitled(engine)).toMatchObject({ retired: 1 });
        await engine.executeRaw("UPDATE chronicle_page_state SET updated_at = updated_at - interval '30 days', cost_usd = 0.75 WHERE source_id = 'default'");
        const stamps = () => engine.executeRaw('SELECT content_hash, updated_at::text, decided_at::text, cost_usd::text, attempts FROM chronicle_page_state ORDER BY content_hash');
        const before = await stamps();
        expect(before).toHaveLength(2);

        expect(await rename(engine, 'meetings/undo', 'meetings/undone')).toBe('renamed');
        expect(await stamps()).toEqual(before);
        await meeting(engine, 'meetings/undone', 'Undo');
        expect(await runTitled(engine)).toMatchObject({ judged: 1, written: 1 });
        expect(await meetingTimelineSummaries(engine, 'meetings/undone')).toEqual(['Commitment for Undo']);
      } finally {
        await close();
      }
    }, 120_000);

    test('renaming onto the slug of a purged page retires the purged page\'s events and keeps the moved ones', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/mover', 'Mover');
        await meeting(engine, 'meetings/purged', 'Purged');
        expect(await runTitled(engine)).toMatchObject({ written: 2 });
        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/purged', { sourceId: 'default' }));
        await maintenanceTransaction(engine, tx => tx.purgeDeletedPages(0));
        expect(await rename(engine, 'meetings/mover', 'meetings/purged')).toBe('renamed');
        expect(await runTitled(engine)).toMatchObject({ judged: 0, retired: 1 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Mover']);
        expect(await meetingTimelineSummaries(engine, 'meetings/purged')).toEqual(['Commitment for Mover']);
      } finally {
        await close();
      }
    }, 120_000);

    test('a page moved onto a slug whose earlier page was deleted still has its events retired when it is deleted too', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/slot', 'First');
        expect(await runTitled(engine)).toMatchObject({ written: 1 });
        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/slot', { sourceId: 'default' }));
        expect(await runTitled(engine)).toMatchObject({ retired: 1 });
        await meeting(engine, 'meetings/second', 'Second');
        expect(await runTitled(engine)).toMatchObject({ written: 1 });
        expect(await rename(engine, 'meetings/second', 'meetings/slot')).toBe('renamed');
        expect(await runTitled(engine)).toMatchObject({ judged: 0, retired: 0 });
        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/slot', { sourceId: 'default' }));
        expect(await runTitled(engine)).toMatchObject({ retired: 1 });
        expect(await liveWhats(engine)).toEqual([]);
      } finally {
        await close();
      }
    }, 120_000);

    test('managed brain: a page moved onto the slug of a purged page still has its events retired when it is deleted (its activation never repeats an earlier request id)', () =>
      withManagedGit(async ({ engine, ctx, root }) => {
        const sync = () => performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        const commit = async (message: string, ...args: string[]) => { await gitAsync(root, ...args); await gitAsync(root, 'commit', '-q', '-m', message); await sync(); };
        await operationsByName.put_page.handler(ctx, { slug: 'meetings/slot', content: meetingMarkdown('First') });
        await settleManagedGitEffects(engine);
        await sync();
        expect(await runTitled(engine, true)).toMatchObject({ written: 1 });
        await commit('Delete the first meeting', 'rm', 'meetings/slot.md');
        expect(await runTitled(engine, true)).toMatchObject({ retired: 1 });
        expect(await purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true })).toMatchObject({ blocked: [], slugs: ['meetings/slot'] });
        expect(await engine.executeRaw("SELECT 1 FROM pages WHERE slug = 'meetings/slot'")).toEqual([]);

        await operationsByName.put_page.handler(ctx, { slug: 'meetings/second', content: meetingMarkdown('Second') });
        await settleManagedGitEffects(engine);
        await sync();
        expect(await runTitled(engine, true)).toMatchObject({ written: 1 });
        await commit('Move the second meeting onto its slug', 'mv', 'meetings/second.md', 'meetings/slot.md');
        expect(await runTitled(engine, true)).toMatchObject({ judged: 0, retired: 0 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Second']);
        await commit('Delete the second meeting', 'rm', 'meetings/slot.md');
        expect(await runTitled(engine, true)).toMatchObject({ retired: 1 });
        expect(await liveWhats(engine)).toEqual([]);
      }), 180_000);

    test('a fallback rename (a new page id) keeps the events of a page too old to be extracted again, and leaves its ledger rows and spend alone', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/old-copy', 'Kept');
        await meeting(engine, 'meetings/old-own', 'Replaced');
        await meeting(engine, 'meetings/new-own', 'Own');
        expect(await runTitled(engine)).toMatchObject({ written: 3 });
        const LONG_AGO = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
        await meeting(engine, 'meetings/new-copy', 'Kept', BODY, LONG_AGO);
        const ledger = () => engine.executeRaw('SELECT page_id, content_hash, state, cost_usd, campaign_id, attempts, updated_at::text FROM chronicle_page_state ORDER BY page_id, content_hash');
        const before = await ledger();
        for (const [from, to] of [['meetings/old-copy', 'meetings/new-copy'], ['meetings/old-own', 'meetings/new-own']] as const) {
          await carryRenameIdentity(engine, 'default', from, to);
          await maintenanceTransaction(engine, tx => tx.softDeletePage(from, { sourceId: 'default' }));
        }
        expect(await ledger()).toEqual(before);

        // The destination with events of its own keeps them; the stale row's retire with it.
        expect(await runTitled(engine)).toMatchObject({ judged: 0, retired: 1 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Kept', 'Commitment for Own']);
        expect(await meetingTimelineSummaries(engine, 'meetings/new-copy')).toEqual(['Commitment for Kept']);
        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/new-copy', { sourceId: 'default' }));
        expect(await runTitled(engine)).toMatchObject({ retired: 1 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Own']);
      } finally {
        await close();
      }
    }, 120_000);

    /** One phase in which every page yields the same event, so a reused slug proposes the event its earlier page still has. */
    const runShared = async (engine: BrainEngine, what = 'Shared commitment') => {
      const { judged, written, retired } = await runChronicle(engine, [what]);
      return { judged, written, retired };
    };

    test('a page at a reused slug gets an event of its own when the moved page still holds the same one, and keeps it when that page goes', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/a', 'Original');
        expect(await runShared(engine)).toMatchObject({ written: 1 });
        expect(await rename(engine, 'meetings/a', 'meetings/b')).toBe('renamed');
        expect(await runShared(engine)).toEqual({ judged: 0, written: 0, retired: 0 });
        await meeting(engine, 'meetings/a', 'Original');
        expect(await runShared(engine)).toEqual({ judged: 1, written: 1, retired: 0 });
        expect(await meetingTimelineSummaries(engine, 'meetings/a')).toEqual(['Shared commitment']);
        expect(await meetingTimelineSummaries(engine, 'meetings/b')).toEqual(['Shared commitment']);
        const own = (await engine.executeRaw<{ event_slugs: string[] }>("SELECT event_slugs FROM chronicle_page_state WHERE slug = 'meetings/a'"))[0]!.event_slugs;
        expect(own).toHaveLength(1);

        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/b', { sourceId: 'default' }));
        expect(await runShared(engine)).toEqual({ judged: 0, written: 0, retired: 1 });
        expect((await liveEventRows(engine)).map(e => e.slug)).toEqual(own);
        expect(await meetingTimelineSummaries(engine, 'meetings/a')).toEqual(['Shared commitment']);
        // A later extraction updates the same page instead of moving the event to the freed name.
        await meeting(engine, 'meetings/a', 'Original, corrected');
        expect(await runShared(engine)).toEqual({ judged: 1, written: 1, retired: 0 });
        expect((await liveEventRows(engine)).map(e => e.slug)).toEqual(own);
      } finally {
        await close();
      }
    }, 120_000);

    test('deleting a moved page leaves an event it once had and another page has now', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/a', 'Original');
        expect(await runTitled(engine)).toMatchObject({ written: 1 });
        expect(await rename(engine, 'meetings/a', 'meetings/b')).toBe('renamed');
        await meeting(engine, 'meetings/b', 'Edited');
        expect(await runTitled(engine)).toMatchObject({ written: 1, retired: 1 });
        await meeting(engine, 'meetings/a', 'Original');
        expect(await runTitled(engine)).toMatchObject({ written: 1, retired: 0 });
        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/b', { sourceId: 'default' }));
        expect(await runTitled(engine)).toMatchObject({ retired: 1 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Original']);
        expect(await meetingTimelineSummaries(engine, 'meetings/a')).toEqual(['Commitment for Original']);
      } finally {
        await close();
      }
    }, 120_000);

    test('managed brain: a page moved onto a purged slug before its first extraction still has its events retired when it is deleted', () =>
      withManagedGit(async ({ engine, ctx, root }) => {
        const sync = () => performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
        const commit = async (message: string, ...args: string[]) => { await gitAsync(root, ...args); await gitAsync(root, 'commit', '-q', '-m', message); await sync(); };
        const put = async (slug: string, title: string) => { await operationsByName.put_page.handler(ctx, { slug, content: meetingMarkdown(title) }); await settleManagedGitEffects(engine); await sync(); };
        await put('meetings/slot', 'First');
        expect(await runTitled(engine, true)).toMatchObject({ written: 1 });
        await commit('Delete the first meeting', 'rm', 'meetings/slot.md');
        expect(await runTitled(engine, true)).toMatchObject({ retired: 1 });
        expect(await purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true })).toMatchObject({ slugs: ['meetings/slot'] });
        await put('meetings/second', 'Second');
        await commit('Move the second meeting onto its slug', 'mv', 'meetings/second.md', 'meetings/slot.md');
        expect(await runTitled(engine, true)).toMatchObject({ judged: 1, written: 1 });
        await commit('Delete the second meeting', 'rm', 'meetings/slot.md');
        expect(await runTitled(engine, true)).toMatchObject({ retired: 1 });
        expect(await liveWhats(engine)).toEqual([]);
      }), 180_000);

    test('a fallback rename onto a page whose own events are all retired carries the moved page\'s events', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/from', 'Moved');
        await meeting(engine, 'meetings/onto', 'Emptied');
        expect(await runTitled(engine)).toMatchObject({ written: 2 });
        await meeting(engine, 'meetings/onto', 'Emptied', 'Too short');
        expect(await runTitled(engine)).toMatchObject({ retired: 1 });
        await meeting(engine, 'meetings/onto', 'Moved', BODY, new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10));
        await carryRenameIdentity(engine, 'default', 'meetings/from', 'meetings/onto');
        await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/from', { sourceId: 'default' }));
        for (let night = 0; night < 2; night++) expect(await runTitled(engine)).toMatchObject({ judged: 0, retired: 0 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Moved']);
        expect(await meetingTimelineSummaries(engine, 'meetings/onto')).toEqual(['Commitment for Moved']);
      } finally {
        await close();
      }
    }, 120_000);

    test('when both pages of a carry have live events, the destination keeps its own unless the caller prefers the moved page\'s', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        await meeting(engine, 'meetings/from', 'Moved');
        await meeting(engine, 'meetings/onto', 'Own');
        expect(await runTitled(engine)).toMatchObject({ written: 2 });
        const filed = async (slug: string) => (await engine.executeRaw<{ what: string }>(
          `SELECT e.frontmatter->'event'->>'what' AS what FROM derived_generations g JOIN derived_generation_items i ON i.generation_id = g.id JOIN pages e ON e.source_id = g.source_id AND e.slug = i.item_key
            WHERE g.kind = 'chronicle_event' AND g.state = 'live' AND g.owner_key = $1`, [`depth:${slug}`])).map(row => row.what);
        await engine.transaction(tx => moveChronicleGenerations(tx, 'default', 'meetings/from', 'meetings/onto'));
        expect([await filed('meetings/from'), await filed('meetings/onto')]).toEqual([['Commitment for Moved'], ['Commitment for Own']]);
        await engine.transaction(tx => moveChronicleGenerations(tx, 'default', 'meetings/from', 'meetings/onto', { preferMoved: true }));
        expect([await filed('meetings/from'), await filed('meetings/onto')]).toEqual([[], ['Commitment for Moved']]);
        expect(await runTitled(engine)).toMatchObject({ judged: 0, retired: 1 });
        expect(await liveWhats(engine)).toEqual(['Commitment for Moved']);
      } finally {
        await close();
      }
    }, 120_000);

    test('repair rename-identity keeps the events of the page the new file was imported as', async () => {
      const { engine, close } = await openClassicBrain(backend);
      const home = mkdtempSync(join(tmpdir(), 'gbrain-13022-identity-'));
      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, async () => {
          await chronicleOn(engine);
          const root = join(home, 'src');
          const shared = Array.from({ length: 30 }, (_, i) => `- Shared meeting ${i}: discussed the project roadmap, hiring and next steps.`).join('\n');
          const untitled = (body: string) => `---\ntype: meeting\ndate: ${TODAY}\n---\n\n${body}\n`;
          mkdirSync(join(root, 'meetings'), { recursive: true });
          writeFileSync(join(root, 'meetings/plan.md'), untitled(shared));
          writeFileSync(join(root, 'peer.md'), '---\ntype: note\ntitle: Peer\n---\n\nOther.\n');
          durableGitRepo(root, ['meetings/plan.md', 'peer.md']);
          await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
          const sync = () => performSync(engine, { repoPath: root, noPull: true, noEmbed: true, noExtract: true, sourceId: 'default', concurrency: 1 });
          await sync();
          expect(await runTitled(engine)).toMatchObject({ written: 1 });
          await gitAsync(root, 'mv', 'meetings/plan.md', 'meetings/roadmap.md');
          writeFileSync(join(root, 'meetings/roadmap.md'), untitled(`${shared}\nAn added paragraph.`));
          await gitAsync(root, 'add', '-A');
          await gitAsync(root, 'commit', '-q', '-m', 'Move and edit');
          await sync();
          expect(await runTitled(engine)).toMatchObject({ judged: 1, written: 1, retired: 1 });

          const options = { apply: false, slugs: ['meetings/roadmap'] };
          const repairScope = { brain_id: 'test', source_ids: ['default'] };
          const preview = await renameIdentityRepair.plan(engine, repairScope, null, options as never);
          const plan = await renameIdentityRepair.plan(engine, repairScope, null, { ...options, apply: true, expect: preview.preview_hash } as never);
          expect(await renameIdentityRepair.apply({ engine } as never, plan.items[0]!)).toMatchObject({ outcome: 'carried' });

          await engine.setConfig('auto_chronicle', 'false');
          for (let night = 0; night < 2; night++) expect(await runTitled(engine)).toMatchObject({ judged: 0, retired: 0 });
          expect(await liveWhats(engine)).toEqual(['Commitment for Roadmap']);
          expect(await meetingTimelineSummaries(engine, 'meetings/roadmap')).toEqual(['Commitment for Roadmap']);
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
        await close();
      }
    }, 120_000);

    test('two long pages that share an old slug each retire only their own events, and a moved page\'s retirement is still verified', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        const long = (prefix = '') => prefix + 'Alice Example and Bob Example reviewed the roadmap and agreed to schedule a launch before the end of the quarter. '.repeat(260);
        await meeting(engine, 'meetings/a', 'Meeting', long());
        expect(await runChronicle(engine, ['Original event'])).toMatchObject({ written: 1 });
        const [original] = await liveEventRows(engine);
        await maintenanceTransaction(engine, tx => tx.updateSlug('meetings/a', 'meetings/b', { sourceId: 'default' }));
        expect(await verifiedChronicleRetirement(engine, 'default', { ...original!, frontmatter: { ...original!.frontmatter, retired_by: 'life-chronicle' } } as never)).toBe(true);

        await meeting(engine, 'meetings/a', 'Reused', long());
        expect(await runChronicle(engine, ['Reused event'])).toMatchObject({ written: 1, retired: 0 });
        await meeting(engine, 'meetings/a', 'Reused again', long());
        expect(await runChronicle(engine, ['Newer reused event'])).toMatchObject({ written: 1, retired: 1 });
        expect(await liveWhats(engine)).toEqual(['Newer reused event', 'Original event']);
        // The moved page's window changed, so what it no longer shows is kept, not retired.
        await meeting(engine, 'meetings/b', 'Rewritten', long('A changed opening. '));
        expect(await runChronicle(engine, ['Newer moved event'])).toMatchObject({ written: 1, retired: 0 });
        expect(await liveWhats(engine)).toEqual(['Newer moved event', 'Newer reused event', 'Original event']);
      } finally {
        await close();
      }
    }, 120_000);

    test('an event of a meeting only named readers may read stays hidden from other remote callers through a rename and a reused slug', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        const visible = async (name: string) => {
          const filter = withCallerAccess({ remotePolicy: { privacyRelaxed: false, restricted: true } }, () => privatePagesFilterForCaller('p'));
          return (await engine.executeRaw(`SELECT 1 FROM pages p WHERE p.source_id = 'default' AND p.slug = $1 AND ${filter}`, [`life/events/${name}`])).length > 0;
        };
        const put = (slug: string, type: 'meeting' | 'event', frontmatter: Record<string, unknown>) =>
          maintenanceTransaction(engine, tx => tx.putPage(slug, { type, title: slug, compiled_truth: BODY, frontmatter }, { sourceId: 'default' }));
        const seen: Record<string, boolean[]> = {};
        for (const [name, readers] of [['named', { readable_by: ['member:alice-example'] }], ['open', {}]] as const) {
          await put(`meetings/${name}`, 'meeting', { visibility: 'world', ...readers });
          await put(`life/events/${name}`, 'event', { visibility: 'world', captured_via: 'life-chronicle:meeting', event: { depth: `meetings/${name}` } });
          seen[name] = [await visible(name)];
          await maintenanceTransaction(engine, tx => tx.updateSlug(`meetings/${name}`, `meetings/${name}-renamed`, { sourceId: 'default' }));
          seen[name].push(await visible(name));
          await put(`meetings/${name}`, 'meeting', { visibility: 'world' });
          seen[name].push(await visible(name));
        }
        expect(seen).toEqual({ named: [false, false, false], open: [true, true, true] });
      } finally {
        await close();
      }
    }, 120_000);

    test('a fallback carry never drops the destination\'s held result, with or without live events to move', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        const A = 'meetings/first', B = 'meetings/second';
        for (const slug of [A, B]) {
          await meeting(engine, slug, slug);
          await engine.executeRaw(
            `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal)
             VALUES ('default', 'chronicle_event', $1, 0, 'held', $2, $3, 'hash', 'shrunk', '{}'::jsonb, '[]'::jsonb)`, [`depth:${slug}`, `op:${slug}`, slug]);
        }
        const heldAtB = () => engine.executeRaw(`SELECT hold_id FROM derived_generations WHERE owner_key = $1 AND state = 'held'`, [`depth:${B}`]);
        await carryRenameIdentity(engine, 'default', A, B);
        expect(await heldAtB()).toEqual([{ hold_id: B }]);
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash) VALUES ('default', 'chronicle_event', $1, 1, 'live', 'moving', 'live-hash')`, [`depth:${A}`]);
        await carryRenameIdentity(engine, 'default', A, B);
        expect(await heldAtB()).toEqual([{ hold_id: B }]);
        expect(await engine.executeRaw(`SELECT owner_key FROM derived_generations WHERE state = 'live'`)).toEqual([{ owner_key: `depth:${B}` }]);
      } finally {
        await close();
      }
    }, 120_000);

    test('no kind of rename touches the generations, items or held results of facts and takes', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        const slugs = ['old', 'gone', 'stale', 'dest'].map(name => `meetings/${name}`);
        for (const slug of slugs) {
          if (slug !== 'meetings/gone') await meeting(engine, slug, slug);
          for (const [kind, owner] of [['fact_fence', `page:${slug}`], ['take_fence', `page:${slug}`], [EXTRACTED_FACTS_KIND, `page:${slug}:conversation`], [EXTRACTED_FACTS_KIND, `page:${slug}:backstop`]] as const) {
            await engine.executeRaw(
              `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal)
               VALUES ('default', $1, $2, 1, 'live', $3 || ':live', NULL, 'live', NULL, NULL, NULL),
                      ('default', $1, $2, 0, 'held', $3 || ':held', $3, 'held', 'shrunk', jsonb_build_object('slug', $4::text), '[{"key":"kept"}]'::jsonb)`,
              [kind, owner, `${kind}:${owner}`, slug]);
          }
        }
        await engine.executeRaw(
          `INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action) SELECT id, 'item:' || id, 'hash:' || id, 'published' FROM derived_generations WHERE state = 'live'`);
        const recorded = async () => ({
          generations: await engine.executeRaw("SELECT * FROM derived_generations WHERE kind <> 'chronicle_event' ORDER BY id"),
          items: await engine.executeRaw('SELECT * FROM derived_generation_items ORDER BY generation_id, item_key'),
        });
        const before = await recorded();
        expect([before.generations.length, before.items.length]).toEqual([32, 16]);
        expect(await rename(engine, 'meetings/old', 'meetings/gone')).toBe('renamed');
        expect(await recorded()).toEqual(before);
        await carryRenameIdentity(engine, 'default', 'meetings/stale', 'meetings/dest');
        expect(await recorded()).toEqual(before);
      } finally {
        await close();
      }
    }, 120_000);

    test('a held fact proposal survives a rename and back, and releasing one after its subject was renamed retires none of the subject\'s facts', async () => {
      const { engine, close } = await openClassicBrain(backend);
      configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', env: {} });
      try {
        const note = (slug: string) => maintenanceTransaction(engine, tx => tx.putPage(slug, { type: 'note', title: 'Test', compiled_truth: 'Example notes.' }, { sourceId: 'default' }));
        const publish = async (slug: string, pin: string, facts: string[], entity_slug?: string) =>
          (await publishExtractedFacts(engine, { sourceId: 'default', slug, writer: 'conversation', coverage: 'whole_body', input: { pin, size: 100 },
            facts: facts.map(fact => ({ fact, kind: 'preference', visibility: 'world', ...(entity_slug ? { entity_slug } : {}) })) } as never)).state;
        const release = async (slug: string) => {
          const generations = { kind: EXTRACTED_FACTS_KIND, mode: 'release-held' as const, key: `page:${slug}:conversation` };
          const scope = { brain_id: 'test', source_ids: ['default'] };
          const preview = await generationsRepair.plan(engine, scope, null, { apply: false, generations });
          expect(preview.items).toHaveLength(1);
          const approved = await generationsRepair.plan(engine, scope, null, { apply: true, expect: preview.preview_hash, generations });
          return generationsRepair.apply(localOpCtx(engine), approved.items[0]!);
        };
        const active = async (column: 'entity_slug' | 'source_markdown_slug', slug: string) =>
          (await engine.executeRaw<{ fact: string }>(`SELECT fact FROM facts WHERE ${column} = $1 AND expired_at IS NULL ORDER BY fact`, [slug])).map(row => row.fact);

        const FOUR = ['Fact 1', 'Fact 2', 'Fact 3', 'Fact 4'];
        await note('notes/project');
        expect([await publish('notes/project', 'p1', FOUR), await publish('notes/project', 'p2', ['Fact 5'])]).toEqual(['published', 'held']);
        await maintenanceTransaction(engine, tx => tx.updateSlug('notes/project', 'notes/project-new', { sourceId: 'default' }));
        expect(await active('source_markdown_slug', 'notes/project-new')).toEqual(FOUR);
        await maintenanceTransaction(engine, tx => tx.updateSlug('notes/project-new', 'notes/project', { sourceId: 'default' }));
        expect(await release('notes/project')).toMatchObject({ applied: true });
        expect(await active('source_markdown_slug', 'notes/project')).toEqual(['Fact 5']);

        await note('people/alice-example');
        await note('notes/host');
        expect([await publish('notes/host', 'h1', FOUR, 'people/alice-example'), await publish('notes/host', 'h2', ['Fact 1'], 'people/alice-example')]).toEqual(['published', 'held']);
        await maintenanceTransaction(engine, tx => tx.updateSlug('people/alice-example', 'people/alice-renamed', { sourceId: 'default' }));
        await note('people/alice-example');
        await release('notes/host');
        expect(await active('entity_slug', 'people/alice-renamed')).toEqual(FOUR);
      } finally {
        resetGateway();
        await close();
      }
    }, 120_000);

    test('a carry between two pages with the same text keeps each campaign\'s spend, attempts and refusal', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        await chronicleOn(engine);
        const rows = [['meetings/camp-old', 0.25, 'judge_refused'], ['meetings/camp-new', 0.1, 'judge_chat_error']] as const;
        for (const [slug, cost, reason] of rows) {
          await meeting(engine, slug, 'Same meeting');
          const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
          expect(await queueCampaignRow(engine, { slug, sourceId: 'default', pageId: page.id, contentHash: page.content_hash! }, { campaignId: slug, attemptCapUsd: 0.5, maxAttempts: 3, maxUsd: 10 })).toBe(true);
          await engine.executeRaw("UPDATE chronicle_page_state SET state = 'failed', attempts = 3, cost_attempts = ARRAY[1,2,3], cost_usd = $2, reason = $3 WHERE slug = $1", [slug, cost, reason]);
        }
        const hashes = await engine.executeRaw<{ n: number }>('SELECT count(DISTINCT content_hash)::int AS n FROM chronicle_page_state');
        expect(hashes).toEqual([{ n: 1 }]);
        const ledger = () => engine.executeRaw('SELECT page_id, campaign_id, state, reason, attempts, max_attempts, cost_usd::text, cost_attempts FROM chronicle_page_state ORDER BY page_id');
        const before = await ledger();
        await carryRenameIdentity(engine, 'default', 'meetings/camp-old', 'meetings/camp-new');
        expect([await campaignSpentUsd(engine, 'meetings/camp-old'), await campaignSpentUsd(engine, 'meetings/camp-new')]).toEqual([0.25, 0.1]);
        expect(await ledger()).toEqual(before);
      } finally {
        await close();
      }
    }, 120_000);

    test('a carry while a paid extraction of the old page is running records its cost and never pays for it twice', async () => {
      const { engine, close } = await openClassicBrain(backend);
      const model = 'anthropic:claude-sonnet-4-6';
      configureGateway({ chat_model: model, env: {} });
      try {
        await engine.setConfig('auto_chronicle', 'false');
        await meeting(engine, 'meetings/running', 'Running');
        const page = (await engine.getPage('meetings/running', { sourceId: 'default' }))!;
        await queueCampaignRow(engine, { slug: 'meetings/running', sourceId: 'default', pageId: page.id, contentHash: page.content_hash! }, { campaignId: 'c1', attemptCapUsd: 0.25, maxAttempts: 5, maxUsd: 100 });
        let calls = 0;
        const judge: ChronicleJudge = async () => {
          if (++calls === 1) {
            recordOnTracker(getCurrentBudgetTracker(), { modelId: model, inputTokens: 1000, outputTokens: 100, label: 'chronicle', kind: 'chat' });
            await meeting(engine, 'meetings/carried', 'Running');
            await carryRenameIdentity(engine, 'default', 'meetings/running', 'meetings/carried');
            await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/running', { sourceId: 'default' }));
          }
          return { events: [{ when: TODAY, who: ['people/alice-example'], what: 'Milestone', kind: 'commitment' }] };
        };
        const first = await runPhaseChronicle(engine, { judge });
        expect(calls).toBe(1);
        const spent = await campaignSpentUsd(engine, 'c1');
        expect(spent).toBeGreaterThan(0);
        expect(spent).toBe((first.details as { spent_usd: number }).spent_usd);
        await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second' WHERE state = 'pending'");
        await runPhaseChronicle(engine, { judge });
        expect(calls).toBe(1);
        expect(await campaignSpentUsd(engine, 'c1')).toBe(spent);
      } finally {
        resetGateway();
        await close();
      }
    }, 120_000);

    if (backend === 'postgres') {
      test('a rename neither waits for nor overwrites an event page someone is saving at that moment', async () => {
        const brain = await isolatedPersistencePostgres(databaseUrl!);
        const editor = postgres(brain.databaseUrl, { max: 1, prepare: false });
        const { engine } = brain;
        try {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await chronicleOn(engine);
          await meeting(engine, 'meetings/busy', 'Busy');
          expect(await runTitled(engine)).toMatchObject({ written: 1 });
          const [event] = await liveEventRows(engine);
          let outcome: unknown;
          await editor.begin(async tx => {
            await tx`UPDATE pages SET compiled_truth = compiled_truth || ' Hand-edited.', content_hash = 'hand-edited' WHERE id = ${event!.id}`;
            outcome = await Promise.race([rename(engine, 'meetings/busy', 'meetings/busy-renamed'), Bun.sleep(10_000).then(() => 'blocked')]);
          });
          expect(outcome).toBe('renamed');
          await maintenanceTransaction(engine, tx => tx.softDeletePage('meetings/busy-renamed', { sourceId: 'default' }));
          expect(await runTitled(engine)).toMatchObject({ retired: 0 });
          const [after] = await liveEventRows(engine);
          expect([after!.slug, after!.content_hash, after!.compiled_truth!.endsWith(' Hand-edited.')]).toEqual([event!.slug, 'hand-edited', true]);
        } finally {
          await editor.end();
          await brain.close();
        }
      }, 120_000);
    }
  });
}
