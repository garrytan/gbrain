/**
 * #11441 / #11442: archived sources must not appear as mention candidates in
 * buildGazetteer (titles or page_aliases) and cross-source meeting timeline
 * fan-out must never target an archived source (which would otherwise fail
 * maintenancePreflight with "The maintenance source is not active" every run).
 *
 * Uses generic synthetic data only; runs repo-less on PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildGazetteer, scanStaleMentions } from '../src/core/by-mention.ts';
import { staleMentionsCheck } from '../src/commands/doctor/checks/stale-mentions.ts';
import { extractTimelineFromMeetings } from '../src/core/extract-timeline-from-meetings.ts';
import { managedBrain } from './helpers/managed-brain.ts';

const MEETING_DATE = new Date('2026-05-10T00:00:00.000Z');

describe('buildGazetteer excludes archived sources (#11441)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('old', 'Old Archive') ON CONFLICT (id) DO NOTHING");
    for (const sourceId of ['default', 'old']) {
      await engine.putPage('people/alice-example', {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Alice Example profile.',
        timeline: '',
        frontmatter: { aliases: ['Alice Ex'] },
      }, { sourceId });
    }
    await engine.putPage('people/archive-only', {
      type: 'person',
      title: 'Archive Only Person',
      compiled_truth: 'Only exists in archived source.',
      timeline: '',
      frontmatter: { aliases: ['Arch Only'] },
    }, { sourceId: 'old' });
    await engine.setPageAliases('people/alice-example', 'default', ['alice active alias']);
    await engine.setPageAliases('people/alice-example', 'old', ['alice archived alias']);
    await engine.setPageAliases('people/archive-only', 'old', ['arch only alias']);
    await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'old'");
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('drops entity titles and page_aliases from archived sources while keeping active duplicates', async () => {
    const gaz = await buildGazetteer(engine);
    const allEntries = [...gaz.values()].flat();

    const aliceEntries = allEntries.filter(e => e.slug === 'people/alice-example');
    expect(aliceEntries.length).toBeGreaterThan(0);
    expect(aliceEntries.every(e => e.source_id === 'default')).toBe(true);
    expect(aliceEntries.map(e => e.source_id)).not.toContain('old');

    expect(allEntries.some(e => e.source_id === 'default' && e.origin !== 'title' && e.tokens.join(' ') === 'alice active alias')).toBe(true);
    expect(allEntries.some(e => e.tokens.join(' ') === 'alice archived alias' || e.tokens.join(' ') === 'arch only alias')).toBe(false);

    const archiveOnlyEntries = allEntries.filter(e => e.slug === 'people/archive-only');
    expect(archiveOnlyEntries).toEqual([]);
    expect(allEntries.some(e => e.source_id === 'old')).toBe(false);
  });

  test('scanStaleMentions ignores archived source pages and passes --source for non-default active sources', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team', 'Team Active') ON CONFLICT (id) DO NOTHING");
    await engine.putPage('notes/archived-note', {
      type: 'note',
      title: 'Archived Note',
      compiled_truth: 'Mentions Archive Only Person.',
      timeline: '',
      frontmatter: {},
    }, { sourceId: 'old' });
    const [archNote] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'old' AND slug = 'notes/archived-note'");
    const [archPerson] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'old' AND slug = 'people/archive-only'");
    await engine.executeRaw(
      "INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, link_kind) VALUES ($1, $2, 'mentions', '', 'mentions', 'plain')",
      [archNote!.id, archPerson!.id],
    );

    const cleanScan = await scanStaleMentions(engine);
    expect(cleanScan.totalPagesWithMentions).toBe(0);
    expect(cleanScan.staleLinks).toBe(0);
    expect((await staleMentionsCheck(engine)).status).toBe('ok');

    await engine.putPage('notes/team-note', {
      type: 'note',
      title: 'Team Note',
      compiled_truth: 'Nothing mentioned here now.',
      timeline: '',
      frontmatter: {},
    }, { sourceId: 'team' });
    await engine.putPage('companies/team-co', {
      type: 'company',
      title: 'Team Example Co',
      compiled_truth: 'Active company.',
      timeline: '',
      frontmatter: {},
    }, { sourceId: 'team' });
    const [teamNote] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'team' AND slug = 'notes/team-note'");
    const [teamCo] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'team' AND slug = 'companies/team-co'");
    await engine.executeRaw(
      "INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, link_kind) VALUES ($1, $2, 'mentions', '', 'mentions', 'plain')",
      [teamNote!.id, teamCo!.id],
    );

    const teamScan = await scanStaleMentions(engine);
    expect(teamScan.staleLinks).toBe(1);
    expect(teamScan.examples[0]).toMatchObject({ from: 'notes/team-note', to: 'companies/team-co', source_id: 'team' });
    const check = await staleMentionsCheck(engine);
    expect(check.status).toBe('warn');
    expect(check.message).toContain('gbrain unlink --source team --link-type mentions --link-source mentions -- notes/team-note companies/team-co');
  });
});

describe('extractTimelineFromMeetings cross-source archived target guard (#11441)', () => {
  test('managed cross-source run routes mentions to active duplicate and skips archived cross-source attendees without failing', async () => {
    await managedBrain(async ({ engine }) => {
      await engine.setConfig('link_resolution.cross_source', 'true');
      const result = await extractTimelineFromMeetings(engine);
      expect(result.batch_errors).toBe(0);
      expect(result.first_batch_error).toBeUndefined();

      const timelineRows = await engine.executeRaw<{ source_id: string; slug: string; summary: string }>(
        `SELECT p.source_id, p.slug, t.summary
           FROM timeline_entries t
           JOIN pages p ON p.id = t.page_id
          WHERE t.source LIKE 'extract-timeline-from-meetings:%'
          ORDER BY p.source_id, p.slug`,
      );
      expect(timelineRows).toEqual([
        { source_id: 'default', slug: 'people/alice-example', summary: 'Discussed in Cross-Source Planning' },
      ]);
    }, {
      setup: async ({ engine }) => {
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('old', 'Old Archive') ON CONFLICT (id) DO NOTHING");
        await engine.putPage('people/alice-example', {
          type: 'person',
          title: 'Alice Example',
          compiled_truth: 'Active Alice profile.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await engine.putPage('people/alice-example', {
          type: 'person',
          title: 'Alice Example',
          compiled_truth: 'Archived duplicate Alice profile.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'old' });
        await engine.putPage('people/bob-archived', {
          type: 'person',
          title: 'Bob Archived',
          compiled_truth: 'Archived attendee profile.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'old' });
        await engine.putPage('meetings/cross-source-planning', {
          type: 'meeting',
          title: 'Cross-Source Planning',
          compiled_truth: 'Met with Alice Example to review quarterly roadmap.',
          timeline: '',
          frontmatter: {},
          effective_date: MEETING_DATE,
        }, { sourceId: 'default' });
        const [mtg] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'meetings/cross-source-planning'",
        );
        const [bob] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM pages WHERE source_id = 'old' AND slug = 'people/bob-archived'",
        );
        await engine.putPage('meetings/old-sync', {
          type: 'meeting',
          title: 'Archived Source Sync',
          compiled_truth: 'Met with Alice Example and Bob Archived.',
          timeline: '',
          frontmatter: {},
          effective_date: MEETING_DATE,
        }, { sourceId: 'old' });
        const [oldMtg] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM pages WHERE source_id = 'old' AND slug = 'meetings/old-sync'",
        );
        await engine.executeRaw(
          "INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'attended', '', 'manual'), ($3, $2, 'attended', '', 'manual')",
          [mtg!.id, bob!.id, oldMtg!.id],
        );
        await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'old'");
      },
    });
  }, 180_000);
});
