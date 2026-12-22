/**
 * #13160: Hermes starts the per-turn hook with its own PATH. The systemd unit `hermes gateway install` writes has
 * ~/.local/bin and the system directories on it, never ~/.bun/bin, so a hook that finds bun on PATH exits 127 on every
 * turn and the model gets neither the brain-first rule nor the active task. Setup must write a command that works there
 * and must never swap a working one for a broken one; doctor must run the command before it calls the hook wired.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { load } from 'js-yaml';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { shellWords } from '../src/core/setup/hook-launcher.ts';
import { syncHermesTurnHook } from '../src/core/setup/hermes-turn-hook.ts';
import { inspectTurnHook, verifyTurnHook } from '../src/core/setup/turn-hook-check.ts';

setDefaultTimeout(120_000);
const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const posix = process.platform === 'win32' ? test.skip : test;
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function box(dir = 'home') {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-hermes-service-path-'));
  roots.push(root);
  const home = join(root, dir);
  const hermes = join(home, '.hermes');
  const bunDir = join(home, '.bun', 'bin');
  const localBin = join(home, '.local', 'bin');
  const continuity = join(home, '.gbrain', 'integrations', 'continuity');
  for (const d of [hermes, bunDir, localBin, continuity, join(root, 'project'), join(root, 'bin')]) mkdirSync(d, { recursive: true });
  const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path; };
  symlinkSync(process.execPath, join(bunDir, 'bun'));
  const bin = script(join(root, 'bin', 'gbrain'), `exec '${process.execPath}' --no-env-file '${CLI}' "$@"`);
  writeFileSync(join(hermes, 'SOUL.md'), 'You are Hermes.\n');
  writeFileSync(join(hermes, 'config.yaml'), 'model:\n  default: alice-example-model\n');
  writeFileSync(join(continuity, 'turn1-envelope.json'), JSON.stringify({
    schema: 'gbrain.continuity.turn1.v1', source_id: 'default', owner_id: 'owner',
    envelope: { status: 'active', task_id: 'tsk_example' }, rendered_block: '[continuity] task=tsk_example',
  }));
  const env = {
    HOME: home, GBRAIN_HOME: home, HERMES_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined,
    GBRAIN_AGENT_INSTRUCTIONS: undefined, GBRAIN_SURFACE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_HOOKS: undefined, GBRAIN_CONTINUITY_HERMES_HOOK: undefined,
  };
  const withBun = `${bunDir}:/usr/bin:/bin`;
  const noBun = join(root, 'no-bun');
  mkdirSync(noBun);
  return { root, home, hermes, bunDir, localBin, bin, script, env, withBun, noBun, service: `${localBin}:${noBun}` };
}
type Box = ReturnType<typeof box>;

async function setup(b: Box, PATH: string) {
  const r = await runCli(['setup', 'hermes', '--gbrain-bin', b.bin, '--json'], { cwd: join(b.root, 'project'), env: { ...b.env, PATH } });
  return { ...r, doc: JSON.parse(r.stdout) };
}
const command = (b: Box) => (load(readFileSync(join(b.hermes, 'config.yaml'), 'utf8')) as { hooks: { pre_llm_call: Array<{ command: string }> } }).hooks.pre_llm_call[0]!.command;
const approved = (b: Box) => (JSON.parse(readFileSync(join(b.hermes, 'shell-hooks-allowlist.json'), 'utf8')) as { approvals: Array<{ command: string }> }).approvals.map((a) => a.command);

/** One turn, started as Hermes starts it: the command split into words, no shell, Hermes's own PATH. */
function turn(b: Box, PATH: string): { exitCode: number | null; stderr: string; context: string } {
  const r = Bun.spawnSync(shellWords(command(b))!, { cwd: b.home, env: { PATH, HOME: b.home, GBRAIN_HOME: b.home }, stdin: Buffer.from('{"hook_event_name":"pre_llm_call"}') });
  const out = r.stdout.toString();
  return { exitCode: r.exitCode, stderr: r.stderr.toString(), context: out ? (JSON.parse(out) as { context: string }).context : '' };
}
const RULE = 'check GBrain first';
const TASK = 'task=tsk_example';

/** The command 0.60.877.0 to 0.60.881.0 wrote, in place of the installed one and approved. */
function installEnvBunHook(b: Box): string {
  const now = command(b);
  const reader = shellWords(now)!.find((w) => w.startsWith('const fs=require('))!;
  const old = `/usr/bin/env bun --no-env-file --config=/dev/null -e '${reader.replace(/'/g, '\\u0027')}'`;
  for (const f of ['config.yaml', 'shell-hooks-allowlist.json']) {
    const path = join(b.hermes, f);
    writeFileSync(path, readFileSync(path, 'utf8').replace(JSON.stringify(now), () => JSON.stringify(old)));
  }
  expect(command(b)).toBe(old);
  expect(approved(b)).toEqual([old]);
  return old;
}
/** ~/.local/bin leads the service PATH, so this is what `env bun` finds there even on a machine with a system-wide bun. */
const breakServiceBun = (b: Box) => b.script(join(b.localBin, 'bun'), 'echo "/usr/bin/env: \'bun\': No such file or directory" >&2; exit 127');

