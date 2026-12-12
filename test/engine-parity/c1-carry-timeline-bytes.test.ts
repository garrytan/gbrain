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

const { parityTest } = parityArms(testBackends());
const SLUG = 'companies/acme-example';
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const PAGE = '---\ntype: company\ntitle: Acme Example\n---\n\nAcme makes widgets.\n\n<!-- timeline -->\n\n## Timeline\n\n'
  + '- **2024-01-05** | Founded\n- **2024-03-01** | Raised a seed round\n';

/** The rows' JSON with serial ids and instant digits replaced; every other byte is kept. */
const bytes = (rows: unknown) => JSON.stringify(rows, null, 2)
  .replace(/("(?:id|page_id|event_page_id)"\s*:\s*)\d+/g, '$1<id>')
  .replace(/"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z"/g, m => m.replace(/\d/g, 'd'));

parityTest('timeline rows stringify to the same bytes: key order and stamp spelling', {
  methods: ['getTimeline'],
}, async (engine) => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-timeline-bytes-'));
  roots.push(root);
  mkdirSync(join(root, 'companies'), { recursive: true });
  writeFileSync(join(root, SLUG + '.md'), PAGE);
  const imported = await runImport(engine, [root, '--no-embed', '--json']);
  expect({ imported: imported.imported, errors: imported.errors }).toEqual({ imported: 1, errors: 0 });
  await engine.addTimelineEntry(SLUG, { date: '2023-06-01', source: 'enrichment', summary: 'Mentioned in a memo' }, { sourceId: 'default' });
  const rows = await engine.getTimeline(SLUG, { sourceId: 'default' });
  expect(rows.length).toBe(3);
  return bytes(rows);
});

test('the Rust arm compares the case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-timeline-bytes.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
