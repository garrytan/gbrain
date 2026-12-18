/**
 * `gbrain files list` reads at most 100 rows (a memory guard) and printed `${rows.length} file(s):`, so a brain or a
 * page with more files was listed as "100 file(s):", read as the number stored, with nothing saying the listing stopped.
 *
 * Runs `runFiles(['list'])` in process against PGLite rows (no storage backend involved).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFiles } from '../src/commands/files.ts';

let engine: PGLiteEngine;

/** `count` attachment rows of page `slug`, named a-000.pdf, a-001.pdf, ... */
async function rows(slug: string, count: number): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
     SELECT 'default', $1, 'a-' || lpad(i::text, 3, '0') || '.pdf', $1 || '/a-' || lpad(i::text, 3, '0') || '.pdf',
            'application/pdf', 10, md5(i::text), '{"storage":"local"}'::jsonb
       FROM generate_series(0, $2 - 1) AS i`,
    [slug, count]);
}

async function list(args: string[]): Promise<string[]> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  try {
    await runFiles(engine, ['list', ...args]);
  } finally {
    log.mockRestore();
  }
  return lines;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM files');
});

describe('files list says when the listing stops before the last stored file', () => {
  test('101 stored files: 100 listed, and the header says more are stored', async () => {
    await rows('notes/plan', 60);
    await rows('people/alice-example', 41);

    const out = await list([]);
    expect(out[0]).toBe('100 file(s) shown; more are stored:');
    expect(out.length).toBe(101);
  });

  test('a page with 101 files: 100 listed, and the header says more are stored', async () => {
    await rows('notes/plan', 101);

    const out = await list(['notes/plan']);
    expect(out[0]).toBe('100 file(s) shown; more are stored:');
    expect(out.slice(1).every(line => line.startsWith('  notes/plan / a-'))).toBe(true);
    expect(out.length).toBe(101);
  });

  test('control: exactly 100 stored files are a complete listing', async () => {
    await rows('notes/plan', 100);

    const out = await list([]);
    expect(out[0]).toBe('100 file(s):');
    expect(out.length).toBe(101);
  });

  test('control: a short listing is unchanged', async () => {
    await rows('notes/plan', 3);

    expect(await list(['notes/plan'])).toEqual([
      '3 file(s):',
      '  notes/plan / a-000.pdf  [0KB, application/pdf]',
      '  notes/plan / a-001.pdf  [0KB, application/pdf]',
      '  notes/plan / a-002.pdf  [0KB, application/pdf]',
    ]);
  });
});
