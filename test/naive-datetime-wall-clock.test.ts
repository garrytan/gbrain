/**
 * A frontmatter datetime written without a zone (`date: 2026-03-01 01:00:00`)
 * is read in `brain.timezone` on import. Storing the frontmatter turned it into
 * a UTC timestamp (`...T01:00:00.000Z`), so every later reader (reindex /
 * backfill, export) moved the page by the zone offset while doctor stayed green.
 * The stored value now keeps the wall-clock reading the author wrote. Readers
 * of that text keep working: a zone-less midnight still dates a `valid_from`
 * edition and a relationship `since`, and chronicle dates and day labels read
 * it from its UTC fields, not in the host's zone.
 *
 * PGLite in-memory ($0).
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { backfillEffectiveDate } from '../src/core/backfill-effective-date.ts';
import { readExportPage, inlineExportMarkdown } from '../src/core/export-snapshot.ts';
import { parseDataFrontmatter } from '../src/core/data-frontmatter.ts';
import { validDate, validDateSql } from '../src/core/valid-time.ts';
import { operationsByName } from '../src/core/operations.ts';
import { chroniclePageDate } from '../src/core/chronicle/eligibility.ts';
import { formatBrainDay, storedInstant } from '../src/core/effective-date.ts';

const ZONE = 'America/Los_Angeles';

// The brain pages are imported into, and a second brain an export is re-imported into; both in the same zone.
let engine: PGLiteEngine;
let target: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('brain.timezone', ZONE);
  target = new PGLiteEngine();
  await target.connect({});
  await target.initSchema();
  await target.setConfig('brain.timezone', ZONE);
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  await target.disconnect();
}, 30_000);

const page = (field: string, value: string) => `---\ntype: note\ntitle: Meeting\n${field}: ${value}\n---\nNotes.\n`;

async function effective(engine: PGLiteEngine, slug: string): Promise<string> {
  const rows = await engine.executeRaw<{ d: string }>(
    `SELECT to_char(effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') d FROM pages WHERE slug = $1`, [slug]);
  return rows[0].d;
}

describe('a datetime written without a zone keeps its wall-clock reading', () => {
  const cases: Array<[slug: string, field: string, value: string, utc: string]> = [
    ['notes/space-example', 'date', '2026-03-01 01:00:00', '2026-03-01T09:00:00.000'],
    ['notes/t-example', 'event_date', '2026-03-01T01:00:00', '2026-03-01T09:00:00.000'],
    ['notes/millis-example', 'date', '2026-07-01 23:30:00.250', '2026-07-02T06:30:00.250'],
  ];

  test('import reads it in the brain zone', async () => {
    for (const [slug, field, value, utc] of cases) {
      await importFromContent(engine, slug, page(field, value), { noEmbed: true });
      expect(await effective(engine, slug)).toBe(utc);
    }
  });

  test('a reindex (backfillEffectiveDate) leaves the date where import put it', async () => {
    await backfillEffectiveDate(engine, {});
    for (const [slug, , , utc] of cases) expect(await effective(engine, slug)).toBe(utc);
  });

  test('an export re-imported into a brain with the same zone gives the same date', async () => {
    for (const [slug, , , utc] of cases) {
      const [key] = await engine.executeRaw<{ id: string; source_id: string; slug: string }>(
        `SELECT id, source_id, slug FROM pages WHERE slug = $1`, [slug]);
      const markdown = inlineExportMarkdown(await readExportPage(engine, key, []));
      expect(markdown).not.toContain('.000Z');
      await importFromContent(target, slug, markdown, { noEmbed: true });
      expect(await effective(target, slug)).toBe(utc);
    }
  }, 60_000);

  test('a datetime with a zone, and a date with no time, are unchanged', async () => {
    const fixed: Array<[slug: string, value: string, utc: string]> = [
      ['notes/z-example', '2026-03-01T01:00:00Z', '2026-03-01T01:00:00.000'],
      ['notes/offset-example', '2026-03-01T01:00:00+02:00', '2026-02-28T23:00:00.000'],
      ['notes/day-example', '2026-03-01', '2026-03-01T00:00:00.000'],
    ];
    for (const [slug, value, utc] of fixed) {
      await importFromContent(engine, slug, page('date', value), { noEmbed: true });
      expect(await effective(engine, slug)).toBe(utc);
    }
    await backfillEffectiveDate(engine, {});
    for (const [slug, , utc] of fixed) expect(await effective(engine, slug)).toBe(utc);
  });
});

describe('the parsed value', () => {
  test('a zone-less datetime serializes as the text the author wrote, without a Z', () => {
    const { data } = parseDataFrontmatter('---\ndate: 2026-03-01 01:00:00\nat: 2026-03-01T01:00:00Z\n---\n');
    expect(JSON.parse(JSON.stringify(data))).toEqual({ date: '2026-03-01T01:00:00.000', at: '2026-03-01T01:00:00.000Z' });
    expect((data.date as Date).toISOString()).toBe('2026-03-01T01:00:00.000Z');
  });
});

describe('a zone-less midnight valid_from still dates its edition', () => {
  // Midnight with no zone names the same calendar day in every zone, so the stored wall-clock text
  // (`2026-03-01T00:00:00.000`) must read as 2026-03-01, like the `...Z` text stored before this change.
  const rule = (validFrom: string) => `---\ntype: note\ntitle: Rule\nvalid_from: ${validFrom}\n---\nRule text.\n`;

  test('get_page as_of finds the edition in force, as for a plain date', async () => {
    const ctx = { engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' };
    for (const [slug, value] of [['notes/naive-midnight-example', '2026-03-01T00:00:00'], ['notes/plain-date-example', '2026-03-01']]) {
      await importFromContent(engine, slug, rule(value), { noEmbed: true });
      const [row] = await engine.executeRaw<{ d: string | null }>(
        `SELECT ${validDateSql("frontmatter->>'valid_from'")} AS d FROM pages WHERE slug = $1`, [slug]);
      expect(row.d).toBe('2026-03-01');
      const read = await operationsByName.get_page!.handler(ctx as never, { slug, as_of: '2026-06-01' }) as { valid_time: { status: string } };
      expect(read.valid_time.status).toBe('in_force');
    }
  });

  test('validDate reads the stored text; a time of day or another zone stays undated', () => {
    expect(validDate('2026-03-01T00:00:00.000')).toBe('2026-03-01');
    expect(validDate('2026-03-01T00:00:00')).toBe('2026-03-01');
    expect(validDate('2026-03-01T00:00:00.000Z')).toBe('2026-03-01');
    expect(validDate('2026-03-01T09:00:00.000')).toBeNull();
    expect(validDate('2026-03-01T00:00:00+02:00')).toBeNull();
    expect(validDate('2026-02-30T00:00:00.000')).toBeNull();
  });
});

describe('readers of the stored text do not move it by the host zone', () => {
  // `new Date('2026-03-01T00:00:00.000')` reads a zone-less datetime in the host's zone. The stored text holds the
  // author's wall-clock reading in its UTC fields, as the Date the YAML parser built did; before this change it was stored with a Z.
  test('chronicle page dates and day rendering read it as they read the old Z text, on a host west of UTC', () => {
    const hostZone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const { data } = parseDataFrontmatter('---\ntype: meeting\nstart: 2026-03-01 00:00:00\n---\n');
      const stored = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
      expect(stored.start).toBe('2026-03-01T00:00:00.000');
      const day = chroniclePageDate({ effectiveDate: null, effectiveDateSource: 'fallback', frontmatter: stored });
      expect(day?.toISOString()).toBe('2026-03-01T00:00:00.000Z');
      expect(chroniclePageDate({ effectiveDate: null, effectiveDateSource: 'fallback', frontmatter: { start: '2026-03-01T09:30:00.000' } })
        ?.toISOString()).toBe('2026-03-01T09:30:00.000Z');
      expect(formatBrainDay('2026-03-01T00:00:00.000')).toBe('2026-03-01');
      expect(formatBrainDay('2026-03-01T23:30:00.000', 'UTC')).toBe('2026-03-01');
      // A value with a zone, and a plain date, read as before.
      expect(chroniclePageDate({ effectiveDate: null, effectiveDateSource: 'fallback', frontmatter: { start: '2026-03-01T01:00:00+02:00' } })
        ?.toISOString()).toBe('2026-02-28T23:00:00.000Z');
      expect(formatBrainDay('2026-03-01')).toBe('2026-03-01');
      // The one reader the meeting, onboarding and brief paths share: the stored text, a value with a zone, a plain date.
      expect(storedInstant('2026-03-02T09:30:00.000')?.toISOString()).toBe('2026-03-02T09:30:00.000Z');
      expect(storedInstant('2026-03-02T09:30:00+09:00')?.toISOString()).toBe('2026-03-02T00:30:00.000Z');
      expect(storedInstant('2026-03-02')?.toISOString()).toBe('2026-03-02T00:00:00.000Z');
      expect(storedInstant('not a date')).toBeNull();
    } finally {
      if (hostZone === undefined) delete process.env.TZ; else process.env.TZ = hostZone;
    }
  });
});
