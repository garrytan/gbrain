/** #10947: get_health lists no pending upgrades when the host ledger is empty and the brain schema is current. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-health-10947-'));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('get_health migrations with an absent ledger', () => {
  test('pending stays empty', async () => {
    const out = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, 'get_health', {}, { remote: false }));
    const health = JSON.parse(out.content.map(c => c.text).join('\n'));
    expect(health.migrations.pending).toEqual([]);
  }, 60_000);
});
