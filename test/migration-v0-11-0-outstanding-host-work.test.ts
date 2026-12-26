import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testing as migration } from '../src/commands/migrations/v0_11_0.ts';
import { withEnv } from './helpers/with-env.ts';

test('an unchanged scheduled skill remains outstanding on a second pass', async () => {
  const root = mkdtempSync(join(tmpdir(), 'v0110-pending-'));
  try {
    await withEnv({ HOME: root, GBRAIN_HOME: root }, async () => {
      const opts = { hostDir: root, yes: true, dryRun: false, noAutopilotInstall: true } as any;
      writeFileSync(join(root, 'cron.json'), JSON.stringify([{ kind: 'skill', handler: 'orchard-summary', schedule: '5 9 * * *' }]));
      const first = await migration.phaseEHost(opts);
      const second = await migration.phaseEHost(opts);
      const todos = migration.loadPendingHostWork();
      expect(first.pending_host_work).toBe(1);
      expect(todos).toHaveLength(1);
      expect(second.pending_host_work).toBe(1);
      writeFileSync(migration.pendingHostWorkPath(), JSON.stringify({ ...todos[0], status: 'complete' }) + '\n');
      expect((await migration.phaseEHost(opts)).pending_host_work).toBe(0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
