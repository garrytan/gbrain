/**
 * `file_upload` writes the bytes to `<page>/<filename>` and then the files row; when the row write fails it deletes
 * the object ("Rollback: clean up storage"). Uploading a new version of an attachment the page already has overwrites
 * the stored object first, so the rollback deleted the only copy: the page kept a row describing the old bytes, the
 * backend held neither version, and file_url answered "no object ... re-upload it".
 *
 * Runs the op handler directly with a crafted ctx against a real `local` backend, as test/file-upload-fail-closed.test.ts.
 * The row write fails through a trigger on `files` (a lost connection or a lock timeout in real use).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';

let engine: PGLiteEngine;
let storageDir: string;
let fixtureDir: string;

function ctx() {
  return {
    engine,
    config: { engine: 'pglite', storage: { backend: 'local', bucket: 'b', localPath: storageDir } },
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
    remote: false,
    sourceId: 'default',
  } as never;
}

async function upload(name: string, bytes: string, page: string): Promise<unknown> {
  const path = join(fixtureDir, name);
  writeFileSync(path, bytes);
  return operationsByName.file_upload!.handler(ctx(), { path, page_slug: page });
}

/** Make every files row write fail until `afterEach` drops the trigger. */
async function failRowWrites(): Promise<void> {
  await engine.executeRaw(`CREATE OR REPLACE FUNCTION test_files_write_fails() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'simulated files write failure'; END $$`);
  await engine.executeRaw('CREATE TRIGGER test_files_write_fails BEFORE INSERT OR UPDATE ON files FOR EACH ROW EXECUTE FUNCTION test_files_write_fails()');
}

const stored = (path: string) => existsSync(join(storageDir, path)) ? readFileSync(join(storageDir, path), 'utf8') : null;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  storageDir = mkdtempSync(join(tmpdir(), 'gbrain-upload-rollback-store-'));
  fixtureDir = mkdtempSync(join(tmpdir(), 'gbrain-upload-rollback-in-'));
  await engine.putPage('notes/plan', { title: 'Plan', type: 'note', compiled_truth: 'body', timeline: '', frontmatter: {} });
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(storageDir, { recursive: true, force: true });
  rmSync(fixtureDir, { recursive: true, force: true });
});

afterEach(async () => {
  await engine.executeRaw('DROP TRIGGER IF EXISTS test_files_write_fails ON files');
});

describe('file_upload never deletes an attachment it was replacing when the row write fails', () => {
  test('a new version whose row write fails stays stored; the attachment is not lost', async () => {
    await upload('report.pdf', 'report v1', 'notes/plan');
    expect(stored('notes/plan/report.pdf')).toBe('report v1');

    await failRowWrites();
    await expect(upload('report.pdf', 'report v2', 'notes/plan')).rejects.toThrow('simulated files write failure');

    expect(stored('notes/plan/report.pdf')).toBe('report v2');
    const rows = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM files WHERE storage_path = 'notes/plan/report.pdf'`);
    expect(rows[0].n).toBe(1);
  });

  test('control: a first upload whose row write fails leaves no object and no row', async () => {
    await failRowWrites();
    await expect(upload('scan.pdf', 'scan v1', 'notes/plan')).rejects.toThrow('simulated files write failure');

    expect(stored('notes/plan/scan.pdf')).toBeNull();
    const rows = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM files WHERE storage_path = 'notes/plan/scan.pdf'`);
    expect(rows[0].n).toBe(0);
  });
});
