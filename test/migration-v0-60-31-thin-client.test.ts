import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { v0_60_31 } from '../src/commands/migrations/v0_60_31.ts';

test('v0.60.31 orchestrator on a thin client skips instead of failing for lack of a database', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-thin-60-31-'));
  try {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', remote_mcp: { mcp_url: 'http://localhost:3131/mcp' } }));
    await withEnv({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
      let result: any = null;
      let error: string | null = null;
      try {
        result = await v0_60_31.orchestrator({ yes: true, dryRun: false, noAutopilotInstall: true } as any);
      } catch (e) {
        error = String((e as Error).message);
      }
      expect(error).toBeNull();
      expect(result?.status).toBe('complete');
      expect(result?.phases?.[0]?.detail).toBe('thin_client');
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
