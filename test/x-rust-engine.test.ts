/** What someone on the Rust engine is told about X: it isn't there yet, and nothing stays away without a word. Made-up people. */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRustNextOperation } from '../src/cli/rust-next/command.ts';
import { commandTools, isCommand } from '../src/cli/rust-next/save.ts';
import { runRustNextSources } from '../src/cli/rust-next/sources.ts';
import { withEnv } from './helpers/with-env.ts';

test('adding an account and searching are refused by name, and nothing is made', async () => {
  const home = mkdtempSync(join(tmpdir(), 'x-rust-'));
  const config = { engine: 'rust-next', database_path: join(home, 'brain') } as never;
  try {
    await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_CONNECTOR_X_TOKEN: 'synthetic-app-key' }, async () => {
      const isNotThere = { code: 'engine_capability_missing' };
      const adding = runRustNextSources(config, ['add', 'x', '--kind', 'x', '--account', 'alice_example']).then(() => null, e => e);
      expect(await adding).toMatchObject(isNotThere);
      expect((await adding).message).toContain('sources of the kind x');
      const searching = runRustNextOperation('x_search', config, { query: 'brain' }, {}, false, () => '').then(() => null, e => e);
      expect(await searching).toMatchObject(isNotThere);
      expect((await searching).message).toContain('x_search');
      // An agent isn't offered the tool, and one that calls it all the same gets the same refusal (serve.ts asks isCommand).
      expect([isCommand('x_search'), commandTools({}).some(t => t.name === 'x_search')]).toEqual([false, false]);
    });
    expect(existsSync(join(home, 'brain'))).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
