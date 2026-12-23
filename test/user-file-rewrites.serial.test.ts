/**
 * gbrain changes a few lines of files that belong to the user: the crontab, an agent's bootstrap script, the skill resolver,
 * AGENTS.md, a compiled context file, harness settings. A rewrite must start from the exact text. One that starts from text
 * gbrain could not read (a comment saved as Latin-1, a `crontab -l` that failed) puts the damage back over the user's own
 * lines for good. Every writer here leaves such a file byte for byte as it is, says why, and works once it can read it.
 * `crontab` is always a stand-in on the child's PATH. No case depends on the database engine.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BOOTSTRAP_MARKER, stripBootstrapLines } from '../src/commands/autopilot/jobs.ts';
import { COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END, runCompileContext } from '../src/commands/compile-context.ts';
import { installSchedule, scheduleNames, uninstallSchedule, type ScheduleEnv } from '../src/commands/maintain-schedule.ts';
import { installDurabilityCron, patchManagedDurabilityBlock, removeDurabilityCron } from '../src/core/brain-repo-durability.ts';
import { defaultCommandRunner } from '../src/core/tailscale.ts';
import { applyScaffoldLocked, planScaffold } from '../src/core/skillify/generator.ts';
import { runMigrateFence } from '../src/core/skillpack/migrate-fence.ts';
import { runScrubLegacy } from '../src/core/skillpack/scrub-legacy.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { syncHermesTurnHook } from '../src/core/setup/hermes-turn-hook.ts';
import { openUserFile } from '../src/core/user-file.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { codexToml, createSetupFixture, settings, setup } from './helpers/setup-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const put = (path: string, bytes: Buffer | string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); };
const same = (path: string, bytes: Buffer | string) => expect(readFileSync(path).toString('latin1')).toBe(Buffer.from(bytes as string).toString('latin1'));
const { box, tempDir, cleanup } = createSetupFixture();
afterAll(cleanup);
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });
/** Collects what the code under test prints. */
function printed(): string[] {
  const lines: string[] = [], take = (...a: unknown[]) => { lines.push(a.join(' ')); };
  spies.push(spyOn(console, 'log').mockImplementation(take), spyOn(console, 'error').mockImplementation(take));
  return lines;
}

