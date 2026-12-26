import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitWriterEntry } from '../src/commands/doctor/checks/git-writer.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

test('the root limit stays visible even when the scanned roots have no upstream', async () => {
  const base = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    const roots = Array.from({ length: 51 }, (_, i) => ({
      id: 'oak' + i, config: {}, local_path: join(base, 'tree' + i),
    }));
    const ctx = {
      engine: { executeRaw: async () => roots, getConfig: async () => null },
      progress: { heartbeat() {} },
    } as unknown as DoctorContext;
    const rows = await gitWriterEntry.run(ctx);
    expect(rows).toHaveLength(4);
    for (const row of rows as Array<{ status: string; details: unknown }>) {
      expect(row.status).toBe('warn');
      expect(row.details).toMatchObject({ exact: false, not_probed: 1 });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
