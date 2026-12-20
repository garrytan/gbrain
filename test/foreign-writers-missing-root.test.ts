import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { foreignWritersEntry } from '../src/commands/doctor/checks/foreign-writers.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'writer-scan-')); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a missing configured root leaves attribution partial instead of not applicable', async () => {
  const check = (path: string | null) => foreignWritersEntry.run({
    engine: {
      executeRaw: async () => [],
      getConfig: async (key: string) => key === 'sync.repo_path' ? path : null,
    },
    progress: { heartbeat() {} },
  } as unknown as DoctorContext);
  expect(await check(null)).toMatchObject([{ status: 'ok' }]);
  expect(await check(join(root, 'unavailable'))).toMatchObject([
    { name: 'foreign_writers', status: 'warn', details: { partial: true } },
  ]);
});
