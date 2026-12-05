/**
 * On a machine whose agent reaches the brain through a remote gbrain MCP server, the no_brain error
 * must not offer `gbrain init` (it would create an empty local brain beside the real one).
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noBrainError } from '../src/core/engine-connect.ts';
import { withEnv } from './helpers/with-env.ts';

describe('noBrainError on an MCP-only machine', () => {
  test('offers no init fix when an http gbrain MCP server is registered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-no-brain-mcp-'));
    try {
      writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://brain.example.test/mcp' } } }));
      await withEnv({ CLAUDE_CONFIG_DIR: dir }, async () => {
        const err = noBrainError() as { code?: string; fix?: unknown };
        expect(err.code).toBe('no_brain');
        expect(err.fix).toBeUndefined();
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('keeps the init fix when no MCP server is registered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-no-brain-nomcp-'));
    try {
      await withEnv({ CLAUDE_CONFIG_DIR: dir }, async () => {
        const err = noBrainError() as { fix?: { argv?: string[] } };
        expect(err.fix?.argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding']);
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
