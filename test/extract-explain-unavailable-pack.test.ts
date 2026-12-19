import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtractExplain } from '../src/commands/extract-explain.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { _resetPackLocatorForTests } from '../src/core/schema-pack/load-active.ts';
import { withEnv } from './helpers/with-env.ts';

let tmpDir: string;
beforeEach(() => {
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-explain-missing-pack-'));
});
afterEach(() => {
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  rmSync(tmpDir, { recursive: true, force: true });
});

it('identifies an uninstalled selected pack instead of calling it unconfigured', async () => {
  const engine = {
    getConfig: async (k: string) => (k === 'schema_pack' ? 'missing-grove-pack' : null),
    executeRaw: async () => [],
  } as unknown as BrainEngine;
  await withEnv({ GBRAIN_HOME: tmpDir, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    const run = async (json: boolean) => {
      const lines: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((l: unknown) => { lines.push(String(l)); });
      try { await runExtractExplain(engine, ['--explain', 'atoms', ...(json ? ['--json'] : [])]); }
      finally { spy.mockRestore(); }
      return lines.join('\n');
    };
    const json = JSON.parse(await run(true));
    expect(json.message).toContain('missing-grove-pack');
    expect(json.suggestion).toContain('schema active');
    const text = await run(false);
    expect(text).toContain('missing-grove-pack');
    expect(text).not.toContain('schema use');
  });
});
