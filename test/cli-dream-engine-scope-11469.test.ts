import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runCliDream } from '../src/cli/commands/dream.ts';
import type { CliDispatchContext } from '../src/cli/command-table.ts';
import { engineKey } from '../src/core/engine-key.ts';
import { currentEngineScope, withLocalScope } from '../src/core/engine-scope.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

/**
 * #11469: the foreground `gbrain dream` runs its phases inside the brain's engine scope, so reads that check owner-only
 * sources see the brain's own schema version instead of failing closed.
 */
for (const backend of testBackends()) {
  describe(`foreground CLI dream engine scope (#11469) [${backend}]`, () => {
    test('every read of a phase runs inside the scope of the connected engine', async () => {
      const url = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      const home = mkdtempSync(join(tmpdir(), 'gbrain-dream-scope-'));
      try {
        await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const { engine, close } = await isolatedSharedSkillsEngine(url);
          const scopes: unknown[] = [];
          const original = engine.executeRaw.bind(engine);
          engine.executeRaw = ((sql: string, params?: unknown[]) => { scopes.push(currentEngineScope()); return original(sql, params); }) as typeof engine.executeRaw;
          const log = console.log;
          console.log = () => {};
          try {
            const ctx: CliDispatchContext = { connectEngine: async () => engine, dbMarkerBrainId: () => undefined,
              SELECTED_CONFIG_BY_ENGINE: new WeakMap(), cliModuleUrl: import.meta.url };
            await withLocalScope(() => runCliDream(['--phase', 'extract_facts', '--json'], ctx));
            expect(scopes.length).toBeGreaterThan(0);
            expect(scopes.every(scope => scope !== undefined && engineKey(scope as object) === engineKey(engine))).toBe(true);
          } finally { console.log = log; await close(); }
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    }, 120_000);
  });
}