const JOB = '# café backup\n\n0 1 * * * /usr/bin/true\n\n';
/** A stand-in `crontab` over one file; `fail` holds the message `-l` fails with. */
function cronHost() {
  const root = tempDir('gbrain-user-crontab-'), home = join(root, 'home'), bin = join(root, 'bin'), table = join(root, 'table'), fail = join(root, 'fail');
  mkdirSync(home); mkdirSync(bin);
  writeFileSync(join(bin, 'crontab'), `#!/bin/sh
if [ "$1" = "-l" ]; then
  if [ -f '${fail}' ]; then cat '${fail}' >&2; exit 1; fi
  if [ -f '${table}' ]; then cat '${table}'; exit 0; fi
  echo 'no crontab for user' >&2; exit 1
fi
if [ "$1" = "-" ]; then cat > '${table}'; else cat "$1" > '${table}'; fi
`);
  for (const [name, exit] of [['systemctl', 0], ['launchctl', 0], ['gbrain', 0]] as const) writeFileSync(join(bin, name), `#!/bin/sh\nexit ${exit}\n`);
  for (const name of readdirSync(bin)) chmodSync(join(bin, name), 0o755);
  const env = { HOME: home, GBRAIN_HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${bin}:${process.env.PATH ?? ''}`, OPENCLAW_HOME: undefined,
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined };
  return { root, home, table, fail, env };
}
type CronHost = ReturnType<typeof cronHost>;

/** A crontab gbrain must not rewrite: what puts the host in that state, and what the refusal says. */
const UNREADABLE: Array<[string, (h: CronHost) => Buffer, string]> = [
  ['holds a Latin-1 comment', (h) => { put(h.table, latin1(JOB)); return latin1(JOB); }, 'not UTF-8'],
  ['cannot be listed', (h) => { put(h.table, JOB); put(h.fail, 'crontab: cannot open the spool: permission denied\n'); return Buffer.from(JOB); }, 'crontab -l failed'],
];

describe('gbrain autopilot --install --target linux-cron', () => {
  let h: CronHost;
  const autopilot = (...args: string[]) => runCli(['autopilot', ...args], { home: h.home, env: h.env, timeoutMs: 120_000 });
  const install = () => autopilot('--install', '--force', '--yes', '--target', 'linux-cron', '--repo', h.root);
  beforeAll(async () => {
    h = cronHost();
    const init = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], { home: h.home, env: h.env, timeoutMs: 120_000 });
    expect(init.exitCode, init.stderr).toBe(0);
  }, 150_000);
  afterEach(() => { Bun.spawnSync(['rm', '-f', h.fail]); });

  for (const [state, arrange, says] of UNREADABLE) test(`a crontab that ${state} is left as it is and the install fails`, async () => {
    const bytes = arrange(h);
    const r = await install();
    same(h.table, bytes);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(says);
    expect(r.stderr).toContain('the crontab was left unchanged');
  }, 150_000);

  test('install keeps every other line, blank ones included; uninstall brings the table back byte for byte', async () => {
    put(h.table, JOB);
    const r = await install();
    expect(r.exitCode, r.stderr).toBe(0);
    const installed = readFileSync(h.table, 'utf8');
    expect(installed.startsWith(JOB)).toBe(true);
    expect(installed.slice(JOB.length).trim().split('\n')).toEqual([expect.stringContaining('autopilot-run.sh')]);

    for (const [, , says] of [UNREADABLE[0]!]) {
      put(h.table, latin1(installed));
      const refused = await autopilot('--uninstall');
      same(h.table, latin1(installed));
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(says);
      expect(refused.stdout).not.toContain('No autopilot install found');
    }
    put(h.table, installed);
    const removed = await autopilot('--uninstall');
    expect(removed.exitCode, removed.stderr).toBe(0);
    same(h.table, JOB);
  }, 240_000);
});

describe('the pull job of gbrain sources harden', () => {
  const install = () => installDurabilityCron('wiki', '/srv/wiki', 'main', 1800, false, 'linux');
  for (const [state, arrange, says] of UNREADABLE) test(`a crontab that ${state} is left as it is, on install and on removal`, async () => {
    const h = cronHost();
    await withEnv(h.env, async () => {
      put(h.table, JOB);
      expect(install().status).toBe('fixed');
      const bytes = arrange(h);
      const r = install();
      same(h.table, bytes);
      expect(r.status).toBe('needs_attention');
      expect(r.detail).toContain(says);
      expect(() => removeDurabilityCron('wiki', false, undefined, 'linux')).toThrow(says);
      same(h.table, bytes);
    });
  });

  test('install and removal keep every other line, blank ones included', async () => {
    const h = cronHost();
    await withEnv(h.env, async () => {
      put(h.table, JOB);
      install(); install();
      const text = readFileSync(h.table, 'utf8');
      expect(text.startsWith(JOB)).toBe(true);
      expect(text.slice(JOB.length).trim().split('\n')).toHaveLength(1);
      expect(removeDurabilityCron('wiki', false, undefined, 'linux')).toBe(true);
      same(h.table, JOB);
    });
  });

  test('a removal where nothing was installed passes on a machine whose crontab cannot be listed', async () => {
    const h = cronHost();
    put(h.fail, 'You (user) are not allowed to use this program (crontab)\n');
    await withEnv(h.env, async () => { expect(removeDurabilityCron('wiki', false, undefined, 'linux')).toBe(false); });
  });
});

test('gbrain maintain --schedule and --unschedule leave a crontab with a Latin-1 comment as it is', async () => {
  const h = cronHost();
  await withEnv(h.env, async () => {
    const env: ScheduleEnv = { platform: 'linux', executionEnv: 'local', home: h.home, dir: join(h.home, '.gbrain'), names: scheduleNames(null), gbrainCommand: ['gbrain'], runtimeDir: '', run: defaultCommandRunner, systemdBooted: false, interactive: false };
    put(h.table, latin1(JOB));
    for (const run of [installSchedule, uninstallSchedule]) {
      expect((await run('linux-cron', env)).error).toContain('not UTF-8');
      same(h.table, latin1(JOB));
    }
  });
});

describe('an OpenClaw bootstrap script', () => {
  const SCRIPT = '/srv/start-autopilot.sh', OURS = `\n${BOOTSTRAP_MARKER}\nbash ${SCRIPT}\n`;
  const strip = async (bytes: Buffer | string) => {
    const root = tempDir('gbrain-openclaw-'), path = join(root, 'hooks', 'bootstrap', 'ensure-services.sh'), out = printed();
    put(path, bytes);
    chmodSync(path, 0o755);
    const removed = await withEnv({ OPENCLAW_HOME: root }, async () => stripBootstrapLines(SCRIPT));
    return { path, removed, out: out.join('\n') };
  };
  test('one in Latin-1 is left as it is, without a backup', async () => {
    const bytes = latin1(`echo café${OURS}`), r = await strip(bytes);
    same(r.path, bytes);
    expect(readdirSync(dirname(r.path))).toEqual(['ensure-services.sh']);
    expect(r.removed).toBe(0);
    expect(r.out).toContain('is not UTF-8 text');
  });
  test('gbrain\'s two lines go, everything else stays, and the backup holds the bytes from before', async () => {
    const text = `echo café${OURS}echo after\n`, r = await strip(text);
    same(r.path, 'echo café\necho after\n');
    expect(r.removed).toBe(1);
    const backup = readdirSync(dirname(r.path)).find((name) => name.includes('.bak.'))!;
    same(join(dirname(r.path), backup), text);
  });
  test('gbrain autopilot --install does not add its lines to one in Latin-1', async () => {
    const h = cronHost(), claw = join(h.root, 'claw'), path = join(claw, 'hooks', 'bootstrap', 'ensure-services.sh');
    put(path, latin1('echo café\n'));
    const env = { ...h.env, OPENCLAW_HOME: claw };
    expect((await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], { home: h.home, env, timeoutMs: 120_000 })).exitCode).toBe(0);
    const r = await runCli(['autopilot', '--install', '--force', '--yes', '--target', 'ephemeral-container', '--inject-bootstrap', '--repo', h.root], { home: h.home, env, timeoutMs: 120_000 });
    same(path, latin1('echo café\n'));
    expect(readdirSync(dirname(path))).toEqual(['ensure-services.sh']);
    expect(r.stderr).toContain('is not UTF-8 text');
  }, 240_000);
});

describe('the skill resolver and AGENTS.md', () => {
  const RULES = 'My café rules\n', ROW = '| "example" | `skills/demo-example/SKILL.md` |\n';
  const vars = { name: 'new-example', description: 'x', triggers: ['do x'], writesTo: [], writesPages: false, mutating: false };
  const BEGIN = '<!-- BEGIN gbrain-brain-durability (managed; do not edit between markers) -->', END = '<!-- END gbrain-brain-durability -->';
  const scaffold = async (w: string) => { const skillsDir = join(w, 'skills'), opts = { vars, skillsDir, repoRoot: w }; return applyScaffoldLocked(planScaffold(opts as never), skillsDir, vars as never); };
  const WRITERS: Array<[string, string, (w: string) => unknown]> = [
    ['skillpack migrate-fence', `${RULES}<!-- gbrain:skillpack:begin -->\n${ROW}<!-- gbrain:skillpack:end -->\n`, (w) => runMigrateFence({ targetWorkspace: w, gbrainRoot: join(import.meta.dir, '..') })],
    ['skillpack scrub-legacy-fence-rows', RULES + ROW, (w) => runScrubLegacy({ targetWorkspace: w })],
    ['skillify scaffold', RULES, scaffold],
    ['sources harden', RULES, (w) => { const r = patchManagedDurabilityBlock(w, 'default', false); if (r.status === 'needs_attention') throw new Error(r.detail); }],
  ];
  const workspace = (bytes: Buffer | string) => {
    const w = tempDir('gbrain-user-resolver-'), path = join(w, 'AGENTS.md');
    put(join(w, 'skills', 'demo-example', 'SKILL.md'), '---\nname: demo-example\ntriggers:\n  - example\n---\nx\n');
    put(path, bytes);
    return { w, path, files: () => (readdirSync(w, { recursive: true }) as string[]).filter((p) => !p.includes('.lock')).sort() };
  };
  for (const [name, text, run] of WRITERS) test(`gbrain ${name} leaves a Latin-1 file as it is and writes nothing else; in UTF-8 it works and keeps the user's words`, async () => {
    const { w, path, files } = workspace(latin1(text)), before = files();
    await expect((async () => run(w))()).rejects.toThrow('is not UTF-8 text');
    same(path, latin1(text));
    expect(files()).toEqual(before);
    writeFileSync(path, text);
    await run(w);
    expect(readFileSync(path, 'utf8').startsWith(RULES)).toBe(true);
    expect(readFileSync(path, 'utf8')).not.toBe(text);
  });

  for (const [damage, text] of [['no end marker', `${RULES}${BEGIN}\nold\n`], ['no begin marker', `${RULES}old\n${END}\n`], ['two blocks with a note between them', `${BEGIN}\nold\n${END}\n${RULES}${BEGIN}\nold\n${END}\n`],
    ['a stray begin marker above the block', `${BEGIN}\n${RULES}${BEGIN}\nold\n${END}\n`]] as const) {
    test(`gbrain sources harden refuses AGENTS.md with ${damage}`, () => {
      const { w, path } = workspace(text);
      const r = patchManagedDurabilityBlock(w, 'default', false);
      same(path, text);
      expect(r.status).toBe('needs_attention');
      expect(r.detail).toContain('markers in this file are damaged');
    });
  }

  test('a file someone saved after gbrain read it is not overwritten', () => {
    const { path } = workspace(RULES), file = openUserFile(path);
    writeFileSync(path, `${RULES}One more rule\n`);
    expect(() => file.write('gbrain\n')).toThrow('changed while gbrain was editing it');
    same(path, `${RULES}One more rule\n`);
  });
});

