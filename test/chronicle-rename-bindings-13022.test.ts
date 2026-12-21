/**
 * #13022 clean-room regression: renaming a depth page (managed or classic) must
 * re-key its Life Chronicle and derived-generation bindings
 * (`derived_generations.owner_key`, `derived_generation_attempts`,
 * `derived_generation_activations`, `chronicle_page_state.slug` / `page_id`)
 * while leaving `life/events/*` `pages` rows untouched (matching #7462 / #8920
 * atom-lineage semantics so search projection, belief-ledger certification,
 * sorted `lockPageKeys` lock order, and `repair generations --mode restore`
 * remain intact) and resolving renamed `event.depth` in chronicle, doctor, and
 * visibility readers.
 *
 * Also covers sibling `page:<slug>` generations (`fact_fence`, `take_fence`,
 * `extracted_facts`), reused-slug partial-unique-index and stale-hold cleanup,
 * fallback-carry preference rules across all kinds, dual-extracted ledger merge,
 * pre-v248 schema compatibility, and #8920-parity remote privacy isolation.
 *
 * Runs on PGLite by default and on PostgreSQL 16 when `DATABASE_URL` is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
import { CHRONICLE_EXTRACTOR_VERSION } from '../src/core/chronicle/contract.ts';
import type { ChronicleJudge, ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import {
  CHRONICLE_EVENT_KIND,
  eventHashesAsWritten,
  ownedEventHashes,
  ownsEventPage,
} from '../src/core/generations/adapters/chronicle-events.ts';
import { extractedFactIdentity, extractedFactItemKey, publishExtractedFacts } from '../src/core/generations/adapters/extracted-facts.ts';
import { pageIdentityHash } from '../src/core/generations/adapters/page.ts';
import { listFenceHolds } from '../src/core/generations/fence.ts';
import { itemSetHash } from '../src/core/generations/publish.ts';
import { generationsRepair } from '../src/core/generations/repair.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { rebuildPendingPageProjections } from '../src/core/page-state/projections.ts';
import { movePageIdReferences, moveSlugBindings } from '../src/core/page-state/rename-alias.ts';
import { dependentsSql } from '../src/core/repair/private-labels.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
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

    test('reused slug clears stale destination held rows unconditionally (even when moving has no held row) and drops stale chronicle_event held rows cleanly', async () => {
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

        // Seed stale live + held rows at REUSED (as left by a purged prior page), live-only fact_fence at OLD
        // (hasMovingHeld=false!), live+held take_fence at OLD, and a real shrunk held chronicle_event at OLD.
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal)
           VALUES
             ('default', 'chronicle_event', $1, 3, 'live', 'stale-live-chronicle', NULL, 'hash-stale-c', NULL, NULL, NULL),
             ('default', 'chronicle_event', $1, 0, 'held', 'stale-held-chronicle', 'hold-stale-c', 'hash-stale-ch', 'shrunk', '{"owned":2}'::jsonb, '[]'::jsonb),
             ('default', 'chronicle_event', $2, 0, 'held', 'moving-held-chronicle', 'hold-moving-c', 'hash-moving-ch', 'shrunk', '{"owned":2}'::jsonb, '[]'::jsonb),
             ('default', 'fact_fence', $3, 2, 'live', 'stale-live-fence', NULL, 'hash-stale-f', NULL, NULL, NULL),
             ('default', 'fact_fence', $3, 0, 'held', 'stale-held-fence', 'hold-stale-f', 'hash-stale-fh', 'fence_absent', $5::text::jsonb, NULL),
             ('default', 'fact_fence', $4, 1, 'live', 'moving-live-fence', NULL, 'hash-moving-f', NULL, NULL, NULL),
             ('default', 'take_fence', $3, 0, 'held', 'stale-held-take', 'hold-stale-t', 'hash-stale-th', 'fence_absent', $7::text::jsonb, NULL),
             ('default', 'take_fence', $4, 1, 'live', 'moving-live-take', NULL, 'hash-moving-t', NULL, NULL, NULL),
             ('default', 'take_fence', $4, 0, 'held', 'moving-held-take', 'hold-moving-t', 'hash-moving-th', 'fence_absent', $6::text::jsonb, NULL)`,
          [
            `depth:${REUSED}`,
            `depth:${OLD}`,
            `page:${REUSED}`,
            `page:${OLD}`,
            JSON.stringify({ slug: REUSED, fence: 'facts', rows: 5 }),
            JSON.stringify({ slug: OLD, fence: 'takes', rows: 3 }),
            JSON.stringify({ slug: REUSED, fence: 'takes', rows: 1 }),
          ],
        );

        const outcome = await renamePageOntoSlug(engine, {
          sourceId: 'default',
          oldSlug: OLD,
          newSlug: REUSED,
          to: `${REUSED}.md`,
        });
        expect(outcome).toBe('renamed');

        // Stale chronicle_event held rows (both destination and moving) are dropped; moving live wins and stale live is superseded
        const chronicleRows = await engine.executeRaw<{ state: string; operation_id: string; superseded_by: number | null }>(
          "SELECT state, operation_id, superseded_by FROM derived_generations WHERE source_id = 'default' AND kind = 'chronicle_event' AND owner_key = $1 ORDER BY state, operation_id",
          [`depth:${REUSED}`],
        );
        expect(chronicleRows.filter(r => r.state === 'live')).toHaveLength(1);
        expect(chronicleRows.filter(r => r.state === 'live')[0]!.operation_id).not.toBe('stale-live-chronicle');
        expect(chronicleRows.filter(r => r.state === 'held')).toEqual([]);
        expect(chronicleRows.filter(r => r.state === 'superseded' && r.operation_id === 'stale-live-chronicle')).toEqual([
          { state: 'superseded', operation_id: 'stale-live-chronicle', superseded_by: null },
        ]);

        // release-held on REUSED must succeed cleanly (0 stale holds, never throwing generation_live_conflict)
        const releasePreview = await generationsRepair.plan(engine, { brain_id: 'test', source_ids: ['default'] }, null, {
          apply: false,
          generations: { kind: CHRONICLE_EVENT_KIND, mode: 'release-held', key: `depth:${REUSED}` },
        });
        expect(releasePreview.items).toEqual([]);

        // fact_fence had live-only on OLD (hasMovingHeld=false): stale destination held row at REUSED MUST be cleared!
        expect(await listFenceHolds(engine, ['default'], REUSED)).toEqual([
          expect.objectContaining({ kind: 'take_fence', slug: REUSED, rows: 3 }),
        ]);
        const factFenceRows = await engine.executeRaw<{ state: string; operation_id: string }>(
          "SELECT state, operation_id FROM derived_generations WHERE source_id = 'default' AND kind = 'fact_fence' AND owner_key = $1 ORDER BY state, operation_id",
          [`page:${REUSED}`],
        );
        expect(factFenceRows.filter(r => r.state === 'live').map(r => r.operation_id)).toEqual(['moving-live-fence']);
        expect(factFenceRows.filter(r => r.state === 'held')).toEqual([]);

        // take_fence had moving live + held: moving held wins with rewritten held_context.slug
        const takeFenceRows = await engine.executeRaw<{ state: string; operation_id: string; held_slug: string | null }>(
          "SELECT state, operation_id, held_context->>'slug' AS held_slug FROM derived_generations WHERE source_id = 'default' AND kind = 'take_fence' AND owner_key = $1 ORDER BY state, operation_id",
          [`page:${REUSED}`],
        );
        expect(takeFenceRows.filter(r => r.state === 'live').map(r => r.operation_id)).toEqual(['moving-live-take']);
        expect(takeFenceRows.filter(r => r.state === 'held')).toEqual([
          { state: 'held', operation_id: 'moving-held-take', held_slug: REUSED },
        ]);

        // Also test normal rename when moving page has ZERO derived_generations rows at all onto a slot with a stale held row
        const EMPTY_MOVER = 'meetings/fresh-mover';
        const STALE_SLOT = 'meetings/stale-held-only-slot';
        await maintenanceTransaction(engine, tx =>
          tx.putPage(EMPTY_MOVER, { type: 'meeting', title: 'Fresh mover', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context)
           VALUES ('default', 'fact_fence', $1, 0, 'held', 'orphan-only-hold', 'hold-orphan-only', 'hash-oo', 'fence_absent', $2::text::jsonb)`,
          [`page:${STALE_SLOT}`, JSON.stringify({ slug: STALE_SLOT, fence: 'facts', rows: 2 })],
        );
        expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: EMPTY_MOVER, newSlug: STALE_SLOT, to: `${STALE_SLOT}.md` })).toBe('renamed');
        expect(await listFenceHolds(engine, ['default'], STALE_SLOT)).toEqual([]);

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

    test('sibling page:<slug> generations, fallback-carry matrix (fact_fence, take_fence, extracted_facts), and dual-extracted chronicle_page_state merge', async () => {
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

        // Normal rename: re-key sibling kinds + attempts + activations while leaving atom lineage untouched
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

        // Mark NEW as skipped so runChronicle extracts only STALE below
        const siblingRow = (await engine.getPage(NEW, { sourceId: 'default' }))!;
        await engine.executeRaw(
          `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger)
           VALUES ('default', $1, $2, $4, $3, 'skipped', 'auto') ON CONFLICT DO NOTHING`,
          [siblingRow.id, siblingRow.content_hash!, NEW, CHRONICLE_EXTRACTOR_VERSION],
        );

        // Fallback carry state-matrix: ALL 3 non-chronicle kinds (fact_fence, take_fence, extracted_facts) + chronicle_page_state
        const STALE = 'meetings/fallback-stale';
        const DEST = 'meetings/fallback-dest';
        await maintenanceTransaction(engine, tx =>
          tx.putPage(STALE, { type: 'meeting', title: 'Fallback meeting', compiled_truth: `${BODY} Fallback.`, frontmatter: { date: TODAY } }, { sourceId: 'default' }),
        );
        const stalePage = (await engine.getPage(STALE, { sourceId: 'default' }))!;
        expect((await runChronicle(engine, ['Fallback event preserved'], false)).written).toBe(1);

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

        // Seed live + held rows on BOTH STALE and DEST for fact_fence, take_fence, and extracted_facts (conversation + backstop)
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context)
           VALUES
             ('default', 'fact_fence', $1, 1, 'live', 'stale-ff-live', NULL, 'h1', NULL, NULL),
             ('default', 'fact_fence', $1, 0, 'held', 'stale-ff-held', 'hold-s-ff', 'h2', 'fence_absent', $7::text::jsonb),
             ('default', 'fact_fence', $2, 2, 'live', 'dest-ff-live', NULL, 'h3', NULL, NULL),
             ('default', 'fact_fence', $2, 0, 'held', 'dest-ff-held', 'hold-d-ff', 'h4', 'fence_absent', $8::text::jsonb),
             ('default', 'take_fence', $1, 1, 'live', 'stale-tf-live', NULL, 'h5', NULL, NULL),
             ('default', 'take_fence', $1, 0, 'held', 'stale-tf-held', 'hold-s-tf', 'h6', 'fence_absent', $7::text::jsonb),
             ('default', 'take_fence', $2, 2, 'live', 'dest-tf-live', NULL, 'h7', NULL, NULL),
             ('default', 'take_fence', $2, 0, 'held', 'dest-tf-held', 'hold-d-tf', 'h8', 'fence_absent', $8::text::jsonb),
             ('default', 'extracted_facts', $3, 1, 'live', 'stale-efc-live', NULL, 'h9', NULL, NULL),
             ('default', 'extracted_facts', $3, 0, 'held', 'stale-efc-held', 'hold-s-efc', 'h10', 'shrunk', NULL),
             ('default', 'extracted_facts', $4, 2, 'live', 'dest-efc-live', NULL, 'h11', NULL, NULL),
             ('default', 'extracted_facts', $4, 0, 'held', 'dest-efc-held', 'hold-d-efc', 'h12', 'shrunk', NULL),
             ('default', 'extracted_facts', $5, 1, 'live', 'stale-efb-live', NULL, 'h13', NULL, NULL),
             ('default', 'extracted_facts', $5, 0, 'held', 'stale-efb-held', 'hold-s-efb', 'h14', 'shrunk', NULL),
             ('default', 'extracted_facts', $6, 2, 'live', 'dest-efb-live', NULL, 'h15', NULL, NULL),
             ('default', 'extracted_facts', $6, 0, 'held', 'dest-efb-held', 'hold-d-efb', 'h16', 'shrunk', NULL)`,
          [
            `page:${STALE}`,
            `page:${DEST}`,
            `page:${STALE}:conversation`,
            `page:${DEST}:conversation`,
            `page:${STALE}:backstop`,
            `page:${DEST}:backstop`,
            JSON.stringify({ slug: STALE, fence: 'facts', rows: 1 }),
            JSON.stringify({ slug: DEST, fence: 'facts', rows: 4 }),
          ],
        );

        await carryRenameIdentity(engine, 'default', STALE, DEST);
        await maintenanceTransaction(engine, tx => tx.softDeletePage(STALE, { sourceId: 'default' }));

        // fact_fence & take_fence: destination live + held WIN; moving live superseded, moving held deleted
        for (const kind of ['fact_fence', 'take_fence'] as const) {
          const prefix = kind === 'fact_fence' ? 'ff' : 'tf';
          const rows = await engine.executeRaw<{ state: string; operation_id: string }>(
            'SELECT state, operation_id FROM derived_generations WHERE source_id = $1 AND kind = $2 AND owner_key = $3 ORDER BY state, operation_id',
            ['default', kind, `page:${DEST}`],
          );
          expect(rows.filter(r => r.state === 'live').map(r => r.operation_id)).toEqual([`dest-${prefix}-live`]);
          expect(rows.filter(r => r.state === 'held').map(r => r.operation_id)).toEqual([`dest-${prefix}-held`]);
          expect(rows.filter(r => r.state === 'superseded').map(r => r.operation_id)).toEqual([`stale-${prefix}-live`]);
        }

        // extracted_facts (:conversation & :backstop): moving live WINS (superseding dest live and clearing dest held),
        // while stale moving held is dropped (dropMovingHeld: true) so old-slug proposals cannot replay.
        for (const [suffix, tag] of [['conversation', 'efc'], ['backstop', 'efb']] as const) {
          const rows = await engine.executeRaw<{ state: string; operation_id: string }>(
            'SELECT state, operation_id FROM derived_generations WHERE source_id = $1 AND kind = $2 AND owner_key = $3 ORDER BY state, operation_id',
            ['default', 'extracted_facts', `page:${DEST}:${suffix}`],
          );
          expect(rows.filter(r => r.state === 'live').map(r => r.operation_id)).toEqual([`stale-${tag}-live`]);
          expect(rows.filter(r => r.state === 'held')).toEqual([]);
          expect(rows.filter(r => r.state === 'superseded').map(r => r.operation_id)).toEqual([`dest-${tag}-live`]);
        }

        // Extracted chronicle_page_state row survives on destPage.id (winning over pending)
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
        expect(ownsEventPage(ev!, await ownedEventHashes(engine, 'default', destPage.id))).toBe(true);
        expect(await meetingTimelineSummaries(engine, DEST)).toEqual(['Fallback event preserved']);

        // Dual-extracted MERGE_EXTRACTED_LEDGER_EVENTS_SQL: matching cardinalities (ordinality-paired) AND mismatched cardinalities
        await engine.executeRaw(
          `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger, event_slugs, event_hashes)
           VALUES
             ('default', $1, 'dual-match-hash', $3, $4, 'extracted', 'auto', ARRAY['ev/shared', 'ev/from-only'], ARRAY['h-shared', 'h-from-only']),
             ('default', $2, 'dual-match-hash', $3, $5, 'extracted', 'auto', ARRAY['ev/shared', 'ev/dest-only'], ARRAY['h-shared', 'h-dest-only']),
             ('default', $1, 'dual-mismatch-hash', $3, $4, 'extracted', 'auto', ARRAY['ev/m1', 'ev/m2'], ARRAY['hm-1', 'hm-2', 'hm-extra']),
             ('default', $2, 'dual-mismatch-hash', $3, $5, 'extracted', 'auto', ARRAY['ev/m1'], ARRAY['hm-1']),
             ('default', $1, 'old-hash-extra', $3, $4, 'skipped', 'auto', '{}'::text[], '{}'::text[])`,
          [page.id, destPage.id, CHRONICLE_EXTRACTOR_VERSION, NEW, DEST],
        );
        await maintenanceTransaction(engine, tx => movePageIdReferences(tx, page.id, destPage.id));

        const mergedMatch = await engine.executeRaw<{ event_slugs: string[]; event_hashes: string[] }>(
          'SELECT event_slugs, event_hashes FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2 AND content_hash = $3',
          ['default', destPage.id, 'dual-match-hash'],
        );
        expect(mergedMatch).toEqual([
          { event_slugs: ['ev/shared', 'ev/dest-only', 'ev/from-only'], event_hashes: ['h-shared', 'h-dest-only', 'h-from-only'] },
        ]);

        const mergedMismatch = await engine.executeRaw<{ event_slugs: string[]; event_hashes: string[] }>(
          'SELECT event_slugs, event_hashes FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2 AND content_hash = $3',
          ['default', destPage.id, 'dual-mismatch-hash'],
        );
        expect(mergedMismatch).toEqual([
          { event_slugs: ['ev/m1', 'ev/m2'], event_hashes: ['hm-1', 'hm-2', 'hm-extra'] },
        ]);

        const mergedExtra = await engine.executeRaw<{ content_hash: string; slug: string }>(
          'SELECT content_hash, slug FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2 AND content_hash = $3',
          ['default', destPage.id, 'old-hash-extra'],
        );
        expect(mergedExtra).toEqual([{ content_hash: 'old-hash-extra', slug: DEST }]);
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

    test('Pass 2 privacy parity: reused depth slug fail-closed, moved_to derived_from declared lineage, and dependentsSql clear/remove across renames', async () => {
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

          // 1b. Reverse reused depth slug (p2/specialist-batched#1): world page moves old->new (alias intact), then NEW private page takes old.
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

    test('Pass 2 state matrix & money: fact_fence/extracted_facts normal + fallback holds, live+retired extracted_facts items + item_set_hash, and lossless moveChroniclePageIdReferences', async () => {
      const { engine, close } = await openClassicBrain(backend);
      try {
        // 1. fact_fence normal_rename: moves live AND held (updating held_context.slug), clears stale dest held
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage('notes/ff-old', { type: 'note', title: 'FF', compiled_truth: 'body', frontmatter: {} }, { sourceId: 'default' });
        });
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context)
           VALUES
             ('default', 'fact_fence', 'page:notes/ff-old', 1, 'live', 'op-ff-live', NULL, 'h1', NULL, NULL),
             ('default', 'fact_fence', 'page:notes/ff-old', 0, 'held', 'op-ff-held', 'hold-ff-old', 'h2', 'fence_absent', '{"slug":"notes/ff-old"}'::jsonb),
             ('default', 'fact_fence', 'page:notes/ff-new', 0, 'held', 'op-ff-stale-dest', 'hold-ff-dest', 'h3', 'fence_absent', '{"slug":"notes/ff-new"}'::jsonb)`,
        );
        await maintenanceTransaction(engine, tx => tx.updateSlug('notes/ff-old', 'notes/ff-new', { sourceId: 'default' }));
        const ffRows = await engine.executeRaw<{ state: string; operation_id: string; slug: string | null }>(
          "SELECT state, operation_id, held_context->>'slug' AS slug FROM derived_generations WHERE source_id = 'default' AND kind = 'fact_fence' AND owner_key = 'page:notes/ff-new' ORDER BY state",
        );
        expect(ffRows).toEqual([
          { state: 'held', operation_id: 'op-ff-held', slug: 'notes/ff-new' },
          { state: 'live', operation_id: 'op-ff-live', slug: null },
        ]);

        // 2. fact_fence & take_fence fallback_carry when dest has live (no dest held) and moving has held -> moving held is dropped (not moved over dest live)
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage('notes/ff-fb-old', { type: 'note', title: 'FB Old', compiled_truth: 'body', frontmatter: {} }, { sourceId: 'default' });
          await tx.putPage('notes/ff-fb-new', { type: 'note', title: 'FB New', compiled_truth: 'body', frontmatter: {} }, { sourceId: 'default' });
        });
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context)
           VALUES
             ('default', 'fact_fence', 'page:notes/ff-fb-old', 0, 'held', 'op-fb-moving-held', 'hold-fb-m', 'h1', 'fence_absent', '{"slug":"notes/ff-fb-old"}'::jsonb),
             ('default', 'fact_fence', 'page:notes/ff-fb-new', 2, 'live', 'op-fb-dest-live', NULL, 'h2', NULL, NULL),
             ('default', 'take_fence', 'page:notes/ff-fb-old', 0, 'held', 'op-tfb-moving-held', 'hold-tfb-m', 'h3', 'fence_absent', '{"slug":"notes/ff-fb-old"}'::jsonb),
             ('default', 'take_fence', 'page:notes/ff-fb-new', 2, 'live', 'op-tfb-dest-live', NULL, 'h4', NULL, NULL)`,
        );
        await maintenanceTransaction(engine, tx => moveSlugBindings(tx, 'default', 'notes/ff-fb-old', 'notes/ff-fb-new'));
        expect(
          await engine.executeRaw<{ kind: string; state: string; operation_id: string }>(
            "SELECT kind, state, operation_id FROM derived_generations WHERE source_id = 'default' AND kind IN ('fact_fence', 'take_fence') AND owner_key IN ('page:notes/ff-fb-old', 'page:notes/ff-fb-new') ORDER BY kind, state",
          ),
        ).toEqual([
          { kind: 'fact_fence', state: 'live', operation_id: 'op-fb-dest-live' },
          { kind: 'take_fence', state: 'live', operation_id: 'op-tfb-dest-live' },
        ]);

        // 3. chronicle_event & extracted_facts fallback_carry when moving ONLY has held (dropMovingHeld: true) preserves dest held!
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage('notes/ef-fb-old', { type: 'note', title: 'EF Old', compiled_truth: 'body', frontmatter: {} }, { sourceId: 'default' });
          await tx.putPage('notes/ef-fb-new', { type: 'note', title: 'EF New', compiled_truth: 'body', frontmatter: {} }, { sourceId: 'default' });
        });
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason)
           VALUES
             ('default', 'chronicle_event', 'depth:notes/ef-fb-old', 0, 'held', 'op-ce-m-held', 'hold-ce-m', 'h0', 'shrunk'),
             ('default', 'chronicle_event', 'depth:notes/ef-fb-new', 0, 'held', 'op-ce-d-held', 'hold-ce-d', 'h0d', 'shrunk'),
             ('default', 'extracted_facts', 'page:notes/ef-fb-old:conversation', 0, 'held', 'op-ef-m-held', 'hold-ef-m', 'h1', 'shrunk'),
             ('default', 'extracted_facts', 'page:notes/ef-fb-new:conversation', 0, 'held', 'op-ef-d-held', 'hold-ef-d', 'h2', 'shrunk')`,
        );
        await maintenanceTransaction(engine, tx => moveSlugBindings(tx, 'default', 'notes/ef-fb-old', 'notes/ef-fb-new'));
        expect(
          await engine.executeRaw<{ kind: string; owner_key: string; operation_id: string }>(
            "SELECT kind, owner_key, operation_id FROM derived_generations WHERE source_id = 'default' AND owner_key IN ('depth:notes/ef-fb-old', 'depth:notes/ef-fb-new', 'page:notes/ef-fb-old:conversation', 'page:notes/ef-fb-new:conversation') ORDER BY kind",
          ),
        ).toEqual([
          { kind: 'chronicle_event', owner_key: 'depth:notes/ef-fb-new', operation_id: 'op-ce-d-held' },
          { kind: 'extracted_facts', owner_key: 'page:notes/ef-fb-new:conversation', operation_id: 'op-ef-d-held' },
        ]);

        // 4. extracted_facts real publish + normal_rename: live NULL-preimage item, cross-page item, retired preimage, item_set_hash, and re-publish without shrink hold!
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage('people/alice-old', { type: 'person', title: 'Alice', compiled_truth: 'Alice notes', frontmatter: {} }, { sourceId: 'default' });
          await tx.putPage('meetings/other-host', { type: 'meeting', title: 'Other Host', compiled_truth: 'Host notes', frontmatter: {} }, { sourceId: 'default' });
        });
        const pub1 = await publishExtractedFacts(engine, {
          sourceId: 'default',
          slug: 'people/alice-old',
          writer: 'conversation',
          coverage: 'whole_body',
          input: { pin: 'pin-1', size: 11 },
          facts: [{ entity_slug: 'people/alice-old', fact: 'Alice prefers Rust', kind: 'preference', visibility: 'world' }],
        });
        expect(pub1.state).toBe('published');
        const pubCross = await publishExtractedFacts(engine, {
          sourceId: 'default',
          slug: 'meetings/other-host',
          writer: 'conversation',
          coverage: 'whole_body',
          input: { pin: 'pin-c1', size: 10 },
          facts: [{ entity_slug: 'people/alice-old', fact: 'Alice leads infrastructure', kind: 'preference', visibility: 'world' }],
        });
        expect(pubCross.state).toBe('published');
        const [selfGen] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM derived_generations WHERE source_id = 'default' AND kind = 'extracted_facts' AND owner_key = 'page:people/alice-old:conversation' AND state = 'live'",
        );
        const oldRetiredIdentity = extractedFactIdentity({ fact: 'Alice retired claim', visibility: 'private', entity_slug: 'people/alice-old', attributed_to: null });
        await engine.executeRaw(
          `INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, preimage, preimage_bytes, pending)
           VALUES ($1, $2, $3, 'retired', $4::text::jsonb, 90, false)`,
          [selfGen!.id, `fact:${oldRetiredIdentity}`, oldRetiredIdentity, JSON.stringify({ id: 999, fact: 'Alice retired claim', visibility: 'private', entity_slug: 'people/alice-old', attributed_to: null })],
        );
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason)
           VALUES ('default', 'extracted_facts', 'page:people/alice-old:conversation', 0, 'held', 'op-ef-norm-held', 'hold-ef-n', 'h-n', 'shrunk')`,
        );

        await maintenanceTransaction(engine, tx => tx.updateSlug('people/alice-old', 'people/alice-new', { sourceId: 'default' }));

        const expectedSelfKey = extractedFactItemKey({ fact: 'Alice prefers Rust', visibility: 'world', entity_slug: 'people/alice-new', attributed_to: null });
        const expectedSelfId = extractedFactIdentity({ fact: 'Alice prefers Rust', visibility: 'world', entity_slug: 'people/alice-new', attributed_to: null });
        const expectedRetKey = extractedFactItemKey({ fact: 'Alice retired claim', visibility: 'private', entity_slug: 'people/alice-new', attributed_to: null });
        const expectedCrossKey = extractedFactItemKey({ fact: 'Alice leads infrastructure', visibility: 'world', entity_slug: 'people/alice-new', attributed_to: null });

        expect(
          await engine.executeRaw("SELECT id FROM derived_generations WHERE source_id = 'default' AND kind = 'extracted_facts' AND owner_key = 'page:people/alice-new:conversation' AND state = 'held'"),
        ).toEqual([]);
        const [movedSelfGen] = await engine.executeRaw<{ id: number; item_set_hash: string }>(
          "SELECT id, item_set_hash FROM derived_generations WHERE source_id = 'default' AND kind = 'extracted_facts' AND owner_key = 'page:people/alice-new:conversation' AND state = 'live'",
        );
        expect(movedSelfGen!.item_set_hash).toBe(itemSetHash([{ key: expectedSelfKey, identityHash: expectedSelfId }]));
        const movedSelfItems = await engine.executeRaw<{ item_key: string; action: string; entity_slug: string | null }>(
          "SELECT item_key, action, preimage->>'entity_slug' AS entity_slug FROM derived_generation_items WHERE generation_id = $1 ORDER BY action",
          [movedSelfGen!.id],
        );
        expect(movedSelfItems).toEqual([
          { item_key: expectedSelfKey, action: 'published', entity_slug: null },
          { item_key: expectedRetKey, action: 'retired', entity_slug: 'people/alice-new' },
        ]);
        const [crossGen] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM derived_generations WHERE source_id = 'default' AND kind = 'extracted_facts' AND owner_key = 'page:meetings/other-host:conversation' AND state = 'live'",
        );
        expect(
          await engine.executeRaw<{ item_key: string }>('SELECT item_key FROM derived_generation_items WHERE generation_id = $1', [crossGen!.id]),
        ).toEqual([{ item_key: expectedCrossKey }]);

        // Subsequent publishExtractedFacts on people/alice-new recognizes the exact re-keyed item (state='unchanged', zero shrink hold)!
        const pub2 = await publishExtractedFacts(engine, {
          sourceId: 'default',
          slug: 'people/alice-new',
          writer: 'conversation',
          coverage: 'whole_body',
          input: { pin: 'pin-2', size: 12 },
          facts: [{ entity_slug: 'people/alice-new', fact: 'Alice prefers Rust', kind: 'preference', visibility: 'world' }],
        });
        expect(pub2.state).toBe('unchanged');

        // 5. Lossless spend/cap preservation and terminal failed/judge_refused precedence in moveChroniclePageIdReferences
        await maintenanceTransaction(engine, async tx => {
          await tx.putPage('meetings/money-src', { type: 'meeting', title: 'Money Src', compiled_truth: 'm1', frontmatter: {} }, { sourceId: 'default' });
          await tx.putPage('meetings/money-dst', { type: 'meeting', title: 'Money Dst', compiled_truth: 'm2', frontmatter: {} }, { sourceId: 'default' });
        });
        const mSrc = (await engine.getPage('meetings/money-src', { sourceId: 'default' }))!;
        const mDst = (await engine.getPage('meetings/money-dst', { sourceId: 'default' }))!;
        await engine.executeRaw(
          `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, cost_usd, unpriced, attempts, judge_input_failures, cost_attempts, campaign_id, attempt_cap_usd, max_attempts, pricing_policy, campaign_max_usd)
           VALUES
             ('default', $1, 'h-win-ext', $3, 'meetings/money-src', 'extracted', NULL, 'backfill', 0.25, false, 2, 1, ARRAY[1,2], 'camp-1', 1.00, NULL, NULL, NULL),
             ('default', $2, 'h-win-ext', $3, 'meetings/money-dst', 'skipped', 'too_short', 'backfill', 0.10, true, 1, 2, ARRAY[2,3], NULL, NULL, 5, 'strict', 10.00),
             ('default', $1, 'h-win-fail', $3, 'meetings/money-src', 'failed', 'timeout', 'backfill', 0.15, false, 3, 2, ARRAY[1], 'camp-2', NULL, 4, NULL, NULL),
             ('default', $2, 'h-win-fail', $3, 'meetings/money-dst', 'pending', NULL, 'backfill', 0.05, false, 1, 1, ARRAY[2], NULL, 0.50, NULL, 'strict', NULL),
             ('default', $1, 'h-win-refused', $3, 'meetings/money-src', 'skipped', 'judge_refused', 'auto', 0.08, false, 2, 3, ARRAY[1], NULL, NULL, NULL, NULL, NULL),
             ('default', $2, 'h-win-refused', $3, 'meetings/money-dst', 'skipped', 'too_short', 'auto', 0.02, false, 1, 0, ARRAY[2], NULL, NULL, NULL, NULL, NULL)`,
          [mSrc.id, mDst.id, CHRONICLE_EXTRACTOR_VERSION],
        );
        await maintenanceTransaction(engine, tx => movePageIdReferences(tx, mSrc.id, mDst.id));

        const folded = await engine.executeRaw<{
          content_hash: string; state: string; reason: string | null; cost_usd: string | number; unpriced: boolean;
          attempts: number; judge_input_failures: number; cost_attempts: number[]; campaign_id: string | null;
          attempt_cap_usd: string | number | null; max_attempts: number | null; pricing_policy: string | null; campaign_max_usd: string | number | null;
        }>(
          'SELECT content_hash, state, reason, cost_usd, unpriced, attempts, judge_input_failures, cost_attempts, campaign_id, attempt_cap_usd, max_attempts, pricing_policy, campaign_max_usd FROM chronicle_page_state WHERE source_id = $1 AND page_id = $2 ORDER BY content_hash',
          ['default', mDst.id],
        );
        const byHash = Object.fromEntries(folded.map(r => [r.content_hash, r]));
        expect(byHash['h-win-ext']).toMatchObject({
          state: 'extracted',
          unpriced: true,
          attempts: 3,
          judge_input_failures: 3,
          cost_attempts: [1, 2, 3],
          campaign_id: 'camp-1',
          max_attempts: 5,
          pricing_policy: 'strict',
        });
        expect(Number(byHash['h-win-ext']!.cost_usd)).toBeCloseTo(0.35, 6);
        expect(Number(byHash['h-win-ext']!.attempt_cap_usd)).toBeCloseTo(1.0, 6);
        expect(Number(byHash['h-win-ext']!.campaign_max_usd)).toBeCloseTo(10.0, 6);
        expect(byHash['h-win-fail']).toMatchObject({ state: 'failed', attempts: 4, judge_input_failures: 3, cost_attempts: [1, 2], campaign_id: 'camp-2', max_attempts: 4, pricing_policy: 'strict' });
        expect(Number(byHash['h-win-fail']!.cost_usd)).toBeCloseTo(0.20, 6);
        expect(byHash['h-win-refused']).toMatchObject({ state: 'skipped', reason: 'judge_refused', attempts: 3, judge_input_failures: 3, cost_attempts: [1, 2] });
        expect(Number(byHash['h-win-refused']!.cost_usd)).toBeCloseTo(0.10, 6);
      } finally {
        await close();
      }
    }, 120_000);

    test('Pass 2 trust backfill/relower on renamed untrusted depth and shadow WRITE_MAP.updateSlug', async () => {
      // 1. Shadow WRITE_MAP.updateSlug covers chronicle_page_state, derived_generations, and derived_generation_items
      expect(WRITE_MAP.updateSlug.tables).toEqual(expect.arrayContaining(['chronicle_page_state', 'derived_generations', 'derived_generation_items']));
      const planTargets = WRITE_MAP.updateSlug.plan?.(['meetings/old', 'meetings/new', { sourceId: 'default' }]) ?? [];
      expect(planTargets.map(t => t.relation)).toEqual(expect.arrayContaining(['chronicle_page_state', 'derived_generations', 'derived_generation_items']));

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

    test('Pass 2 windowCoversLiveEvents reused-slug scoping and truncated-window non-retirement', async () => {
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
  });
}
