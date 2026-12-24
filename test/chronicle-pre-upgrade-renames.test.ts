/**
 * Pages an older release renamed just before the upgrade keep their Life Chronicle events (follow-up to #13022).
 * That release moved the page and left the event generation and the ledger rows at the old slug, so the first nightly
 * run read the page as deleted and retired its events, or a page that took the old slug retired them as its own.
 *
 * `beforeUpgrade` makes a rename leave exactly that: the rename runs, then the ledger slugs and generation keys go back.
 * Runs on PGLite by default and on PostgreSQL 16 when `DATABASE_URL` is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { performSync } from '../src/commands/sync.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { generationsRepair } from '../src/core/generations/repair.ts';
import type { ChronicleJudge } from '../src/core/chronicle/extract-events.ts';
import { runChronicleJob } from '../src/core/chronicle/job.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { upsertChronicleRow } from '../src/core/chronicle/ledger.ts';
import { mergeTwinInto } from '../src/core/persistence/twin-merge.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const TODAY = new Date().toISOString().slice(0, 10);
const LONG_AGO = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
const BODY = 'Alice Example and Bob Example reviewed the beta release checklist and confirmed every delivery milestone. '.repeat(3);

const meeting = (engine: BrainEngine, slug: string, title: string, body = BODY, date = TODAY) =>
  maintenanceTransaction(engine, tx => tx.putPage(slug, { type: 'meeting', title, compiled_truth: body, frontmatter: { date } }, { sourceId: 'default' }));
const remove = (engine: BrainEngine, slug: string) => maintenanceTransaction(engine, tx => tx.softDeletePage(slug, { sourceId: 'default' }));
const rename = async (engine: BrainEngine, oldSlug: string, newSlug: string) => {
  expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug, newSlug, to: `${newSlug}.md` })).toBe('renamed');
};
const titled = (title: string) => `Commitment for ${title}`;

async function beforeUpgrade(engine: BrainEngine, renames: () => Promise<unknown>): Promise<void> {
  const generations = await engine.executeRaw<{ id: number; owner_key: string }>("SELECT id, owner_key FROM derived_generations WHERE kind = 'chronicle_event'");
  const ledger = await engine.executeRaw<{ page_id: number; slug: string }>('SELECT DISTINCT page_id, slug FROM chronicle_page_state');
  await renames();
  for (const row of generations) await engine.executeRaw("UPDATE derived_generations SET owner_key = owner_key || '~undo' WHERE id = $1", [row.id]);
  for (const row of generations) await engine.executeRaw('UPDATE derived_generations SET owner_key = $2 WHERE id = $1', [row.id, row.owner_key]);
  for (const row of ledger) await engine.executeRaw('UPDATE chronicle_page_state SET slug = $2 WHERE page_id = $1', [row.page_id, row.slug]);
}

/** One nightly phase; each page yields one event named after its title, or what `events` returns for it. */
async function night(engine: BrainEngine, events: (title: string) => string[] = title => [titled(title)], failing?: ChronicleJudge) {
  await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second', decided_at = now() - interval '1 hour' WHERE state = 'pending'");
  const judge: ChronicleJudge = async input => ({ events: events(String(input.title)).map(what => ({ when: TODAY, who: ['people/alice-example'], what, kind: 'commitment' })) });
  const result = await runPhaseChronicle(engine, { judge: failing ?? judge });
  const d = result.details as unknown as Record<string, number>;
  expect(result.details.source_errors).toBeUndefined();
  return { judged: d.judged, retired: d.events_retired };
}

const liveEvents = async (engine: BrainEngine) => (await engine.executeRaw<{ what: string }>(
  "SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE type = 'event' AND deleted_at IS NULL ORDER BY 1")).map(row => row.what);
const timeline = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ summary: string }>(
  'SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 AND p.deleted_at IS NULL ORDER BY 1', [slug])).map(row => row.summary);
/** The live events each generation key lists. */
const filed = async (engine: BrainEngine) => Object.fromEntries((await engine.executeRaw<{ owner_key: string; whats: string[] }>(
  `SELECT g.owner_key, array_agg(e.frontmatter->'event'->>'what' ORDER BY e.frontmatter->'event'->>'what') AS whats FROM derived_generations g
     JOIN derived_generation_items i ON i.generation_id = g.id AND i.action <> 'retired' JOIN pages e ON e.slug = i.item_key AND e.deleted_at IS NULL
    WHERE g.kind = 'chronicle_event' AND g.state = 'live' GROUP BY g.owner_key ORDER BY 1`)).map(row => [row.owner_key, row.whats]));

