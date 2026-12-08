/** #10947: get_health lists no pending upgrades when the host ledger does not apply. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const dirs: string[] = [];

function mkHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-health-10947-'));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('get_health migrations with host ledger applicability (#10947)', () => {
  test('current-schema brain with absent ledger reports empty pending and preserves all six keys', async () => {
    const home = mkHome();
    const out = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, 'get_health', {}, { remote: false }));
    const health = JSON.parse(out.content.map(c => c.text).join('\n'));
    expect(health.migrations.pending).toEqual([]);
    expect(Object.keys(health.migrations).sort()).toEqual(
      ['declined', 'partial', 'pending', 'pending_fresh_install', 'skipped_future', 'wedged'],
    );
  });

  test('non-empty host ledger still reports remaining pending upgrades', async () => {
    const home = mkHome();
    mkdirSync(join(home, '.gbrain', 'migrations'), { recursive: true });
    writeFileSync(
      join(home, '.gbrain', 'migrations', 'completed.jsonl'),
      JSON.stringify({ ts: '2026-08-16T00:00:00Z', version: '0.11.0', status: 'complete' }) + '\n',
    );
    const out = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, 'get_health', {}, { remote: false }));
    const health = JSON.parse(out.content.map(c => c.text).join('\n'));
    expect(health.migrations.pending.length).toBeGreaterThan(0);
    expect(health.migrations.pending).not.toContain('0.11.0');
  });

  test('older schema at connect with empty ledger still reports pending upgrades', async () => {
    const olderEngine = new PGLiteEngine();
    await olderEngine.connect({});
    // Record schema-at-connect as an older release before initSchema upgrades it.
    noteSchemaVersion(olderEngine, 100);
    await olderEngine.initSchema();
    const home = mkHome();
    try {
      const out = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(olderEngine, 'get_health', {}, { remote: false }));
      const health = JSON.parse(out.content.map(c => c.text).join('\n'));
      expect(health.migrations.pending.length).toBeGreaterThan(0);
    } finally {
      await olderEngine.disconnect();
    }
  });
});
