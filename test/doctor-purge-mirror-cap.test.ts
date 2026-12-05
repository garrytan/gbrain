import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PURGE_MIRROR_FILE } from '../src/core/belief/purge-mirror.ts';
import { checkPurgeMirror } from '../src/commands/doctor/checks/purge-mirror.ts';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-purge-cap-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

async function run(requests: string[]) {
  const engine = { executeRaw: async () => requests.map(request => ({ request })) } as unknown as BrainEngine;
  const home = join(root, randomUUID());
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, PURGE_MIRROR_FILE), requests.map(request => JSON.stringify({ kind: 'intent', request })).join('\n') + '\n');
  return checkPurgeMirror(engine, home);
}

test('a capped scan cannot certify mirror coverage beyond its result limit', async () => {
  const ids = Array.from({ length: 10_000 }, () => randomUUID());
  const capped = await run(ids);
  expect(capped.details).toMatchObject({ recent: 10_000, missing: 0, capped: true });
  expect(capped.status).toBe('warn');
  expect((await run(ids.slice(0, 9_999))).status).toBe('ok');
});