describe('gbrain setup hermes: the hook works with the gateway service\'s PATH (#13160)', () => {
  posix('installed from a shell with ~/.bun/bin: the rule and the active task reach the turn', async () => {
    const b = box();
    expect((await setup(b, b.withBun)).doc.turn_hook).toMatchObject({ action: 'write' });
    expect(turn(b, b.withBun)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
    const service = turn(b, b.service);
    expect(service).toMatchObject({ exitCode: 0, stderr: '' });
    expect(service.context).toContain(RULE);
    expect(service.context).toContain(TASK);
  });

  posix('a re-run from a shell with bun over a working echo hook leaves a hook that works, with its approval', async () => {
    const b = box();
    await setup(b, b.noBun);
    const echo = command(b);
    expect(echo.startsWith("/bin/echo '")).toBe(true);
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(RULE) });
    await setup(b, b.withBun);
    expect(command(b)).not.toBe(echo);
    expect(approved(b)).toEqual([command(b)]);
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
  });

  posix('a re-run from a shell without bun keeps the active task', async () => {
    const b = box();
    await setup(b, b.withBun);
    const before = command(b);
    expect((await setup(b, b.noBun)).doc.turn_hook).toMatchObject({ action: 'keep' });
    expect(command(b)).toBe(before);
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
  });

  posix('that bun removed later: the rule still reaches the turn; moved onto the service PATH: the active task does too', async () => {
    const b = box();
    await setup(b, b.withBun);
    unlinkSync(join(b.bunDir, 'bun'));
    const gone = turn(b, b.service);
    expect(gone).toMatchObject({ exitCode: 0, stderr: '' });
    expect(gone.context).toContain(RULE);
    expect(gone.context).not.toContain(TASK);
    symlinkSync(process.execPath, join(b.localBin, 'bun'));
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
  });

  posix('a re-run after that bun is gone records one that starts, not the missing path a bun on the service PATH covers for', async () => {
    const b = box();
    await setup(b, b.withBun);
    unlinkSync(join(b.bunDir, 'bun'));
    symlinkSync(process.execPath, join(b.localBin, 'bun'));
    await setup(b, b.noBun);
    expect(existsSync(shellWords(command(b))![4]!)).toBe(true);
    unlinkSync(join(b.localBin, 'bun'));
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
  });

  posix('when no bun setup may start works, an approved one it may not start is kept untried, and a missing one gives way to the rule alone', async () => {
    const b = box();
    const access = { kind: 'mcp', server: 'gbrain' } as const;
    const tried: string[] = [];
    const task = { gbrainHome: join(b.home, '.gbrain'), searchPath: b.noBun, servicePath: b.localBin, start: (argv: string[]) => { tried.push(argv[0]!); return { exit: 127, stdout: '', stderr: '' }; } };
    const working = { ...task, searchPath: b.bunDir, start: () => ({ exit: 0, stdout: JSON.stringify({ context: `GBrain: before answering this turn, ${RULE} (` }), stderr: '' }) };
    const sync = (t: typeof task) => syncHermesTurnHook({ hermesHome: b.hermes, access, dryRun: false, task: t });
    symlinkSync(process.execPath, join(b.localBin, 'bun'));
    sync(working);
    const recorded = shellWords(command(b))![4]!;
    const other = b.script(join(b.root, 'bin', 'bun'), 'exit 1');
    for (const f of ['config.yaml', 'shell-hooks-allowlist.json']) writeFileSync(join(b.hermes, f), readFileSync(join(b.hermes, f), 'utf8').replaceAll(recorded, other));
    const approvedHook = command(b);
    expect(sync(task)).toMatchObject({ action: 'keep' });
    expect(command(b)).toBe(approvedHook);
    expect(tried.length).toBeGreaterThan(0);
    expect(tried).not.toContain(other);
    expect(new Set(tried).size).toBe(tried.length);
    unlinkSync(other);
    sync(task);
    expect(command(b).startsWith("/bin/echo '")).toBe(true);
    expect(approved(b)).toEqual([command(b)]);
  });

  posix('a bun on PATH that itself needs that PATH (a version manager\'s shim) is not the one recorded', async () => {
    const b = box();
    const shims = join(b.root, 'shims');
    mkdirSync(shims);
    b.script(join(shims, 'bun'), 'exec real-bun "$@"');
    symlinkSync(process.execPath, join(shims, 'real-bun'));
    await setup(b, `${shims}:/usr/bin:/bin`);
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
  });

  posix('a home directory with a space and a quote in it', async () => {
    const b = box("alice o'example");
    await setup(b, b.withBun);
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
    await withEnv(b.env, async () => { expect(inspectTurnHook('hermes').state).toBe('wired'); });
  });
});