for (const backend of testBackends()) {
  describe(`renames made by an older release (${backend})`, () => {
    let shared: PGLiteEngine | null = null;
    beforeAll(async () => {
      if (backend !== 'pglite') return;
      shared = new PGLiteEngine();
      await shared.connect({});
      await shared.initSchema();
    }, 120_000);
    afterAll(async () => { await shared?.disconnect(); });

    const brain = (run: (engine: BrainEngine) => Promise<void>) => async () => {
      const pg = backend === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
      if (!pg) await resetPgliteState(shared!);
      const engine: BrainEngine = pg?.engine ?? shared!;
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        await run(engine);
      } finally {
        await pg?.close();
      }
    };

    test('a renamed page keeps its events and timeline rows, and still loses them when it is deleted', brain(async engine => {
      await meeting(engine, 'meetings/old', 'Launch');
      expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
      await beforeUpgrade(engine, () => rename(engine, 'meetings/old', 'meetings/new'));
      expect(await filed(engine)).toEqual({ 'depth:meetings/old': [titled('Launch')] });
      for (let run = 0; run < 2; run++) expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await liveEvents(engine)).toEqual([titled('Launch')]);
      expect(await timeline(engine, 'meetings/new')).toEqual([titled('Launch')]);
      expect(await filed(engine)).toEqual({ 'depth:meetings/new': [titled('Launch')] });
      expect(await engine.executeRaw('SELECT DISTINCT slug FROM chronicle_page_state')).toEqual([{ slug: 'meetings/new' }]);
      await remove(engine, 'meetings/new');
      expect(await night(engine)).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual([]);
    }), 120_000);

    test('more renames than one orphan sweep handles, and deletions beside them', brain(async engine => {
      const slugs = Array.from({ length: 55 }, (_, i) => `meetings/m${i}`);
      for (const slug of [...slugs, 'meetings/gone']) await meeting(engine, slug, slug);
      while ((await night(engine)).judged) { /* 50 a run, within the daily limit below */ await engine.executeRaw('DELETE FROM chronicle_judge_reservations'); }
      expect(await liveEvents(engine)).toHaveLength(56);
      await beforeUpgrade(engine, async () => { for (const slug of slugs) await rename(engine, slug, `${slug}-new`); });
      await remove(engine, 'meetings/gone');
      expect(await night(engine)).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual(slugs.map(titled).sort());
    }), 240_000);

    test('a page that took the old slug does not retire the renamed page\'s events, and gets its own', brain(async engine => {
      await meeting(engine, 'meetings/slot', 'Moved');
      await night(engine);
      await beforeUpgrade(engine, async () => { await rename(engine, 'meetings/slot', 'meetings/moved'); await meeting(engine, 'meetings/slot', 'Second'); });
      expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/moved': [titled('Moved')], 'depth:meetings/slot': [titled('Second')] });
      expect(await timeline(engine, 'meetings/moved')).toEqual([titled('Moved')]);
      await remove(engine, 'meetings/slot');
      expect(await night(engine)).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual([titled('Moved')]);
    }), 120_000);

    test('the one-page job takes the renamed page\'s events over before it extracts the page now at the old slug', brain(async engine => {
      await meeting(engine, 'meetings/slot', 'Moved');
      await night(engine);
      await beforeUpgrade(engine, async () => { await rename(engine, 'meetings/slot', 'meetings/moved'); await meeting(engine, 'meetings/slot', 'Second'); });
      const judge: ChronicleJudge = async () => ({ events: [{ when: TODAY, who: ['people/alice-example'], what: titled('Second'), kind: 'commitment' }] });
      expect(await runChronicleJob(engine, { slug: 'meetings/slot', sourceId: 'default', trigger: 'legacy', judge })).toMatchObject({ status: 'extracted', events_retired: 0 });
      expect(await liveEvents(engine)).toEqual([titled('Moved'), titled('Second')]);
    }), 120_000);

    test('chains and swaps of slugs settle', brain(async engine => {
      for (const name of ['a', 'b', 'c', 'd']) await meeting(engine, `meetings/${name}`, name);
      await night(engine);
      await beforeUpgrade(engine, async () => {
        for (const [from, to] of [['a', 'tmp'], ['b', 'a'], ['tmp', 'b'], ['c', 'e'], ['d', 'c']] as const) await rename(engine, `meetings/${from}`, `meetings/${to}`);
      });
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/a': [titled('b')], 'depth:meetings/b': [titled('a')], 'depth:meetings/c': [titled('d')], 'depth:meetings/e': [titled('c')] });
      expect(await timeline(engine, 'meetings/b')).toEqual([titled('a')]);
    }), 120_000);

    test('a rename by the older release and another by this one', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Launch');
      await night(engine);
      await beforeUpgrade(engine, async () => { await rename(engine, 'meetings/a', 'meetings/b'); await meeting(engine, 'meetings/a', 'Second'); });
      await rename(engine, 'meetings/b', 'meetings/c');
      expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/a': [titled('Second')], 'depth:meetings/c': [titled('Launch')] });
    }), 120_000);

    test('a page renamed onto the slug of a deleted page keeps its events, and the deleted page\'s retire', brain(async engine => {
      await meeting(engine, 'meetings/gone', 'Gone');
      await meeting(engine, 'meetings/old', 'Launch');
      await night(engine);
      await remove(engine, 'meetings/gone');
      await beforeUpgrade(engine, () => rename(engine, 'meetings/old', 'meetings/gone'));
      expect(await night(engine)).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual([titled('Launch')]);
      expect(await timeline(engine, 'meetings/gone')).toEqual([titled('Launch')]);
    }), 120_000);

    test('a fallback rename, where the page has a new id, keeps the events', brain(async engine => {
      await meeting(engine, 'meetings/old', 'Launch');
      await night(engine);
      await meeting(engine, 'meetings/new', 'Launch', BODY, LONG_AGO);
      await beforeUpgrade(engine, () => carryRenameIdentity(engine, 'default', 'meetings/old', 'meetings/new'));
      await remove(engine, 'meetings/old');
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/new': [titled('Launch')] });
      expect(await timeline(engine, 'meetings/new')).toEqual([titled('Launch')]);
    }), 120_000);

    test('an event without a timeline row follows the ledger', brain(async engine => {
      await meeting(engine, 'meetings/old', 'Launch');
      await night(engine);
      await engine.executeRaw('DELETE FROM timeline_entries');
      await beforeUpgrade(engine, () => rename(engine, 'meetings/old', 'meetings/new'));
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/new': [titled('Launch')] });
    }), 120_000);

    test('a renamed page edited before the first nightly run replaces its events, and keeps them when the new result is partial', brain(async engine => {
      await meeting(engine, 'meetings/whole', 'Whole');
      await meeting(engine, 'meetings/none', 'None');
      await night(engine);
      await beforeUpgrade(engine, async () => {
        for (const name of ['whole', 'none']) {
          await rename(engine, `meetings/${name}`, `meetings/${name}-new`);
          await meeting(engine, `meetings/${name}-new`, `${name} edited`, `${BODY} One more line.`);
        }
      });
      expect(await night(engine, title => title === 'none edited' ? [] : [titled(title)])).toEqual({ judged: 2, retired: 1 });
      expect(await liveEvents(engine)).toEqual([titled('None'), titled('whole edited')]);
    }), 120_000);

    /** Moves the live event `what` from the generation at `from` into one at `to` (made when there is none), the way the older release left it. */
    const refile = async (engine: BrainEngine, what: string, from: string, to: string) => {
      const [item] = await engine.executeRaw<{ item_key: string; identity_hash: string }>(
        `SELECT i.item_key, i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id JOIN pages e ON e.slug = i.item_key
          WHERE g.owner_key = $1 AND g.state = 'live' AND e.frontmatter->'event'->>'what' = $2`, [`depth:${from}`, what]);
      await engine.executeRaw(`INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, input_pin, item_set_hash)
        VALUES ('default', 'chronicle_event', $1, 1, 'live', 'older-release', 'older-release', 'older-release') ON CONFLICT DO NOTHING`, [`depth:${to}`]);
      await engine.executeRaw(`DELETE FROM derived_generation_items i USING derived_generations g WHERE g.id = i.generation_id AND g.owner_key = $1 AND i.item_key = $2`, [`depth:${from}`, item!.item_key]);
      await engine.executeRaw(`INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action)
        SELECT id, $2, $3, 'kept' FROM derived_generations WHERE owner_key = $1 AND state = 'live'`, [`depth:${to}`, item!.item_key, item!.identity_hash]);
    };

    test('events the page got under its new slug: next to a partial result the old ones stay, a complete one replaces them', brain(async engine => {
      const both = (title: string) => [`${title} first`, `${title} second`];
      for (const name of ['partial', 'complete']) await meeting(engine, `meetings/${name}-new`, name);
      await night(engine, both);
      for (const name of ['partial', 'complete']) {
        await refile(engine, `${name} first`, `meetings/${name}-new`, `meetings/${name}`);
        await engine.executeRaw("UPDATE derived_generations SET completeness = jsonb_build_object('complete', $2::boolean) WHERE owner_key = $1", [`depth:meetings/${name}-new`, name === 'complete']);
      }
      expect(await night(engine, both)).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual(['complete second', 'partial first', 'partial second']);
      expect(await timeline(engine, 'meetings/partial-new')).toEqual(['partial first', 'partial second']);
      await remove(engine, 'meetings/partial-new');
      expect(await night(engine, both)).toEqual({ judged: 0, retired: 2 });
      expect(await liveEvents(engine)).toEqual(['complete second']);
    }), 120_000);

    test('one generation that lists events of the renamed page and of the page now at its slug is split between them', brain(async engine => {
      await meeting(engine, 'meetings/slot', 'Second');
      await meeting(engine, 'meetings/moved', 'Moved');
      await night(engine);
      await refile(engine, titled('Moved'), 'meetings/moved', 'meetings/slot');
      await engine.executeRaw("DELETE FROM derived_generations WHERE owner_key = 'depth:meetings/moved'");
      expect(await filed(engine)).toEqual({ 'depth:meetings/slot': [titled('Moved'), titled('Second')] });
      await meeting(engine, 'meetings/slot', 'Third', `${BODY} One more line.`);
      expect(await night(engine)).toEqual({ judged: 1, retired: 1 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/moved': [titled('Moved')], 'depth:meetings/slot': [titled('Third')] });
      await remove(engine, 'meetings/moved');
      expect(await night(engine)).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual([titled('Third')]);
    }), 120_000);

    /** Runs `extract` the way the older release did after a rename: without knowing what the page produced under its earlier slug. */
    const unaware = async (engine: BrainEngine, extract: () => Promise<unknown>) => {
      const generations = await engine.executeRaw<{ id: number; owner_key: string }>("SELECT id, owner_key FROM derived_generations WHERE kind = 'chronicle_event' AND state = 'live'");
      const ledger = await engine.executeRaw<{ page_id: number; content_hash: string; event_slugs: string[]; event_hashes: string[] }>('SELECT page_id, content_hash, event_slugs, event_hashes FROM chronicle_page_state');
      await engine.executeRaw("UPDATE derived_generations SET owner_key = owner_key || '~hidden', state = 'superseded' WHERE state = 'live'");
      await engine.executeRaw("UPDATE chronicle_page_state SET event_slugs = '{}', event_hashes = '{}'");
      await extract();
      for (const row of generations) await engine.executeRaw("UPDATE derived_generations SET owner_key = $2, state = 'live' WHERE id = $1", [row.id, row.owner_key]);
      for (const row of ledger) {
        await engine.executeRaw('UPDATE chronicle_page_state SET event_slugs = $3, event_hashes = $4 WHERE page_id = $1 AND content_hash = $2', [row.page_id, row.content_hash, row.event_slugs, row.event_hashes]);
      }
    };

    for (const complete of [true, false]) {
      test(`a page renamed back to its first slug keeps its newest ${complete ? 'result, which replaces the older one' : 'result next to the older one when it is partial'}`, brain(async engine => {
        await meeting(engine, 'meetings/a', 'Stale');
        await night(engine);
        await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
        await unaware(engine, async () => {
          await meeting(engine, 'meetings/b', 'Newest', `${BODY} One more line.`);
          expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
        });
        await engine.executeRaw("UPDATE derived_generations SET completeness = jsonb_build_object('complete', $1::boolean) WHERE owner_key = 'depth:meetings/b'", [complete]);
        await beforeUpgrade(engine, () => rename(engine, 'meetings/b', 'meetings/a'));
        await meeting(engine, 'meetings/b', 'Unrelated', BODY, LONG_AGO);
        expect(await filed(engine)).toEqual({ 'depth:meetings/a': [titled('Stale')], 'depth:meetings/b': [titled('Newest')] });
        const kept = complete ? [titled('Newest')] : [titled('Newest'), titled('Stale')];
        for (let run = 0; run < 2; run++) expect(await night(engine)).toEqual({ judged: 0, retired: complete && run === 0 ? 1 : 0 });
        expect(await liveEvents(engine)).toEqual(kept);
        expect(await timeline(engine, 'meetings/a')).toEqual(kept);
        expect(await filed(engine)).toEqual({ 'depth:meetings/a': kept });
      }), 120_000);
    }

    test('an edit undone and redone before the first nightly run: the events of the text the page has stay', brain(async engine => {
      const later = `${BODY} One more line.`;
      await meeting(engine, 'meetings/a', 'Stale');
      await night(engine);
      await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
      await unaware(engine, async () => { await meeting(engine, 'meetings/b', 'Newest', later); await night(engine); });
      for (const [title, body] of [['Stale', BODY], ['Newest', later]] as const) {
        await meeting(engine, 'meetings/b', title, body);
        const page = (await engine.getPage('meetings/b', { sourceId: 'default' }))!;
        await upsertChronicleRow(engine, { sourceId: 'default', pageId: Number(page.id), contentHash: page.content_hash!, slug: 'meetings/b', state: 'pending', reason: null, trigger: 'auto', nextAttemptAt: new Date() });
      }
      await night(engine);
      expect(await liveEvents(engine)).toEqual([titled('Newest')]);
    }), 120_000);

    test('an edit undone before the first nightly run, whose extraction fails: every event stays until it succeeds', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Alpha');
      await night(engine);
      await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
      await unaware(engine, async () => { await meeting(engine, 'meetings/b', 'Newer', `${BODY} One more line.`); await night(engine); });
      await meeting(engine, 'meetings/b', 'Alpha');
      expect(await night(engine, undefined, async () => ({ failure: 'chat_error', events: [] }))).toEqual({ judged: 1, retired: 0 });
      expect(await liveEvents(engine)).toEqual([titled('Alpha'), titled('Newer')]);
      await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at = now() - interval '1 second' WHERE state = 'failed'");
      await night(engine);
      expect(await liveEvents(engine)).toEqual([titled('Alpha')]);
    }), 120_000);

    test('an event without a timeline row that a deleted page produced again leaves the renamed page\'s own events alone', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Initial');
      await night(engine);
      await meeting(engine, 'meetings/a', 'Current', `${BODY} New decision.`);
      await night(engine);
      await rename(engine, 'meetings/a', 'meetings/b');
      await meeting(engine, 'meetings/a', 'Initial', `${BODY} This is a different meeting.`);
      await night(engine);
      expect(await liveEvents(engine)).toEqual([titled('Current'), titled('Initial')]);
      await engine.executeRaw("DELETE FROM timeline_entries WHERE event_page_id = (SELECT id FROM pages WHERE frontmatter->'event'->>'what' = $1 AND deleted_at IS NULL)", [titled('Initial')]);
      await remove(engine, 'meetings/a');
      await night(engine);
      expect(await liveEvents(engine)).toEqual([titled('Current')]);
      expect(await filed(engine)).toEqual({ 'depth:meetings/b': [titled('Current')] });
    }), 120_000);

    const idOf = async (engine: BrainEngine, slug: string) => Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
    const fold = async (engine: BrainEngine, twin: string, survivor: string) => {
      const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
      const [kept, gone] = [{ page_id: await idOf(engine, survivor), slug: survivor }, { page_id: await idOf(engine, twin), slug: twin }];
      await maintenanceTransaction(engine, tx => mergeTwinInto(tx, { sourceId: 'default', incarnation: source!.incarnation, survivor: kept, twin: gone }));
    };
    for (const first of ['twin', 'survivor']) {
      test(`a page folded into another, the ${first} extracted first: the surviving page keeps its events, and a restored one too`, brain(async engine => {
        for (const slug of first === 'twin' ? ['twin', 'survivor'] : ['survivor', 'twin']) {
          await meeting(engine, `meetings/${slug}`, slug, `${BODY} The ${slug}.`);
          await night(engine);
        }
        await fold(engine, 'meetings/twin', 'meetings/survivor');
        await maintenanceTransaction(engine, tx => tx.restorePage('meetings/twin', { sourceId: 'default' }));
        expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
        expect(await liveEvents(engine)).toEqual([titled('survivor'), titled('twin')]);
        await remove(engine, 'meetings/twin');
        expect(await night(engine)).toEqual({ judged: 0, retired: 1 });
        expect(await liveEvents(engine)).toEqual([titled('survivor')]);
      }), 120_000);
    }

    test('a page folded into another keeps the surviving page\'s events when the folded one was extracted later', brain(async engine => {
      for (const slug of ['survivor', 'twin']) {
        await meeting(engine, `meetings/${slug}`, slug, `${BODY} The ${slug}.`);
        await night(engine);
      }
      await fold(engine, 'meetings/twin', 'meetings/survivor');
      await night(engine);
      expect(await liveEvents(engine)).toEqual([titled('survivor')]);
    }), 120_000);

    test('a page whose rename fell back to an existing one, extracted later: the existing page keeps its events', brain(async engine => {
      await meeting(engine, 'meetings/new', 'Own');
      await night(engine);
      await meeting(engine, 'meetings/old', 'Stale', `${BODY} Old line.`);
      await night(engine);
      await carryRenameIdentity(engine, 'default', 'meetings/old', 'meetings/new');
      await remove(engine, 'meetings/old');
      await night(engine);
      expect(await liveEvents(engine)).toEqual([titled('Own')]);
    }), 120_000);

    test('another page renamed onto the vacated slug after the upgrade, before the first nightly run', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Launch');
      await meeting(engine, 'meetings/c', 'Second');
      await night(engine);
      await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
      await rename(engine, 'meetings/c', 'meetings/a');
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/a': [titled('Second')], 'depth:meetings/b': [titled('Launch')] });
      expect(await timeline(engine, 'meetings/b')).toEqual([titled('Launch')]);
    }), 120_000);

    for (const row of [true, false]) {
      test(`a rename undone after the upgrade, before the first nightly run${row ? '' : ', of an event without a timeline row'}`, brain(async engine => {
        await meeting(engine, 'meetings/a', 'Launch');
        await night(engine);
        if (!row) await engine.executeRaw('DELETE FROM timeline_entries');
        await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
        await rename(engine, 'meetings/b', 'meetings/a');
        for (let run = 0; run < 2; run++) expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
        expect(await filed(engine)).toEqual({ 'depth:meetings/a': [titled('Launch')] });
        expect(await timeline(engine, 'meetings/a')).toEqual(row ? [titled('Launch')] : []);
      }), 120_000);
    }

    test('a page without events renamed onto the vacated slug after the upgrade', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Launch');
      await maintenanceTransaction(engine, tx => tx.putPage('notes/plain', { type: 'note', title: 'Plain', compiled_truth: 'A plain note.', frontmatter: {} }, { sourceId: 'default' }));
      await night(engine);
      await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
      await rename(engine, 'notes/plain', 'meetings/a');
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/b': [titled('Launch')] });
    }), 120_000);

    test('an event without a timeline row stays its page\'s when a new page at the old slug is renamed too', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Launch');
      await night(engine);
      await engine.executeRaw('DELETE FROM timeline_entries');
      await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
      await meeting(engine, 'meetings/a', 'Second');
      await rename(engine, 'meetings/a', 'meetings/x');
      expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/b': [titled('Launch')], 'depth:meetings/x': [titled('Second')] });
    }), 120_000);

    test('events of a fallback rename stay next to a partial result, and restore offers nothing to undo', brain(async engine => {
      await meeting(engine, 'meetings/old', 'Launch');
      await meeting(engine, 'meetings/new', 'Fresh');
      await night(engine);
      await engine.executeRaw(`UPDATE derived_generations SET completeness = '{"complete": false}'::jsonb WHERE owner_key = 'depth:meetings/new'`);
      await beforeUpgrade(engine, () => carryRenameIdentity(engine, 'default', 'meetings/old', 'meetings/new'));
      await remove(engine, 'meetings/old');
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/new': [titled('Fresh'), titled('Launch')] });
      const plan = await generationsRepair.plan(engine, { brain_id: 'test', source_ids: ['default'] }, null, { apply: false, generations: { kind: 'chronicle_event', mode: 'restore', key: 'depth:meetings/new' } });
      expect(plan.items).toEqual([]);
    }), 120_000);

    test('an event without a timeline row follows a second rename made after the upgrade', brain(async engine => {
      await meeting(engine, 'meetings/a', 'Launch');
      await night(engine);
      await engine.executeRaw('DELETE FROM timeline_entries');
      await beforeUpgrade(engine, () => rename(engine, 'meetings/a', 'meetings/b'));
      await rename(engine, 'meetings/b', 'meetings/c');
      expect(await night(engine)).toEqual({ judged: 0, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/c': [titled('Launch')] });
    }), 120_000);

    test('a page put back at the old slug of a fallback rename does not retire the moved page\'s events', brain(async engine => {
      await meeting(engine, 'meetings/old', 'Launch');
      await night(engine);
      await meeting(engine, 'meetings/new', 'Launch', BODY, LONG_AGO);
      await beforeUpgrade(engine, () => carryRenameIdentity(engine, 'default', 'meetings/old', 'meetings/new'));
      await remove(engine, 'meetings/old');
      await meeting(engine, 'meetings/old', 'Second', `${BODY} One more line.`);
      expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
      expect(await filed(engine)).toEqual({ 'depth:meetings/new': [titled('Launch')], 'depth:meetings/old': [titled('Second')] });
      expect(await timeline(engine, 'meetings/new')).toEqual([titled('Launch')]);
    }), 120_000);

    test('a source named like an object member is still processed', brain(async engine => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('constructor', 'constructor')");
      await maintenanceTransaction(engine, tx => tx.putPage('meetings/one', { type: 'meeting', title: 'Launch', compiled_truth: BODY, frontmatter: { date: TODAY } }, { sourceId: 'constructor' }));
      expect(await night(engine)).toEqual({ judged: 1, retired: 0 });
    }), 120_000);

    test('managed brain: renamed in Git before the upgrade, read remotely after the first nightly run', () => managedBrain(async ({ engine, ctx, root }) => {
      const sync = () => performSync(engine, { repoPath: root, noPull: true, noEmbed: true, sourceId: 'default' });
      const run = async () => { const result = await night(engine); await settleManagedGitEffects(engine); return result; };
      await operationsByName.put_page.handler(ctx, { slug: 'meetings/old', content: `---\ntype: meeting\ntitle: Launch\ndate: ${TODAY}\n---\n\n${BODY}\n` });
      await settleManagedGitEffects(engine);
      await sync();
      expect(await run()).toEqual({ judged: 1, retired: 0 });
      await beforeUpgrade(engine, async () => {
        await gitAsync(root, 'mv', 'meetings/old.md', 'meetings/new.md');
        await gitAsync(root, 'commit', '-q', '-m', 'Rename the meeting');
        expect((await sync()).renamed).toBe(1);
      });
      expect(await run()).toEqual({ judged: 0, retired: 0 });
      const remote: OperationContext = { ...ctx, remote: true, auth: { token: 'test-token-1', clientId: 'reader-1', principal: { kind: 'oauth_client', id: 'reader-1' }, scopes: ['read'], allowedSources: ['default'] } };
      const day = await operationsByName.chronicle_day.handler(remote, { date: TODAY }) as Array<{ summary?: string }>;
      expect(day.map(row => row.summary)).toEqual([expect.stringContaining(titled('Launch'))]);
      expect(await timeline(engine, 'meetings/new')).toEqual([titled('Launch')]);
      await gitAsync(root, 'rm', 'meetings/new.md');
      await gitAsync(root, 'commit', '-q', '-m', 'Delete the meeting');
      await sync();
      expect(await run()).toEqual({ judged: 0, retired: 1 });
      expect(await liveEvents(engine)).toEqual([]);
    }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL! : undefined,
      setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);
  });
}
