import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtractExplain } from '../src/commands/extract-explain.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { _resetPackLocatorForTests } from '../src/core/schema-pack/load-active.ts';
import { withEnv } from './helpers/with-env.ts';

let home: string;
beforeEach(() => {
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  home = mkdtempSync(join(tmpdir(), 'gbrain-explain-pack-'));
});
afterEach(() => {
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  rmSync(home, { recursive: true, force: true });
});

it('explain names the unavailable db-config pack in json and text', async () => {
  const missing = 'orchard-absent';
  const engine = { getConfig: async (k: string) => (k === 'schema_pack' ? missing : null) } as unknown as BrainEngine;
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((v: unknown) => { lines.push(String(v)); });
  const texts: string[] = [];
  try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: undefined }, async () => {
      await runExtractExplain(engine, ['--explain', 'atoms', '--json']);
      texts.push(JSON.parse(lines.join('\n')).message ?? '');
      lines.length = 0;
      await runExtractExplain(engine, ['--explain', 'atoms']);
      texts.push(lines.join('\n'));
    });
  } finally {
    spy.mockRestore();
  }
  for (const t of texts) {
    expect(t).toContain(missing);
    expect(t).toContain('db-config');
    expect(t).toContain('schema list');
  }
});
