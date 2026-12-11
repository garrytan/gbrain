/**
 * #11255 (GST-5957): Retired (merged_into / superseded_by / canonical: false) meeting pages
 * must not produce attendee links, meeting-timeline entries, or chronicle extractions.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractPageLinks, makeResolver, type LinkExtractionPack } from '../src/core/link-extraction.ts';
import { extractLinksFromFile } from '../src/commands/extract.ts';
import { isRetiredPageFrontmatter, retiredPageSql } from '../src/core/entities/resolve.ts';
import { extractTimelineFromMeetings, MEETING_TIMELINE_INTENT } from '../src/core/extract-timeline-from-meetings.ts';
import { maintenancePreflight, submitDatabaseMaintenanceIntent } from '../src/core/persistence/prepared-maintenance.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';
import { operationsByName } from '../src/core/operations.ts';
import { buildGazetteer } from '../src/core/by-mention.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';
import { isChronicleEligible } from '../src/core/chronicle/eligibility.ts';
import { decideChronicle, RETIRE_REASONS } from '../src/core/chronicle/ledger.ts';
import { chronicleBackstopReceipt } from '../src/core/chronicle/reasons.ts';
import { runBackfillAttended } from '../src/core/repair/backfill-attended.ts';
import { previewAttendanceRepair } from '../src/core/attendance-repair.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { fileLinkOwnership, replaceFileLinks, replacePageFileLinks } from '../src/core/link-reconciliation.ts';
import { upsertChronicleRow } from '../src/core/chronicle/ledger.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../src/core/chronicle/contract.ts';
import { openSegmentedLinkSession } from '../src/core/page-body/segment-links.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
const TODAY = new Date().toISOString().slice(0, 10);
const MEETING_BODY = [
  '## Attendees',
  '- Alice Example',
  '',
  'Alice Example and Bob Example reviewed the release schedule and agreed on the Q4 delivery plan.',
  'They documented every milestone and follow-up item for the team.',
].join('\n');

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
}, 60_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.putPage('people/alice-example', {
    type: 'person',
    title: 'Alice Example',
    compiled_truth: 'Alice Example profile.',
    timeline: '',
    frontmatter: {},
  });
  await engine.putPage('people/bob-example', {
    type: 'person',
    title: 'Bob Example',
    compiled_truth: 'Bob Example profile.',
    timeline: '',
    frontmatter: {},
  });
});

describe('#11255 — retired meeting pages skipped across attendee links, timeline, and chronicle', () => {
  test('attendee link extraction (DB, FS, and backfill-attended) skips retired meetings', async () => {
    const liveFm = { attendees: ['Alice Example'], date: TODAY };
    const retiredMergedFm = { attendees: ['Alice Example'], date: TODAY, merged_into: 'meetings/sync-live' };
    const retiredSupersededFm = { attendees: ['Alice Example'], date: TODAY, superseded_by: 'meetings/sync-live' };
    const retiredNonCanonicalFm = { attendees: ['Alice Example'], date: TODAY, canonical: false };

    await engine.putPage('meetings/sync-live', {
      type: 'meeting',
      title: 'Team Sync',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: liveFm,
      effective_date: new Date('2026-04-20T00:00:00.000Z'),
    });
    await engine.putPage('meetings/sync-retired', {
      type: 'meeting',
      title: 'Team Sync Duplicate',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: retiredMergedFm,
      effective_date: new Date('2026-04-20T00:00:00.000Z'),
    });

    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const targetType = (slug: string) => (slug.startsWith('people/') ? 'person' : 'meeting');

    const liveExtracted = await extractPageLinks('meetings/sync-live', MEETING_BODY, liveFm, 'meeting', resolver, { targetType });
    expect(liveExtracted.candidates.some(c => c.linkType === 'attended')).toBe(true);

    for (const [slug, fm] of [
      ['meetings/sync-retired', retiredMergedFm],
      ['meetings/sync-superseded', retiredSupersededFm],
      ['meetings/sync-noncanonical', retiredNonCanonicalFm],
    ] as const) {
      const extracted = await extractPageLinks(slug, MEETING_BODY, fm, 'meeting', resolver, { targetType });
      expect(extracted.candidates.filter(c => c.linkType === 'attended'), slug).toEqual([]);
    }

    // FS extraction path (extractLinksFromFile)
    const allSlugs = new Set(['people/alice-example', 'people/bob-example', 'meetings/sync-live', 'meetings/sync-retired']);
    const pageTypes = new Map([
      ['people/alice-example', 'person'],
      ['people/bob-example', 'person'],
      ['meetings/sync-live', 'meeting'],
      ['meetings/sync-retired', 'meeting'],
    ]);
    const retiredMd = [
      '---',
      'type: meeting',
      'title: Team Sync Duplicate',
      'merged_into: meetings/sync-live',
      'attendees:',
      '  - Alice Example',
      '---',
      '',
      MEETING_BODY,
    ].join('\n');
    const fsLinks = await extractLinksFromFile(retiredMd, 'meetings/sync-retired.md', allSlugs, {
      includeFrontmatter: true,
      pageTypes,
    });
    expect(fsLinks.filter(l => l.link_type === 'attended')).toEqual([]);

    // backfill-attended repair path
    const backfill = await runBackfillAttended(engine, { apply: true, sourceId: 'default' });
    expect(backfill.edges_inserted).toBeGreaterThan(0);
    const attendedTargets = await engine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug
         FROM links l
         JOIN pages t ON t.id = l.to_page_id
        WHERE l.link_type = 'attended'
        ORDER BY t.slug`,
    );
    expect(attendedTargets.map(r => r.to_slug)).toEqual(['meetings/sync-live']);
  }, 60_000);

  test('extractTimelineFromMeetings skips retired meetings (both attended links and body mentions)', async () => {
    await engine.putPage('meetings/sync-live', {
      type: 'meeting',
      title: 'Team Sync',
      compiled_truth: 'Discussed roadmap with Bob Example.',
      timeline: '',
      frontmatter: { date: '2026-04-20' },
      effective_date: new Date('2026-04-20T00:00:00.000Z'),
    });
    await engine.putPage('meetings/sync-retired', {
      type: 'meeting',
      title: 'Team Sync Copy',
      compiled_truth: 'Discussed roadmap with Bob Example.',
      timeline: '',
      frontmatter: { date: '2026-04-20', merged_into: 'meetings/sync-live' },
      effective_date: new Date('2026-04-20T00:00:00.000Z'),
    });
    await engine.addLinksBatch([
      { from_slug: 'people/alice-example', to_slug: 'meetings/sync-live', link_type: 'attended', link_source: 'manual' },
      { from_slug: 'people/alice-example', to_slug: 'meetings/sync-retired', link_type: 'attended', link_source: 'manual' },
    ]);

    const gazetteer = await buildGazetteer(engine);
    const res = await extractTimelineFromMeetings(engine, { gazetteer });
    expect(res.meetings_scanned).toBe(1);

    const aliceTimeline = await engine.getTimeline('people/alice-example', { sourceId: 'default' });
    const bobTimeline = await engine.getTimeline('people/bob-example', { sourceId: 'default' });
    expect(aliceTimeline.map(t => t.source)).toEqual(['extract-timeline-from-meetings:meetings/sync-live']);
    expect(bobTimeline.map(t => t.source)).toEqual(['extract-timeline-from-meetings:meetings/sync-live']);
  }, 60_000);

  test('chronicle eligibility, discovery, phase execution, and backfill skip retired meeting pages', async () => {
    const elig = isChronicleEligible({
      type: 'meeting',
      slug: 'meetings/sync-retired',
      body: MEETING_BODY,
      frontmatter: { date: TODAY, merged_into: 'meetings/sync-live' },
    });
    expect(elig).toEqual({ ok: false, reason: 'retired_page' });

    const decision = decideChronicle({
      page: {
        type: 'meeting',
        slug: 'meetings/sync-retired',
        compiled_truth: MEETING_BODY,
        frontmatter: { date: TODAY, merged_into: 'meetings/sync-live' },
      },
      authority: null,
      noExtract: false,
      enabled: true,
      settings: { recentDays: 30, settleSeconds: 0 },
      now: new Date(),
    });
    expect(decision).toEqual({ state: 'skipped', reason: 'retired_page', nextAttemptAt: null });
    expect((RETIRE_REASONS as readonly string[]).includes('retired_page')).toBe(true);
    expect(chronicleBackstopReceipt(decision, { sourceId: 'default', since: TODAY })).toBeUndefined();

    await engine.setConfig('chronicle.auto_settle_seconds', '0');
    await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());

    await engine.putPage('meetings/sync-live', {
      type: 'meeting',
      title: 'Team Sync',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: { date: TODAY },
    });
    await engine.putPage('meetings/sync-retired', {
      type: 'meeting',
      title: 'Team Sync Copy',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: { date: TODAY, merged_into: 'meetings/sync-live' },
    });
    await engine.putPage('meetings/note-retired', {
      type: 'note',
      title: 'Team Sync Note Copy',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: { date: TODAY, merged_into: 'meetings/sync-live' },
    });

    const judgedSlugs: string[] = [];
    const phaseResult = await runPhaseChronicle(engine, {
      judge: async (input) => {
        judgedSlugs.push(input.slug);
        return {
          events: [{ when: TODAY, who: ['people/alice-example'], what: 'Alice agreed to the Q4 plan', kind: 'commitment' }],
        };
      },
    });
    expect(judgedSlugs).toEqual(['meetings/sync-live']);
    expect(phaseResult.details).toMatchObject({ extracted: 1, events_written: 1 });

    // Backfill dry-run must also exclude retired meeting copies
    await engine.putPage('meetings/history-live', {
      type: 'meeting',
      title: 'Older Sync',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: { date: '2025-01-15' },
    });
    await engine.putPage('meetings/history-retired', {
      type: 'meeting',
      title: 'Older Sync Copy',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: { date: '2025-01-15', merged_into: 'meetings/history-live' },
    });
    const backfillDry = await runChronicleBackfill(engine, { dryRun: true, sourceId: 'default' });
    // meetings/sync-live is already extracted; only meetings/history-live is eligible to queue
    expect(backfillDry.queued).toBe(1);

    // Retiring a previously-extracted meeting retires its orphaned chronicle events without calling the judge
    await engine.putPage('meetings/sync-live', {
      type: 'meeting',
      title: 'Team Sync',
      compiled_truth: MEETING_BODY,
      timeline: '',
      frontmatter: { date: TODAY, merged_into: 'meetings/sync-canonical' },
    });
    const retireCalls: string[] = [];
    const retirePhase = await runPhaseChronicle(engine, {
      judge: async (input) => {
        retireCalls.push(input.slug);
        return { events: [] };
      },
    });
    expect(retireCalls).toEqual([]);
    expect(retirePhase.details).toMatchObject({ events_retired: 1 });
  }, 60_000);

  test('retired meetings never turn body mentions into attended edges (with or without pack, DB and FS)', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const targetType = (slug: string) => (slug.startsWith('people/') ? 'person' : 'meeting');
    const bodyWithMention = [
      '## Attendees',
      '- [[people/alice-example]]',
      '',
      '## Notes',
      'We talked about [[people/bob-example]] and the roadmap.',
    ].join('\n');
    const retiredFm = { attendees: ['Alice Example'], date: TODAY, merged_into: 'meetings/sync-live' };
    const meetingPack: LinkExtractionPack = {
      link_types: [
        { name: 'attended', inference: { page_type: 'meeting', target_type: 'person' } },
      ],
      frontmatter_links: [
        { fields: ['attendees'], link_type: 'attended', page_type: 'meeting' },
      ],
    };

    // DB path: without pack AND with meeting-wide attended pack rule
    for (const pack of [null, meetingPack] as const) {
      const extracted = await extractPageLinks('meetings/sync-retired', bodyWithMention, retiredFm, 'meeting', resolver, {
        pack,
        targetType,
      });
      expect(extracted.candidates.filter(c => c.linkType === 'attended')).toEqual([]);
      const bobEdges = extracted.candidates.filter(c => c.targetSlug === 'people/bob-example');
      expect(bobEdges.length).toBeGreaterThan(0);
      expect(bobEdges.every(c => c.linkType === 'mentions')).toBe(true);
    }

    // FS path: without pack AND with meeting-wide attended pack rule
    const allSlugs = new Set(['people/alice-example', 'people/bob-example', 'meetings/sync-retired']);
    const pageTypes = new Map([
      ['people/alice-example', 'person'],
      ['people/bob-example', 'person'],
      ['meetings/sync-retired', 'meeting'],
    ]);
    const retiredMd = [
      '---',
      'type: meeting',
      'title: Retired Sync',
      'merged_into: meetings/sync-live',
      'attendees:',
      '  - Alice Example',
      '---',
      '',
      bodyWithMention,
    ].join('\n');
    for (const pack of [null, meetingPack] as const) {
      const fsLinks = await extractLinksFromFile(retiredMd, 'meetings/sync-retired.md', allSlugs, {
        includeFrontmatter: true,
        pack,
        pageTypes,
      });
      expect(fsLinks.filter(l => l.link_type === 'attended')).toEqual([]);
      const bobFs = fsLinks.filter(l => l.to_slug === 'people/bob-example');
      expect(bobFs.length).toBeGreaterThan(0);
      expect(bobFs.every(l => l.link_type === 'mentions')).toBe(true);
    }
  });

  test('isRetiredPageFrontmatter matches retiredPageSql across JSONB types', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['live-empty', {}],
      ['canonical-true', { canonical: true }],
      ['canonical-false', { canonical: false }],
      ['canonical-no-str', { canonical: 'No' }],
      ['superseded-str', { superseded_by: 'people/alice-example' }],
      ['superseded-ws', { superseded_by: '   ' }],
      ['merged-tab', { merged_into: '\t' }],
      ['superseded-crlf', { superseded_by: '\r\n\t ' }],
      ['superseded-array', { superseded_by: ['people/alice-example'] }],
      ['merged-num', { merged_into: 42 }],
      ['merged-empty', { merged_into: '' }],
      ['status-alias', { status: 'historical-retired-alias' }],
      ['status-retired-only', { status: 'retired' }],
    ];
    for (const [label, fm] of cases) {
      const slug = `notes/parity-${label}`;
      await engine.putPage(slug, {
        type: 'note',
        title: label,
        compiled_truth: 'body',
        timeline: '',
        frontmatter: fm,
      });
      const [row] = await engine.executeRaw<{ retired: boolean }>(
        `SELECT ${retiredPageSql('p')} AS retired FROM pages p WHERE p.source_id = 'default' AND p.slug = $1`,
        [slug],
      );
      expect(isRetiredPageFrontmatter(fm), label).toBe(row.retired);
      if (label === 'superseded-ws') {
        expect(row.retired, label).toBe(false);
      }
      if (label === 'merged-tab' || label === 'superseded-crlf') {
        expect(row.retired, label).toBe(true);
      }
    }
  });

  test('Astra #5: attendance-repair suppresses attended edges on retired meetings', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-ar', 'src-ar', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-ar', '---\ntype: person\ntitle: Alice Repair\n---\n', { noEmbed: true, sourceId: 'src-ar' });
    await importFromContent(engine, 'meetings/live-ar', '---\ntype: meeting\ntitle: Live AR\n---\n\nAttendees: [[people/alice-ar]]\n', { noEmbed: true, sourceId: 'src-ar' });
    await importFromContent(engine, 'meetings/retired-ar', '---\ntype: meeting\ntitle: Retired AR\nmerged_into: meetings/live-ar\n---\n\nAttendees: [[people/alice-ar]]\n', { noEmbed: true, sourceId: 'src-ar' });

    const preview = await previewAttendanceRepair(engine, { remote: false, sourceId: 'src-ar' });
    const liveOrigin = preview.origins.find(o => o.page.slug === 'meetings/live-ar');
    const retiredOrigin = preview.origins.find(o => o.page.slug === 'meetings/retired-ar');
    expect(liveOrigin?.add.length).toBe(1);
    expect(retiredOrigin?.add.length ?? 0).toBe(0);
  });

  test('Astra #7: extractTimelineFromMeetings rechecks retirement inside flush before inserting rows', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-tl-race', 'src-tl-race', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-race', '---\ntype: person\ntitle: Alice Race\n---\n', { noEmbed: true, sourceId: 'src-tl-race' });
    await importFromContent(engine, 'people/bob-race', '---\ntype: person\ntitle: Bob Race\n---\n', { noEmbed: true, sourceId: 'src-tl-race' });
    await importFromContent(engine, 'meetings/race-meeting', '---\ntype: meeting\ntitle: Race Meeting\ndate: 2026-06-01\n---\n\nDiscussed with Alice Race and Bob Race.\n', { noEmbed: true, sourceId: 'src-tl-race' });
    await engine.addLinksBatch([
      { from_slug: 'people/alice-race', to_slug: 'meetings/race-meeting', from_source_id: 'src-tl-race', to_source_id: 'src-tl-race', origin_slug: 'meetings/race-meeting', origin_source_id: 'src-tl-race', link_type: 'attended', link_source: 'frontmatter' },
      { from_slug: 'people/bob-race', to_slug: 'meetings/race-meeting', from_source_id: 'src-tl-race', to_source_id: 'src-tl-race', origin_slug: 'meetings/race-meeting', origin_source_id: 'src-tl-race', link_type: 'attended', link_source: 'frontmatter' },
    ]);

    // Retire the meeting right after discovery (before flush writes timeline_entries)
    let retiredOnce = false;
    const origExec = engine.executeRaw.bind(engine);
    const wrapped = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!retiredOnce && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        retiredOnce = true;
        delete (engine as any).executeRaw;
        await origExec(
          "UPDATE pages SET frontmatter = frontmatter || '{\"merged_into\":\"meetings/other\"}'::jsonb WHERE source_id = 'src-tl-race' AND slug = 'meetings/race-meeting'",
        );
      }
      return res;
    };
    (engine as any).executeRaw = wrapped;
    try {
      const res = await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-tl-race' });
      expect(res.entries_created).toBe(0);
    } finally {
      delete (engine as any).executeRaw;
    }

    // Now restore the meeting and instead retire only people/alice-race right before flush
    await engine.executeRaw(
      "UPDATE pages SET frontmatter = frontmatter - 'merged_into' WHERE source_id = 'src-tl-race' AND slug = 'meetings/race-meeting'",
    );
    let retiredAttendee = false;
    (engine as any).executeRaw = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!retiredAttendee && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        retiredAttendee = true;
        delete (engine as any).executeRaw;
        await origExec(
          "UPDATE pages SET frontmatter = frontmatter || '{\"canonical\":false}'::jsonb WHERE source_id = 'src-tl-race' AND slug = 'people/alice-race'",
        );
      }
      return res;
    };
    try {
      await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-tl-race' });
    } finally {
      delete (engine as any).executeRaw;
    }
    const written = await engine.executeRaw<{ slug: string }>(
      "SELECT p.slug FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'src-tl-race' AND t.source = 'extract-timeline-from-meetings:meetings/race-meeting' ORDER BY p.slug",
    );
    expect(written.map(r => r.slug)).toEqual(['people/bob-race']);
  });

  test('p5 red-team #2: stale-file replaceFileLinks and derived-links block attended edges on DB-retired meetings', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-stale-fs', 'src-stale-fs', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-fs', '---\ntype: person\ntitle: Alice FS\n---\n', { noEmbed: true, sourceId: 'src-stale-fs' });
    await importFromContent(engine, 'meetings/retired-db', '---\ntype: meeting\ntitle: Retired In DB\nmerged_into: meetings/live-other\n---\n\nAttendees: [[people/alice-fs]]\n', { noEmbed: true, sourceId: 'src-stale-fs' });

    const staleFileContent = '---\ntype: meeting\ntitle: Retired In DB\nattendees:\n  - Alice FS\n---\n\nAttendees: [[people/alice-fs]]\n';
    const ownership = await fileLinkOwnership(engine, 'src-stale-fs');
    const snap = await engine.readPageSnapshot('meetings/retired-db', { sourceId: 'src-stale-fs' });
    expect(snap).not.toBeNull();
    await replaceFileLinks(engine, 'meetings/retired-db', 'src-stale-fs', [], true, snap!, ownership, staleFileContent, { pack: null, globalBasename: false });

    const edges = await engine.executeRaw<{ from_slug: string }>(
      "SELECT pf.slug AS from_slug FROM links l JOIN pages pf ON pf.id = l.from_page_id JOIN pages pt ON pt.id = l.to_page_id WHERE pt.source_id = 'src-stale-fs' AND pt.slug = 'meetings/retired-db' AND l.link_type = 'attended'",
    );
    expect(edges).toEqual([]);

    const snap2 = await engine.readPageSnapshot('meetings/retired-db', { sourceId: 'src-stale-fs' });
    await expect(engine.replaceDerivedLinks(
      { slug: 'meetings/retired-db', sourceId: 'src-stale-fs', expectedRevision: snap2!.revision, sourceIncarnation: snap2!.sourceIncarnation },
      [{ from_slug: 'people/alice-fs', to_slug: 'meetings/retired-db', from_source_id: 'src-stale-fs', to_source_id: 'src-stale-fs', origin_slug: 'meetings/retired-db', origin_source_id: 'src-stale-fs', link_type: 'attended', link_source: 'frontmatter', context: 'frontmatter.attendees: Alice FS' }],
    )).rejects.toThrow();
  });

  test('p5 red-team #3: reverting a chronicle retirement (A -> retired B -> A) reopens A for extraction/backfill', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-unretire', 'src-unretire', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    const bodyA = '---\ntype: meeting\ntitle: Unretire Meeting\ndate: 2026-06-05\n---\n\n' + 'Substantive product roadmap review discussion with clear launch dates and decisions. '.repeat(5);
    const bodyB = '---\ntype: meeting\ntitle: Unretire Meeting\ndate: 2026-06-05\nmerged_into: meetings/other\n---\n\n' + 'Substantive product roadmap review discussion with clear launch dates and decisions. '.repeat(5);

    await importFromContent(engine, 'meetings/unretire', bodyA, { noEmbed: true, sourceId: 'src-unretire' });
    const [pageA] = await engine.executeRaw<{ id: number; content_hash: string }>(
      "SELECT id, content_hash FROM pages WHERE source_id = 'src-unretire' AND slug = 'meetings/unretire'",
    );

    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, event_hashes, updated_at) VALUES ('src-unretire', $1, $2, $3, 'meetings/unretire', 'extracted', NULL, 'auto', ARRAY['evt-a'], now() - interval '10 minutes')",
      [pageA.id, pageA.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );

    await importFromContent(engine, 'meetings/unretire', bodyB, { noEmbed: true, sourceId: 'src-unretire' });
    const [pageB] = await engine.executeRaw<{ content_hash: string }>(
      "SELECT content_hash FROM pages WHERE source_id = 'src-unretire' AND slug = 'meetings/unretire'",
    );
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, next_attempt_at, updated_at) VALUES ('src-unretire', $1, $2, $3, 'meetings/unretire', 'skipped', 'retired_page', 'auto', NULL, now() - interval '1 minute')",
      [pageA.id, pageB.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );

    await importFromContent(engine, 'meetings/unretire', bodyA, { noEmbed: true, sourceId: 'src-unretire' });

    const bf = await runChronicleBackfill(engine, { sourceId: 'src-unretire', dryRun: true, recent: false });
    expect(bf.already_done).toBe(0);
    expect(bf.eligible).toBe(1);

    const reopened = await upsertChronicleRow(engine, {
      sourceId: 'src-unretire',
      pageId: Number(pageA.id),
      contentHash: pageA.content_hash,
      slug: 'meetings/unretire',
      state: 'pending',
      reason: null,
      trigger: 'auto',
      nextAttemptAt: new Date(),
    });
    expect(reopened).toBe(true);
  });

  test('p5 red-team #4 + specialist #1: segmented meeting indexed while retired emits no attended edges and rescans speakers when un-retired', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-seg', 'src-seg', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-seg', '---\ntype: person\ntitle: Alice Seg\n---\n', { noEmbed: true, sourceId: 'src-seg' });
    await importFromContent(engine, 'people/bob-seg', '---\ntype: person\ntitle: Bob Seg\n---\n', { noEmbed: true, sourceId: 'src-seg' });

    const filler = ('Quarterly planning notes and background context without speaker labels.\n').repeat(40000);
    const bigBody = `## Transcript\n\nAlice Seg: Opening remarks on Q4 launch.\n\n${filler}\n\nBob Seg: Closing remarks on Q4 launch.\n`;

    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'src-seg' });
    const targetType = (slug: string) => (slug.startsWith('people/') ? 'person' : 'meeting');

    await importFromContent(engine, 'meetings/seg-retire', `---\ntype: meeting\ntitle: Segmented Meeting\nmerged_into: meetings/other\n---\n\n${bigBody}`, { noEmbed: true, sourceId: 'src-seg' });
    const [segRow1] = await engine.executeRaw<{ id: number; body_storage: string; frontmatter: Record<string, unknown> }>(
      "SELECT id, body_storage, frontmatter FROM pages WHERE source_id = 'src-seg' AND slug = 'meetings/seg-retire'",
    );
    expect(segRow1.body_storage).toBe('segmented');
    const sess1 = await openSegmentedLinkSession(engine, { id: Number(segRow1.id), slug: 'meetings/seg-retire', source_id: 'src-seg', type: 'meeting', frontmatter: segRow1.frontmatter }, resolver, {});
    expect(sess1).not.toBeNull();
    const res1 = await sess1!.finish({ targetType });
    expect(res1.candidates.filter(c => c.linkType === 'attended')).toEqual([]);

    await importFromContent(engine, 'meetings/seg-retire', `---\ntype: meeting\ntitle: Segmented Meeting\n---\n\n${bigBody}`, { noEmbed: true, sourceId: 'src-seg' });
    const [segRow2] = await engine.executeRaw<{ id: number; frontmatter: Record<string, unknown> }>(
      "SELECT id, frontmatter FROM pages WHERE source_id = 'src-seg' AND slug = 'meetings/seg-retire'",
    );
    const sess2 = await openSegmentedLinkSession(engine, { id: Number(segRow2.id), slug: 'meetings/seg-retire', source_id: 'src-seg', type: 'meeting', frontmatter: segRow2.frontmatter }, resolver, {});
    expect(sess2).not.toBeNull();
    const res2 = await sess2!.finish({ targetType });
    const attendedTargets = res2.candidates.filter(c => c.linkType === 'attended').map(c => c.targetSlug).sort();
    expect(attendedTargets).toEqual(['people/alice-seg', 'people/bob-seg']);
  });

  test('p6 red-team #1: re-retiring a meeting to an earlier retired hash (A -> B -> A -> B) rediscovers B and reschedules retirement', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-reretire', 'src-reretire', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await engine.setConfig('auto_chronicle', 'true');
    await engine.executeRaw(
      "INSERT INTO config (key, value) VALUES ('chronicle.activated_at', (now() - interval '1 day')::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
    const bodyA = '---\ntype: meeting\ntitle: Reretire Meeting\ndate: 2026-06-06\n---\n\n' + 'Substantive architecture decision review with clear milestones and action owners. '.repeat(5);
    const bodyB = '---\ntype: meeting\ntitle: Reretire Meeting\ndate: 2026-06-06\nmerged_into: meetings/other\n---\n\n' + 'Substantive architecture decision review with clear milestones and action owners. '.repeat(5);

    await importFromContent(engine, 'meetings/reretire', bodyA, { noEmbed: true, sourceId: 'src-reretire' });
    const [pA] = await engine.executeRaw<{ id: number; content_hash: string }>(
      "SELECT id, content_hash FROM pages WHERE source_id = 'src-reretire' AND slug = 'meetings/reretire'",
    );
    await importFromContent(engine, 'meetings/reretire', bodyB, { noEmbed: true, sourceId: 'src-reretire' });
    const [pB] = await engine.executeRaw<{ content_hash: string }>(
      "SELECT content_hash FROM pages WHERE source_id = 'src-reretire' AND slug = 'meetings/reretire'",
    );

    // 1. Earlier completed retirement of B (next_attempt_at IS NULL, t-10m)
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, next_attempt_at, updated_at) VALUES ('src-reretire', $1, $2, $3, 'meetings/reretire', 'skipped', 'retired_page', 'auto', NULL, now() - interval '10 minutes')",
      [pA.id, pB.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );
    // 2. Later extraction of A produced live events (t-1m)
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, event_hashes, updated_at) VALUES ('src-reretire', $1, $2, $3, 'meetings/reretire', 'extracted', NULL, 'auto', ARRAY['evt-a2'], now() - interval '1 minute')",
      [pA.id, pA.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );
    // 3. Page is now back on retired content hash B (updated_at > activated_at)
    await runPhaseChronicle(engine, { dryRun: false, maxItems: 0 });
    const [rowB] = await engine.executeRaw<{ state: string; reason: string | null; next_attempt_at: string | null }>(
      "SELECT state, reason, next_attempt_at::text AS next_attempt_at FROM chronicle_page_state WHERE source_id = 'src-reretire' AND page_id = $1 AND content_hash = $2 AND extractor_version = $3",
      [pA.id, pB.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );
    expect(rowB.state).toBe('skipped');
    expect(rowB.reason).toBe('retired_page');
    expect(rowB.next_attempt_at).not.toBeNull();
  });

  test('p6 red-team #2: forward attended edges on a DB-retired meeting are blocked in derived-links and downgraded in replacePageFileLinks', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-fwd-retire', 'src-fwd-retire', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-fwd', '---\ntype: person\ntitle: Alice Fwd\n---\n', { noEmbed: true, sourceId: 'src-fwd-retire' });
    await importFromContent(engine, 'meetings/retired-fwd', '---\ntype: meeting\ntitle: Retired Fwd\nmerged_into: meetings/live-fwd\n---\n\nMet with [[people/alice-fwd]].\n', { noEmbed: true, sourceId: 'src-fwd-retire' });

    // Direct replaceDerivedLinks with a forward (meeting -> person) attended row targeting a retired origin must reject
    const snap = await engine.readPageSnapshot('meetings/retired-fwd', { sourceId: 'src-fwd-retire' });
    await expect(engine.replaceDerivedLinks(
      { slug: 'meetings/retired-fwd', sourceId: 'src-fwd-retire', expectedRevision: snap!.revision, sourceIncarnation: snap!.sourceIncarnation },
      [{ from_slug: 'meetings/retired-fwd', to_slug: 'people/alice-fwd', from_source_id: 'src-fwd-retire', to_source_id: 'src-fwd-retire', origin_slug: 'meetings/retired-fwd', origin_source_id: 'src-fwd-retire', link_type: 'attended', link_source: 'markdown', context: 'Met with Alice Fwd' }],
    )).rejects.toThrow();

    // replacePageFileLinks with stale forward attended row from a stale checkout downgrades to mentions (keeps link, no attended)
    const ownership = await fileLinkOwnership(engine, 'src-fwd-retire');
    await replacePageFileLinks(engine, 'meetings/retired-fwd', 'src-fwd-retire', [
      { from_slug: 'meetings/retired-fwd', to_slug: 'people/alice-fwd', link_type: 'attended', link_source: 'markdown', context: 'Met with Alice Fwd' },
    ], false, ownership);
    const links = await engine.executeRaw<{ link_type: string }>(
      "SELECT l.link_type FROM links l JOIN pages pf ON pf.id = l.from_page_id WHERE pf.source_id = 'src-fwd-retire' AND pf.slug = 'meetings/retired-fwd'",
    );
    expect(links.map(l => l.link_type)).toEqual(['mentions']);
  });

  test('p7 red-team #1: unmanaged extractTimelineFromMeetings rechecks meeting privacy inside flush', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-tl-priv', 'src-tl-priv', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-priv', '---\ntype: person\ntitle: Alice Priv\n---\n', { noEmbed: true, sourceId: 'src-tl-priv' });
    await importFromContent(engine, 'meetings/priv-race', '---\ntype: meeting\ntitle: Priv Race Meeting\ndate: 2026-06-08\n---\n\nDiscussed with Alice Priv.\n', { noEmbed: true, sourceId: 'src-tl-priv' });
    await engine.addLinksBatch([
      { from_slug: 'people/alice-priv', to_slug: 'meetings/priv-race', from_source_id: 'src-tl-priv', to_source_id: 'src-tl-priv', origin_slug: 'meetings/priv-race', origin_source_id: 'src-tl-priv', link_type: 'attended', link_source: 'frontmatter' },
    ]);

    let madePrivate = false;
    const origExec = engine.executeRaw.bind(engine);
    (engine as any).executeRaw = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!madePrivate && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        madePrivate = true;
        delete (engine as any).executeRaw;
        await origExec(
          "UPDATE pages SET frontmatter = frontmatter || '{\"visibility\":\"private\"}'::jsonb WHERE source_id = 'src-tl-priv' AND slug = 'meetings/priv-race'",
        );
      }
      return res;
    };
    try {
      const res = await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-tl-priv' });
      expect(res.entries_created).toBe(0);
    } finally {
      delete (engine as any).executeRaw;
    }
    const written = await engine.executeRaw<{ slug: string }>(
      "SELECT p.slug FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'src-tl-priv'",
    );
    expect(written).toEqual([]);
  });

  test('p7 red-team #2: managed extractTimelineFromMeetings retries after a stale retirement commit once the meeting becomes live again', async () => {
    await managedBrain(async ({ engine: managedEngine, ctx }) => {
      await operationsByName.put_page.handler(ctx, {
        slug: 'meetings/toggle-m', type: 'meeting', title: 'Toggle Sync',
        content: '---\ntype: meeting\ntitle: Toggle Sync\ndate: 2026-06-09\n---\n\nDiscussed with Alice Managed.\n',
        no_embed: true,
      });

      // Retire the meeting through the real managed coordinator right before apply runs
      let retired = false;
      const origReadSnap = managedEngine.readPageSnapshot.bind(managedEngine);
      (managedEngine as any).readPageSnapshot = async (...args: any[]) => {
        const snap = await (origReadSnap as any)(...args);
        if (!retired && args[0] === 'people/alice-m') {
          retired = true;
          delete (managedEngine as any).readPageSnapshot;
          const mSnap1 = await origReadSnap('meetings/toggle-m', { sourceId: 'default' });
          await operationsByName.put_page.handler(ctx, {
            slug: 'meetings/toggle-m', type: 'meeting', title: 'Toggle Sync',
            expected_revision: mSnap1!.revision,
            content: '---\ntype: meeting\ntitle: Toggle Sync\ndate: 2026-06-09\nmerged_into: meetings/other\n---\n\nDiscussed with Alice Managed.\n',
            no_embed: true,
          });
        }
        return snap;
      };
      try {
        const first = await extractTimelineFromMeetings(managedEngine);
        expect(first.batch_errors).toBe(0);
        expect(first.entries_created).toBe(0);
      } finally {
        delete (managedEngine as any).readPageSnapshot;
      }

      // Un-retire the meeting with identical title & date while people/alice-m revision is unchanged
      const mSnap2 = await managedEngine.readPageSnapshot('meetings/toggle-m', { sourceId: 'default' });
      await operationsByName.put_page.handler(ctx, {
        slug: 'meetings/toggle-m', type: 'meeting', title: 'Toggle Sync',
        expected_revision: mSnap2!.revision,
        content: '---\ntype: meeting\ntitle: Toggle Sync\ndate: 2026-06-09\n---\n\nDiscussed with Alice Managed.\n',
        no_embed: true,
      });
      const second = await extractTimelineFromMeetings(managedEngine);
      expect(second.batch_errors).toBe(0);
      expect(second.entries_created).toBe(1);
      const rows = await managedEngine.executeRaw<{ summary: string }>(
        "SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = 'people/alice-m' AND t.source = 'extract-timeline-from-meetings:meetings/toggle-m'",
      );
      expect(rows.map(r => r.summary)).toEqual(['Discussed in Toggle Sync']);
    }, {
      setup: async ({ engine: seedEngine }) => {
        await seedEngine.putPage('people/alice-m', { type: 'person', title: 'Alice Managed', compiled_truth: 'A person.', timeline: '', frontmatter: {} });
      },
    });
  }, 120_000);

  test('p8 #1 (resolve): isRetiredPageFrontmatter stays linear on long space-padded metadata', () => {
    const start = performance.now();
    expect(isRetiredPageFrontmatter({ merged_into: ' '.repeat(100_000) })).toBe(false);
    expect(isRetiredPageFrontmatter({ merged_into: ' '.repeat(100_000) + 'a' })).toBe(true);
    expect(isRetiredPageFrontmatter({ superseded_by: '\t' })).toBe(true);
    expect(performance.now() - start).toBeLessThan(200);
  });

  test('p8 #2 (timeline flush): unmanaged flush drops rows whose meeting title/tier changed before lock and avoids OR Seq Scan', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-tl-drift', 'src-tl-drift', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-drift', '---\ntype: person\ntitle: Alice Drift\n---\n', { noEmbed: true, sourceId: 'src-tl-drift' });
    await importFromContent(engine, 'meetings/drift-m', '---\ntype: meeting\ntitle: Original Title\ndate: 2026-06-10\n---\n\nDiscussed with Alice Drift.\n', { noEmbed: true, sourceId: 'src-tl-drift' });

    let drifted = false;
    const origExec = engine.executeRaw.bind(engine);
    (engine as any).executeRaw = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!drifted && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        drifted = true;
        delete (engine as any).executeRaw;
        await origExec(
          "UPDATE pages SET title = 'Corrected Title', trust_tier = 'external_untrusted' WHERE source_id = 'src-tl-drift' AND slug = 'meetings/drift-m'",
        );
      }
      return res;
    };
    try {
      const res = await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-tl-drift' });
      expect(res.entries_created).toBe(0);
    } finally {
      delete (engine as any).executeRaw;
    }
    const written = await engine.executeRaw<{ summary: string }>(
      "SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'src-tl-drift'",
    );
    expect(written).toEqual([]);
  });

  test('p8 #3 (chronicle): restoring a skipped/judge_input_unchanged revision after retirement reopens it for discovery', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-unchanged', 'src-unchanged', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await engine.setConfig('auto_chronicle', 'true');
    await engine.executeRaw(
      "INSERT INTO config (key, value) VALUES ('chronicle.activated_at', (now() - interval '1 day')::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
    const bodyB = `---\ntype: meeting\ntitle: Tail Edit Meeting\ndate: ${TODAY}\n---\n\n` + 'Substantive product milestone review discussion with concrete dates and owners. '.repeat(5);
    const bodyC = `---\ntype: meeting\ntitle: Tail Edit Meeting\ndate: ${TODAY}\nmerged_into: meetings/other\n---\n\n` + 'Substantive product milestone review discussion with concrete dates and owners. '.repeat(5);

    await importFromContent(engine, 'meetings/unchanged-reopen', bodyC, { noEmbed: true, sourceId: 'src-unchanged' });
    const [pC] = await engine.executeRaw<{ id: number; content_hash: string }>(
      "SELECT id, content_hash FROM pages WHERE source_id = 'src-unchanged' AND slug = 'meetings/unchanged-reopen'",
    );
    await importFromContent(engine, 'meetings/unchanged-reopen', bodyB, { noEmbed: true, sourceId: 'src-unchanged' });
    const [pB] = await engine.executeRaw<{ content_hash: string }>(
      "SELECT content_hash FROM pages WHERE source_id = 'src-unchanged' AND slug = 'meetings/unchanged-reopen'",
    );

    // 1. B was earlier skipped as judge_input_unchanged (t-10m)
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, next_attempt_at, updated_at) VALUES ('src-unchanged', $1, $2, $3, 'meetings/unchanged-reopen', 'skipped', 'judge_input_unchanged', 'auto', NULL, now() - interval '10 minutes')",
      [pC.id, pB.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );
    // 2. Later retirement C completed (t-1m), removing the prior events
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, next_attempt_at, updated_at) VALUES ('src-unchanged', $1, $2, $3, 'meetings/unchanged-reopen', 'skipped', 'retired_page', 'auto', NULL, now() - interval '1 minute')",
      [pC.id, pC.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );

    // 3. Page is now restored to B -> discovery must reopen B to pending
    await runPhaseChronicle(engine, { dryRun: false, maxItems: 0 });
    const [rowB] = await engine.executeRaw<{ state: string; reason: string | null }>(
      "SELECT state, reason FROM chronicle_page_state WHERE source_id = 'src-unchanged' AND page_id = $1 AND content_hash = $2 AND extractor_version = $3",
      [pC.id, pB.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );
    expect(rowB.state).toBe('pending');
    expect(rowB.reason).toBeNull();
  });

  test('p8 #4 (chronicle): queued retirement drains even when no chat provider is configured', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-nochat', 'src-nochat', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await engine.setConfig('auto_chronicle', 'true');
    await engine.executeRaw(
      "INSERT INTO config (key, value) VALUES ('chronicle.activated_at', (now() - interval '1 day')::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
    const bodyRetired = '---\ntype: meeting\ntitle: NoChat Retired\ndate: 2026-06-12\nmerged_into: meetings/other\n---\n\n' + 'Substantive discussion content. '.repeat(5);
    await importFromContent(engine, 'meetings/nochat-retire', bodyRetired, { noEmbed: true, sourceId: 'src-nochat' });
    const [pR] = await engine.executeRaw<{ id: number; content_hash: string }>(
      "SELECT id, content_hash FROM pages WHERE source_id = 'src-nochat' AND slug = 'meetings/nochat-retire'",
    );
    await importFromContent(
      engine,
      'life/2026/06/nochat-evt',
      '---\ntype: event\ntitle: Old Event\ncaptured_via: life-chronicle:auto\nevent:\n  depth: meetings/nochat-retire\n---\n\nEvent body.\n',
      { noEmbed: true, sourceId: 'src-nochat' },
    );
    const [evtPage] = await engine.executeRaw<{ content_hash: string }>(
      "SELECT content_hash FROM pages WHERE source_id = 'src-nochat' AND slug = 'life/2026/06/nochat-evt'",
    );
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, event_slugs, event_hashes, updated_at) VALUES ('src-nochat', $1, 'old-live-hash', $2, 'meetings/nochat-retire', 'extracted', NULL, 'auto', ARRAY['life/2026/06/nochat-evt'], ARRAY[$3], now() - interval '10 minutes')",
      [pR.id, CHRONICLE_EXTRACTOR_VERSION, evtPage.content_hash],
    );
    await engine.executeRaw(
      "INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, next_attempt_at, updated_at) VALUES ('src-nochat', $1, $2, $3, 'meetings/nochat-retire', 'skipped', 'retired_page', 'auto', now() - interval '1 minute', now() - interval '1 minute')",
      [pR.id, pR.content_hash, CHRONICLE_EXTRACTOR_VERSION],
    );

    await withEnv({
      ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined, OPENROUTER_API_KEY: undefined, XAI_API_KEY: undefined,
      GROQ_API_KEY: undefined, DEEPSEEK_API_KEY: undefined, MISTRAL_API_KEY: undefined,
      TOGETHER_API_KEY: undefined, FIREWORKS_API_KEY: undefined, GBRAIN_CHAT_MODEL: undefined,
    }, async () => {
      const res = await runPhaseChronicle(engine, { dryRun: false });
      expect(res.status).toBe('ok');
      expect((res.details as any).events_retired).toBeGreaterThanOrEqual(1);
    });
    const [evtAfter] = await engine.executeRaw<{ deleted_at: string | null }>(
      "SELECT deleted_at::text AS deleted_at FROM pages WHERE source_id = 'src-nochat' AND slug = 'life/2026/06/nochat-evt'",
    );
    expect(evtAfter.deleted_at).not.toBeNull();
  });

  test('GST-5974 #1: unmanaged extractTimelineFromMeetings skips meetings quarantined after scan with unchanged content_hash', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-tl-quar', 'src-tl-quar', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-quar', '---\ntype: person\ntitle: Alice Quar\n---\n', { noEmbed: true, sourceId: 'src-tl-quar' });
    await importFromContent(engine, 'meetings/quar-race', '---\ntype: meeting\ntitle: Quar Race Meeting\ndate: 2026-06-08\n---\n\nDiscussed with Alice Quar.\n', { noEmbed: true, sourceId: 'src-tl-quar' });
    await engine.addLinksBatch([
      { from_slug: 'people/alice-quar', to_slug: 'meetings/quar-race', from_source_id: 'src-tl-quar', to_source_id: 'src-tl-quar', origin_slug: 'meetings/quar-race', origin_source_id: 'src-tl-quar', link_type: 'attended', link_source: 'frontmatter' },
    ]);
    const [before] = await engine.executeRaw<{ content_hash: string }>(
      "SELECT content_hash FROM pages WHERE source_id = 'src-tl-quar' AND slug = 'meetings/quar-race'",
    );

    let quarantined = false;
    const origExec = engine.executeRaw.bind(engine);
    (engine as any).executeRaw = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!quarantined && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        quarantined = true;
        delete (engine as any).executeRaw;
        await origExec(
          `UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"junk_pattern","detail":"toctou","assessed_at":"2026-06-08T00:00:00.000Z"}}'::jsonb WHERE source_id = 'src-tl-quar' AND slug = 'meetings/quar-race'`,
        );
      }
      return res;
    };
    try {
      const res = await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-tl-quar' });
      expect(res.entries_created).toBe(0);
    } finally {
      delete (engine as any).executeRaw;
    }
    const [after] = await engine.executeRaw<{ content_hash: string }>(
      "SELECT content_hash FROM pages WHERE source_id = 'src-tl-quar' AND slug = 'meetings/quar-race'",
    );
    expect(after.content_hash).toBe(before.content_hash);
    const tl = await engine.getTimeline('people/alice-quar', { sourceId: 'src-tl-quar' });
    expect(tl).toEqual([]);
  });

  test('GST-5974 #2a: unmanaged extractTimelineFromMeetings drops rows when meeting slug is renamed before flush', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-tl-rename', 'src-tl-rename', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-rename', '---\ntype: person\ntitle: Alice Rename\n---\n', { noEmbed: true, sourceId: 'src-tl-rename' });
    await importFromContent(engine, 'meetings/rename-before', '---\ntype: meeting\ntitle: Rename Race Meeting\ndate: 2026-06-08\n---\n\nDiscussed with Alice Rename.\n', { noEmbed: true, sourceId: 'src-tl-rename' });
    await engine.addLinksBatch([
      { from_slug: 'people/alice-rename', to_slug: 'meetings/rename-before', from_source_id: 'src-tl-rename', to_source_id: 'src-tl-rename', origin_slug: 'meetings/rename-before', origin_source_id: 'src-tl-rename', link_type: 'attended', link_source: 'frontmatter' },
    ]);

    let renamed = false;
    const origExec = engine.executeRaw.bind(engine);
    (engine as any).executeRaw = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!renamed && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        renamed = true;
        delete (engine as any).executeRaw;
        await origExec(
          "UPDATE pages SET slug = 'meetings/rename-after' WHERE source_id = 'src-tl-rename' AND slug = 'meetings/rename-before'",
        );
      }
      return res;
    };
    try {
      const res = await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-tl-rename' });
      expect(res.entries_created).toBe(0);
    } finally {
      delete (engine as any).executeRaw;
    }
    const tl = await engine.getTimeline('people/alice-rename', { sourceId: 'src-tl-rename' });
    expect(tl).toEqual([]);
  });

  test('GST-5974 #2b: managed extractTimelineFromMeetings pins content_hash and rechecks quarantine before apply', async () => {
    await managedBrain(async ({ engine: managed, ctx }) => {
      await operationsByName.put_page.handler(ctx, {
        slug: 'meetings/hash-race', type: 'meeting', title: 'Hash Race Meeting',
        content: '---\ntype: meeting\ntitle: Hash Race Meeting\ndate: 2026-06-08\n---\n\nDiscussed launch with Alice HashRace.\n',
        no_embed: true,
      });

      // Race 1: meeting body/content_hash changes through coordinator after scan (same title, slug, tier) -> apply must drop stale row
      let mutatedHash = false;
      const origReadSnap = managed.readPageSnapshot.bind(managed);
      (managed as any).readPageSnapshot = async (...args: any[]) => {
        const snap = await (origReadSnap as any)(...args);
        if (!mutatedHash && args[0] === 'people/alice-hash') {
          mutatedHash = true;
          delete (managed as any).readPageSnapshot;
          const mSnap = await origReadSnap('meetings/hash-race', { sourceId: 'default' });
          await operationsByName.put_page.handler(ctx, {
            slug: 'meetings/hash-race', type: 'meeting', title: 'Hash Race Meeting',
            expected_revision: mSnap!.revision,
            content: '---\ntype: meeting\ntitle: Hash Race Meeting\ndate: 2026-06-08\n---\n\nUnrelated follow-up notes only.\n',
            no_embed: true,
          });
        }
        return snap;
      };
      try {
        const res = await extractTimelineFromMeetings(managed);
        expect(res.batch_errors).toBe(0);
        expect(res.entries_created).toBe(0);
      } finally {
        delete (managed as any).readPageSnapshot;
      }
      expect(await managed.getTimeline('people/alice-hash', { sourceId: 'default' })).toEqual([]);

      // Restore body mentioning Alice HashRace so the second race scans the meeting, then quarantine it with unchanged content_hash right before apply
      const mSnap2 = await managed.readPageSnapshot('meetings/hash-race', { sourceId: 'default' });
      await operationsByName.put_page.handler(ctx, {
        slug: 'meetings/hash-race', type: 'meeting', title: 'Hash Race Meeting',
        expected_revision: mSnap2!.revision,
        content: '---\ntype: meeting\ntitle: Hash Race Meeting\ndate: 2026-06-08\n---\n\nDiscussed launch with Alice HashRace.\n',
        no_embed: true,
      });
      const [beforeQuar] = await managed.executeRaw<{ content_hash: string }>(
        "SELECT content_hash FROM pages WHERE source_id = 'default' AND slug = 'meetings/hash-race'",
      );

      let quarantined = false;
      const origReadSnap2 = managed.readPageSnapshot.bind(managed);
      (managed as any).readPageSnapshot = async (...args: any[]) => {
        const snap = await (origReadSnap2 as any)(...args);
        if (!quarantined && args[0] === 'people/alice-hash') {
          quarantined = true;
          delete (managed as any).readPageSnapshot;
          await managed.transaction(async tx => {
            await tx.executeRaw(`SELECT set_config('gbrain.write_sources','["default"]',true),set_config('gbrain.persistence_protocol','2',true)`);
            await tx.executeRaw(
              `UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"junk_pattern","detail":"managed-toctou","assessed_at":"2026-06-08T00:00:00.000Z"}}'::jsonb WHERE source_id = 'default' AND slug = 'meetings/hash-race'`,
            );
          });
        }
        return snap;
      };
      try {
        const res = await extractTimelineFromMeetings(managed);
        expect(res.batch_errors).toBe(0);
        expect(res.entries_created).toBe(0);
      } finally {
        delete (managed as any).readPageSnapshot;
      }
      const [afterQuar] = await managed.executeRaw<{ content_hash: string }>(
        "SELECT content_hash FROM pages WHERE source_id = 'default' AND slug = 'meetings/hash-race'",
      );
      expect(afterQuar.content_hash).toBe(beforeQuar.content_hash);
      expect(await managed.getTimeline('people/alice-hash', { sourceId: 'default' })).toEqual([]);
    }, {
      setup: async ({ engine: seedEngine }) => {
        await seedEngine.putPage('people/alice-hash', { type: 'person', title: 'Alice HashRace', compiled_truth: 'Person.', timeline: '', frontmatter: {} });
      },
    });
  }, 180_000);

  test('GST-5974 #3: stale-checkout replaceFileLinks preserves explicit body wikilink mentions on DB-retired meetings without restoring inferred attendance', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-stale-mentions', 'src-stale-mentions', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    for (const [slug, title] of [
      ['people/alice-stale', 'Alice Stale'],
      ['people/bob-stale', 'Bob Stale'],
      ['people/carol-stale', 'Carol Stale'],
      ['people/dave-stale', 'Dave Stale'],
    ]) {
      await importFromContent(engine, slug, `---\ntype: person\ntitle: ${title}\n---\n`, { noEmbed: true, sourceId: 'src-stale-mentions' });
    }
    await importFromContent(
      engine,
      'meetings/stale-checkout',
      '---\ntype: meeting\ntitle: Stale Checkout Meeting\nmerged_into: meetings/live-other\n---\n\nArchived notes.\n',
      { noEmbed: true, sourceId: 'src-stale-mentions' },
    );
    // Pre-existing stale owned attended edge from before retirement must be retracted
    await engine.addLink('people/bob-stale', 'meetings/stale-checkout', 'stale attended', 'attended', 'markdown', 'meetings/stale-checkout', undefined,
      { fromSourceId: 'src-stale-mentions', toSourceId: 'src-stale-mentions', originSourceId: 'src-stale-mentions' });

    const staleDiskContent = [
      '---',
      'type: meeting',
      'title: Stale Checkout Meeting',
      'attendees:',
      '  - Carol Stale',
      '---',
      '',
      '## Attendees',
      '- [[people/alice-stale]]',
      '- Bob Stale',
      '',
      '## Notes',
      'Discussed launch milestones with [[people/dave-stale]].',
    ].join('\n');

    const allSlugs = new Set(['people/alice-stale', 'people/bob-stale', 'people/carol-stale', 'people/dave-stale', 'meetings/stale-checkout']);
    const pageTypes = new Map([
      ['people/alice-stale', 'person'],
      ['people/bob-stale', 'person'],
      ['people/carol-stale', 'person'],
      ['people/dave-stale', 'person'],
      ['meetings/stale-checkout', 'meeting'],
    ]);
    const fileLinks = await extractLinksFromFile(staleDiskContent, 'meetings/stale-checkout.md', allSlugs, {
      includeFrontmatter: true,
      pageTypes,
      sourceId: 'src-stale-mentions',
    });
    expect(fileLinks.some(l => l.link_type === 'attended' && l.from_slug === 'people/alice-stale')).toBe(true);
    expect(fileLinks.some(l => l.link_type === 'attended' && l.from_slug === 'people/bob-stale')).toBe(true);
    expect(fileLinks.some(l => l.link_type === 'attended' && l.from_slug === 'people/carol-stale')).toBe(true);

    const ownership = await fileLinkOwnership(engine, 'src-stale-mentions');
    const snap = await engine.readPageSnapshot('meetings/stale-checkout', { sourceId: 'src-stale-mentions' });
    expect(snap).not.toBeNull();
    await replaceFileLinks(engine, 'meetings/stale-checkout', 'src-stale-mentions', fileLinks, true, snap!, ownership, staleDiskContent, {
      pack: null,
      globalBasename: false,
    });

    const dbLinks = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string; link_source: string | null }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type, l.link_source
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE pf.source_id = 'src-stale-mentions'
        ORDER BY pf.slug, pt.slug, l.link_type`,
    );
    expect(dbLinks.filter(l => l.link_type === 'attended')).toEqual([]);
    expect(dbLinks.map(l => `${l.from_slug}->${l.to_slug}:${l.link_type}`)).toEqual([
      'meetings/stale-checkout->people/alice-stale:mentions',
      'meetings/stale-checkout->people/dave-stale:mentions',
    ]);

    // Bare wikilink inside ## Attendees with globalBasename: true also downgrades to wikilink_basename (wikilink-resolved), never attended
    const bareStaleContent = [
      '---',
      'type: meeting',
      'title: Stale Checkout Meeting',
      '---',
      '',
      '## Attendees',
      '- [[Alice Stale]]',
      '- Bob Stale',
    ].join('\n');
    const bareLinks = await extractLinksFromFile(bareStaleContent, 'meetings/stale-checkout.md', allSlugs, {
      includeFrontmatter: false,
      globalBasename: true,
      pageTypes,
      sourceId: 'src-stale-mentions',
    });
    expect(bareLinks.some(l => l.link_type === 'attended' && l.from_slug === 'people/alice-stale')).toBe(true);
    const snap2 = await engine.readPageSnapshot('meetings/stale-checkout', { sourceId: 'src-stale-mentions' });
    await replaceFileLinks(engine, 'meetings/stale-checkout', 'src-stale-mentions', bareLinks, false, snap2!, ownership, bareStaleContent, {
      pack: null,
      globalBasename: true,
    });
    const dbLinks2 = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string; link_source: string | null }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type, l.link_source
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE pf.source_id = 'src-stale-mentions'
        ORDER BY pf.slug, pt.slug, l.link_type`,
    );
    expect(dbLinks2.filter(l => l.link_type === 'attended')).toEqual([]);
    expect(dbLinks2.map(l => `${l.from_slug}->${l.to_slug}:${l.link_type}:${l.link_source}`)).toEqual([
      'meetings/stale-checkout->people/alice-stale:wikilink_basename:wikilink-resolved',
    ]);

    // Review p1/p2: unfiltered production extractLinksFromFile + replaceFileLinks preserves nearest-ancestor
    // and renamed slug_aliases body endpoints while never publishing stale YAML wikilinks when includeFrontmatter=false
    await importFromContent(engine, 'meetings/alice-near', '---\ntype: person\ntitle: Alice Near\n---\n', { noEmbed: true, sourceId: 'src-stale-mentions' });
    await importFromContent(engine, 'alice-near', '---\ntype: person\ntitle: Alice Root\n---\n', { noEmbed: true, sourceId: 'src-stale-mentions' });
    await importFromContent(engine, 'people/dave-renamed', '---\ntype: person\ntitle: Dave Renamed\n---\n', { noEmbed: true, sourceId: 'src-stale-mentions' });
    await engine.executeRaw(
      "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('src-stale-mentions', 'people/dave-old', 'people/dave-renamed') ON CONFLICT DO NOTHING",
    );
    const ancestorAndAliasContent = [
      '---',
      'type: meeting',
      'title: Stale Checkout Meeting',
      'attendees:',
      '  - Carol Stale',
      '---',
      '',
      '## Attendees',
      '- [[alice-near]]',
      '- [[people/dave-old]]',
      '- Bob Stale',
    ].join('\n');
    const aliasesNear = new Map([['people/dave-old', 'people/dave-renamed']]);
    const allSlugsNear = new Set([...allSlugs, 'meetings/alice-near', 'alice-near', 'people/dave-renamed', 'people/dave-old']);
    const pageTypesNear = new Map([...pageTypes, ['meetings/alice-near', 'person'], ['alice-near', 'person'], ['people/dave-renamed', 'person']]);
    const nearLinks = await extractLinksFromFile(ancestorAndAliasContent, 'meetings/stale-checkout.md', allSlugsNear, {
      includeFrontmatter: false,
      globalBasename: false,
      pageTypes: pageTypesNear,
      aliases: aliasesNear,
      sourceId: 'src-stale-mentions',
    });
    const ownershipNear = await fileLinkOwnership(engine, 'src-stale-mentions');
    const snap3 = await engine.readPageSnapshot('meetings/stale-checkout', { sourceId: 'src-stale-mentions' });
    await replaceFileLinks(engine, 'meetings/stale-checkout', 'src-stale-mentions', nearLinks, false, snap3!, ownershipNear, ancestorAndAliasContent, {
      pack: null,
      globalBasename: false,
    });
    const dbLinks3 = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE pf.source_id = 'src-stale-mentions'
        ORDER BY pf.slug, pt.slug, l.link_type`,
    );
    expect(dbLinks3.filter(l => l.link_type === 'attended')).toEqual([]);
    expect(dbLinks3.map(l => `${l.from_slug}->${l.to_slug}:${l.link_type}`)).toEqual([
      'meetings/stale-checkout->meetings/alice-near:mentions',
      'meetings/stale-checkout->people/dave-renamed:mentions',
    ]);

    // replaceFileLinks itself passes head.body (never YAML frontmatter) into extractPageLinks / explicitBodyMarkdownTargets
    const yamlOnlyWikilinkContent = [
      '---',
      'type: meeting',
      'title: Stale Checkout Meeting',
      'attendees:',
      '  - "[[people/carol-stale]]"',
      '---',
      '',
      'General notes only.',
    ].join('\n');
    const snap4 = await engine.readPageSnapshot('meetings/stale-checkout', { sourceId: 'src-stale-mentions' });
    const replaced4 = await replaceFileLinks(engine, 'meetings/stale-checkout', 'src-stale-mentions', [], false, snap4!, ownershipNear, yamlOnlyWikilinkContent, {
      pack: null,
      globalBasename: false,
    });
    expect(replaced4).toBeUndefined();
    const dbLinks4 = await engine.executeRaw<{ to_slug: string }>(
      `SELECT pt.slug AS to_slug
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE pf.source_id = 'src-stale-mentions' AND pt.slug = 'people/carol-stale'`,
    );
    expect(dbLinks4).toEqual([]);

    // Regression guard: a live meeting whose body starts with a Markdown horizontal rule (---) keeps linked and plain-text attendance
    const hrMeetingContent = [
      '---',
      'type: meeting',
      'title: Horizontal Rule Sync',
      '---',
      '---',
      '## Attendees',
      '- [[people/alice-stale]]',
      '- Bob Stale',
    ].join('\n');
    const hrLinks = await extractLinksFromFile(hrMeetingContent, 'meetings/hr-sync.md', new Set([...allSlugsNear, 'meetings/hr-sync']), {
      includeFrontmatter: false,
      globalBasename: false,
      pageTypes: new Map([...pageTypesNear, ['meetings/hr-sync', 'meeting']]),
      sourceId: 'src-stale-mentions',
    });
    expect(hrLinks.filter(l => l.link_type === 'attended').map(l => `${l.from_slug}->${l.to_slug}`).sort()).toEqual([
      'people/alice-stale->meetings/hr-sync',
      'people/bob-stale->meetings/hr-sync',
    ]);
    await importFromContent(engine, 'meetings/hr-sync', hrMeetingContent, { noEmbed: true, sourceId: 'src-stale-mentions' });
    const hrOwnership = await fileLinkOwnership(engine, 'src-stale-mentions');
    const hrSnap = await engine.readPageSnapshot('meetings/hr-sync', { sourceId: 'src-stale-mentions' });
    await replaceFileLinks(engine, 'meetings/hr-sync', 'src-stale-mentions', hrLinks, false, hrSnap!, hrOwnership, hrMeetingContent, {
      pack: null,
      globalBasename: false,
    });
    const hrDbLinks = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE pf.source_id = 'src-stale-mentions' AND pt.slug = 'meetings/hr-sync'
        ORDER BY pf.slug, l.link_type`,
    );
    expect(hrDbLinks.map(l => `${l.from_slug}->${l.to_slug}:${l.link_type}`)).toEqual([
      'people/alice-stale->meetings/hr-sync:attended',
      'people/bob-stale->meetings/hr-sync:attended',
    ]);
  });

  test('GST-5974 review p1 (Astra #3 & #4 / Opus #1): revalidates removed attended edges before publication and keeps target quarantine consistent with scan', async () => {
    // 1. Unmanaged: edge-only target whose attended edge is deleted before flush must not receive a timeline row
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-edge-race', 'src-edge-race', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/alice-edge', '---\ntype: person\ntitle: Alice Edge\n---\n', { noEmbed: true, sourceId: 'src-edge-race' });
    await importFromContent(engine, 'meetings/edge-only', '---\ntype: meeting\ntitle: Edge Only Sync\ndate: 2026-06-10\n---\n\nGeneral roadmap review.\n', { noEmbed: true, sourceId: 'src-edge-race' });
    await engine.addLinksBatch([
      { from_slug: 'people/alice-edge', to_slug: 'meetings/edge-only', from_source_id: 'src-edge-race', to_source_id: 'src-edge-race', origin_slug: 'meetings/edge-only', origin_source_id: 'src-edge-race', link_type: 'attended', link_source: 'markdown' },
    ]);
    let deletedEdge = false;
    const origExec = engine.executeRaw.bind(engine);
    (engine as any).executeRaw = async (...args: any[]) => {
      const res = await (origExec as any)(...args);
      if (!deletedEdge && typeof args[0] === 'string' && args[0].includes("l.link_type = 'attended'")) {
        deletedEdge = true;
        delete (engine as any).executeRaw;
        await origExec("DELETE FROM links WHERE link_type = 'attended' AND to_page_id = (SELECT id FROM pages WHERE source_id = 'src-edge-race' AND slug = 'meetings/edge-only')");
      }
      return res;
    };
    try {
      const res = await extractTimelineFromMeetings(engine, { sourceIdFilter: 'src-edge-race' });
      expect(res.entries_created).toBe(0);
    } finally {
      delete (engine as any).executeRaw;
    }
    expect(await engine.getTimeline('people/alice-edge', { sourceId: 'src-edge-race' })).toEqual([]);

    // 2. Managed: edge-only target whose attended edge is removed before apply must not receive a timeline row,
    //    while a quarantined target attendee (still scanned) does not spin into stale retries
    await managedBrain(async ({ engine: managed }) => {
      let deletedManagedEdge = false;
      const origReadSnap = managed.readPageSnapshot.bind(managed);
      (managed as any).readPageSnapshot = async (...args: any[]) => {
        const snap = await (origReadSnap as any)(...args);
        if (!deletedManagedEdge && args[0] === 'people/alice-medge') {
          deletedManagedEdge = true;
          delete (managed as any).readPageSnapshot;
          await managed.executeRaw("DELETE FROM links WHERE link_type = 'attended' AND to_page_id = (SELECT id FROM pages WHERE source_id = 'default' AND slug = 'meetings/medge-only')");
        }
        return snap;
      };
      try {
        const res = await extractTimelineFromMeetings(managed);
        expect(res.batch_errors).toBe(0);
        expect(res.entries_created).toBe(0);
      } finally {
        delete (managed as any).readPageSnapshot;
      }
      expect(await managed.getTimeline('people/alice-medge', { sourceId: 'default' })).toEqual([]);

      // Quarantined attendee page stays consistent with scan (does not create infinite stale requests on rerun)
      await managed.addLinksBatch([{ from_slug: 'people/bob-qtarget', to_slug: 'meetings/medge-only', link_type: 'attended', link_source: 'manual' }]);
      const firstQ = await extractTimelineFromMeetings(managed);
      expect(firstQ.entries_created).toBe(1);
      const reqCountAfterFirst = Number((await managed.executeRaw<{ n: string }>("SELECT count(*) AS n FROM persistence_requests WHERE slug = 'people/bob-qtarget'"))[0]!.n);
      const secondQ = await extractTimelineFromMeetings(managed);
      expect(secondQ.entries_created).toBe(0);
      const reqCountAfterSecond = Number((await managed.executeRaw<{ n: string }>("SELECT count(*) AS n FROM persistence_requests WHERE slug = 'people/bob-qtarget'"))[0]!.n);
      expect(reqCountAfterSecond).toBe(reqCountAfterFirst);

    }, {
      setup: async ({ engine: seedEngine }) => {
        await seedEngine.putPage('people/alice-medge', { type: 'person', title: 'Alice MEdge', compiled_truth: 'Person.', timeline: '', frontmatter: {} });
        await seedEngine.putPage('people/bob-qtarget', {
          type: 'person', title: 'Bob QTarget', compiled_truth: 'Person.', timeline: '',
          frontmatter: { quarantine: { reason: 'junk_pattern', detail: 'target-check', assessed_at: '2026-06-10T00:00:00.000Z' } },
        });
        await seedEngine.putPage('meetings/medge-only', {
          type: 'meeting', title: 'MEdge Sync', compiled_truth: 'General roadmap review.', timeline: '',
          frontmatter: { date: '2026-06-10' }, effective_date: new Date('2026-06-10T00:00:00.000Z'),
        });
        await seedEngine.addLinksBatch([{ from_slug: 'people/alice-medge', to_slug: 'meetings/medge-only', link_type: 'attended', link_source: 'manual' }]);
      },
    });

    // 3. Review p2 Astra #3 & #4: retyping an attendee away from person drops attended-only rows;
    //    legacy pre-upgrade intents (via omitted) fail closed without a live person attended edge,
    //    and body-mentioned targets publish with explicit via: 'body' + pinned meeting_content_hash
    await managedBrain(async ({ engine: managed }) => {
      const [medgeRow] = await managed.executeRaw<{ id: number; content_hash: string | null }>("SELECT id, content_hash FROM pages WHERE slug = 'meetings/medge-only'");
      await managed.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_sources','["default"]',true),set_config('gbrain.persistence_protocol','2',true)`);
        await tx.executeRaw("UPDATE pages SET type = 'note' WHERE slug = 'people/retype-target'");
      });
      const auth = (await maintenancePreflight(managed, 'default'))!;
      const retypeSnap = (await managed.readPageSnapshot('people/retype-target', { sourceId: 'default' }))!;
      const retypeReceipt = await submitDatabaseMaintenanceIntent(managed, auth, 'people/retype-target', {
        kind: MEETING_TIMELINE_INTENT,
        expected_revision: retypeSnap.revision,
        rows: [{
          date: '2026-06-10', summary: 'Discussed in MEdge Sync', source: 'extract-timeline-from-meetings:meetings/medge-only',
          meeting_id: Number(medgeRow!.id), meeting_content_hash: medgeRow!.content_hash ?? null, via: 'attended',
        }],
      }, crypto.randomUUID());
      expect(Number(retypeReceipt.added ?? 0)).toBe(0);
      expect(Number(retypeReceipt.stale_rows ?? 0)).toBe(1);
      expect(await managed.getTimeline('people/retype-target', { sourceId: 'default' })).toEqual([]);

      const aliceSnap = (await managed.readPageSnapshot('people/alice-legacy', { sourceId: 'default' }))!;
      const legacyEdgeDrop = await submitDatabaseMaintenanceIntent(managed, auth, 'people/alice-legacy', {
        kind: MEETING_TIMELINE_INTENT,
        expected_revision: aliceSnap.revision,
        rows: [{
          date: '2026-06-10', summary: 'Discussed in MEdge Sync', source: 'extract-timeline-from-meetings:meetings/medge-only',
          meeting_id: Number(medgeRow!.id),
        }],
      }, crypto.randomUUID());
      expect(Number(legacyEdgeDrop.added ?? 0)).toBe(0);
      expect(Number(legacyEdgeDrop.stale_rows ?? 0)).toBe(1);
      expect(await managed.getTimeline('people/alice-legacy', { sourceId: 'default' })).toEqual([]);

      const [bodyMtg] = await managed.executeRaw<{ id: number; content_hash: string | null }>("SELECT id, content_hash FROM pages WHERE slug = 'meetings/legacy-body'");
      const acmeSnap = (await managed.readPageSnapshot('companies/acme-legacy', { sourceId: 'default' }))!;
      const legacyBodyStale = await submitDatabaseMaintenanceIntent(managed, auth, 'companies/acme-legacy', {
        kind: MEETING_TIMELINE_INTENT,
        expected_revision: acmeSnap.revision,
        rows: [{
          date: '2026-06-11', summary: 'Discussed in Legacy Body Sync', source: 'extract-timeline-from-meetings:meetings/legacy-body',
          meeting_id: Number(bodyMtg!.id),
        }],
      }, crypto.randomUUID());
      expect(Number(legacyBodyStale.added ?? 0)).toBe(0);
      expect(Number(legacyBodyStale.stale_rows ?? 0)).toBe(1);

      const bodyRun = await extractTimelineFromMeetings(managed);
      expect(bodyRun.batch_errors).toBe(0);
      expect(bodyRun.entries_created).toBe(1);
      expect((await managed.getTimeline('companies/acme-legacy', { sourceId: 'default' })).length).toBe(1);
    }, {
      setup: async ({ engine: seedEngine }) => {
        await seedEngine.putPage('people/retype-target', { type: 'person', title: 'Retype Target', compiled_truth: 'Person.', timeline: '', frontmatter: {} });
        await seedEngine.putPage('people/alice-legacy', { type: 'person', title: 'Alice Legacy', compiled_truth: 'Person.', timeline: '', frontmatter: {} });
        await seedEngine.putPage('companies/acme-legacy', { type: 'company', title: 'Acme Legacy', compiled_truth: 'Company.', timeline: '', frontmatter: {} });
        await seedEngine.putPage('meetings/medge-only', {
          type: 'meeting', title: 'MEdge Sync', compiled_truth: 'General roadmap review.', timeline: '',
          frontmatter: { date: '2026-06-10' }, effective_date: new Date('2026-06-10T00:00:00.000Z'),
        });
        await seedEngine.putPage('meetings/legacy-body', {
          type: 'meeting', title: 'Legacy Body Sync', compiled_truth: 'Reviewed roadmap with Acme Legacy team.', timeline: '',
          frontmatter: { date: '2026-06-11' }, effective_date: new Date('2026-06-11T00:00:00.000Z'),
        });
        await seedEngine.addLinksBatch([{ from_slug: 'people/retype-target', to_slug: 'meetings/medge-only', link_type: 'attended', link_source: 'manual' }]);
      },
    });
  }, 180_000);
});
