/**
 * Frontmatter YAML reads `due: 2026-11-02` as a timestamp, and the page stores `2026-11-02T00:00:00.000Z` (#11600).
 * A `where` filter compared the text the caller wrote, so `list_pages`/`search` with `where: {due: "2026-11-02"}`
 * (CLI `--where due=2026-11-02`) found nothing, and an offset date-time matched only its UTC rewrite.
 *
 * Protects: a date or date-time the frontmatter schema reads as a timestamp also matches its stored form; a quoted
 * date still matches as text; another day does not match; a calendar-invalid date (`2024-02-30`, kept as text by the
 * schema) does not turn into March 1; number and boolean readings still match. Fails when `where` compares only the written text.
 * PGLite; the SQL is the same containment on Postgres, and the Rust store reads the same `stringReadings`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
const L = { remote: false, transport: 'stdio', sourceId: 'default' } as never;
const call = async (name: string, params: Record<string, unknown>) =>
  JSON.stringify(JSON.parse(((await dispatchToolCall(engine, name, params, L)).content[0] as { text: string }).text));

const PAGES: [string, string][] = [
  ['projects/due-unquoted', 'due: 2026-11-02'],
  ['projects/due-quoted', 'due: "2026-11-02"'],
  ['projects/due-next-day', 'due: 2026-11-03'],
  ['people/met-offset', 'met_at: 2024-03-15T00:30:00+05:00'],
  ['projects/due-invalid', 'due: 2024-02-30'],
  ['projects/due-march-first', 'due: 2024-03-01'],
];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const [slug, line] of PAGES) {
    await dispatchToolCall(engine, 'put_page', { slug, content: `---\ntitle: ${slug}\ntype: note\n${line}\n---\nShip the widget.` }, L);
  }
});
afterAll(async () => { await engine.disconnect(); });

describe('frontmatter where matches dates as written', () => {
  test('stored forms are what #11600 describes', async () => {
    const rows = await engine.executeRaw<{ slug: string; fm: Record<string, unknown> }>(`SELECT slug, frontmatter AS fm FROM pages WHERE slug = ANY($1::text[])`,
      [['projects/due-unquoted', 'people/met-offset', 'projects/due-invalid']]);
    const by = Object.fromEntries(rows.map(r => [r.slug, r.fm]));
    expect(by['projects/due-unquoted']!.due).toBe('2026-11-02T00:00:00.000Z');
    expect(by['people/met-offset']!.met_at).toBe('2024-03-14T19:30:00.000Z');
    expect(by['projects/due-invalid']!.due).toBe('2024-02-30');
  });

  test('list_pages: an unquoted date matches the date the caller writes, a quoted one still does, the next day does not', async () => {
    const out = await call('list_pages', { where: { due: '2026-11-02' } });
    expect(out).toContain('projects/due-unquoted');
    expect(out).toContain('projects/due-quoted');
    expect(out).not.toContain('projects/due-next-day');
  });

  test('list_pages: an offset date-time matches as written', async () => {
    expect(await call('list_pages', { where: { met_at: '2024-03-15T00:30:00+05:00' } })).toContain('people/met-offset');
  });

  test('search applies the same filter', async () => {
    const out = await call('search', { query: 'widget', where: { due: '2026-11-02' } });
    expect(out).toContain('projects/due-unquoted');
    expect(out).not.toContain('projects/due-next-day');
  });

  test('a calendar-invalid date stays text and never matches March 1', async () => {
    const out = await call('list_pages', { where: { due: '2024-02-30' } });
    expect(out).toContain('projects/due-invalid');
    expect(out).not.toContain('projects/due-march-first');
  });

  test('number and boolean readings of a string still match', async () => {
    await dispatchToolCall(engine, 'put_page', { slug: 'projects/cycle-number', content: '---\ntitle: cycle\ntype: note\ncycle: 2024\nactive: true\n---\nCycle page.' }, L);
    expect(await call('list_pages', { where: { cycle: '2024' } })).toContain('projects/cycle-number');
    expect(await call('list_pages', { where: { active: 'true' } })).toContain('projects/cycle-number');
  });
});
