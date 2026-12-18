/**
 * `gbrain files list` prints at most 100 rows; files that share a page and a filename are taken
 * in id order, like the engine's file listing.
 * Fails when: the listing orders by filename (or page and filename) alone and LIMIT 100 keeps
 * whichever tied rows the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { runFiles } from '../src/commands/files.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const FIRST_HUNDRED = Array.from({ length: 100 }, (_, i) => i + 1);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: files list over tied filenames`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    // Each row's size is its insertion number in KB, so the printed sizes say which rows were listed.
    const listed = async (...args: string[]) => {
      const lines: string[] = [];
      const log = console.log;
      console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
      try { await runFiles(engine, ['list', ...args]); } finally { console.log = log; }
      return [...lines.join('\n').matchAll(/\[(\d+)(?:\.\d+)? ?KB/g)].map(match => Number(match[1]));
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.executeRaw(`INSERT INTO files (page_slug, filename, storage_path, content_hash, size_bytes)
        SELECT 'notes/scans', 'scan.pdf', 'synthetic/' || n, 'hash-' || n, n * 1024 FROM generate_series(1, 260) AS n`);
      await engine.executeRaw(`UPDATE files SET mime_type = mime_type WHERE id <= 60`);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('files list <slug> prints the 100 oldest tied rows', async () => {
      expect(await listed('notes/scans')).toEqual(FIRST_HUNDRED);
    });

    test('files list prints the 100 oldest tied rows', async () => {
      expect(await listed()).toEqual(FIRST_HUNDRED);
    });
  });
}