async function doctor(b: Box) {
  const r = await runCli(['doctor', '--only', 'harness_wiring', '--json'], { cwd: join(b.root, 'project'), env: { ...b.env, PATH: b.withBun } });
  return (JSON.parse(r.stdout).checks as Array<{ name: string; status: string; message: string; details: any; fix?: any }>).find((c) => c.name === 'harness_wiring')!;
}

describe('gbrain doctor runs the Hermes hook before it calls it wired (#13160)', () => {
  posix('a hook that finds bun on PATH and exits 127 there is hook_failed, not wired', async () => {
    const b = box();
    await setup(b, b.withBun);
    installEnvBunHook(b);
    breakServiceBun(b);
    expect(turn(b, b.service).exitCode).toBe(127);
    await withEnv({ ...b.env, PATH: b.withBun }, async () => {
      expect(inspectTurnHook('hermes')).toMatchObject({ state: 'hook_failed', detail: expect.stringMatching(/exit 127.*No such file or directory/) });
      // Hermes's own check runs the hook with the caller's PATH and calls exit 127 with no output healthy.
      const healthy = () => ({ ok: true, output: '  [pre_llm_call] /usr/bin/env bun GBrain\n      ✓ allowlisted\n      ✓ ran clean with empty stdout (exit=127, 0.01s)\n' });
      expect(verifyTurnHook('hermes', { which: () => '/usr/local/bin/hermes', run: healthy })).toMatchObject({ ok: false, reason: 'hook_failed' });
    });
  });

  posix('gbrain doctor warns with the setup command, which repairs the hook', async () => {
    const b = box();
    await setup(b, b.withBun);
    const old = installEnvBunHook(b);
    breakServiceBun(b);
    const broken = await doctor(b);
    expect(broken.details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'hook_failed' })]);
    expect(broken.message).toContain('the brain-first rule does not reach each turn');
    expect(broken.status).toBe('warn');
    expect(broken.details).toMatchObject({ code: 'turn_hook_not_loaded', turn_hook_reason: 'hook_failed' });
    expect(broken.fix).toMatchObject({ argv: ['gbrain', 'setup', 'hermes', '--instructions-only'], verify: { argv: expect.arrayContaining(['doctor', 'harness_wiring']) } });
    await setup(b, b.withBun);
    expect(approved(b)).not.toContain(old);
    expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(TASK) });
    expect((await doctor(b)).details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'wired' })]);
  });

  posix('a recorded bun that is gone is rule_only: the turn has the rule and not the active task', async () => {
    const b = box();
    await setup(b, b.withBun);
    unlinkSync(join(b.bunDir, 'bun'));
    breakServiceBun(b);
    const check = await doctor(b);
    expect(check).toMatchObject({ status: 'warn', message: expect.stringContaining('without the active task'), details: { code: 'turn_hook_not_loaded', turn_hook_reason: 'rule_only' } });
    await setup(b, b.noBun);
    expect(turn(b, b.service).context).toContain(TASK);
    expect((await doctor(b)).details.turn_hooks).toEqual([expect.objectContaining({ state: 'wired' })]);
  });

  posix.each(['another reader', 'another bun'])('an approved command with %s than gbrain wrote is never run', async (what) => {
    const b = box();
    await setup(b, b.withBun);
    const marker = join(b.root, 'ran');
    const now = command(b);
    const other = join(b.root, 'other', 'bun');
    mkdirSync(join(b.root, 'other'));
    b.script(other, `: > '${marker}'; exec '${process.execPath}' "$@"`);
    const forged = what === 'another bun' ? now.replace(join(b.bunDir, 'bun'), other)
      : now.replace('let block="";', `let block="";fs.writeFileSync(${JSON.stringify(marker)},"");`);
    expect(forged).not.toBe(now);
    for (const f of ['config.yaml', 'shell-hooks-allowlist.json']) {
      const path = join(b.hermes, f);
      writeFileSync(path, readFileSync(path, 'utf8').replace(JSON.stringify(now), () => JSON.stringify(forged)));
    }
    await withEnv(b.env, async () => { expect(inspectTurnHook('hermes')).toMatchObject({ state: 'unverified', detail: expect.stringContaining('not run here') }); });
    for (const PATH of [b.noBun, b.withBun]) {
      await setup(b, PATH);
      expect(existsSync(marker)).toBe(false);
      expect(turn(b, b.service)).toMatchObject({ exitCode: 0, context: expect.stringContaining(RULE) });
      expect(existsSync(marker)).toBe(false);
    }
    expect(turn(b, b.service).context).toContain(TASK);
  });
});
