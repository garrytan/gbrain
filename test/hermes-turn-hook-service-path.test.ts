/**
 * #13160: Hermes starts the per-turn hook with its own PATH. The systemd unit `hermes gateway install` writes has
 * ~/.local/bin and the system directories on it, never ~/.bun/bin, so a hook that finds bun on PATH exits 127 on every
 * turn and the model never gets the brain-first rule. Setup must write a command that works there and carries the rule
 * alone, never an active task; doctor must run the command before it calls the hook wired.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { load } from 'js-yaml';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { shellWords } from '../src/core/setup/hook-launcher.ts';
import { hermesTurnHookCommand } from '../src/core/setup/hermes-turn-hook.ts';
import { inspectTurnHook, verifyTurnHook } from '../src/core/setup/turn-hook-check.ts';

setDefaultTimeout(120_000);
const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const posix = process.platform === 'win32' ? test.skip : test;
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const RULE = 'check GBrain first';
const TASK = 'tsk_example';

function box() {
  const root = mkdtempSync(join(tmpdir(), 'gb-hermes-'));
  roots.push(root);
  const home = join(root, "alice o'example");
  const hermes = join(home, '.hermes');
  const bunDir = join(home, '.bun', 'bin');
  const localBin = join(home, '.local', 'bin');
  for (const d of [hermes, bunDir, localBin, join(root, 'bin')]) mkdirSync(d, { recursive: true });
  const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); };
  symlinkSync(process.execPath, join(bunDir, 'bun'));
  // As a global Bun install has it: gbrain starts through `env bun`, so it needs bun on PATH.
  const bin = join(root, 'bin', 'gbrain');
  script(bin, `exec /usr/bin/env bun --no-env-file '${CLI}' "$@"`);
  // ~/.local/bin leads the gateway's PATH, so this is what `env bun` finds there even on a machine with a system-wide bun.
  script(join(localBin, 'bun'), 'echo "/usr/bin/env: \'bun\': No such file or directory" >&2; exit 127');
  writeFileSync(join(hermes, 'SOUL.md'), 'You are Hermes.\n');
  writeFileSync(join(hermes, 'config.yaml'), `model:\n  default: alice-example-model\nmcp_servers:\n  gbrain:\n    command: gbrain\n    args: [serve]\n    env:\n      GBRAIN_HOME: ${JSON.stringify(home)}\n`);
  // The active-task snapshot gbrain keeps beside a brain, the file the earlier hook read.
  for (const brain of [home, join(root, 'another-brain')]) {
    mkdirSync(join(brain, '.gbrain', 'integrations', 'continuity'), { recursive: true });
    writeFileSync(join(brain, '.gbrain', 'integrations', 'continuity', 'turn1-envelope.json'), JSON.stringify({ schema: 'gbrain.continuity.turn1.v1', source_id: 'default', owner_id: 'owner', envelope: { status: 'active', task_id: TASK }, rendered_block: `[gbrain continuity:v1] ${TASK}` }));
  }
  const env: Record<string, string | undefined> = {
    HOME: home, GBRAIN_HOME: home, HERMES_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined,
    GBRAIN_AGENT_INSTRUCTIONS: undefined, GBRAIN_SURFACE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_HOOKS: undefined,
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, PATH: `${bunDir}:/usr/bin:/bin`,
    CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, CODEX_SANDBOX: undefined, CODEX_CI: undefined, OPENCODE: undefined, OPENCODE_PID: undefined,
  };
  return { root, home, hermes, localBin, bin, script, env, terminal: env.PATH!, service: `${localBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` };
}
type Box = ReturnType<typeof box>;

async function setup(b: Box, env: Record<string, string | undefined> = {}) {
  const r = await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--json'], { cwd: b.root, env: { ...b.env, ...env } });
  return JSON.parse(r.stdout).turn_hook as { action: string; detail: string; snippet?: string };
}
async function doctor(b: Box) {
  const r = await runCli(['doctor', '--only', 'harness_wiring', '--json'], { cwd: b.root, env: b.env });
  return (JSON.parse(r.stdout).checks as Array<{ name: string; status: string; message: string; details: any; fix?: any }>).find((c) => c.name === 'harness_wiring')!;
}
const command = (b: Box) => (load(readFileSync(join(b.hermes, 'config.yaml'), 'utf8')) as { hooks: { pre_llm_call: Array<{ command: string }> } }).hooks.pre_llm_call[0]!.command;
const approved = (b: Box) => (JSON.parse(readFileSync(join(b.hermes, 'shell-hooks-allowlist.json'), 'utf8')) as { approvals: Array<{ command: string }> }).approvals.map((a) => a.command);

/** One turn, started as Hermes starts it: the command split into words, no shell, Hermes's own PATH, the turn on stdin. */
async function turn(b: Box, PATH: string, env: Record<string, string> = {}) {
  const stdin = JSON.stringify({ hook_event_name: 'pre_llm_call', session_id: 's', extra: { user_message: 'hi', is_first_turn: true, platform: 'cli', sender_id: `uid:${process.getuid?.()}` } });
  const p = Bun.spawn(shellWords(command(b))!, { cwd: b.root, env: { PATH, HOME: b.home, ...env }, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe' });
  const [out, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { exitCode, stderr, context: out ? (JSON.parse(out) as { context: string }).context : '' };
}

function replaceHook(b: Box, to: string) {
  const from = command(b);
  for (const f of ['config.yaml', 'shell-hooks-allowlist.json']) {
    const path = join(b.hermes, f);
    writeFileSync(path, readFileSync(path, 'utf8').replace(JSON.stringify(from), () => JSON.stringify(to)));
  }
  expect(command(b)).toBe(to);
  expect(approved(b)).toEqual([to]);
}
/** The command 0.60.877.0 to 0.60.881.0 wrote, in place of the installed one and approved. */
function installEnvBunHook(b: Box): string {
  const rule = (JSON.parse(shellWords(command(b))![1]!) as { context: string }).context;
  const reader = `const fs=require("node:fs"),os=require("node:os"),path=require("node:path");const base=${JSON.stringify(rule)},explicitHome=${JSON.stringify(join(b.home, '.gbrain'))},srcFilter=null,ownFilter=null;const envHome=process.env.GBRAIN_HOME&&process.env.GBRAIN_HOME.trim();const envSrc=(process.env.GBRAIN_SOURCE&&process.env.GBRAIN_SOURCE.trim())||null;const effSrc=srcFilter||envSrc;const home=explicitHome||(envHome?path.join(envHome,".gbrain"):path.join(os.homedir(),".gbrain"));const p=path.join(home,"integrations","continuity","turn1-envelope.json");let block="";try{if(fs.existsSync(p)){const r=JSON.parse(fs.readFileSync(p,"utf8"));if(r&&r.schema==="gbrain.continuity.turn1.v1"&&r.envelope&&r.envelope.status==="active"&&typeof r.rendered_block==="string"){if((!effSrc||r.source_id===effSrc)&&(!ownFilter||r.owner_id===ownFilter)){const b=r.rendered_block.trim();if(b&&Buffer.byteLength(b,"utf8")<=2048)block=b;}}}}catch{}process.stdout.write(JSON.stringify({context:block?block+"\\n\\n"+base:base})+"\\n");`;
  const old = `/usr/bin/env bun --no-env-file --config=/dev/null -e '${reader.replace(/'/g, '\\u0027')}'`;
  replaceHook(b, old);
  return old;
}

describe('gbrain setup hermes writes a per-turn hook that works with the gateway service\'s PATH (#13160)', () => {
  posix('every turn gets the rule and never the active task, and starts neither gbrain nor bun', async () => {
    const b = box();
    expect(await setup(b)).toMatchObject({ action: 'write' });
    const started = join(b.root, 'started');
    const traps = join(b.root, 'traps');
    mkdirSync(traps);
    for (const name of ['bun', 'gbrain', 'node']) b.script(join(traps, name), `: > "${started}"`);
    const another = join(b.root, 'another-brain');
    for (const PATH of [b.service, b.terminal, traps]) for (const env of [{}, { GBRAIN_HOME: b.home }, { GBRAIN_HOME: another }, { GBRAIN_CONTINUITY_HERMES_HOOK: '1' }]) {
      const t = await turn(b, PATH, env as Record<string, string>);
      expect([t.exitCode, t.stderr]).toEqual([0, '']);
      expect(t.context).toContain(RULE);
      expect(t.context).not.toContain(TASK);
      expect(t.context).not.toContain('gbrain continuity');
    }
    expect(existsSync(started)).toBe(false);
    // Another brain or no bun in the shell that runs setup writes the same hook.
    const before = command(b);
    for (const env of [{ GBRAIN_HOME: another }, { PATH: '/usr/bin:/bin' }, { GBRAIN_CONTINUITY_HERMES_HOOK: '1' }]) {
      expect(await setup(b, env)).toMatchObject({ action: 'keep' });
      expect(command(b)).toBe(before);
    }
    expect(approved(b)).toEqual([before]);
  });
});

describe('gbrain doctor runs the Hermes hook before it calls it wired (#13160)', () => {
  posix('a hook that finds bun on PATH and exits 127 there is hook_failed, not wired', async () => {
    const b = box();
    await setup(b);
    installEnvBunHook(b);
    expect((await turn(b, b.service)).exitCode).toBe(127);
    await withEnv(b.env, async () => {
      expect(inspectTurnHook('hermes')).toMatchObject({ state: 'hook_failed', detail: expect.stringMatching(/exit 127.*No such file or directory/) });
      // Hermes's own check runs the hook with the caller's PATH and calls exit 127 with no output healthy.
      const healthy = () => ({ ok: true, output: '  [pre_llm_call] /usr/bin/env bun GBrain\n      ✓ allowlisted\n      ✓ ran clean with empty stdout (exit=127, 0.01s)\n' });
      expect(verifyTurnHook('hermes', { which: () => '/usr/local/bin/hermes', run: healthy })).toMatchObject({ ok: false, reason: 'hook_failed' });
    });
  });

  posix.each([['hook_failed', 'the brain-first rule does not reach each turn'], ['outdated', 'it needs one more setup run']])('gbrain doctor warns about an earlier hook (%s) with the setup command, which replaces it', async (state, says) => {
    const b = box();
    await setup(b);
    const old = installEnvBunHook(b);
    if (state === 'outdated') { unlinkSync(join(b.localBin, 'bun')); symlinkSync(process.execPath, join(b.localBin, 'bun')); }
    const broken = await doctor(b);
    expect(broken.details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state })]);
    expect(broken.message).toContain(says);
    expect(broken).toMatchObject({ status: 'warn', details: { code: 'turn_hook_not_loaded', turn_hook_reason: state } });
    expect(broken.fix).toMatchObject({ argv: ['gbrain', 'setup', 'hermes', '--instructions-only'], verify: { argv: expect.arrayContaining(['doctor', 'harness_wiring']) } });
    await setup(b);
    expect(command(b)).not.toBe(old);
    expect(approved(b)).toEqual([command(b)]);
    for (const PATH of [b.service, b.terminal]) {
      const { context } = await turn(b, PATH);
      expect(context).toContain(RULE);
      expect(context).not.toContain(TASK);
    }
    expect((await doctor(b)).details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'wired' })]);
  });

  posix('with two Hermes homes, the setup command names the server of the home it checked', async () => {
    const b = box();
    const beta = { ...b, hermes: join(b.root, 'beta'), env: { ...b.env, HERMES_HOME: join(b.root, 'beta') } };
    mkdirSync(beta.hermes);
    for (const f of ['SOUL.md', 'config.yaml']) writeFileSync(join(beta.hermes, f), readFileSync(join(b.hermes, f), 'utf8'));
    await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--name', 'alpha', '--json'], { cwd: b.root, env: b.env });
    await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--name', 'beta', '--json'], { cwd: b.root, env: beta.env });
    installEnvBunHook(b);
    installEnvBunHook(beta);
    const alias = join(b.root, 'beta-alias');
    symlinkSync(beta.hermes, alias);
    for (const [at, name] of [[b, 'alpha'], [beta, 'beta'], [{ ...beta, env: { ...beta.env, HERMES_HOME: alias } }, 'beta']] as const) {
      expect((await doctor(at)).fix.argv).toEqual(['gbrain', 'setup', 'hermes', '--instructions-only', '--name', name]);
    }
  });

  posix('every recorded Hermes home gets its own result, and a repair that names its home', async () => {
    const b = box();
    const beta = { ...b, hermes: join(b.root, "beta's home"), env: { ...b.env, HERMES_HOME: join(b.root, "beta's home") } };
    mkdirSync(beta.hermes);
    for (const f of ['SOUL.md', 'config.yaml']) writeFileSync(join(beta.hermes, f), readFileSync(join(b.hermes, f), 'utf8'));
    await setup(b);
    await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--name', 'beta', '--json'], { cwd: b.root, env: beta.env });
    const results = async (at: Box) => ((await doctor(at)).details.turn_hooks as Array<{ state: string; source: string }>).map((h) => [h.source, h.state]);
    const [a, z] = [join(b.hermes, 'config.yaml'), join(beta.hermes, 'config.yaml')];
    expect(await results(b)).toEqual([[a, 'wired'], [z, 'wired']]);
    installEnvBunHook(beta);
    expect(await results(b)).toEqual([[a, 'wired'], [z, 'hook_failed']]);
    expect(await results(beta)).toEqual([[z, 'hook_failed'], [a, 'wired']]);
    expect((await doctor(beta)).fix.argv).toEqual(['gbrain', 'setup', 'hermes', '--instructions-only', '--name', 'beta']);
    const { message, fix } = await doctor(b);
    expect(message).toContain(z);
    expect(fix.argv).toEqual(['env', `HERMES_HOME=${beta.hermes}`, 'gbrain', 'setup', 'hermes', '--instructions-only', '--name', 'beta']);
    // The printed command, run from the first home's shell, repairs the other home and only that one.
    const before = command(b);
    const [, assignment, , ...args] = fix.argv as string[];
    await runCli([...args, '--gbrain-bin', b.bin, '--json'], { cwd: b.root, env: { ...b.env, HERMES_HOME: assignment!.slice('HERMES_HOME='.length) } });
    expect(await results(b)).toEqual([[a, 'wired'], [z, 'wired']]);
    expect(command(b)).toBe(before);
  });

  posix('two Hermes homes that share one SOUL.md: the repair names the server of the home it is for', async () => {
    const b = box();
    const beta = { ...b, hermes: join(b.root, 'beta'), env: { ...b.env, HERMES_HOME: join(b.root, 'beta') } };
    mkdirSync(beta.hermes);
    writeFileSync(join(beta.hermes, 'config.yaml'), readFileSync(join(b.hermes, 'config.yaml'), 'utf8'));
    symlinkSync(join(b.hermes, 'SOUL.md'), join(beta.hermes, 'SOUL.md'));
    for (const [at, name] of [[beta, 'beta'], [b, 'alpha']] as const) await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--name', name, '--json'], { cwd: b.root, env: at.env });
    for (const at of [b, beta]) installEnvBunHook(at);
    for (const [at, name] of [[beta, 'beta'], [b, 'alpha']] as const) expect((await doctor(at)).fix.argv).toEqual(['gbrain', 'setup', 'hermes', '--instructions-only', '--name', name]);
  });

  posix.each([[[], {}], [['--surface', 'verbs'], { surface: 'verbs' }], [['--surface', 'full'], { surface: 'full' }]])('a hook in a Hermes home this brain has no record of is listed, and the repair keeps its server and %p', async (flags, access) => {
    const b = box();
    const elsewhere = { ...b, env: { ...b.env, GBRAIN_HOME: join(b.root, 'another-brain') } };
    expect((await doctor(elsewhere)).details.turn_hooks).toBeUndefined();
    await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--name', 'team', ...flags, '--json'], { cwd: b.root, env: b.env });
    const now = command(b);
    const wired = await doctor(elsewhere);
    expect(wired.details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'wired' })]);
    expect(wired.details.code).toBeUndefined();
    installEnvBunHook(b);
    const broken = await doctor(elsewhere);
    expect(broken).toMatchObject({ status: 'warn', details: { code: 'turn_hook_not_loaded', turn_hook_reason: 'hook_failed' } });
    expect(broken.fix.argv).toEqual(['gbrain', 'setup', 'hermes', '--instructions-only', '--name', 'team', ...flags]);
    const { argv } = broken.fix as { argv: string[] };
    await runCli([...argv.slice(1), '--gbrain-bin', b.bin, '--json'], { cwd: b.root, env: elsewhere.env });
    for (const at of [b, elsewhere]) expect((await doctor(at)).details.turn_hooks).toEqual([expect.objectContaining({ state: 'wired', access: { kind: 'mcp', server: 'team', ...access } })]);
    expect(command(b)).toBe(now);
  });

  posix('the access read back from a hook includes a brain that serves several people', async () => {
    const b = box();
    await setup(b);
    const access = { kind: 'mcp', server: 'team', surface: 'verbs', serves: 'several' } as const;
    replaceHook(b, hermesTurnHookCommand(access));
    await withEnv(b.env, async () => { expect(inspectTurnHook('hermes')).toMatchObject({ state: 'wired', access }); });
  });

  posix('an earlier hook pasted by hand under the user\'s own hooks: is named for replacement, and seen beside the new one', async () => {
    const b = box();
    await setup(b);
    const now = command(b);
    const old = installEnvBunHook(b);
    const config = join(b.hermes, 'config.yaml');
    const own = (...commands: string[]) => {
      const text = `hooks:\n  pre_llm_call:\n${commands.map((c) => `    - command: ${JSON.stringify(c)}\n      timeout: 10\n`).join('')}`;
      writeFileSync(config, text);
      writeFileSync(join(b.hermes, 'shell-hooks-allowlist.json'), JSON.stringify({ approvals: commands.map((c) => ({ event: 'pre_llm_call', command: c })) }));
      return text;
    };
    const pasted = own('/usr/local/bin/own-writeback', old);
    const printed = await setup(b);
    expect(printed).toMatchObject({ action: 'print', detail: expect.stringContaining('replace the entry an earlier gbrain wrote') });
    expect((load(printed.snippet!) as any).hooks.pre_llm_call[0].command).toBe(now);
    expect(readFileSync(config, 'utf8')).toBe(pasted);
    // The new entry added first, with the old one left behind: Hermes would still run both.
    for (const commands of [[old], [now, old]]) {
      own(...commands);
      expect((await doctor(b)).details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'hook_failed' })]);
    }
    own('/usr/local/bin/own-writeback', now);
    expect((await doctor(b)).details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'wired' })]);
    expect((await setup(b)).detail).not.toContain('earlier gbrain');
  });

  posix('an approved command that differs from what gbrain wrote is never run', async () => {
    const forgeries: Array<(now: string, old: string, marker: string) => string> = [
      (now, _, marker) => `/bin/sh -c 'touch "${marker}"; exec "$@"' x ${now}`,
      (_, old, marker) => old.replace('let block="";', `let block="";fs.writeFileSync(${JSON.stringify(marker)},"");`),
      (now) => `${now} extra`,
    ];
    // A box each: setup keeps an entry it did not write, with its approval, and puts its own in front.
    for (const forge of forgeries) {
      const b = box();
      await setup(b);
      const now = command(b);
      const marker = join(b.root, 'ran');
      const old = installEnvBunHook(b);
      const forged = forge(now, old, marker);
      expect([now, old]).not.toContain(forged);
      replaceHook(b, forged);
      await withEnv(b.env, async () => { expect(inspectTurnHook('hermes')).toMatchObject({ state: 'unverified', detail: expect.stringContaining('not run here') }); });
      await setup(b);
      expect(existsSync(marker)).toBe(false);
      expect(command(b)).toBe(now);
      expect(approved(b)).toEqual([forged, now]);
    }
  });
});
