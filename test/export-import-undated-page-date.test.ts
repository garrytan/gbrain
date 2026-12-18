/**
 * A page with no date of its own (no frontmatter date, no dated file name) is dated by its file: the import takes the
 * earliest of the file's birth and modification times as its creation anchor (effective-date.ts fallbackCreatedAt),
 * and recency filters (`search --since`) and ranking read that date.
 *
 * 1. Protects: `gbrain export` gives each undated page's file its page's date as modification time, so an import of the
 *    export dates the page as before; a managed import dates a new undated page by its file too, as the unmanaged one
 *    does; a dated page's file keeps the export time.
 * 2. Fails when: the exported file carries the export time (and a managed import ignores file times), so every
 *    undated page of a re-imported brain is dated to the import and old notes read as new.
 * 3. PGLite, in process: unmanaged brains, then managed ones (managed-brain.ts); synthetic notes.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExport } from '../src/commands/export.ts';
import { runImport } from '../src/commands/import.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const OLD = new Date('2020-03-04T10:00:00.000Z');
const UNDATED = 'notes/undated-example';
const DATED = 'notes/dated-example';

let source: PGLiteEngine;
let target: PGLiteEngine;
let dir: string;

function corpus(): string {
  const root = join(dir, `corpus-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, `${UNDATED}.md`), '---\ntype: note\ntitle: Undated Example\n---\n\nAn undated note about the widget plan.\n');
  writeFileSync(join(root, `${DATED}.md`), '---\ntype: note\ntitle: Dated Example\ndate: 2021-05-06\n---\n\nA dated note about the widget plan.\n');
  for (const slug of [UNDATED, DATED]) utimesSync(join(root, `${slug}.md`), OLD, OLD);
  return root;
}

async function dates(engine: BrainEngine): Promise<Record<string, { at: string; source: string | null }>> {
  const rows = await engine.executeRaw<{ slug: string; at: Date | string; source: string | null }>(
    "SELECT slug, effective_date AS at, effective_date_source AS source FROM pages WHERE slug LIKE 'notes/%' ORDER BY slug");
  return Object.fromEntries(rows.map(r => [r.slug, { at: new Date(r.at).toISOString(), source: r.source }]));
}

const EXPECTED = { [DATED]: { at: '2021-05-06T00:00:00.000Z', source: 'date' }, [UNDATED]: { at: OLD.toISOString(), source: 'fallback' } };

beforeAll(async () => {
  source = new PGLiteEngine();
  await source.connect({});
  await source.initSchema();
  target = new PGLiteEngine();
  await target.connect({});
  await target.initSchema();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'export-undated-date-')));
});

beforeEach(async () => {
  await resetPgliteState(source);
  await resetPgliteState(target);
});

afterAll(async () => {
  await source.disconnect();
  await target.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

test('an undated page keeps its date through export and import', async () => {
  await runImport(source, [corpus(), '--no-embed']);
  expect(await dates(source)).toMatchObject(EXPECTED);
  const out = join(dir, 'out-unmanaged');
  await runExport(source, ['--dir', out]);
  expect(statSync(join(out, `${UNDATED}.md`)).mtime.toISOString()).toBe(OLD.toISOString());
  expect(statSync(join(out, `${DATED}.md`)).mtime.getTime()).toBeGreaterThan(OLD.getTime());
  await runImport(target, [out, '--no-embed']);
  expect(await dates(target)).toMatchObject(EXPECTED);
}, 60_000);

test('a managed brain dates an undated page by its file, and keeps that date through export and import', async () => {
  const out = join(dir, 'out-managed');
  await managedBrain(async ({ engine }) => {
    expect((await runImport(engine, [corpus(), '--no-embed', '--json'])).errors).toBe(0);
    expect(await dates(engine)).toMatchObject(EXPECTED);
    await runExport(engine, ['--dir', out]);
  });
  await managedBrain(async ({ engine }) => {
    expect((await runImport(engine, [out, '--no-embed', '--json'])).errors).toBe(0);
    expect(await dates(engine)).toMatchObject(EXPECTED);
  });
}, 120_000);
