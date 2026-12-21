/**
 * #12854: foreign_writers must record missing/inaccessible configured writer roots in skipped[]
 * so the check warns with partial=true instead of reporting ok / not_applicable.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { foreignWritersEntry } from '../src/commands/doctor/checks/foreign-writers.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-fw-12854-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

test('missing configured writer root marks foreign_writers warn with partial=true while no-root stays ok', async () => {
  const runFor = (repoPath: string | null) =>
    foreignWritersEntry.run({
      engine: {
        executeRaw: async () => [],
        getConfig: async (key: string) => (key === 'sync.repo_path' ? repoPath : null),
      },
      progress: { heartbeat() {} },
    } as unknown as DoctorContext);

  const noRootRes = await runFor(null);
  expect(Array.isArray(noRootRes)).toBe(true);
  const [noRoot] = Array.isArray(noRootRes) ? noRootRes : [];
  expect(noRoot).toMatchObject({ name: 'foreign_writers', status: 'ok' });

  const missingPath = join(dir, 'does-not-exist');
  const missingRes = await runFor(missingPath);
  expect(Array.isArray(missingRes)).toBe(true);
  const [missing] = Array.isArray(missingRes) ? missingRes : [];
  expect(missing).toMatchObject({
    name: 'foreign_writers',
    status: 'warn',
    details: { partial: true },
  });
  const reasons = (missing?.details as { partial_reasons?: string[] })?.partial_reasons ?? [];
  expect(reasons.some((r) => r.includes(missingPath) && r.includes('missing or inaccessible'))).toBe(true);
});
