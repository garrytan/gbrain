/**
 * #11441: with `link_resolution.cross_source` on, a meeting that mentions a person who also has a page in an archived
 * source resolved to the archived page. The meeting-timeline job then failed on every run ("The maintenance source is
 * not active"), the active page never got its row, and a mention link into the archived source was created.
 *
 * An archived source can still be restored, so leaving it out of the name list must not make a pass drop or rewire a
 * link that starts or ends in it. Synthetic content only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtract } from '../src/commands/extract.ts';
import { staleMentionsCheck } from '../src/commands/doctor/checks/stale-mentions.ts';
import { buildGazetteer } from '../src/core/by-mention.ts';
import { restoreSource, softDeleteSource } from '../src/core/destructive-guard.ts';
import { loadLiveMeetingTimelineEligibility } from '../src/core/engine-sql/meeting-timeline-eligibility.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import { extractTimelineFromMeetings } from '../src/core/extract-timeline-from-meetings.ts';
import { readMentionCoverage } from '../src/core/mentions/coverage.ts';
import { runMentionPass } from '../src/core/mentions/pass.ts';
import { previewMentionPass } from '../src/core/mentions/stale.ts';
import { makeExtractTimelineFromMeetingsHandler } from '../src/core/minions/handlers/extract-timeline-from-meetings.ts';
import { lockCoreSources } from '../src/core/persistence/core-guard.ts';
import { lockCounters } from '../src/core/persistence/journal.ts';
import { declarePublication } from '../src/core/persistence/publication-deadline.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { page, resetMentionBrain, sweep } from './helpers/mention-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

const MEETING_DAY = new Date('2026-04-20T00:00:00.000Z');

const addSource = (engine: BrainEngine, id: string) => engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
const setArchived = (engine: BrainEngine, id: string) => engine.executeRaw('UPDATE sources SET archived = true, archived_at = now() WHERE id = $1', [id]);

/** Every link as `source:from -> source:to type/kind`, sorted. */
async function links(engine: BrainEngine): Promise<string[]> {
  return (await engine.executeRaw<{ l: string }>(
    `SELECT f.source_id || ':' || f.slug || ' -> ' || t.source_id || ':' || t.slug || ' ' || l.link_type || '/' || COALESCE(l.link_kind, 'plain') AS l
       FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id`)).map(r => r.l).sort();
}
/** The stored rows of every link that starts in `source`: the same ids mean no pass rewrote one. */
const linkIdsFrom = async (engine: BrainEngine, source: string) => (await engine.executeRaw<{ id: number }>(
  'SELECT l.id FROM links l JOIN pages f ON f.id = l.from_page_id WHERE f.source_id = $1 ORDER BY l.id', [source])).map(r => Number(r.id));
const timelineRows = async (engine: BrainEngine) => (await engine.executeRaw<{ r: string }>(
  `SELECT p.source_id || ':' || p.slug || ' ' || t.summary AS r FROM timeline_entries t JOIN pages p ON p.id = t.page_id
    WHERE t.source LIKE 'extract-timeline-from-meetings:%'`)).map(r => r.r).sort();
