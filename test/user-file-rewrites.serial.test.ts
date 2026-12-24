/**
 * gbrain changes a few lines of files that belong to the user: the crontab, an agent's bootstrap script, the skill resolver,
 * AGENTS.md, a compiled context file, harness settings. A rewrite must start from the exact text. One that starts from text
 * gbrain could not read (a comment saved as Latin-1, a `crontab -l` that failed) puts the damage back over the user's own
 * lines for good. Every writer here leaves such a file byte for byte as it is, says why, and works once it can read it.
 * `crontab` is always a stand-in on the child's PATH. No case depends on the database engine.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BOOTSTRAP_MARKER, stripBootstrapLines } from '../src/commands/autopilot/jobs.ts';
import { COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END, runCompileContext, spliceCompiledBlock } from '../src/commands/compile-context.ts';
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
const LATE = '30 2 * * * /opt/late-job\n';
/** A stand-in `crontab` over one file. `fail` is what `-l` runs instead, `late` a job someone saves right after the first `-l`. */
function cronHost() {
  const root = tempDir('gbrain-user-crontab-'), home = join(root, 'home'), bin = join(root, 'bin'), table = join(root, 'table'), fail = join(root, 'fail'), late = join(root, 'late');
  mkdirSync(home); mkdirSync(bin);
  writeFileSync(join(bin, 'crontab'), `#!/bin/sh
if [ "$1" = "-l" ]; then
  if [ -f '${fail}' ]; then . '${fail}'; fi
  if [ -f '${table}' ]; then
    cat '${table}'
    if [ -f '${late}' ]; then cat '${late}' >> '${table}'; rm '${late}'; fi
    exit 0
  fi
  echo 'no crontab for user' >&2; exit 1
fi
if [ "$1" = "-" ]; then cat > '${table}'; else cat "$1" > '${table}'; fi
`);
  for (const [name, exit] of [['systemctl', 0], ['launchctl', 0], ['gbrain', 0]] as const) writeFileSync(join(bin, name), `#!/bin/sh\nexit ${exit}\n`);
  for (const name of readdirSync(bin)) chmodSync(join(bin, name), 0o755);
  const env = { HOME: home, GBRAIN_HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${bin}:${process.env.PATH ?? ''}`, OPENCLAW_HOME: undefined,
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined };
  return { root, home, table, fail, late, env };
}
type CronHost = ReturnType<typeof cronHost>;

/** A crontab gbrain must not rewrite: what puts the host in that state, and what the refusal says. */
const UNREADABLE: Array<[string, (h: CronHost) => Buffer, string]> = [
  ['holds a Latin-1 comment', (h) => { put(h.table, latin1(JOB)); return latin1(JOB); }, 'not UTF-8'],
  ...([
    ['cannot be listed', "echo 'crontab: cannot open the spool: permission denied' >&2; exit 1"],
    ['cannot be listed because another file is missing', "echo 'crontab: cannot open /etc/cron.allow: No such file or directory' >&2; exit 1"],
    ['breaks off in a comment about "no crontab for"', "echo '# no crontab for old-user'; echo 'crontab: spool read error' >&2; exit 1"],
    ['lists nothing but an error, with exit code 0', "echo 'crontab: input/output error' >&2; exit 0"],
    ['lists its first line and an error, with exit code 0', "echo '# café backup'; echo 'crontab: read error: Input/output error' >&2; exit 0"],
  ] as const).map(([state, fails]): [string, (h: CronHost) => Buffer, string] => [state, (h) => { put(h.table, JOB); put(h.fail, `${fails}\n`); return Buffer.from(JOB); }, 'crontab -l failed']),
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
  afterEach(() => { for (const path of [h.fail, h.late]) rmSync(path, { force: true }); });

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
    put(h.table, installed); put(h.late, LATE);
    const raced = await autopilot('--uninstall');
    same(h.table, installed + LATE);
    expect(raced.exitCode).toBe(1);
    expect(raced.stderr).toContain('changed while gbrain was editing it');
    put(h.table, installed);
    const removed = await autopilot('--uninstall');
    expect(removed.exitCode, removed.stderr).toBe(0);
    same(h.table, JOB);
  }, 240_000);

  test('a line whose owner put his own words around the wrapper counts as the install, and nothing rewrites or removes it', async () => {
    put(h.table, JOB);
    expect((await install()).exitCode).toBe(0);
    const mine = readFileSync(h.table, 'utf8').replace(/'[^']*autopilot-run\.sh'/, (wrapper) => `flock -n /tmp/example.lock nice ${wrapper}`);
    put(h.table, mine);
    expect(JSON.parse((await autopilot('--status', '--json')).stdout).install_target).toBe('linux-cron');
    expect((await install()).stdout).toContain('Crontab entry already exists');
    same(h.table, mine);
    const r = await autopilot('--uninstall');
    same(h.table, mine);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Left line ${mine.trimEnd().split('\n').length} of your crontab`);
  }, 240_000);

  test('a job saved while install runs is kept, and the install says to run it again', async () => {
    put(h.table, JOB); put(h.late, LATE);
    const r = await install();
    same(h.table, JOB + LATE);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('changed while gbrain was editing it');
  }, 150_000);

  test('uninstall leaves a job that only mentions gbrain autopilot in its comment', async () => {
    const text = ['0 3 * * * /opt/backup  # before gbrain autopilot starts', "0 4 * * * /opt/check 'a # b' # see autopilot-run.sh", '0 5 * * * /opt/backup;# gbrain autopilot runs later',
      '0 6 * * * /usr/bin/grep -q "gbrain autopilot" /var/log/agent.log || /opt/alert # legacy --status monitor', '0 7 * * * gbrain autopilot --repo /srv/x; /opt/backup',
      '# Never let anyone start gbrain autopilot here', '@daily /opt/backup # before starting gbrain autopilot # --status', '@daily /opt/backup --all --quiet && gbrain autopilot', 'NOTE=never let agents ever start gbrain autopilot', ''].join('\n');
    put(h.table, text);
    const r = await autopilot('--uninstall');
    same(h.table, text);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toContain('No autopilot install found');
    put(h.table, `${text}*/5 * * * * LOG="a # b" gbrain autopilot --repo /srv/x >> "$LOG" 2>&1 # mine\n@reboot gbrain autopilot\n`);
    expect((await autopilot('--uninstall')).exitCode).toBe(0);
    same(h.table, text);
  }, 150_000);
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

  test('a job saved while install or removal runs is kept', async () => {
    const h = cronHost();
    await withEnv(h.env, async () => {
      put(h.table, JOB); put(h.late, LATE);
      expect(install().detail).toContain('changed while gbrain was editing it');
      same(h.table, JOB + LATE);
      install();
      const installed = readFileSync(h.table, 'utf8');
      put(h.late, LATE);
      expect(() => removeDurabilityCron('wiki', false, undefined, 'linux')).toThrow('changed while gbrain was editing it');
      same(h.table, installed + LATE);
    });
  });

  test('a removal where nothing was installed passes on a machine whose crontab cannot be listed', async () => {
    const h = cronHost();
    put(h.fail, "echo 'You (user) are not allowed to use this program (crontab)' >&2; exit 1\n");
    await withEnv(h.env, async () => { expect(removeDurabilityCron('wiki', false, undefined, 'linux')).toBe(false); });
  });
});

