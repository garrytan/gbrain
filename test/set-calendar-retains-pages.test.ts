import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSources } from '../src/commands/sources.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { CONNECTOR_STATE_OP, connectorStateKey } from '../src/core/persistence/connector-state.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'calendar-switch-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

for (const managed of [false, true]) {
  for (const change of ['set-calendar', 'manual-edit', ...(managed ? ['manual-edit-after-upgrade', 'set-calendar-after-tokenless-list'] : [])]) {
    const mode = managed ? 'managed' : 'unmanaged';
    test(`${mode} ${change}: full sync keeps the previous calendar and removes missing events from the current calendar`, async () => {
      const sourceId = `calendar-${mode}-${change}`;
      const dir = join(root, sourceId);
      mkdirSync(dir);
      const raw = { ...googleConfig, g_services: 'calendar', g_dir: dir };
      const start = Date.now();
      const calendars: Record<string, string[]> = { primary: ['old', 'removed'], secondary: ['new', 'kept'] };
      let nextSyncToken = change === 'set-calendar-after-tokenless-list' ? undefined : 'cursor';
      const fetch = withGoogleAccount(async url => {
        const list = new URL(url).pathname.match(/\/calendars\/([^/]+)\/events$/);
        if (!list) return json({}, 404);
        return json({ nextSyncToken, items: calendars[list[1]!]!.map(id => ({
          id, summary: id, status: 'confirmed',
          start: { dateTime: new Date(start).toISOString() },
          end: { dateTime: new Date(start + 3_600_000).toISOString() },
        })) });
      });
      await withEnv({ GBRAIN_HOME: dir, [googleConfig.g_token_env]: 'fixture-token' }, async () => {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          [sourceId, dir, JSON.stringify(raw)]);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

        const sync = async (full = false) => {
          const [source] = await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id = $1', [sourceId]);
          await runGoogleSync(engine, sourceId, parseGoogleSourceConfig(source!.config, dir), { ...options, sourceId, full }, fetch);
          if (managed) await settleConnectorWrites(engine, sourceId);
          return (await engine.listPages({ sourceId, slugPrefix: 'calendar/' })).map(p => p.title).sort();
        };
        expect(await sync()).toEqual(['old', 'removed']);
        const simulateUpgrade = async () => {
          // Keep the real pre-upgrade checkpoint and pages. Only the new source-level scope was absent.
          const source = await engine.readSourceIncarnation(sourceId);
          await engine.executeRaw("UPDATE op_checkpoints SET completed_keys = completed_keys #- '{0,calendar_scope}' WHERE op=$1 AND fingerprint=$2",
            [CONNECTOR_STATE_OP, connectorStateKey(sourceId, source!.incarnation)]);
        };
        const useCommand = change.startsWith('set-calendar');
        if (managed && useCommand) await simulateUpgrade();
        nextSyncToken = 'cursor';
        calendars.primary = ['old'];
        expect(await sync(true)).toEqual(['old']);
        if (change === 'manual-edit-after-upgrade') await simulateUpgrade();
        if (useCommand) await runSources(engine, ['set-calendar', sourceId, 'secondary']);
        else await engine.updateSourceConfig(sourceId, { g_calendar_id: 'secondary' });
        expect(await sync()).toEqual(['kept', 'new', 'old']);
        calendars.secondary = ['kept'];
        expect(await sync(true)).toEqual(['kept', 'old']);
      });
    }, 120_000);
  }
}
