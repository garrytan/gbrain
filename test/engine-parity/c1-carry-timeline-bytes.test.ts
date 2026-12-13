/**
 * C1 carry parity: a timeline read on a Rust brain prints the same JSON bytes as PGLite (`gbrain timeline <slug> --json`
 * stringifies the rows getTimeline returns).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after an import writes a page's dated bullets (with the write's attribution) and a direct timeline write
 *    adds a row with none, `JSON.stringify` of getTimeline's rows is byte-identical on every arm once only what two runs
 *    cannot share is replaced: serial row ids and the digits of a wall-clock instant (its spelling stays). So the key
 *    order and the spelling of every stamp (milliseconds, as PGLite's timestamptz reads back) must match.
 *  - Regression: the Rust timeline rows put the nine provenance keys first (the codec spread its defaults ahead of the
 *    row), and `last_written_at` came back as the store's microsecond text, so `timeline --json` on a Rust brain
 *    printed other bytes than PGLite (test/rust-cli-parity.serial.test.ts, timeline).
 *  - Upgraded layout: a brain created before v121 got `event_page_id` by ALTER TABLE, so the table lists it after
 *    `created_at`, and `SELECT te.*` lists it there. The SQL engines print master's bytes: the keys follow the table.
 *    The second case rebuilds that column (v121's statements, one at a time) on the SQL arms, so the table lists it
 *    last, and pins that exact key list. The Rust arm keeps a fresh brain's order there (a named limit: after a swap
 *    from an upgraded brain, `timeline --json` can differ in key order). The arms then compare the rows in one key
 *    order, so values and stamp spelling are still compared.
 *  - Why existing coverage misses it: the parity harness compares values (key order is not a value, and a revived
 *    Date equals any spelling of its instant), and the other timeline parity files compare selected fields.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { runImport } from '../../src/commands/import.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { TIMELINE_COLUMN_ORDER, inTimelineColumnOrder } from '../../src/core/timeline-columns.ts';

const { parityTest } = parityArms(testBackends());
const SLUG = 'companies/acme-example';
const roots: string[] = [];
const COLUMNS_SQL = `SELECT column_name FROM information_schema.columns WHERE table_name = 'timeline_entries' ORDER BY ordinal_position`;
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const PAGE = '---\ntype: company\ntitle: Acme Example\n---\n\nAcme makes widgets.\n\n<!-- timeline -->\n\n## Timeline\n\n'
  + '- **2024-01-05** | Founded\n- **2024-03-01** | Raised a seed round\n';

/** The table order after the second case rebuilds event_page_id: the column comes last. */
const UPGRADED_KEYS: readonly string[] = [
  'id', 'page_id', 'date', 'source', 'summary', 'detail', 'created_at',
  'write_request_id', 'write_principal_kind', 'write_principal_id', 'last_write_request_id',
  'last_write_principal_kind', 'last_write_principal_id', 'last_written_at', 'trust_tier', 'write_origin', 'event_page_id',
];

/** The rows' JSON with serial ids and instant digits replaced; every other byte is kept. */
const bytes = (rows: unknown) => JSON.stringify(rows, null, 2)
  .replace(/("(?:id|page_id|event_page_id)"\s*:\s*)\d+/g, '$1<id>')
  .replace(/"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z"/g, m => m.replace(/\d/g, 'd'));

/** Imports the page, adds a row with no attribution, and returns the page's timeline rows as getTimeline returns them. */
async function timelineRows(engine: BrainEngine) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-timeline-bytes-'));
  roots.push(root);
  mkdirSync(join(root, 'companies'), { recursive: true });
  writeFileSync(join(root, SLUG + '.md'), PAGE);
  const imported = await runImport(engine, [root, '--no-embed', '--json']);
  expect({ imported: imported.imported, errors: imported.errors }).toEqual({ imported: 1, errors: 0 });
  await engine.addTimelineEntry(SLUG, { date: '2023-06-01', source: 'enrichment', summary: 'Mentioned in a memo' }, { sourceId: 'default' });
  const rows = await engine.getTimeline(SLUG, { sourceId: 'default' });
  expect(rows.length).toBe(3);
  return rows;
}

/** Imports the page, adds a row with no attribution, and returns the page's timeline as bytes. */
const timelineBytes = async (engine: BrainEngine) => bytes(await timelineRows(engine));

parityTest('timeline rows stringify to the same bytes: key order and stamp spelling', {
  methods: ['getTimeline'],
}, async (engine) => {
  // The shared key order is a fresh brain's table layout, column for column (a new column must be placed in it).
  if (engine.kind !== 'rust') expect((await engine.executeRaw<{ column_name: string }>(COLUMNS_SQL)).map(c => c.column_name)).toEqual([...TIMELINE_COLUMN_ORDER]);
  return timelineBytes(engine);
});

parityTest('timeline rows stringify to the same bytes on a brain whose table got event_page_id by an upgrade', {
  methods: ['getTimeline'],
}, async (engine) => {
  if (engine.kind !== 'rust') {
    // The table layout of a brain created before v121: event_page_id added last, after created_at.
    await engine.executeRaw('ALTER TABLE timeline_entries DROP COLUMN event_page_id');
    for (const sql of [
      'ALTER TABLE timeline_entries ADD COLUMN event_page_id INTEGER',
      `ALTER TABLE timeline_entries ADD CONSTRAINT timeline_entries_event_page_id_fkey
         FOREIGN KEY (event_page_id) REFERENCES pages(id) ON DELETE CASCADE`,
      'CREATE INDEX idx_timeline_event_page ON timeline_entries(event_page_id) WHERE event_page_id IS NOT NULL',
      'CREATE UNIQUE INDEX idx_timeline_event_dedup ON timeline_entries(event_page_id, date) WHERE event_page_id IS NOT NULL',
    ]) await engine.executeRaw(sql);
    const cols = await engine.executeRaw<{ column_name: string }>(COLUMNS_SQL);
    expect(cols.map(c => c.column_name)).toEqual([...UPGRADED_KEYS]);
  }
  const rows = await timelineRows(engine);
  // SQL: master's bytes, the keys in the table's order (event_page_id where the table puts it). Rust: a fresh brain's order.
  const keys = engine.kind === 'rust' ? TIMELINE_COLUMN_ORDER : UPGRADED_KEYS;
  for (const row of rows) expect(Object.keys(row)).toEqual([...keys]);
  return bytes(rows.map(inTimelineColumnOrder));
});

test('the Rust arm compares the case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-timeline-bytes.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