describe('gbrain compile-context', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  const compile = async (cwd: string, ...args: string[]) => {
    const text: string[] = [], take = ((c: unknown) => { text.push(String(c)); return true; }) as typeof process.stdout.write;
    spies.push(spyOn(process.stdout, 'write').mockImplementation(take), spyOn(process.stderr, 'write').mockImplementation(take));
    const code = await withEnv({ HOME: cwd, GBRAIN_HOME: cwd, CODEX_HOME: join(cwd, 'codex'), GBRAIN_SOURCE: undefined }, () => runCompileContext(engine, args, { cwd }));
    while (spies.length) spies.pop()!.mockRestore();
    return { code, text: text.join('') };
  };
  const NOTES = '# My own notes\n\nNever deploy on Friday.\n';
  for (const [name, args] of [['CLAUDE.md', ['--target', 'claude-code', '--out', 'CLAUDE.md']], ['.hermes.md', ['--target', 'hermes']], ['.gbrain/compiled-context.md', ['--target', 'openclaw']]] as const) {
    test(`${args.join(' ')} leaves a ${name} the user wrote, and rewrites its own`, async () => {
      const cwd = tempDir('gbrain-user-compile-'), path = join(cwd, name);
      put(path, NOTES);
      const r = await compile(cwd, ...args);
      same(path, NOTES);
      expect(r.code).toBe(2);
      expect(r.text).toContain('was not written by gbrain compile-context');
      put(path, '\n');
      for (let i = 0; i < 2; i++) expect((await compile(cwd, ...args)).code).toBe(0);
      expect(readFileSync(path, 'utf8')).toStartWith('<!-- gbrain:compiled-context digest=');
    }, 60_000);
  }

  for (const [damage, text] of [['a second begin marker above a note', `${COMPILED_BLOCK_BEGIN}\n${NOTES}${COMPILED_BLOCK_BEGIN}\nold\n${COMPILED_BLOCK_END}\n`], ['no end marker', `${NOTES}${COMPILED_BLOCK_BEGIN}\nold\n`]] as const) {
    test(`--remove-core refuses AGENTS.md with ${damage}`, async () => {
      const cwd = tempDir('gbrain-user-compile-'), path = join(cwd, 'codex', 'AGENTS.md');
      put(path, text);
      const r = await compile(cwd, '--target', 'codex-global', '--remove-core');
      same(path, text);
      expect(r.code).toBe(2);
      expect(r.text).toContain('markers in this file are damaged');
    }, 60_000);
  }
});

