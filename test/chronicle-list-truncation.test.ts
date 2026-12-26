import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import type { RenderedNotice } from '../src/core/agent-output.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

const day = '2025-03-14';
const slug = 'notes/activity';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  await engine.putPage(slug, { type: 'note', title: 'Activity', compiled_truth: '', timeline: '', frontmatter: {} });
  await engine.addTimelineEntriesBatch([
    ...Array.from({ length: 201 }, (_, i) => ({ slug, date: day, summary: `Entry ${i}` })),
    { slug, date: '2025-03-15', summary: 'Latest entry' },
    { slug, date: '2025-03-15', summary: 'Diary entry', source: 'life/diary/private' },
  ]);
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

async function read(tool: string, args: Record<string, unknown>) {
  const result = await dispatchToolCall(engine, tool, args, {
    remote: true, transport: 'http', sourceId: 'default', surface: 'full',
    auth: { token: 'fixture', clientId: 'reader', principal: { kind: 'oauth_client', id: 'reader' },
      scopes: ['read'], sourceId: 'default', allowedSources: ['default'] },
  });
  expect(result.isError, result.content[0]?.text).not.toBe(true);
  const body = JSON.parse(result.content[0]!.text);
  const notices = (result._meta?.gbrain_notices ?? []) as RenderedNotice[];
  return {
    rows: (Array.isArray(body) ? body : body.events) as Array<{ summary: string }>,
    pagination: result._meta?.pagination,
    cut: notices.find(n => n.code === 'listing_truncated'),
    text: result.content.slice(1).map(c => c.text).join('\n'),
  };
}

const cases: Array<[string, Record<string, unknown>, number, number]> = [
  ['chronicle_since', { date: day }, 200, 202],
  ['chronicle_day', { date: day, week: true, narrative: true }, 200, 202],
  ['chronicle_on_this_day', { date: '2026-03-14' }, 50, 201],
];

for (const [tool, args, limit, total] of cases) {
  test(`${tool} reports a cut and its continuation reaches the omitted entries`, async () => {
    let page = await read(tool, args);
    expect(page.rows).toHaveLength(limit);
    expect(page.text).toContain('listing_truncated');
    expect(page.pagination).toMatchObject({ truncated: true, limit });
    const summaries = new Set(page.rows.map(row => row.summary));
    for (let i = 0; page.cut && i < 8; i++) {
      const call = page.cut.fix?.mcp;
      expect(call?.tool).toBe(tool);
      page = await read(call!.tool, call!.arguments);
      for (const row of page.rows) summaries.add(row.summary);
    }
    expect(page.cut).toBeUndefined();
    expect(summaries.size).toBe(total);
  });
}

test('an exact fit stays quiet even when a diary row also matches the date', async () => {
  const page = await read('chronicle_since', { date: '2025-03-15', limit: 1 });
  expect(page.rows).toHaveLength(1);
  expect(page.rows[0]!.summary).toContain('Latest entry');
  expect(page.cut).toBeUndefined();
});

test('an anniversary continuation still reads the original day after midnight', async () => {
  await engine.executeRaw("SET TIME ZONE INTERVAL '+02:00' HOUR TO MINUTE");
  try {
    setSystemTime(new Date('2026-03-13T22:30:00Z'));
    const first = await read('chronicle_on_this_day', {});
    expect(first.rows).toHaveLength(50);
    const call = first.cut?.fix?.mcp;
    expect(call?.tool).toBe('chronicle_on_this_day');
    expect(call!.arguments.date).toBe('2026-03-14');
    expect(first.pagination).toMatchObject({ next: { date: '2026-03-14' } });

    setSystemTime(new Date('2026-03-14T22:30:00Z'));
    const later = await read(call!.tool, call!.arguments);
    expect(later.rows.length).toBeGreaterThan(first.rows.length);
    expect(later.rows.slice(0, first.rows.length)).toEqual(first.rows);
  } finally {
    setSystemTime();
    await engine.executeRaw('RESET TIME ZONE');
  }
});
