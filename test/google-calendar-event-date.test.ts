/**
 * #11081 item 1: `renderCalendarEventPage` must emit quoted `event_date: "YYYY-MM-DD"`
 * from the calendar's local day prefix of `startIso`, so evening events in
 * negative-UTC timezones resolve effective_date to the local day and match
 * `--where event_date=YYYY-MM-DD`, while calendar sweeps still suppress
 * pre-upgrade `page_purges` tombstones rendered before `event_date` existed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { renderCalendarEventPage } from '../src/core/google/google-render.ts';
import { sweepCalendar } from '../src/core/google/people-calendar-sweep.ts';
import { connectorRender } from '../src/core/connectors/connector-text.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { contentHash } from '../src/core/utils.ts';
import { computeEffectiveDate } from '../src/core/effective-date.ts';
import { slugifyPath } from '../src/core/sync.ts';
import type { CalendarClient } from '../src/core/google/google-clients.ts';
import type { GoogleSyncDeps, GoogleSyncSummary } from '../src/core/google/sweep-shared.ts';
import type { CalendarEventData } from '../src/core/google/types.ts';
import type { ActivePack } from '../src/core/google/sweep-shared.ts';
import { parseGoogleSourceConfig, readGoogleState, runGoogleSync } from '../src/core/google/google-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { __setPackLocatorForTests, _resetPackLocatorForTests, _resetPackCacheForTests } from '../src/core/schema-pack/index.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { loadActivePackForEngine } from '../src/core/schema-pack/engine-resolution.ts';

function makeEvent(over: Partial<CalendarEventData> = {}): CalendarEventData {
  return {
    id: 'evt0000000000002',
    summary: 'Evening sync',
    description: 'Private discussion',
    startIso: '2026-08-12T18:00:00-07:00',
    endIso: '2026-08-12T19:00:00-07:00',
    allDay: false,
    organizer: 'alice@example.com',
    attendees: [],
    location: null,
    hangoutLink: null,
    htmlLink: null,
    status: 'confirmed',
    account: 'alice@example.com',
    private: false,
    ...over,
  };
}

describe('calendar event_date frontmatter (#11081)', () => {
  test('evening event in UTC-7 emits quoted local event_date string and effective_date prefers it over UTC filename', () => {
    const page = renderCalendarEventPage(makeEvent());
    expect(page).not.toBeNull();
    expect(page!.markdown).toContain('\nevent_date: "2026-08-12"\n');
    const parsed = parseMarkdown(page!.markdown, page!.relPath);
    expect(parsed.frontmatter.event_date).toBe('2026-08-12');
    // Filename is still UTC day (2026-08-13), while event_date is local day (2026-08-12).
    const slug = page!.relPath.replace(/\.md$/, '');
    const eff = computeEffectiveDate({
      slug,
      frontmatter: parsed.frontmatter,
      filename: slug.split('/').pop()!,
      createdAt: new Date('2026-08-13T01:00:00Z'),
      updatedAt: new Date('2026-08-13T01:00:00Z'),
    });
    expect(eff.source).toBe('event_date');
    expect(eff.date?.toISOString().slice(0, 10)).toBe('2026-08-12');
  });

  test('all-day event emits its calendar date for both CalendarClient ISO and bare YYYY-MM-DD', () => {
    const fromClient = renderCalendarEventPage(makeEvent({ allDay: true, startIso: '2026-08-12T00:00:00Z', endIso: '2026-08-13T00:00:00Z' }));
    expect(fromClient!.markdown).toContain('\nevent_date: "2026-08-12"\n');

    const bareDate = renderCalendarEventPage(makeEvent({ allDay: true, startIso: '2026-08-12', endIso: '2026-08-13' }));
    expect(bareDate!.markdown).toContain('\nevent_date: "2026-08-12"\n');
  });

  test('missing or non-ISO startIso omits event_date', () => {
    const page = renderCalendarEventPage(makeEvent({ startIso: '', endIso: '' }));
    expect(page!.markdown).not.toContain('event_date:');
  });
});

describe('calendar sweep honors pre-upgrade page_purges tombstones (#11081)', () => {
  let engine: PGLiteEngine;
  let dir: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    _resetPackLocatorForTests();
    _resetPackCacheForTests();
    await engine.disconnect();
  }, 30_000);

  beforeEach(async () => {
    await resetPgliteState(engine);
    dir = mkdtempSync(join(tmpdir(), 'gb-cal-purge-11081-'));
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('google-cal','google-cal',$1,'{}')", [dir]);
  });

  function freshEvent(): CalendarEventData {
    const now = new Date();
    const start = new Date(now.getTime() + 3600_000).toISOString().replace('Z', '-07:00');
    const end = new Date(now.getTime() + 7200_000).toISOString().replace('Z', '-07:00');
    return makeEvent({ id: 'evtpurged000001', summary: 'Confidential review', startIso: start, endIso: end });
  }

  function makeSummary(): GoogleSyncSummary {
    return {
      status: 'synced', added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0,
      pagesAffected: [], threadsSeen: 0, attachmentInspection: {}, extractEligibility: {},
      loopsWithheld: {}, failedFiles: 0,
    };
  }

  function makeDeps(logs: string[], managedImport?: (relPath: string, md: string) => Promise<{ slug: string; chunks: number; status: 'imported' | 'skipped'; created: boolean; purged?: true }>): GoogleSyncDeps {
    return {
      engine,
      sourceId: 'google-cal',
      cfg: { dir, account: 'alice@example.com', services: ['calendar'], calendarId: 'primary', contactsDir: 'people', historyDays: 30, futureDays: 30, access: 'env' },
      opts: { full: true },
      log: (m: string) => { logs.push(m); },
      tick: () => {},
      managed: managedImport ? ({ importMarkdown: managedImport } as unknown as GoogleSyncDeps['managed']) : null,
    } as unknown as GoogleSyncDeps;
  }

  test('unmanaged and managed calendar sweeps skip an event purged under the pre-event_date render hash', async () => {
    try {
      const ev = freshEvent();
      const rendered = renderCalendarEventPage(ev)!;
      const slug = slugifyPath(rendered.relPath);
      // Pre-upgrade markdown lacked the event_date line.
      const preUpgradeRaw = rendered.markdown.replace(/\nevent_date: [^\n]+/, '');
      const preUpgradeConnector = connectorRender(preUpgradeRaw, { path: rendered.relPath, account: ev.account });
      const legacyHash = contentHash(parseMarkdown(preUpgradeConnector, `${slug}.md`));

      await engine.executeRaw(
        "INSERT INTO page_purges(source_id, content_hash, slug) VALUES('google-cal', $1, $2)",
        [legacyHash, slug],
      );

      const calendar = {
        listEvents: async () => ({ events: [ev], nextSyncToken: 'tok-1' }),
      } as unknown as CalendarClient;

      // 1. Unmanaged sweep must suppress the event without creating a page or disk file.
      const unmanagedLogs: string[] = [];
      await sweepCalendar(makeDeps(unmanagedLogs), calendar, readGoogleState(dir), undefined, makeSummary(), new Set());

      expect(await engine.getPage(slug, { sourceId: 'google-cal' })).toBeNull();
      expect(existsSync(join(dir, rendered.relPath))).toBe(false);
      expect(unmanagedLogs.some(l => l.includes('page purge tombstone'))).toBe(true);

      // 2. Managed sweep must also suppress before calling managed.importMarkdown.
      const managedLogs: string[] = [];
      let managedCalls = 0;
      await sweepCalendar(
        makeDeps(managedLogs, async () => { managedCalls++; return { slug, chunks: 1, status: 'imported', created: true }; }),
        calendar, readGoogleState(dir), undefined, makeSummary(), new Set(),
      );
      expect(managedCalls).toBe(0);
      expect(managedLogs.some(l => l.includes('page purge tombstone'))).toBe(true);

      // 3. Negative control: after real unpurge_page op, the event imports with event_date.
      const unpurgeOp = operations.find(o => o.name === 'unpurge_page')!;
      const unpurged = await unpurgeOp.handler(
        { engine, config: { engine: engine.kind }, remote: false as const, dryRun: false, sourceId: 'google-cal', logger: { info() {}, warn() {}, error() {} } },
        { slug, source_id: 'google-cal' },
      ) as { cleared: number };
      expect(unpurged.cleared).toBe(1);
      await sweepCalendar(makeDeps([]), calendar, readGoogleState(dir), undefined, makeSummary(), new Set());
      const imported = await engine.getPage(slug, { sourceId: 'google-cal' });
      expect(imported).not.toBeNull();
      expect(imported!.frontmatter.event_date).toBe(ev.startIso.slice(0, 10));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pre-upgrade purge under a custom schema pack subtype is suppressed on managed and unmanaged sweeps until unpurged', async () => {
    try {
      const customPack: ActivePack = {
        page_types: [{
          name: 'meeting',
          path_prefixes: ['calendar/'],
          subtypes: [{ name: 'scheduled', when: { path_pattern: '^calendar/' } }],
        }],
      };
      const ev = { ...freshEvent(), id: 'evtpackpurged001', private: true };
      const preUpgrade = renderCalendarEventPage(ev, { includeEventDate: false })!;
      const slug = slugifyPath(preUpgrade.relPath);
      const preConnector = connectorRender(preUpgrade.markdown, { path: preUpgrade.relPath, account: ev.account });

      // Real pre-upgrade import with customPack so pages.content_hash includes pack-inferred subtype: scheduled.
      const imp = await importFromContent(engine, slug, preConnector, {
        sourceId: 'google-cal',
        sourcePath: preUpgrade.relPath,
        activePack: customPack,
        noEmbed: true,
      });
      expect(imp.status).toBe('imported');
      const stored = await engine.getPage(slug, { sourceId: 'google-cal' });
      expect(stored?.frontmatter.subtype).toBe('scheduled');
      const storedHash = stored!.content_hash;

      // Record the real stored content_hash in page_purges and remove the page (same tombstone purge writes).
      await engine.executeRaw(
        "INSERT INTO page_purges(source_id, content_hash, slug) VALUES('google-cal', $1, $2)",
        [storedHash, slug],
      );
      await engine.executeRaw("DELETE FROM pages WHERE source_id='google-cal' AND slug=$1", [slug]);

      const calendar = {
        listEvents: async () => ({ events: [ev], nextSyncToken: 'tok-pack' }),
      } as unknown as CalendarClient;

      // 1. Unmanaged sweep with customPack must suppress.
      const unmanagedLogs: string[] = [];
      await sweepCalendar(makeDeps(unmanagedLogs), calendar, readGoogleState(dir), customPack, makeSummary(), new Set());
      expect(await engine.getPage(slug, { sourceId: 'google-cal' })).toBeNull();
      expect(existsSync(join(dir, preUpgrade.relPath))).toBe(false);
      expect(unmanagedLogs.some(l => l.includes(`gbrain pages unpurge ${slug} --source google-cal`))).toBe(true);

      // 2. Managed sweep with customPack must also suppress before admission.
      const managedLogs: string[] = [];
      let managedCalls = 0;
      await sweepCalendar(
        makeDeps(managedLogs, async () => { managedCalls++; return { slug, chunks: 1, status: 'imported', created: true }; }),
        calendar, readGoogleState(dir), customPack, makeSummary(), new Set(),
      );
      expect(managedCalls).toBe(0);
      expect(managedLogs.some(l => l.includes(`gbrain pages unpurge ${slug} --source google-cal`))).toBe(true);

      // 3. Real unpurge_page clears tombstone; next sweep imports with event_date and subtype: scheduled.
      const unpurgeOp = operations.find(o => o.name === 'unpurge_page')!;
      const unpurged = await unpurgeOp.handler(
        { engine, config: { engine: engine.kind }, remote: false as const, dryRun: false, sourceId: 'google-cal', logger: { info() {}, warn() {}, error() {} } },
        { slug, source_id: 'google-cal' },
      ) as { cleared: number };
      expect(unpurged.cleared).toBe(1);
      await sweepCalendar(makeDeps([]), calendar, readGoogleState(dir), customPack, makeSummary(), new Set());
      const reimported = await engine.getPage(slug, { sourceId: 'google-cal' });
      expect(reimported).not.toBeNull();
      expect(reimported!.frontmatter.event_date).toBe(ev.startIso.slice(0, 10));
      expect(reimported!.frontmatter.subtype).toBe('scheduled');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runGoogleSync resolves per-source DB schema_pack so pre-upgrade purges are suppressed end to end', async () => {
    const packDir = mkdtempSync(join(tmpdir(), 'gb-cal-db-pack-11081-'));
    await withEnv({ CAL_SYNC_TEST_TOKEN: 'tok-test-11081' }, async () => {
    try {
      const base = (await loadActivePackForEngine(engine, { remote: false })).manifest;
      const pageTypes = base.page_types.map(pt =>
        pt.name === 'calendar-event'
          ? { ...pt, path_prefixes: pt.path_prefixes.filter(p => p !== 'calendar/') }
          : pt.name === 'meeting'
            ? {
                ...pt,
                path_prefixes: [...new Set([...pt.path_prefixes, 'calendar/'])],
                subtypes: [...(pt.subtypes ?? []), { name: 'scheduled', when: { path_pattern: '^calendar/' } }],
              }
            : pt,
      );
      writeFileSync(join(packDir, 'cal-subtype-fixture.json'), JSON.stringify({ ...base, name: 'cal-subtype-fixture', page_types: pageTypes }));
      __setPackLocatorForTests(name => name === 'cal-subtype-fixture' ? join(packDir, 'cal-subtype-fixture.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      await engine.setConfig('schema_pack.source.google-cal', 'cal-subtype-fixture');

      const dbPack = (await loadActivePackForEngine(engine, { remote: false, sourceId: 'google-cal' })).manifest;
      const ev = { ...freshEvent(), id: 'evtdbpack000001', private: true };
      const preUpgrade = renderCalendarEventPage(ev, { includeEventDate: false })!;
      const slug = slugifyPath(preUpgrade.relPath);
      const preConnector = connectorRender(preUpgrade.markdown, { path: preUpgrade.relPath, account: ev.account });

      const imp = await importFromContent(engine, slug, preConnector, {
        sourceId: 'google-cal',
        sourcePath: preUpgrade.relPath,
        activePack: dbPack,
        noEmbed: true,
      });
      expect(imp.status).toBe('imported');
      const stored = await engine.getPage(slug, { sourceId: 'google-cal' });
      expect(stored?.frontmatter.subtype).toBe('scheduled');
      await engine.executeRaw(
        "INSERT INTO page_purges(source_id, content_hash, slug) VALUES('google-cal', $1, $2)",
        [stored!.content_hash, slug],
      );
      await engine.executeRaw("DELETE FROM pages WHERE source_id='google-cal' AND slug=$1", [slug]);

      const cfg = parseGoogleSourceConfig({
        connector: 'google',
        g_account: 'alice@example.com',
        g_services: 'calendar',
        g_calendar_id: 'primary',
        g_access: 'env',
        g_token_env: 'CAL_SYNC_TEST_TOKEN',
      }, dir);
      const mockFetch = (async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.pathname.includes('/calendar/v3/calendars/')) {
          return new Response(JSON.stringify({
            items: [{
              id: ev.id,
              status: 'confirmed',
              summary: ev.summary,
              description: ev.description,
              start: { dateTime: ev.startIso },
              end: { dateTime: ev.endIso },
              organizer: { email: ev.organizer },
              attendees: [],
              visibility: 'private',
            }],
            nextSyncToken: 'tok-e2e',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      await runGoogleSync(engine, 'google-cal', cfg, { full: true, sourceId: 'google-cal', noEmbed: true }, mockFetch);
      expect(await engine.getPage(slug, { sourceId: 'google-cal' })).toBeNull();
      expect(existsSync(join(dir, preUpgrade.relPath))).toBe(false);
    } finally {
      await engine.setConfig('schema_pack.source.google-cal', '');
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
      rmSync(packDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
    });
  });
});
