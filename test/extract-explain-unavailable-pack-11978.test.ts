/**
 * #11978: gbrain extract --explain must identify a configured-but-uninstalled schema pack
 * and its configuration source instead of claiming no active pack is configured.
 */
import { afterEach, beforeEach, expect, test, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtractExplain } from '../src/commands/extract-explain.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { _resetPackLocatorForTests } from '../src/core/schema-pack/load-active.ts';
import { withEnv } from './helpers/with-env.ts';

let tmpDir = '';

beforeEach(() => {
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-explain-11978-'));
});

afterEach(() => {
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  rmSync(tmpDir, { recursive: true, force: true });
});

test('extract --explain names configured-but-unloaded pack and source in both JSON and text output', async () => {
  const engine = {
    getConfig: async (k: string) => (k === 'schema_pack' ? 'missing-grove-pack' : null),
    executeRaw: async () => [],
  } as unknown as BrainEngine;

  await withEnv({ GBRAIN_HOME: tmpDir, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    const capture = async (json: boolean) => {
      const lines: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
      try {
        await runExtractExplain(engine, ['--explain', 'atoms', ...(json ? ['--json'] : [])]);
      } finally {
        spy.mockRestore();
      }
      return lines.join('\n');
    };

    const parsed = JSON.parse(await capture(true)) as { status: string; message: string; suggestion?: string };
    expect(parsed.status).toBe('no_active_pack');
    expect(parsed.message).toContain('missing-grove-pack');
    expect(parsed.message).toContain('db');
    expect(parsed.suggestion).toContain('gbrain schema active');

    const plain = await capture(false);
    expect(plain).toContain('missing-grove-pack');
    expect(plain).toContain('gbrain schema active');
    expect(plain).not.toContain('gbrain schema use');
  });
});
