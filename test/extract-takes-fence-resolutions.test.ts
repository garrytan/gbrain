/**
 * A takes fence carries each resolved take's resolution (`resolved | quality | evidence | value | unit | by` columns),
 * and a managed brain's canonical projection stores them. On a brain without managed persistence the takes index is
 * rebuilt from the fences by the reconciler in src/core/cycle/extract-takes.ts (`gbrain takes rebuild <slug>` runs it),
 * which a fresh database needs after an import of exported pages.
 *
 * 1. Protects: the unmanaged reconciler, from the database (`extractTakesFromDb`) and from a checkout
 *    (`extractTakesFromFs`), stores a resolved fence row with its resolution, as the managed projection does, and never
 *    clears a resolution the fence does not carry.
 * 2. Fails when: the reconciler projects only the claim columns, so a take exported resolved comes back unresolved and
 *    drops out of the scorecard and calibration.
 * 3. PGLite, in process; synthetic page.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { extractTakesFromDb, extractTakesFromFs } from '../src/core/cycle/extract-takes.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const SLUG = 'people/alice-example';
const PAGE = `---
type: person
title: Alice Example
---

Alice Example is an engineer.

## Takes

<!--- gbrain:takes:begin -->

| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by |
|---|-------|------|-----|--------|-------|--------|----------|---------|----------|-------|------|----|
| 1 | ~~Alice prefers remote work~~ | take | world | 0.4 | 2026-01-10 | superseded by #3 |  |  |  |  |  |  |
| 2 | Revenue will reach 2M | bet | self | 0.55 | 2026-01-10 |  | 2026-11-30 | partial | reached 1.6M | 1.6 | musd | self |
| 3 | Alice prefers hybrid work | take | world | 0.6 | 2026-01-10 |  |  |  |  |  |  |  |
<!--- gbrain:takes:end -->
`;

const RESOLVED = { row_num: 2, quality: 'partial', outcome: null, evidence: 'reached 1.6M', value: 1.6, unit: 'musd', by: 'self', at: '2026-11-30' };
let dir: string;
let engine: PGLiteEngine;

async function takes() {
  return (await engine.executeRaw<{ row_num: number; resolved_quality: string | null; resolved_outcome: boolean | null; resolved_source: string | null;
    resolved_value: number | null; resolved_unit: string | null; resolved_by: string | null; resolved_at: string | null; active: boolean }>(
    `SELECT row_num, resolved_quality, resolved_outcome, resolved_source, resolved_value, resolved_unit, resolved_by,
       resolved_at::date::text AS resolved_at, active FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY row_num`, [SLUG]))
    .map(r => ({ row_num: Number(r.row_num), quality: r.resolved_quality, outcome: r.resolved_outcome, evidence: r.resolved_source,
      value: r.resolved_value === null ? null : Number(r.resolved_value), unit: r.resolved_unit, by: r.resolved_by, at: r.resolved_at, active: r.active }));
}

function expectProjected(rows: Awaited<ReturnType<typeof takes>>) {
  expect(rows.map(r => r.row_num)).toEqual([1, 2, 3]);
  const { active: _a, ...resolved } = rows.find(r => r.row_num === 2)!;
  expect(resolved).toEqual(RESOLVED);
  for (const r of rows.filter(r => r.row_num !== 2)) expect([r.quality, r.evidence, r.at]).toEqual([null, null, null]);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gbrain-takes-resolutions-'));
  mkdirSync(join(dir, 'people'));
  writeFileSync(join(dir, 'people', 'alice-example.md'), PAGE);
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetPgliteState(engine);
  // An unmanaged import stores the page and leaves its takes to the reconciler.
  expect((await importFromContent(engine, SLUG, PAGE, { sourceId: 'default', noEmbed: true })).status).toBe('imported');
});

test('extract takes from the database stores the resolution the fence carries', async () => {
  await extractTakesFromDb(engine, {});
  expectProjected(await takes());
}, 60_000);

test('takes rebuild stores it too', async () => {
  await extractTakesFromDb(engine, { slugs: [SLUG], rebuild: true });
  expectProjected(await takes());
}, 60_000);

test('extract takes from a checkout stores it too', async () => {
  await extractTakesFromFs(engine, { repoPath: dir });
  expectProjected(await takes());
}, 60_000);

test('a resolution stored only in the database stays when the fence carries none for that row', async () => {
  await extractTakesFromDb(engine, {});
  await engine.executeRaw(`UPDATE takes SET resolved_quality = 'correct', resolved_outcome = true, resolved_source = 'graded in the database',
    resolved_by = 'system', resolved_at = '2026-12-01' WHERE row_num = 3 AND page_id = (SELECT id FROM pages WHERE slug = $1)`, [SLUG]);
  await extractTakesFromDb(engine, {});
  const row3 = (await takes()).find(r => r.row_num === 3)!;
  expect([row3.quality, row3.evidence, row3.at]).toEqual(['correct', 'graded in the database', '2026-12-01']);
}, 60_000);
