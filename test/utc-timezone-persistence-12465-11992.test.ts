/**
 * #12465 & #11992: UTC/timezone persistence integrity across PGLite and PostgreSQL 16.
 *
 * - #12465: `gbrain backfill effective_date` (`backfill-registry.ts`) honors `brain.timezone`,
 *   persists the full UTC ISO instant (matching `importFromContent` / `backfillEffectiveDate`),
 *   prevents east-of-UTC day shifts & twin meeting timeline rows, and caches `loadBrainTimeZone`
 *   once per multi-batch `runBackfill` run (without leaking stale config across runs).
 * - #11992: `expireFactAtDate` stores midnight UTC regardless of session `TimeZone` or host `TZ`,
 *   preserving the first expiry on repeated calls across PGLite and PostgreSQL 16.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runBackfill } from '../src/core/backfill-base.ts';
import { getBackfill } from '../src/core/backfill-registry.ts';
import { extractTimelineFromMeetings } from '../src/core/extract-timeline-from-meetings.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

async function readEffectiveUtc(engine: BrainEngine, slug: string): Promise<string> {
  const rows = await engine.executeRaw<{ d: string }>(
    `SELECT to_char(effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS d FROM pages WHERE slug = $1`,
    [slug],
  );
  return rows[0]!.d;
}

for (const kind of testBackends()) describe(`UTC/timezone persistence (#12465, #11992, ${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 60_000);

  afterAll(async () => {
    if (close) await close();
    else if (engine) await engine.disconnect();
  }, 60_000);

  test('#12465: effective_date backfill honors brain.timezone, persists exact ISO instants matching importFromContent, and caches loadBrainTimeZone across batches', async () => {
    await engine.setConfig('brain.timezone', 'America/New_York');
    const prefix = `notes/tz-${randomUUID().slice(0, 8)}`;
    const cases = [
      { key: 'date-only', date: '2024-07-15', expected: '2024-07-15T00:00:00Z' },
      { key: 'naive-dt', date: '2024-07-15T10:00:00', expected: '2024-07-15T14:00:00Z' },
      { key: 'offset-dt', date: '2024-07-15T10:00:00+02:00', expected: '2024-07-15T08:00:00Z' },
      { key: 'winter-dt', date: '2024-01-15T10:00:00', expected: '2024-01-15T15:00:00Z' },
      { key: 'late-day', date: '2024-07-15T22:30:00', expected: '2024-07-16T02:30:00Z' },
    ];

    for (const c of cases) {
      const md = `---\ntype: note\ntitle: ${c.key}\ndate: ${c.date}\n---\nBody ${c.key}.\n`;
      await importFromContent(engine, `${prefix}-imp-${c.key}`, md, { noEmbed: true });
      await engine.putPage(`${prefix}-bf-${c.key}`, {
        type: 'note',
        title: c.key,
        frontmatter: { type: 'note', title: c.key, date: c.date },
        compiled_truth: `Body ${c.key}.`,
        timeline: '',
        content_hash: `hash-${prefix}-${c.key}`,
      });
    }

    const tzReadCalls: string[] = [];
    const origGetConfig = engine.getConfig.bind(engine);
    const configSpy = spyOn(engine, 'getConfig').mockImplementation(async (key: string) => {
      if (key === 'brain.timezone') tzReadCalls.push(key);
      return origGetConfig(key);
    });

    const spec = getBackfill('effective_date')!.spec;
    let batches = 0;
    try {
      const result = await runBackfill(engine, spec, {
        batchSize: 2,
        fresh: true,
        onBatch: () => { batches++; },
      });
      expect(result.errors).toBe(0);
      expect(batches).toBeGreaterThanOrEqual(3);
      // loadBrainTimeZone must be cached across all batches of one runBackfill call.
      expect(tzReadCalls.length).toBe(1);
    } finally {
      configSpy.mockRestore();
    }

    for (const c of cases) {
      const importedUtc = await readEffectiveUtc(engine, `${prefix}-imp-${c.key}`);
      const backfilledUtc = await readEffectiveUtc(engine, `${prefix}-bf-${c.key}`);
      expect(importedUtc).toBe(c.expected);
      expect(backfilledUtc).toBe(importedUtc);
    }

    // Changing brain.timezone before a subsequent runBackfill must not reuse a stale value.
    await engine.setConfig('brain.timezone', 'Europe/Berlin');
    const slug2 = `${prefix}-bf-berlin`;
    await engine.putPage(slug2, {
      type: 'note',
      title: 'Berlin',
      frontmatter: { type: 'note', title: 'Berlin', date: '2024-07-15T10:00:00' },
      compiled_truth: 'Body.',
      timeline: '',
      content_hash: `hash-${slug2}`,
    });
    await runBackfill(engine, spec, { batchSize: 2, fresh: true });
    expect(await readEffectiveUtc(engine, slug2)).toBe('2024-07-15T08:00:00Z');
  });

  test('#11992: expireFactAtDate stores midnight UTC across positive and negative session timezones and retains first expiry', async () => {
    const zones = ['+09:00', 'Asia/Tokyo', '-08:00', 'America/Los_Angeles', 'UTC'];
    for (const zone of zones) {
      const entity = `notes/expiry-${zone.replace(/[^a-z0-9]/gi, '')}-${randomUUID().slice(0, 6)}`;
      const { id } = await engine.insertFact(
        { fact: `Fact in ${zone}`, source: 'fixture', entity_slug: entity },
        { source_id: 'default' },
      );

      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SET LOCAL TIME ZONE '${zone}'`);
        await tx.expireFactAtDate(id, '2026-01-15');
        await tx.expireFactAtDate(id, '2026-01-16');
      });

      expect(await engine.listFactsByEntity('default', entity)).toEqual([]);
      const [row] = await engine.listFactsByEntity('default', entity, { activeOnly: false });
      expect(row.valid_until!.toISOString()).toBe('2026-01-15T00:00:00.000Z');
      expect(row.expired_at).toBeInstanceOf(Date);

      const [raw] = await engine.executeRaw<{ d: string }>(
        `SELECT to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS d FROM facts WHERE id = $1`,
        [id],
      );
      expect(raw!.d).toBe('2026-01-15T00:00:00Z');
    }
  });
});

describe('host TZ isolation in child processes (#12465, #11992, PGLite)', () => {
  test('east-of-UTC (Asia/Tokyo) and west-of-UTC (America/Los_Angeles) host TZ produce identical UTC instants for effective_date backfill, zero twin meeting timeline rows, and UTC midnight for expireFactAtDate', () => {
    const lines = [
      `import * as pgliteMod from ${JSON.stringify(process.cwd() + '/src/core/pglite-engine.ts')};`,
      `import { importFromContent } from ${JSON.stringify(process.cwd() + '/src/core/import-file.ts')};`,
      `import { runBackfill } from ${JSON.stringify(process.cwd() + '/src/core/backfill-base.ts')};`,
      `import { getBackfill } from ${JSON.stringify(process.cwd() + '/src/core/backfill-registry.ts')};`,
      `import { extractTimelineFromMeetings } from ${JSON.stringify(process.cwd() + '/src/core/extract-timeline-from-meetings.ts')};`,
      'const engine = new pgliteMod.PGLiteEngine();',
      'await engine.connect({});',
      'await engine.initSchema();',
      'try {',
      "  await engine.setConfig('brain.timezone', 'America/New_York');",
      "  const samples = [['notes/a', '2024-07-15'], ['notes/b', '2024-07-15T10:00:00'], ['notes/c', '2024-07-15T10:00:00+02:00']];",
      '  for (const [slug, date] of samples) {',
      "    await engine.putPage(slug, { type: 'note', title: 'T', frontmatter: { type: 'note', title: 'T', date }, compiled_truth: 'Body.', timeline: '', content_hash: 'h-' + slug });",
      '  }',
      "  await runBackfill(engine, getBackfill('effective_date').spec, { batchSize: 2, fresh: true });",
      '  const backfilled = {};',
      '  for (const [slug] of samples) {',
      "    const [r] = await engine.executeRaw('SELECT effective_date FROM pages WHERE slug = $1', [slug]);",
      '    backfilled[slug] = new Date(r.effective_date).toISOString();',
      '  }',
      "  await engine.unsetConfig('brain.timezone');",
      "  const nl = String.fromCharCode(10);",
      "  await importFromContent(engine, 'people/alice-example', ['---', 'type: person', 'title: Alice Example', '---', 'Profile.'].join(nl) + nl, { noEmbed: true });",
      "  await importFromContent(engine, 'meetings/m1', ['---', 'type: meeting', 'title: Sync One', 'date: 2026-06-18', '---', 'Notes.'].join(nl) + nl, { noEmbed: true });",
      "  await importFromContent(engine, 'meetings/m2', ['---', 'type: meeting', 'title: Sync Two', 'date: 2026-06-18T19:00:00-07:00', '---', 'Notes.'].join(nl) + nl, { noEmbed: true });",
      "  await engine.addLink('meetings/m1', 'people/alice-example', '', 'attended');",
      "  await engine.addLink('meetings/m2', 'people/alice-example', '', 'attended');",
      "  await engine.executeRaw(\"UPDATE pages SET effective_date = NULL, effective_date_source = NULL WHERE slug IN ('meetings/m1', 'meetings/m2')\");",
      '  await extractTimelineFromMeetings(engine);',
      "  await runBackfill(engine, getBackfill('effective_date').spec, { fresh: true });",
      '  await extractTimelineFromMeetings(engine);',
      "  const timeline = await engine.executeRaw(\"SELECT to_char(date, 'YYYY-MM-DD') AS day, summary FROM timeline_entries ORDER BY summary, date\");",
      "  const { id } = await engine.insertFact({ fact: 'Host TZ claim', source: 'fixture', entity_slug: 'notes/tz-fact' }, { source_id: 'default' });",
      "  await engine.expireFactAtDate(id, '2026-01-15');",
      "  await engine.expireFactAtDate(id, '2026-01-16');",
      "  const [factRow] = await engine.executeRaw('SELECT valid_until FROM facts WHERE id = $1', [id]);",
      '  console.log(JSON.stringify({ backfilled, timeline, factValidUntil: new Date(factRow.valid_until).toISOString() }));',
      '} finally {',
      '  await engine.disconnect();',
      '}',
    ];
    const script = lines.join('\n');

    const runInTz = (TZ: string) => {
      const res = spawnSync(process.execPath, ['-e', script], {
        env: { ...process.env, TZ },
        encoding: 'utf8',
        timeout: 60_000,
      });
      if (res.status !== 0) {
        throw new Error(`TZ=${TZ} child failed (code=${res.status}): ${res.stderr}`);
      }
      const lastLine = res.stdout.trim().split('\n').pop()!;
      return JSON.parse(lastLine);
    };

    const expected = {
      backfilled: {
        'notes/a': '2024-07-15T00:00:00.000Z',
        'notes/b': '2024-07-15T14:00:00.000Z',
        'notes/c': '2024-07-15T08:00:00.000Z',
      },
      timeline: [
        { day: '2026-06-18', summary: 'Discussed in Sync One' },
        { day: '2026-06-19', summary: 'Discussed in Sync Two' },
      ],
      factValidUntil: '2026-01-15T00:00:00.000Z',
    };

    expect(runInTz('Asia/Tokyo')).toEqual(expected);
    expect(runInTz('America/Los_Angeles')).toEqual(expected);
    expect(runInTz('UTC')).toEqual(expected);
  }, 120_000);
});
