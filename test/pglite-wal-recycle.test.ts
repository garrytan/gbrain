/**
 * A PGLite checkpoint recycles the WAL segments it no longer needs as future ones, sized from recent checkpoint
 * distances and capped only by max_wal_size (8 GB here), so pg_wal kept hundreds of MB that a single-backend brain
 * with no replica or archive never reads. With wal_recycle=off the checkpoint deletes them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const SEGMENT_NAME = /^[0-9A-F]{24}$/;

describe('a PGLite checkpoint leaves no recycled WAL behind', () => {
  let dir: string;
  let path: string;
  let engine: PGLiteEngine;
  let segmentsBefore = 0;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-wal-recycle-'));
    path = join(dir, 'brain.pglite');
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: path } as never);
    await engine.executeRaw('CREATE TABLE wal_fill (t text)');
    // About 25 MB of WAL per statement, well under the checkpoint guard's 256 MB, so only the CHECKPOINT below runs.
    for (let i = 0; i < 4; i++) await engine.executeRaw("INSERT INTO wal_fill SELECT md5(g::text || random()::text) FROM generate_series(1, 300000) g");
    segmentsBefore = readdirSync(join(path, 'pg_wal')).filter(f => SEGMENT_NAME.test(f)).length;
    await engine.executeRaw('CHECKPOINT');
  }, 120_000);
  afterAll(async () => {
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('wal_recycle is off', async () => {
    expect(await engine.executeRaw("SELECT current_setting('wal_recycle') AS v")).toEqual([{ v: 'off' }]);
  });

  test('the segments written before the checkpoint are deleted, not kept as future segments', () => {
    expect(segmentsBefore).toBeGreaterThanOrEqual(5);
    const after = readdirSync(join(path, 'pg_wal')).filter(f => SEGMENT_NAME.test(f)).length;
    expect(after).toBeLessThanOrEqual(2);
  });
});
