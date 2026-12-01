import { describe, expect, test } from 'bun:test';
import { mkdtempSync, openSync, writeSync, ftruncateSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { scanReader } from '../src/core/transcripts/archive.ts';

describe('archive hermes reader', () => {
  test('an oversized store reports why it is unreadable instead of looking empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-oversize-'));
    try {
      const fd = openSync(join(dir, 'state.db'), 'w');
      writeSync(fd, Buffer.from('SQLite format 3\u0000', 'latin1'));
      ftruncateSync(fd, 513 * 1024 * 1024);
      closeSync(fd);
      const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });
      let found = 0;
      let message = '';
      try {
        for await (const _ of scanReader(reader, { dayOf: (ts: string) => ts.slice(0, 10) })) found++;
      } catch (err) {
        message = (err as Error).message;
      }
      expect(found).toBe(0);
      expect(message).toContain('too large');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
