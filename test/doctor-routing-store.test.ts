import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { pgliteDataDirEntry } from '../src/commands/doctor/checks/db-connection.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

test('a mount selection error says nothing about the configured data directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'route-'));
  try {
    mkdirSync(join(root, '.gbrain'));
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'pglite', database_path: join(root, 'absent'),
    }));
    await withEnv({ GBRAIN_HOME: root }, async () => {
      const diagnose = async (reason: string) => (await pgliteDataDirEntry.run({
        args: [], engine: null, fastMode: false, connectError: { reason },
        progress: { start() {}, heartbeat() {}, tick() {}, finish() {} },
      } as unknown as DoctorContext)) as unknown[];
      expect((await diagnose('unknown_brain')).length).toBe(0);
      expect(await diagnose('open_failed')).toMatchObject([{ name: 'pglite_data_dir', status: 'warn' }]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
