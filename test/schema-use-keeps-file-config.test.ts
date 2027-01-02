/**
 * `gbrain schema use <pack>` and `gbrain schema downgrade` change `schema_pack` in ~/.gbrain/config.json and nothing else,
 * whatever database address, provider key or model the shell they run in has set. Real CLI, temp homes.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const root = mkdtempSync(join(tmpdir(), 'schema-use-config-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// TEST-NET-1: never reached, neither command connects.
const TEAM_URL = 'postgresql://example@192.0.2.10:5432/team_example';

const configFile = (home: string) => join(home, '.gbrain', 'config.json');
const config = (home: string) => JSON.parse(readFileSync(configFile(home), 'utf8')) as Record<string, unknown>;
const gbrain = async (home: string, args: string[], env: Record<string, string> = {}, stdin?: string) =>
  (await runCli(args, { home, env, timeoutMs: 150_000, ...(stdin === undefined ? {} : { stdin }) })).exitCode;
async function personalHome(name: string): Promise<string> {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  expect(await gbrain(home, ['init', '--pglite', '--no-embedding'])).toBe(0);
  return home;
}

test('schema use under another brain\'s GBRAIN_DATABASE_URL changes only schema_pack', async () => {
  const home = await personalHome('use');
  const before = config(home);
  expect(await gbrain(home, ['schema', 'use', 'gbrain-base'],
    { GBRAIN_DATABASE_URL: TEAM_URL, OPENROUTER_API_KEY: 'example-key', GBRAIN_CHAT_MODEL: 'anthropic:claude-haiku-4-5' })).toBe(0);
  expect(config(home)).toEqual({ ...before, schema_pack: 'gbrain-base' });
}, 300_000);

test('schema downgrade under another brain\'s DATABASE_URL changes only schema_pack', async () => {
  const home = await personalHome('downgrade');
  const before = config(home);
  expect(await gbrain(home, ['schema', 'downgrade', '--to', 'gbrain-base-v2'], { DATABASE_URL: TEAM_URL })).toBe(0);
  expect(config(home)).toEqual({ ...before, schema_pack: 'gbrain-base-v2' });
}, 300_000);

test('control: without those variables schema use changes only schema_pack', async () => {
  const home = await personalHome('control');
  const before = config(home);
  expect(await gbrain(home, ['schema', 'use', 'gbrain-base'])).toBe(0);
  expect(config(home)).toEqual({ ...before, schema_pack: 'gbrain-base' });
}, 300_000);

test('control: a malformed config.json stops schema use and stays as it was', async () => {
  const home = join(root, 'malformed');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const broken = '{ "engine": "pglite", "database_path": "/tmp/example-brain.pglite", }\n';
  writeFileSync(configFile(home), broken);
  expect(await gbrain(home, ['schema', 'use', 'gbrain-base'])).not.toBe(0);
  expect(readFileSync(configFile(home), 'utf8')).toBe(broken);
}, 120_000);

test.skipIf(!process.env.DATABASE_URL)('postgres: after schema use under the team brain\'s URL, the personal home still reads and writes its own brain', async () => {
  const team = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  try {
    const home = await personalHome('personal');
    const note = (title: string) => `---\ntitle: ${title}\n---\nA personal note for the personal brain only.\n`;
    expect(await gbrain(home, ['put', 'notes/before-example'], {}, note('Before'))).toBe(0);
    expect(await gbrain(home, ['schema', 'use', 'gbrain-base'], { GBRAIN_DATABASE_URL: team.databaseUrl })).toBe(0);
    // From here on without the variable, as autopilot, hooks and serve run.
    const readsItsPage = await gbrain(home, ['get', 'notes/before-example']) === 0;
    await gbrain(home, ['put', 'notes/after-example'], {}, note('After'));
    const [row] = await team.engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM persistence_requests WHERE intent::text LIKE '%after-example%'");
    expect({ readsItsPage, writesInTeamBrain: row!.n }).toEqual({ readsItsPage: true, writesInTeamBrain: 0 });
  } finally { await team.close(); }
}, 600_000);
