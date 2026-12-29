/**
 * GBRA-2331: Codex 0.180 starts a stdio MCP server only at the session's first call to one of its tools, and gbrain's
 * hooks ask that server, so a Codex session wired by `gbrain setup codex` got no context from them.
 * `mcp_lazy_stdio_startup = false` under `[features]` starts it with the session again.
 *
 * Codex before 0.169 does not know the key: it warns at every start and refuses to start with `--strict-config`, so
 * setup and post-upgrade ask the installed Codex for its version first (GBRA-2350).
 *
 * 1. Protects: setup adds the key and records it, keeps every other feature and any value the user set, `--remove`
 *    restores the file, and post-upgrade adds the key to an install from before it.
 *    A Codex that does not know the key never gets it, and loses setup's own line when it has one.
 * 2. Fails when: the key is missing after setup or post-upgrade, a user's value or feature changes, or setup's own line stays behind.
 *    Or the key reaches a Codex older than 0.169.
 * 3. Real seams: the CLI against a temp HOME; the TOML helpers and post-upgrade's refresh against real files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { removeCodexFeatureOff, setCodexFeatureOff } from '../src/core/bootstrap/codex-toml.ts';
import { refreshHookLaunchers } from '../src/core/setup/hook-launcher-refresh.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const KEY = 'mcp_lazy_stdio_startup';
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function box(config?: string, codex = 'codex-cli 0.180.0') {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-setup-lazy-'));
  roots.push(root);
  const home = join(root, 'home'), bin = join(root, 'gbrain'), path = join(home, '.codex', 'config.toml');
  mkdirSync(join(home, '.codex'), { recursive: true });
  if (config !== undefined) writeFileSync(path, config);
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  const tools = join(root, 'tools');
  mkdirSync(tools);
  const installCodex = (says: string) => { writeFileSync(join(tools, 'codex'), says ? `#!/bin/sh\necho '${says}'\n` : '#!/bin/sh\nexit 1\n'); chmodSync(join(tools, 'codex'), 0o755); };
  installCodex(codex);
  const PATH = `${tools}${delimiter}${process.env.PATH ?? ''}`;
  const receiptPath = (name: string) => join(home, '.codex', `.gbrain-connection-codex-${name}.json`);
  return {
    home, path, receiptPath, installCodex, PATH,
    text: () => readFileSync(path, 'utf8'),
    toml: (): any => Bun.TOML.parse(readFileSync(path, 'utf8')),
    receipt: (name = 'gbrain'): any => JSON.parse(readFileSync(receiptPath(name), 'utf8')),
    setup: async (...args: string[]): Promise<any> => {
      const r = await runCli(['setup', 'codex', ...args, '--json', '--gbrain-bin', bin], { env: { PATH, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SURFACE: undefined, GBRAIN_HOOKS: undefined, GBRAIN_SETUP_ABORT_AFTER: undefined, HOME: home, GBRAIN_HOME: home } });
      expect(r.exitCode, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    },
  };
}
const step = (action: string, detail: string) => expect.objectContaining({ step: 'mcp', action, detail: expect.stringContaining(detail) });

describe('gbrain setup codex: Codex starts gbrain with the session', () => {
  test('a new install sets the key beside the user\'s features and records it; a re-run changes nothing; --remove restores the file', async () => {
    const before = 'model = "gpt-example"\n\n[features]\ngoals = true\n\n[mcp_servers.other]\ncommand = "other"\n';
    const b = box(before);
    expect((await b.setup('--dry-run')).steps).toContainEqual(step('write', KEY));
    expect(b.text()).toBe(before);
    expect((await b.setup()).steps).toContainEqual(step('write', KEY));
    expect(b.toml().features).toEqual({ goals: true, [KEY]: false });
    expect(b.receipt().lazy_start).toBe('written');
    expect((await b.setup()).steps.map((s: any) => s.action)).toEqual(['keep', 'keep', 'keep', 'keep']);
    expect((await b.setup('--remove')).steps).toContainEqual(step('remove', KEY));
    expect(b.text()).toBe(before);
  }, 240_000);

  test('a value the user set is kept, named when it costs him the context, and never removed', async () => {
    const on = box(`[features]\n${KEY} = true\n`);
    expect((await on.setup()).steps).toContainEqual(step('preserve', `sets ${KEY} = true; kept`));
    const off = box(`[features]\n${KEY} = false\n`);
    await off.setup();
    for (const [b, value] of [[on, true], [off, false]] as const) {
      expect(b.receipt().lazy_start).toBeUndefined();
      await b.setup('--remove');
      expect(b.toml().features).toEqual({ [KEY]: value });
    }
  }, 300_000);

  test('features setup cannot edit stay as they are, setup says so, and a re-run is quiet', async () => {
    const b = box('features = { goals = true }\n');
    expect((await b.setup()).steps).toContainEqual(step('preserve', `${KEY} is not set`));
    expect(b.toml().features).toEqual({ goals: true });
    expect(b.receipt().lazy_start).toBeUndefined();
    expect((await b.setup()).steps.map((s: any) => s.action)).toEqual(['keep', 'keep', 'keep', 'keep']);
  }, 240_000);

  test('post-upgrade adds it to an install from before the key, once; removing one of two installs leaves it for the other', async () => {
    const b = box();
    await b.setup();
    expect(removeCodexFeatureOff(b.path, KEY)).toBe('removed');
    const { lazy_start: _gone, ...old } = b.receipt();
    writeFileSync(b.receiptPath('gbrain'), JSON.stringify(old));
    const rest = b.toml();
    const lines: string[] = [];
    const refresh = () => withEnv({ PATH: b.PATH, HOME: b.home, GBRAIN_HOME: b.home, CODEX_HOME: join(b.home, '.codex'), CLAUDE_CONFIG_DIR: undefined }, () => refreshHookLaunchers((l) => { lines.push(l); }));
    await refresh();
    expect(b.toml()).toEqual({ ...rest, features: { [KEY]: false } });
    expect(b.receipt()).toEqual({ ...old, lazy_start: 'written', updated_at: expect.any(String) });
    await refresh();
    expect(lines.filter((l) => l.includes(KEY))).toHaveLength(1);
    await b.setup('--name', 'gbrain-2', '--no-hooks');
    await b.setup('--remove');
    expect(b.toml().features).toEqual({ [KEY]: false });
    await b.setup('--remove', '--name', 'gbrain-2');
    expect(b.toml().features).toBeUndefined();
  }, 300_000);
});

describe('a Codex that does not know the key', () => {
  const FEATURES = '[features]\ngoals = true\n';
  const postUpgrade = async (b: ReturnType<typeof box>) => {
    const lines: string[] = [];
    await withEnv({ PATH: b.PATH, HOME: b.home, GBRAIN_HOME: b.home, CODEX_HOME: join(b.home, '.codex'), CLAUDE_CONFIG_DIR: undefined }, () => refreshHookLaunchers((l) => { lines.push(l); }));
    return lines.filter((l) => l.includes(KEY));
  };

  test('0.165.0: neither setup nor post-upgrade writes it, a re-run is quiet, and a newer Codex gets it', async () => {
    const b = box(FEATURES, 'codex-cli 0.165.0');
    expect(JSON.stringify((await b.setup('--dry-run')).steps)).not.toContain(KEY);
    expect(JSON.stringify((await b.setup()).steps)).not.toContain(KEY);
    expect(b.text()).not.toContain(KEY);
    expect(b.receipt().lazy_start).toBeUndefined();
    expect((await b.setup()).steps.map((s: any) => s.action)).toEqual(['keep', 'keep', 'keep', 'keep']);
    expect(await postUpgrade(b)).toEqual([]);
    expect(b.text()).not.toContain(KEY);
    b.installCodex('codex-cli 0.169.0');
    expect(await postUpgrade(b)).toHaveLength(1);
    expect(b.toml().features).toEqual({ goals: true, [KEY]: false });
    expect(b.receipt().lazy_start).toBe('written');
  }, 300_000);

  test('setup\'s own line comes out again, by setup or by post-upgrade; a value the user set stays', async () => {
    const b = box(FEATURES);
    for (const again of ['setup', 'post-upgrade']) {
      b.installCodex('codex-cli 0.180.0');
      await b.setup();
      expect(b.toml().features).toEqual({ goals: true, [KEY]: false });
      b.installCodex('codex-cli 0.168.0');
      if (again === 'setup') {
        expect((await b.setup('--dry-run')).steps).toContainEqual(step('write', `${KEY} taken out`));
        expect((await b.setup()).steps).toContainEqual(step('remove', KEY));
      } else expect(await postUpgrade(b)).toHaveLength(1);
      expect(b.text()).toContain(FEATURES);
      expect(b.text()).not.toContain(KEY);
      expect(b.receipt().lazy_start).toBeUndefined();
      expect(await postUpgrade(b)).toEqual([]);
    }
    const own = box(`[features]\n${KEY} = false\n`, 'codex-cli 0.165.0');
    await own.setup();
    expect(await postUpgrade(own)).toEqual([]);
    expect(own.toml().features).toEqual({ [KEY]: false });
  }, 600_000);

  test('a Codex that gives no version counts as current', async () => {
    const b = box(undefined, '');
    await b.setup();
    expect(b.toml().features).toEqual({ [KEY]: false });
  }, 240_000);
});

describe('[features] key helpers', () => {
  const file = (text: string) => { const d = mkdtempSync(join(tmpdir(), 'gbrain-toml-features-')); roots.push(d); const p = join(d, 'config.toml'); writeFileSync(p, text); return p; };
  const parse = (p: string): any => Bun.TOML.parse(readFileSync(p, 'utf8'));

  test.each([
    ['an empty file', ''],
    ['no features table', 'model = "x"\n\n[mcp_servers.a]\ncommand = "a"\n'],
    ['a features table with a comment on its header', '[features] # mine\ngoals = true\n\n[tui]\nx = 1\n'],
    ['only a table under features', '[features.multi]\nenabled = true\n'],
    ['Windows line ends', 'model = "x"\r\n\r\n[features]\r\ngoals = true\r\n'],
  ])('%s: the key is added, nothing else changes, and removal restores the text', (_name, text) => {
    const p = file(text), before = parse(p);
    expect(setCodexFeatureOff(p, KEY, 'gbrain setup (gbrain): test')).toBe('written');
    expect(parse(p)).toEqual({ ...before, features: { ...before.features, [KEY]: false } });
    expect(removeCodexFeatureOff(p, KEY)).toBe('removed');
    expect(readFileSync(p, 'utf8')).toBe(text);
  });

  test('a feature the user adds under setup\'s table later survives the removal', () => {
    const p = file('model = "x"\n');
    setCodexFeatureOff(p, KEY, 'gbrain setup (gbrain): test');
    writeFileSync(p, `${readFileSync(p, 'utf8')}goals = true\n`);
    expect(removeCodexFeatureOff(p, KEY)).toBe('removed');
    expect(parse(p)).toEqual({ model: 'x', features: { goals: true } });
  });

  test('setup\'s table goes even when another table with its own comment follows it', () => {
    const p = file('model = "x"\n'), rest = '\n# gbrain setup (gbrain-2): owned\n[mcp_servers.b]\ncommand = "b"\n';
    setCodexFeatureOff(p, KEY, 'gbrain setup (gbrain): test');
    writeFileSync(p, `${readFileSync(p, 'utf8')}${rest}`);
    expect(removeCodexFeatureOff(p, KEY)).toBe('removed');
    expect(readFileSync(p, 'utf8')).toBe(`model = "x"\n${rest}`);
  });

  test.each([['inline', 'features = { goals = true }\n'], ['dotted', 'features.goals = true\n'], ['a header inside a string', 'notes = """\n[features]\n"""\n']])('%s features are left alone', (_name, text) => {
    const p = file(text);
    expect(setCodexFeatureOff(p, KEY, 'gbrain setup (gbrain): test')).toBe('unlocatable');
    expect(readFileSync(p, 'utf8')).toBe(text);
  });
});