describe('gbrain maintain --schedule and --unschedule', () => {
  const scheduleEnv = (h: CronHost): ScheduleEnv => ({ platform: 'linux', executionEnv: 'local', home: h.home, dir: join(h.home, '.gbrain'), names: scheduleNames(null), gbrainCommand: ['gbrain'], runtimeDir: '', run: defaultCommandRunner, systemdBooted: false, interactive: false });
  for (const [state, arrange, says] of UNREADABLE) test(`a crontab that ${state} is left as it is`, async () => {
    const h = cronHost();
    await withEnv(h.env, async () => {
      const bytes = arrange(h);
      for (const run of [installSchedule, uninstallSchedule]) {
        expect((await run('linux-cron', scheduleEnv(h))).error).toContain(says);
        same(h.table, bytes);
      }
    });
  });
  test('a job saved while either runs is kept', async () => {
    const h = cronHost(), env = scheduleEnv(h);
    await withEnv(h.env, async () => {
      put(h.table, JOB); put(h.late, LATE);
      expect((await installSchedule('linux-cron', env)).error).toContain('changed while gbrain was editing it');
      same(h.table, JOB + LATE);
      expect((await installSchedule('linux-cron', env)).error).toBeUndefined();
      const installed = readFileSync(h.table, 'utf8');
      put(h.late, LATE);
      expect((await uninstallSchedule('linux-cron', env)).error).toContain('changed while gbrain was editing it');
      same(h.table, installed + LATE);
    });
  });
  test('a byte order mark and a real U+FFFD in the user\'s comment come back unchanged', async () => {
    const h = cronHost(), env = scheduleEnv(h), text = `\uFEFF# backup \uFFFD\n${JOB}`;
    await withEnv(h.env, async () => {
      put(h.table, text);
      expect((await installSchedule('linux-cron', env)).error).toBeUndefined();
      expect(readFileSync(h.table).subarray(0, Buffer.byteLength(text)).equals(Buffer.from(text))).toBe(true);
      expect((await uninstallSchedule('linux-cron', env)).error).toBeUndefined();
      same(h.table, text);
    });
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
    expect(r.removed).toEqual({ removed: 0, failed: 1 });
    expect(r.out).toContain('is not UTF-8 text');
  });
  test('one in Latin-1 without gbrain\'s lines does not hold up an uninstall', async () => {
    expect((await strip(latin1('echo café\n'))).removed).toEqual({ removed: 0, failed: 0 });
  });
  test('gbrain\'s two lines go, everything else stays, and the backup holds the bytes from before', async () => {
    const text = `echo café${OURS}echo after\n`, r = await strip(text);
    same(r.path, 'echo café\necho after\n');
    expect(r.removed).toEqual({ removed: 1, failed: 0 });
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
  test('gbrain autopilot --uninstall keeps the start script while a Latin-1 bootstrap still runs it, and finishes once that is UTF-8', async () => {
    const h = cronHost(), claw = join(h.root, 'claw'), path = join(claw, 'hooks', 'bootstrap', 'ensure-services.sh'), env = { ...h.env, OPENCLAW_HOME: claw };
    const cli = (...args: string[]) => runCli(args, { home: h.home, env, timeoutMs: 120_000 });
    put(path, 'echo café\n');
    expect((await cli('init', '--pglite', '--no-embedding', '--non-interactive')).exitCode).toBe(0);
    await cli('autopilot', '--install', '--force', '--yes', '--target', 'ephemeral-container', '--inject-bootstrap', '--repo', h.root);
    const injected = readFileSync(path, 'utf8'), script = /^bash '?([^'\n]+)'?$/m.exec(injected)![1]!;
    put(path, latin1(injected));
    const kept = await cli('autopilot', '--uninstall');
    same(path, latin1(injected));
    expect(existsSync(script)).toBe(true);
    expect(existsSync(join(h.home, '.gbrain', 'autopilot-run.sh'))).toBe(true);
    expect(kept.exitCode).toBe(1);
    expect(kept.stderr).toContain('a bootstrap script still runs it');
    put(path, injected);
    const done = await cli('autopilot', '--uninstall');
    expect(done.exitCode, done.stderr).toBe(0);
    expect(existsSync(script)).toBe(false);
    same(path, 'echo café\n');
  }, 300_000);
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
    ['a stray begin marker above the block', `${BEGIN}\n${RULES}${BEGIN}\nold\n${END}\n`], ['a space after the first end marker', `${BEGIN}\nold\n${END} \n${RULES}${END}\n`], ['one space before the first end marker', `\uFEFF${BEGIN}\nold\n ${END}\n${RULES}${END}\n`],
    ['a quoted first end marker', `\uFEFF${BEGIN}\nold\n> ${END}\n${RULES}${END}\n`], ['a word after the first end marker', `${BEGIN}\nold\n${END} mine\n${RULES}${END}\n`]] as const) {
    test(`gbrain sources harden refuses AGENTS.md with ${damage}`, () => {
      const { w, path } = workspace(text);
      const r = patchManagedDurabilityBlock(w, 'default', false);
      same(path, text);
      expect(r.status).toBe('needs_attention');
      expect(r.detail).toContain('markers in this file are damaged');
    });
  }

  test('gbrain sources harden keeps a sentence that names both markers, and adds its block below', () => {
    const text = `Never touch \`${BEGIN}\` or\nmy notes or \`${END}\` here.\n`, { w, path } = workspace(text);
    for (let i = 0; i < 2; i++) expect(patchManagedDurabilityBlock(w, 'default', false).status).toBe(i ? 'ok' : 'fixed');
    expect(readFileSync(path, 'utf8')).toStartWith(`${text}\n${BEGIN}\n`);
  });

  test('a file someone saved after gbrain read it is not overwritten', () => {
    const { path } = workspace(RULES), file = openUserFile(path);
    writeFileSync(path, `${RULES}One more rule\n`);
    expect(() => file.write('gbrain\n')).toThrow('changed while gbrain was editing it');
    same(path, `${RULES}One more rule\n`);
  });

  test('a file someone saves while gbrain is still staging its version is not overwritten', () => {
    const { w, path } = workspace(RULES), real = fs.openSync, mine = `${RULES}One more rule\n`;
    spies.push(spyOn(fs, 'openSync').mockImplementation(((target: string, ...rest: ['wx', number]) => {
      if (target.startsWith(`${path}.tmp-`)) writeFileSync(path, mine);
      return real(target, ...rest);
    }) as typeof fs.openSync));
    const r = patchManagedDurabilityBlock(w, 'default', false);
    while (spies.length) spies.pop()!.mockRestore();
    same(path, mine);
    expect(r.detail).toContain('changed while gbrain was editing it');
    expect(readdirSync(w).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  test('a read-only file is not replaced', () => {
    if (process.getuid?.() === 0) return; // root ignores modes
    const { w, path } = workspace(RULES);
    chmodSync(path, 0o444);
    expect(patchManagedDurabilityBlock(w, 'default', false).status).toBe('needs_attention');
    same(path, RULES);
    expect(fs.statSync(path).mode & 0o777).toBe(0o444);
  });

  test('a file rewritten by root stays the user\'s, and only the staged file itself is changed', () => {
    const { w, path } = workspace(RULES), { uid, gid } = fs.statSync(path), other = join(w, 'other'), real = fs.openSync;
    put(other, 'other\n');
    chmodSync(other, 0o600);
    const chown = spyOn(fs, 'fchownSync').mockImplementation(() => {});
    spies.push(chown, spyOn(process, 'getuid' as never).mockImplementation((() => 0) as never), spyOn(fs, 'statSync').mockImplementation((() => ({ uid: uid || 1000, gid, mode: 0o644 })) as never),
      spyOn(fs, 'openSync').mockImplementation(((target: string, ...rest: ['wx', number]) => {
        const fd = real(target, ...rest);
        fs.renameSync(target, `${target}.moved`);
        fs.symlinkSync(other, target);
        return fd;
      }) as typeof fs.openSync));
    openUserFile(path).write('gbrain\n');
    const calls = [...chown.mock.calls];
    while (spies.length) spies.pop()!.mockRestore();
    expect(calls).toEqual([[expect.any(Number), uid || 1000, gid]]);
    expect(fs.statSync(other).mode & 0o777).toBe(0o600);
    same(other, 'other\n');
  });

  test('gbrain skillpack migrate-fence keeps the rows after a broken "Installed by gbrain" reminder', () => {
    const rest = `<!-- Installed by gbrain 0.5\n${ROW}<!-- my note -->\n`;
    const { w, path } = workspace(`${RULES}<!-- gbrain:skillpack:begin -->\n${rest}<!-- gbrain:skillpack:end -->\n`);
    expect(runMigrateFence({ targetWorkspace: w }).status).toBe('fence_stripped');
    expect(readFileSync(path, 'utf8')).toContain(rest);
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

  test('a CLAUDE.md with the codex block, or gbrain\'s own output that the user changed, is not replaced', async () => {
    const cwd = tempDir('gbrain-user-compile-'), path = join(cwd, 'CLAUDE.md'), whole = ['--target', 'claude-code', '--out', 'CLAUDE.md'];
    expect((await compile(cwd, '--target', 'codex', '--out', 'CLAUDE.md')).code).toBe(0);
    const block = readFileSync(path, 'utf8') + NOTES;
    put(path, block);
    const r = await compile(cwd, ...whole);
    same(path, block);
    expect(r.text).toContain('was not written by gbrain compile-context');
    rmSync(path);
    expect((await compile(cwd, ...whole)).code).toBe(0);
    const own = readFileSync(path, 'utf8'), second = own.indexOf('\n') + 1;
    for (const edited of [own + NOTES, own.slice(0, second) + NOTES + own.slice(second)]) {
      put(path, edited);
      const again = await compile(cwd, ...whole);
      same(path, edited);
      expect(again.code).toBe(2);
      expect(again.text).toContain('was changed after gbrain compile-context wrote it');
    }
    put(path, own);
    expect((await compile(cwd, ...whole)).code).toBe(0);
  }, 60_000);

  test('hermes --include-core refuses a .hermes.md the user wrote before it hides the file from Git', async () => {
    const cwd = tempDir('gbrain-user-compile-'), exclude = join(cwd, '.git', 'info', 'exclude');
    expect(Bun.spawnSync(['git', 'init', '-q', cwd]).exitCode).toBe(0);
    put(join(cwd, '.hermes.md'), NOTES);
    const before = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    expect((await compile(cwd, '--target', 'hermes', '--include-core')).code).toBe(2);
    expect(existsSync(exclude) ? readFileSync(exclude, 'utf8') : '').toBe(before);
    same(join(cwd, '.hermes.md'), NOTES);
  }, 60_000);

  test('text gbrain has no record of is kept in its own folder before the file is replaced', async () => {
    const cwd = tempDir('gbrain-user-compile-'), path = join(cwd, 'CLAUDE.md'), whole = ['--target', 'claude-code', '--out', 'CLAUDE.md'];
    expect((await compile(cwd, ...whole)).code).toBe(0);
    const edited = readFileSync(path, 'utf8') + NOTES;
    put(path, edited);
    // Nothing to remove here, so the record stays and the edit is still seen.
    expect((await compile(cwd, '--target', 'codex-global', '--remove-core', '--out', 'CLAUDE.md')).code).toBe(0);
    expect((await compile(cwd, ...whole)).code).toBe(2);
    same(path, edited);
    writeFileSync(join(cwd, '.gbrain', 'compiled-core.json'), 'damaged');
    const r = await compile(cwd, ...whole), kept = join(cwd, '.gbrain', 'replaced-files');
    expect(r.code).toBe(0);
    expect(r.text).toContain(kept);
    expect(readdirSync(kept)).toHaveLength(1);
    same(join(kept, readdirSync(kept)[0]!), edited);
    // Never over an earlier copy, whatever the clock says.
    const copy = join(kept, readdirSync(kept)[0]!), file = openUserFile(path);
    expect(() => file.write('new\n', copy)).toThrow('EEXIST');
    same(copy, edited);
    expect(readFileSync(path, 'utf8')).toBe(file.text);
  }, 60_000);

  test('markers inside a compiled page do not wedge the next run, however they are written', () => {
    const page = `a\n${COMPILED_BLOCK_END} \n ${COMPILED_BLOCK_BEGIN}\nsee \`${COMPILED_BLOCK_END}\`\nz`, first = spliceCompiledBlock(NOTES, page);
    expect(spliceCompiledBlock(first, page)).toBe(first);
    expect(spliceCompiledBlock(first, 'new')).toBe(`${NOTES}${COMPILED_BLOCK_BEGIN}\nnew\n${COMPILED_BLOCK_END}\n`);
  });

  for (const [damage, first] of [['a space after it', `${COMPILED_BLOCK_END} `], ['a space before it', ` ${COMPILED_BLOCK_END}`], ['a quote sign before it', `> ${COMPILED_BLOCK_END}`]] as const) test(`codex refuses AGENTS.md whose first end marker has ${damage}`, async () => {
    const cwd = tempDir('gbrain-user-compile-'), path = join(cwd, 'codex', 'AGENTS.md');
    const text = `\uFEFF${COMPILED_BLOCK_BEGIN}\nold\n${first}\n${NOTES}${COMPILED_BLOCK_END}\n`;
    put(path, text);
    for (const args of [[], ['--remove-core']]) {
      const r = await compile(cwd, '--target', 'codex-global', ...args);
      same(path, text);
      expect(r.code).toBe(2);
    }
  }, 60_000);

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
