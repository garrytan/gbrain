/**
 * `gbrain export` marks its destination with `.gbrain-export-status`: the file starts `GBRAIN EXPORT INCOMPLETE` and
 * gains a final `COMPLETE` line only after every file is published. An export that fails during publication keeps the
 * files it wrote (docs/storage-tiering.md#safe-export: "Do not import a partial export").
 *
 * 1. Protects: `gbrain import` refuses a directory whose status file has no final COMPLETE line, before it reads a
 *    page, and names the fix; a complete export, and a directory without the status file, import as before.
 * 2. Fails when: the import ignores the status file, so a partial export imports the pages it happens to hold and
 *    reports success while the others are missing.
 * 3. PGLite, in process; synthetic pages.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ImportAbortError, runImport } from '../src/commands/import.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const roots: string[] = [];
let engine: PGLiteEngine;
let err: string[];
let spies: Array<{ mockRestore(): void }> = [];

function exportDir(status: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-incomplete-export-'));
  roots.push(root);
  mkdirSync(join(root, 'companies'));
  writeFileSync(join(root, 'companies', 'acme-example.md'), '---\ntype: company\ntitle: Acme Example\n---\n\nAcme Example builds widgets.\n');
  if (status !== null) writeFileSync(join(root, '.gbrain-export-status'), status);
  return root;
}

async function slugs(): Promise<string[]> {
  return (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(r => r.slug);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  err = [];
  spies = [
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); }),
    spyOn(console, 'log').mockImplementation(() => {}),
  ];
});

afterEach(() => { for (const spy of spies) spy.mockRestore(); });

afterAll(async () => {
  await engine.disconnect();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('an export whose status file has no COMPLETE line is refused before any page is imported', async () => {
  const dir = exportDir('GBRAIN EXPORT INCOMPLETE\n');
  const outcome = await runImport(engine, [dir, '--no-embed']).then(() => null, (e: unknown) => e);
  expect(outcome).toBeInstanceOf(ImportAbortError);
  expect((outcome as ImportAbortError).exitCode).toBe(1);
  expect(err.join('\n')).toContain('is an incomplete gbrain export');
  expect(err.join('\n')).toContain('run gbrain export again into a fresh, empty directory');
  expect(await slugs()).toEqual([]);
}, 60_000);

test('an empty or malformed status file is refused too', async () => {
  for (const status of ['', 'COMPLETE?\n', 'COMPLETE\nGBRAIN EXPORT INCOMPLETE\n']) {
    const outcome = await runImport(engine, [exportDir(status), '--no-embed']).then(() => null, (e: unknown) => e);
    expect(outcome).toBeInstanceOf(ImportAbortError);
  }
  expect(await slugs()).toEqual([]);
}, 60_000);

test('a complete export imports', async () => {
  expect((await runImport(engine, [exportDir('GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n'), '--no-embed'])).imported).toBe(1);
  expect(await slugs()).toEqual(['companies/acme-example']);
}, 60_000);

test('a directory without a status file imports', async () => {
  expect((await runImport(engine, [exportDir(null), '--no-embed'])).imported).toBe(1);
  expect(await slugs()).toEqual(['companies/acme-example']);
}, 60_000);
