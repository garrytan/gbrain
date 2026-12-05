/**
 * #11081 item 1: `renderCalendarEventPage` must emit quoted `event_date: "YYYY-MM-DD"`
 * from the calendar's local day prefix of `startIso`, so evening events in
 * negative-UTC timezones resolve effective_date to the local day and match
 * `--where event_date=YYYY-MM-DD`, while calendar sweeps still suppress
 * pre-upgrade `page_purges` tombstones rendered before `event_date` existed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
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
import { readGoogleState } from '../src/core/google/google-source.ts';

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

  afterAll(async () => { await engine.disconnect(); }, 30_000);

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

      // 3. Negative control: after unpurge (removing tombstone), the event imports with event_date.
      await engine.executeRaw("DELETE FROM page_purges WHERE source_id='google-cal'");
      await sweepCalendar(makeDeps([]), calendar, readGoogleState(dir), undefined, makeSummary(), new Set());
      const imported = await engine.getPage(slug, { sourceId: 'google-cal' });
      expect(imported).not.toBeNull();
      expect(imported!.frontmatter.event_date).toBe(ev.startIso.slice(0, 10));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