async function mentionLink(engine: BrainEngine, from: [string, string], to: [string, string], kind: 'plain' | 'typed_ner' = 'plain', type = 'mentions'): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, link_kind)
     SELECT f.id, t.id, $5, '', 'mentions', $6 FROM pages f, pages t WHERE f.source_id = $1 AND f.slug = $2 AND t.source_id = $3 AND t.slug = $4`,
    [...from, ...to, type, kind]);
}

/** The archived twin is stored first, so it leads its bucket in the name list. */
async function seedTwins(engine: BrainEngine): Promise<void> {
  await addSource(engine, 'old');
  await addSource(engine, 'team');
  await page(engine, 'people/alice-example', 'person', 'Alice Example', 'Archived copy.', { sourceId: 'old' });
  await page(engine, 'people/alice-example', 'person', 'Alice Example', 'Current page.', { sourceId: 'team' });
}
async function seedMeetings(engine: BrainEngine): Promise<void> {
  await engine.putPage('meetings/weekly', { type: 'meeting', title: 'Weekly Sync', compiled_truth: 'Alice Example joined to plan the quarter.',
    timeline: '', frontmatter: {}, effective_date: MEETING_DAY });
  await engine.putPage('meetings/old-weekly', { type: 'meeting', title: 'Old Weekly', compiled_truth: 'Alice Example joined.',
    timeline: '', frontmatter: {}, effective_date: MEETING_DAY }, { sourceId: 'old' });
}

for (const databaseUrl of [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])]) {
  const arm = databaseUrl ? 'postgres' : 'pglite';

  describe(`meeting timelines with an archived twin (#11441, ${arm})`, () => {
    test('managed brain: the job finishes and the active page gets the row; nothing is submitted for the archived source', async () => {
      await managedBrain(async ({ engine }) => {
        const job = makeExtractTimelineFromMeetingsHandler(engine);
        await job({ data: {} } as never);
        expect(await timelineRows(engine)).toEqual(['team:people/alice-example Discussed in Weekly Sync']);
        await job({ data: {} } as never);
        expect(await timelineRows(engine)).toEqual(['team:people/alice-example Discussed in Weekly Sync']);
        expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id = 'old'")).toEqual([]);
      }, { databaseUrl, setup: async ({ engine }) => {
        await seedTwins(engine);
        await seedMeetings(engine);
        await page(engine, 'people/bob-archived', 'person', 'Bob Archived', 'Only here.', { sourceId: 'old' });
        await engine.addLinksBatch([{ from_slug: 'meetings/weekly', to_slug: 'people/bob-archived', to_source_id: 'old', link_type: 'attended', context: '', link_source: 'manual' }]);
        await engine.setConfig('link_resolution.cross_source', 'true');
        await setArchived(engine, 'old');
      } });
    }, 180_000);

    test.skipIf(!databaseUrl)('managed brain: a write that already holds the meeting source and waits for the job goes through', async () => {
      await managedBrain(async ({ engine }) => {
        const executeRaw = engine.executeRaw;
        const holding = Promise.withResolvers<void>();
        let write: Promise<string> | undefined;
        engine.executeRaw = async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
          if (!write && args[0].includes('OR id IN (SELECT source_id FROM pages')) {
            write = engine.transaction(async tx => {
              await declarePublication(tx);
              await lockCoreSources(tx, ['default']);
              holding.resolve();
              await lockCounters(tx, ['brain']);
            }).then(() => 'written', error => String(error));
            await holding.promise;
          }
          return executeRaw.apply(this, args);
        } as BrainEngine['executeRaw'];
        try {
          expect(await extractTimelineFromMeetings(engine)).toMatchObject({ entries_created: 1, batch_errors: 0 });
          expect(await write).toBe('written');
        } finally {
          engine.executeRaw = executeRaw;
          await write;
        }
      }, { databaseUrl, setup: async ({ engine }) => {
        await seedTwins(engine);
        await seedMeetings(engine);
        await engine.setConfig('link_resolution.cross_source', 'true');
        await setArchived(engine, 'old');
      } });
    }, 180_000);
  });

  describe(`mention passes and archived sources (#11441, ${arm})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.setConfig('schema_pack', 'gbrain-base-v2');
    }, 180_000);
    afterEach(async () => { await resetMentionBrain(engine); });
    afterAll(async () => { await close(); });

    test('unmanaged brain: the row lands on the active page and archived meetings are not read', async () => {
      await seedTwins(engine);
      await seedMeetings(engine);
      await engine.setConfig('link_resolution.cross_source', 'true');
      await setArchived(engine, 'old');
      expect(await extractTimelineFromMeetings(engine)).toMatchObject({ meetings_scanned: 1, entries_created: 1, batch_errors: 0 });
      expect(await timelineRows(engine)).toEqual(['team:people/alice-example Discussed in Weekly Sync']);
      expect(await extractTimelineFromMeetings(engine, { sourceIdFilter: 'old' })).toMatchObject({ meetings_scanned: 0, entries_created: 0 });
    }, 120_000);

    test('a source archived between the scan and the write gets no row', async () => {
      await seedTwins(engine);
      await seedMeetings(engine);
      await setArchived(engine, 'old');
      const [meeting] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'old' AND slug = 'meetings/old-weekly'");
      const live = await loadLiveMeetingTimelineEligibility(engine, [Number(meeting!.id)],
        [{ sourceId: 'old', slug: 'people/alice-example' }, { sourceId: 'team', slug: 'people/alice-example' }]);
      expect([...live.liveTargetKeys]).toEqual(['team::people/alice-example']);
      expect(live.liveMeetings.size).toBe(0);
    }, 120_000);

    test.skipIf(!databaseUrl)('an archive that starts during the timeline write waits for it, so no row lands in a source already archived', async () => {
      await seedTwins(engine);
      await seedMeetings(engine);
      await engine.setConfig('link_resolution.cross_source', 'true');
      await setArchived(engine, 'old');
      const transaction = engine.transaction;
      let archive: Promise<unknown> | undefined;
      let archivedBeforeInsert: boolean | undefined;
      engine.transaction = function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>) {
        return transaction.call(this, async (tx: BrainEngine) => {
          const add = tx.addTimelineEntriesBatch;
          tx.addTimelineEntriesBatch = async function (this: BrainEngine, ...args: Parameters<BrainEngine['addTimelineEntriesBatch']>) {
            archive ??= softDeleteSource(engine, 'team');
            archivedBeforeInsert = await Promise.race([archive.then(() => true), Bun.sleep(500).then(() => false)]);
            return add.apply(this, args);
          };
          return fn(tx);
        });
      } as BrainEngine['transaction'];
      try {
        expect(await extractTimelineFromMeetings(engine)).toMatchObject({ entries_created: 1, batch_errors: 0 });
      } finally {
        engine.transaction = transaction;
        await archive;
      }
      expect(archivedBeforeInsert).toBe(false);
      expect(await engine.executeRaw("SELECT archived FROM sources WHERE id = 'team'")).toEqual([{ archived: true }]);
    }, 60_000);

    test('titles and aliases of an archived source are not names', async () => {
      await seedTwins(engine);
      await engine.setPageAliases('people/alice-example', 'old', ['alice archived alias']);
      await engine.setPageAliases('people/alice-example', 'team', ['alice active alias']);
      await setArchived(engine, 'old');
      const entries = [...(await buildGazetteer(engine)).values()].flat();
      expect(new Set(entries.map(e => e.source_id))).toEqual(new Set(['team']));
      expect(entries.map(e => e.tokens.join(' ')).sort()).toEqual(['alice active alias', 'alice example']);
    }, 120_000);

    for (const crossSource of [false, true]) {
      test(`no pass changes a link that starts or ends in an archived source, and a restore keeps them (cross_source=${crossSource})`, async () => {
        await seedTwins(engine);
        await page(engine, 'notes/archived-note', 'note', 'Archived note', 'Alice Example wrote this.', { sourceId: 'old' });
        await page(engine, 'companies/widget-co', 'company', 'Widget Co', 'A company. Alice Example founded it.', { sourceId: 'old' });
        await page(engine, 'companies/gadget-co', 'company', 'Gadget Co', 'A company.', { sourceId: 'old' });
        await page(engine, 'notes/live-note', 'note', 'Live note', 'About Widget Co and Gadget Co.');
        if (crossSource) await engine.setConfig('link_resolution.cross_source', 'true');
        await mentionLink(engine, ['old', 'companies/widget-co'], ['old', 'people/alice-example'], 'typed_ner', 'founded');
        if (crossSource) await mentionLink(engine, ['default', 'notes/live-note'], ['old', 'companies/gadget-co'], 'typed_ner', 'invested_in');
        await sweep(engine);
        const before = await links(engine);
        const ids = await linkIdsFrom(engine, 'old');
        expect(before).toContain('old:notes/archived-note -> old:people/alice-example mentions/plain');
        if (crossSource) {
          expect(before).toContain('default:notes/live-note -> old:companies/widget-co mentions/plain');
          expect(before).toContain('default:notes/live-note -> old:companies/gadget-co invested_in/typed_ner');
        }

        await softDeleteSource(engine, 'old');
        // Every page is due again, so nothing is kept only because it was not looked at.
        await engine.executeRaw('UPDATE page_mention_state SET mention_revision = NULL, alias_revision = NULL');
        expect((await sweep(engine)).mentions).toMatchObject({ state: 'complete', remaining: 0 });
        expect(await runMentionPass(engine, { sourceId: 'old' })).toMatchObject({ pages: 0, removed: 0, remaining: 0, state: 'complete' });
        await runExtract(engine, ['links', '--by-mention', '--ner', '--source', 'db', '--json']);
        await runExtract(engine, ['links', '--by-mention', '--rebuild', '--source', 'db', '--json']);
        await runExtract(engine, ['links', '--by-mention', '--rebuild', '--source', 'db', '--source-id', 'old', '--json']);
        await extractNerLinks(engine, { sourceIdFilter: 'old' });
        expect(await previewMentionPass(engine)).toMatchObject({ due: 0 });
        expect(await linkIdsFrom(engine, 'old')).toEqual(ids);
        expect(await links(engine)).toEqual(before);
        expect((await staleMentionsCheck(engine)).status).toBe('ok');

        await engine.setConfig('mentions.auto_link', 'false');
        // Turning mention links off removes the active pages' own, never an archived page's.
        await sweep(engine);
        expect(await linkIdsFrom(engine, 'old')).toEqual(ids);
        await engine.unsetConfig('mentions.auto_link');

        await restoreSource(engine, 'old');
        await sweep(engine);
        expect(await links(engine)).toEqual(before);
      }, 180_000);
    }

    test('archiving a source moves its mentions to the active page; a name written meanwhile links after the restore', async () => {
      await seedTwins(engine);
      await page(engine, 'companies/widget-co', 'company', 'Widget Co', 'A company.', { sourceId: 'old' });
      await page(engine, 'notes/live-note', 'note', 'Live note', 'Alice Example called.');
      await engine.setConfig('link_resolution.cross_source', 'true');
      await sweep(engine);
      const archivedLink = 'default:notes/live-note -> old:people/alice-example mentions/plain';
      const activeLink = 'default:notes/live-note -> team:people/alice-example mentions/plain';
      expect(await links(engine)).toEqual([archivedLink]);

      await softDeleteSource(engine, 'old');
      await page(engine, 'notes/later-note', 'note', 'Later note', 'Widget Co sent an offer to Alice Example.');
      await sweep(engine, { sourceIdFilter: 'default' });
      const laterActive = 'default:notes/later-note -> team:people/alice-example mentions/plain';
      expect(await links(engine)).toEqual([laterActive, archivedLink, activeLink].sort());

      await restoreSource(engine, 'old');
      await sweep(engine);
      expect(await links(engine)).toContain('default:notes/later-note -> old:companies/widget-co mentions/plain');
    }, 180_000);

    test('a restore while a pass or a rebuild is running loses no link into the restored source', async () => {
      await seedTwins(engine);
      await page(engine, 'notes/live-note', 'note', 'Live note', 'Alice Example called.');
      await engine.setConfig('link_resolution.cross_source', 'true');
      await sweep(engine);
      const archivedLink = 'default:notes/live-note -> old:people/alice-example mentions/plain';
      expect(await links(engine)).toEqual([archivedLink]);
      await softDeleteSource(engine, 'old');
      let restored = false;
      await runMentionPass(engine, { sourceId: 'default', beforePublish: async () => {
        if (restored) return;
        restored = true;
        await restoreSource(engine, 'old');
        await runMentionPass(engine, { sourceId: 'old' });
      } });
      expect(restored).toBe(true);
      expect(await links(engine)).toContain(archivedLink);
      await sweep(engine);
      expect(await links(engine)).toEqual([archivedLink]);

      // The same during `--rebuild`: the scan cannot find a verb again, so the typed link must stay.
      await engine.executeRaw("UPDATE links SET link_type = 'met', link_kind = 'typed_ner'");
      await softDeleteSource(engine, 'old');
      const getPage = engine.getPage;
      restored = false;
      engine.getPage = async function (this: BrainEngine, ...args: Parameters<BrainEngine['getPage']>) {
        if (!restored) { restored = true; await restoreSource(engine, 'old'); }
        return getPage.apply(this, args);
      } as BrainEngine['getPage'];
      try {
        await runExtract(engine, ['links', '--by-mention', '--rebuild', '--source', 'db', '--source-id', 'default', '--json']);
      } finally {
        engine.getPage = getPage;
      }
      expect(restored).toBe(true);
      expect(await links(engine)).toContain('default:notes/live-note -> old:people/alice-example met/typed_ner');
    }, 180_000);

    test('a pass that read its names before an archive writes nothing once another pass has recorded the archive', async () => {
      await seedTwins(engine);
      await engine.setConfig('link_resolution.cross_source', 'true');
      await sweep(engine);
      await page(engine, 'notes/live-note', 'note', 'Live note', 'Alice Example called.');
      const executeRaw = engine.executeRaw;
      let archived = false;
      // The other pass records the archive and, with no time left, reconciles nothing, just before this one reads its generation.
      engine.executeRaw = async function (this: BrainEngine, sql: string, params?: unknown[]) {
        if (!archived && sql.includes('generation::text AS generation')) {
          archived = true;
          await softDeleteSource(engine, 'old');
          await runMentionPass(engine, { sourceId: 'default', deadline: 0 });
        }
        return executeRaw.call(this, sql, params);
      } as BrainEngine['executeRaw'];
      try {
        expect(await runMentionPass(engine, { sourceId: 'default' })).toMatchObject({ created: 0, state: 'pending' });
      } finally {
        engine.executeRaw = executeRaw;
      }
      expect(archived).toBe(true);
      await sweep(engine);
      expect(await links(engine)).toEqual(['default:notes/live-note -> team:people/alice-example mentions/plain']);
    }, 120_000);

    test('one-source passes: archiving a source no pass ever covered still moves its mentions to the active page', async () => {
      await seedTwins(engine);
      await page(engine, 'notes/live-note', 'note', 'Live note', 'Alice Example called.');
      await engine.setConfig('link_resolution.cross_source', 'true');
      await runMentionPass(engine, { sourceId: 'team' });
      await runMentionPass(engine, { sourceId: 'default' });
      expect(await links(engine)).toEqual(['default:notes/live-note -> old:people/alice-example mentions/plain']);
      await softDeleteSource(engine, 'old');
      expect(await runMentionPass(engine, { sourceId: 'default', deadline: 0 })).toMatchObject({ state: 'pending' });
      expect(await readMentionCoverage(engine, ['default'])).toMatchObject({ state: 'pending', degraded: true });
      await runMentionPass(engine, { sourceId: 'default' });
      expect(await links(engine)).toContain('default:notes/live-note -> team:people/alice-example mentions/plain');
      // The archived source has never been scanned and cannot be, so it is not reported as waiting for a pass.
      await runMentionPass(engine, { sourceId: 'team' });
      expect(await readMentionCoverage(engine, ['default', 'old', 'team'])).toMatchObject({ state: 'complete', pending_pages: 0 });
    }, 120_000);

    test('after a restore, archived pages link names added meanwhile, and links removed by a switched-off setting come back', async () => {
      await addSource(engine, 'old');
      await page(engine, 'companies/widget-co', 'company', 'Widget Co', 'A company.', { sourceId: 'old' });
      await page(engine, 'notes/archived-note', 'note', 'Archived note', 'Gadget Co sent an offer.', { sourceId: 'old' });
      await page(engine, 'notes/live-note', 'note', 'Live note', 'Widget Co called.');
      await engine.setConfig('link_resolution.cross_source', 'true');
      await sweep(engine);
      const toArchived = 'default:notes/live-note -> old:companies/widget-co mentions/plain';
      expect(await links(engine)).toEqual([toArchived]);

      await softDeleteSource(engine, 'old');
      await addSource(engine, 'team');
      await page(engine, 'companies/gadget-co', 'company', 'Gadget Co', 'A company.', { sourceId: 'team' });
      await sweep(engine);
      expect(await links(engine)).toEqual([toArchived]);
      await engine.setConfig('mentions.auto_link', 'false');
      await sweep(engine);
      expect(await links(engine)).toEqual([]);
      await engine.unsetConfig('mentions.auto_link');
      await sweep(engine);

      await restoreSource(engine, 'old');
      await sweep(engine);
      expect(await links(engine)).toEqual([toArchived, 'old:notes/archived-note -> team:companies/gadget-co mentions/plain'].sort());
    }, 180_000);

    test('doctor names both sources of a stale mention and never offers an unlink that would hit the same-slug link', async () => {
      await seedTwins(engine);
      await page(engine, 'people/alice-example', 'person', 'Alice Example', 'Default page.');
      await page(engine, 'notes/live-note', 'note', 'Live note', 'Alice Example called.');
      await page(engine, 'notes/team-note', 'note', 'Team note', 'Nothing here.', { sourceId: 'team' });
      await engine.setConfig('link_resolution.cross_source', 'true');
      await mentionLink(engine, ['default', 'notes/live-note'], ['default', 'people/alice-example']);
      await mentionLink(engine, ['default', 'notes/live-note'], ['team', 'people/alice-example']);
      await mentionLink(engine, ['team', 'notes/team-note'], ['team', 'people/alice-example']);
      await setArchived(engine, 'old');

      const check = await staleMentionsCheck(engine);
      expect(check.status).toBe('warn');
      expect(check.message).toContain('default:notes/live-note -> team:people/alice-example');
      const commands = (check.details as { unlink: Array<{ argv: string[] }> }).unlink.map(u => u.argv.join(' '));
      expect(commands).toEqual([
        'gbrain extract links --by-mention --rebuild --source db --source-id default',
        'gbrain unlink --source team --link-type mentions --link-source mentions -- notes/team-note people/alice-example',
      ]);

      await runExtract(engine, commands[0]!.split(' ').slice(2));
      expect(await links(engine)).toContain('default:notes/live-note -> default:people/alice-example mentions/plain');
      expect(await links(engine)).not.toContain('default:notes/live-note -> team:people/alice-example mentions/plain');
    }, 120_000);
  });
}
