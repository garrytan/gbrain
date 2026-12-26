/**
 * #11055: `purge_mirror` doctor check must warn when recent purge tombstones
 * exceed its 10,000-request cap (and stay ok at exactly 10,000 rows without
 * an off-by-one false warning).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { markExistingRecord, PURGE_MIRROR_FILE } from '../src/core/belief/purge-mirror.ts';
import { checkPurgeMirror } from '../src/commands/doctor/checks/purge-mirror.ts';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-purge-cap-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

async function runWithCount(dbRequests: string[], mirroredRequests: string[]) {
  const engine = {
    executeRaw: async (_sql: string, params?: unknown[]) => {
      const limit = Number(params?.[1] ?? dbRequests.length);
      return dbRequests.slice(0, limit).map(request => ({ request }));
    },
  } as unknown as BrainEngine;
  const home = join(root, randomUUID());
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, PURGE_MIRROR_FILE),
    mirroredRequests.map(request => JSON.stringify({ kind: 'intent', request })).join('\n') + '\n',
  );
  await markExistingRecord({ executeRaw: async () => mirroredRequests.map(request => ({ request })) } as never, home);
  return checkPurgeMirror(engine, home);
}

describe('doctor purge_mirror cap handling (#11055)', () => {
  test('warns as bounded-unknown when more than 10,000 purge requests exist', async () => {
    const ids = Array.from({ length: 10_001 }, () => randomUUID());
    const capped = await runWithCount(ids, ids.slice(0, 10_000));
    expect(capped.status).toBe('warn');
    expect(capped.details).toMatchObject({
      recent: 10_000,
      missing: 0,
      capped: true,
      health: 'unknown',
      reason: 'bound',
      bound: 'rows',
      exact: false,
      limit: 10_000,
    });
    expect(capped.message).toContain('10000');
  });

  test('stays ok when exactly 10,000 purge requests exist and all are mirrored', async () => {
    const ids = Array.from({ length: 10_000 }, () => randomUUID());
    const exact = await runWithCount(ids, ids);
    expect(exact.status).toBe('ok');
    expect(exact.details?.capped).toBeUndefined();
  });
});
