/**
 * `gbrain extract takes` is the takes reconciler docs/architecture/system-of-record.md names. A brain without managed
 * persistence needs it after `gbrain import` or `gbrain sync`, which store a page and leave its fenced takes to it.
 *
 * 1. Protects: the extract command routes `takes` to the reconciler (src/core/cycle/extract-takes.ts): `--source db`
 *    (the default) and `--source fs` with `--dir` index an imported page's fenced takes, `--dry-run` writes nothing,
 *    `--json` reports the counts, and the passes' row filters are refused.
 * 2. Fails when: `extract` accepts only links, timeline and all, so `gbrain extract takes` prints the usage and exits 1,
 *    and an imported page's takes never reach the takes table (`takes list`, scorecard and calibration miss them).
 * 3. PGLite, in process, without managed persistence; synthetic page. `process.exit` throws here so a refusal (or
 *    master's usage exit) fails the test instead of ending the run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtract } from '../src/commands/extract.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const SLUG = 'people/alice-example';
const PAGE = `---
type: person
title: Alice Example
---

Alice Example is an engineer.

## Takes

<!--- gbrain:takes:begin -->

| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
| 1 | Alice will lead the launch | bet | self | 0.6 | 2026-01-10 |  |
| 2 | Alice prefers hybrid work | take | world | 0.5 | 2026-01-10 |  |
<!--- gbrain:takes:end -->
`;

let dir: string;
let engine: PGLiteEngine;
let out: string[];
let err: string[];
let spies: Array<{ mockRestore(): void }> = [];

async function claims(): Promise<string[]> {
  return (await engine.executeRaw<{ claim: string }>(
    'SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.row_num', [SLUG])).map(r => r.claim);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gbrain-extract-takes-cli-'));
  mkdirSync(join(dir, 'people'));
  writeFileSync(join(dir, 'people', 'alice-example.md'), PAGE);
});

beforeEach(async () => {
  await resetPgliteState(engine);
  // An unmanaged import stores the page and leaves its fenced takes to the reconciler.
  expect((await importFromContent(engine, SLUG, PAGE, { sourceId: 'default', noEmbed: true })).status).toBe('imported');
  expect(await claims()).toEqual([]);
  out = []; err = [];
  spies = [
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); }),
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); }),
    spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`process.exit(${code}): ${err.join(' ').slice(0, 200)}`); }) as never),
  ];
});

afterEach(() => { for (const spy of spies) spy.mockRestore(); });

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

test('extract takes indexes the fenced takes an import left out, from the stored pages by default', async () => {
  await runExtract(engine, ['takes']);
  expect(await claims()).toEqual(['Alice will lead the launch', 'Alice prefers hybrid work']);
  expect(out.join('\n')).toContain('Takes: 2 row(s) written from 1 page(s) with a takes fence');
}, 60_000);

test('extract takes --source fs --dir reads the fences from a checkout', async () => {
  await runExtract(engine, ['takes', '--source', 'fs', '--dir', dir]);
  expect(await claims()).toEqual(['Alice will lead the launch', 'Alice prefers hybrid work']);
}, 60_000);

test('extract takes --dry-run --json reports the rows and writes none', async () => {
  await runExtract(engine, ['takes', '--dry-run', '--json']);
  expect(JSON.parse(out.join('\n'))).toMatchObject({ source: 'db', dry_run: true, pages_with_takes: 1, takes_upserted: 2, failed_files: [] });
  expect(await claims()).toEqual([]);
}, 60_000);

test('extract takes refuses the row filters of the links and timeline passes', async () => {
  await expect(runExtract(engine, ['takes', '--since', '2026-01-01'])).rejects.toThrow('process.exit(2)');
  expect(err.join('\n')).toContain('gbrain extract takes does not take --since');
  expect(await claims()).toEqual([]);
}, 60_000);
