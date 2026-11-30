import { describe, test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const noEngine = null as unknown as BrainEngine;

describe('config set mcp.instructions cap note', () => {
  test('output says the text is appended last and may be cut by capped clients', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gb-mcp-cap-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
    let out = '';
    const orig = console.log;
    console.log = (...a: unknown[]) => { out += a.map(String).join(' ') + '\n'; };
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_MCP_INSTRUCTIONS: undefined }, async () => {
        await runConfig(noEngine, ['set', 'mcp.instructions', 'route notes here']);
      });
    } finally {
      console.log = orig;
      rmSync(home, { recursive: true, force: true });
    }
    expect(out).toContain('appended after the generated operating contract');
    expect(out).toContain('CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH');
  });
});