describe('harness settings in Latin-1 are left as they are', () => {
  test('gbrain setup codex: config.toml', async () => {
    const b = box(), bytes = latin1('# préférences\nmodel = "example"\n');
    put(codexToml(b), bytes);
    const r = await setup(b, ['codex']);
    same(codexToml(b), bytes);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toContain('is not UTF-8 text');
  }, 120_000);
  test('gbrain setup claude-code: settings.json', async () => {
    const b = box(), bytes = latin1('{"env":{"NOTE":"café"}}\n');
    put(settings(b), bytes);
    const r = await setup(b, ['claude-code']);
    same(settings(b), bytes);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toContain('is not UTF-8 text');
  }, 120_000);
  test('the Hermes hook: config.yaml, and the lines to add are printed instead', () => {
    const dir = tempDir('gbrain-user-hermes-'), path = join(dir, 'config.yaml'), bytes = latin1('# préférences\nmodel: example\n');
    put(path, bytes);
    const r = syncHermesTurnHook({ hermesHome: dir, access: { kind: 'mcp', server: 'gbrain' }, dryRun: false });
    same(path, bytes);
    expect(r.action).toBe('print');
    expect(r.detail).toContain('is not UTF-8 text');
    expect(readdirSync(dir)).toEqual(['config.yaml']);
  });
});
