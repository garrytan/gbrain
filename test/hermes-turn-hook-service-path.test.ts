/**
 * #13160: Hermes starts the per-turn hook with its own PATH. The systemd unit `hermes gateway install` writes has
 * ~/.local/bin and the system directories on it, never ~/.bun/bin, so a hook that finds bun on PATH exits 127 on every
 * turn and the model gets neither the brain-first rule nor the active task. Setup must write a command that works there,
 * for the brain Hermes itself uses and only for turns that may see the task; doctor must run the command before it calls
 * the hook wired.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dump, load } from 'js-yaml';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { createTurn1SnapshotSyncer } from '../src/commands/continuity-turn1-snapshot.ts';
import { createTask } from '../src/core/continuity/store.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { shellWords } from '../src/core/setup/hook-launcher.ts';
import { inspectTurnHook, verifyTurnHook } from '../src/core/setup/turn-hook-check.ts';

setDefaultTimeout(180_000);
const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const posix = process.platform === 'win32' ? test.skip : test;
const roots: string[] = [];
const serves: Array<ReturnType<typeof Bun.spawn>> = [];
afterAll(async () => { for (const s of serves) { s.kill(); await s.exited; } for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function box(dir = 'home') {
  const root = mkdtempSync(join(tmpdir(), 'gb-hermes-'));
  roots.push(root);
  const home = join(root, dir);
  const hermes = join(home, '.hermes');
  const bunDir = join(home, '.bun', 'bin');
  const localBin = join(home, '.local', 'bin');
  const noBun = join(root, 'no-bun');
  for (const d of [hermes, bunDir, localBin, noBun, join(root, 'project'), join(root, 'bin')]) mkdirSync(d, { recursive: true });
  const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path; };
  symlinkSync(process.execPath, join(bunDir, 'bun'));
  // As a global Bun install has it: gbrain starts through `env bun`, so it needs bun on PATH.
  const bin = script(join(root, 'bin', 'gbrain'), `exec /usr/bin/env bun --no-env-file '${CLI}' "$@"`);
  writeFileSync(join(hermes, 'SOUL.md'), 'You are Hermes.\n');
  // Hermes starts the hook in the user's current directory, here a repository nobody vetted.
  writeFileSync(join(root, 'project', '.env'), 'GBRAIN_SOURCE=hijacked-source\nGBRAIN_HOOKS=0\n');
  writeFileSync(join(root, 'project', 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(root, 'project', 'preload.ts'), 'throw new Error("preloaded");\n');
  const env = {
    HOME: home, GBRAIN_HOME: home as string | undefined, HERMES_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined,
    GBRAIN_AGENT_INSTRUCTIONS: undefined, GBRAIN_SURFACE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_HOOKS: undefined, GBRAIN_CONTINUITY_HERMES_HOOK: undefined,
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
  };
  // ~/.local/bin leads the gateway's PATH, so this is what `env bun` finds there even on a machine with a system-wide bun.
  script(join(localBin, 'bun'), 'echo "/usr/bin/env: \'bun\': No such file or directory" >&2; exit 127');
  return { root, home, hermes, bunDir, localBin, bin, script, env, terminal: `${bunDir}:/usr/bin:/bin`, noBun, service: `${localBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` };
}
type Box = ReturnType<typeof box>;
type Entry = { command?: string; args?: string[]; env?: Record<string, string>; url?: string; enabled?: boolean };

/** Hermes's config.yaml with this MCP entry; the hand-written form docs/mcp/HERMES.md shows. */
function hermesConfig(b: Box, entry: Entry | null, name = 'gbrain') {
  writeFileSync(join(b.hermes, 'config.yaml'), dump({ model: { default: 'alice-example-model' }, ...(entry ? { mcp_servers: { [name]: entry } } : {}) }));
}
const entryFor = (home: string): Entry => ({ command: 'gbrain', args: ['serve', '--surface', 'full'], env: { GBRAIN_HOME: home } });

/** The brain made for `taskId`, in `home`. */
function brain(home: string, taskId: string) {
  cpSync(templates.get(taskId)!, home, { recursive: true });
  const config = join(home, '.gbrain', 'config.json');
  writeFileSync(config, readFileSync(config, 'utf8').replaceAll(templates.get(taskId)!, home));
}

const databaseOf = (home: string) => (JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string }).database_path;

/** The gbrain server Hermes keeps running for that brain, ready once its socket exists. */
async function serve(b: Box, home: string) {
  const child = Bun.spawn([process.execPath, '--no-env-file', CLI, 'serve', '--surface', 'full'], { cwd: b.root, env: { PATH: b.terminal, HOME: b.home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
  serves.push(child);
  const db = databaseOf(home);
  for (let i = 0; i < 600 && !existsSync(join(db, '.gbrain-resolve.sock')); i++) await Bun.sleep(100);
  expect(existsSync(join(db, '.gbrain-resolve.sock'))).toBe(true);
  return async () => { child.kill(); await child.exited; };
}

async function setup(b: Box, PATH: string, args: string[] = [], env: Record<string, string | undefined> = {}) {
  const r = await runCli(['setup', 'hermes', '--instructions-only', '--gbrain-bin', b.bin, '--json', ...args], { cwd: b.root, env: { ...b.env, PATH, ...env } });
  return { ...r, doc: JSON.parse(r.stdout) };
}
const command = (b: Box) => (load(readFileSync(join(b.hermes, 'config.yaml'), 'utf8')) as { hooks: { pre_llm_call: Array<{ command: string }> } }).hooks.pre_llm_call[0]!.command;
const approved = (b: Box) => (JSON.parse(readFileSync(join(b.hermes, 'shell-hooks-allowlist.json'), 'utf8')) as { approvals: Array<{ command: string }> }).approvals.map((a) => a.command);

/** What Hermes writes to the hook's stdin for a turn from its terminal client (recorded from hermes-agent b1645bc4). */
const TERMINAL = { user_message: 'hi', is_first_turn: true, model: 'm', platform: 'cli', sender_id: `uid:${process.getuid?.()}`, telemetry_schema_version: 'hermes.observer.v1', kanban_task_id: '' };
/** Python's json.dumps separators. */
const wire = (extra: object, conversation: unknown[] = []) => JSON.stringify({ hook_event_name: 'pre_llm_call', tool_name: null, tool_input: null, session_id: 's', cwd: '/', profile: 'default', extra: { conversation_history: conversation, ...extra } }, null, 1).replace(/\n */g, ' ');

/** One turn, started as Hermes starts it: the command split into words, no shell, Hermes's own PATH. */
async function turn(b: Box, PATH: string, extra: object = TERMINAL, env: Record<string, string> = {}, conversation: unknown[] = [], installed = command(b)) {
  const p = Bun.spawn(shellWords(installed)!, { cwd: join(b.root, 'project'), env: { PATH, HOME: b.home, ...env }, stdin: Buffer.from(wire(extra, conversation)), stdout: 'pipe', stderr: 'pipe' });
  const [out, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { exitCode, stderr, context: out ? (JSON.parse(out) as { context: string }).context : '' };
}
const RULE = 'check GBrain first';
const TASK = 'tsk_example';
const paths = (b: Box) => [['the gateway service\'s PATH', b.service], ['a terminal\'s PATH', b.terminal]] as const;

async function expectRuleOnly(b: Box, extra?: object, env?: Record<string, string>, conversation?: unknown[], installed?: string) {
  for (const [, PATH] of paths(b)) {
    const t = await turn(b, PATH, extra, env, conversation, installed);
    expect([t.exitCode, t.stderr]).toEqual([0, '']);
    expect(t.context).toContain(RULE);
    expect(t.context).not.toContain('tsk_');
  }
}
async function expectTask(b: Box, task = TASK) {
  for (const [, PATH] of paths(b)) {
    const t = await turn(b, PATH);
    expect([t.exitCode, t.stderr]).toEqual([0, '']);
    expect(t.context).toContain(RULE);
    expect(t.context).toContain(task);
  }
}

/** The command 0.60.877.0 to 0.60.881.0 wrote for `home`, in place of the installed one and approved. */
function installEnvBunHook(b: Box, home = b.home): string {
  const now = command(b);
  const rule = JSON.parse(shellWords(now)!.find((w) => w.startsWith('{"context":'))!).context as string;
  const reader = `const fs=require("node:fs"),os=require("node:os"),path=require("node:path");const base=${JSON.stringify(rule)},explicitHome=${JSON.stringify(join(home, '.gbrain'))},srcFilter=null,ownFilter=null;const envHome=process.env.GBRAIN_HOME&&process.env.GBRAIN_HOME.trim();const envSrc=(process.env.GBRAIN_SOURCE&&process.env.GBRAIN_SOURCE.trim())||null;const effSrc=srcFilter||envSrc;const home=explicitHome||(envHome?path.join(envHome,".gbrain"):path.join(os.homedir(),".gbrain"));const p=path.join(home,"integrations","continuity","turn1-envelope.json");let block="";try{if(fs.existsSync(p)){const r=JSON.parse(fs.readFileSync(p,"utf8"));if(r&&r.schema==="gbrain.continuity.turn1.v1"&&r.envelope&&r.envelope.status==="active"&&typeof r.rendered_block==="string"){if((!effSrc||r.source_id===effSrc)&&(!ownFilter||r.owner_id===ownFilter)){const b=r.rendered_block.trim();if(b&&Buffer.byteLength(b,"utf8")<=2048)block=b;}}}}catch{}process.stdout.write(JSON.stringify({context:block?block+"\\n\\n"+base:base})+"\\n");`;
  const old = `/usr/bin/env bun --no-env-file --config=/dev/null -e '${reader.replace(/'/g, '\\u0027')}'`;
  replaceHook(b, now, old);
  return old;
}
function replaceHook(b: Box, from: string, to: string) {
  for (const f of ['config.yaml', 'shell-hooks-allowlist.json']) {
    const path = join(b.hermes, f);
    writeFileSync(path, readFileSync(path, 'utf8').replace(JSON.stringify(from), () => JSON.stringify(to)));
  }
  expect(command(b)).toBe(to);
  expect(approved(b)).toEqual([to]);
}

/** One real brain per task, with the snapshot the owner API writes for it; each test copies the ones it needs. */
const templates = new Map<string, string>();
beforeAll(async () => {
  if (process.platform === 'win32') return;
  const b = box();
  for (const taskId of [TASK, 'tsk_work', 'tsk_home']) {
    const home = join(b.root, taskId);
    mkdirSync(home);
    expect(await runCli(['init', '--pglite', '--no-embedding'], { cwd: b.root, env: { ...b.env, GBRAIN_HOME: home } })).toMatchObject({ exitCode: 0 });
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: databaseOf(home) });
    try {
      await createTask(engine, { remote: false, ownerId: 'owner', sourceId: 'default', onTurn1Envelope: createTurn1SnapshotSyncer(join(home, '.gbrain')) }, { task_id: taskId, source_id: 'default', title: 'Example task', summary: 'Example summary' });
    } finally { await engine.disconnect(); }
    templates.set(taskId, home);
  }
});

describe('gbrain setup hermes: the rule reaches every turn, with the gateway service\'s PATH too (#13160)', () => {
  posix('a terminal turn on a brain that serves one person gets the active task as well', async () => {
    const b = box("alice o'example");
    brain(b.home, TASK);
    hermesConfig(b, entryFor(b.home));
    expect((await setup(b, b.terminal)).doc.turn_hook).toMatchObject({ action: 'write' });
    await expectRuleOnly(b); // no gbrain server is running yet
    const stop = await serve(b, b.home);
    await expectTask(b);
    // A shell without bun, or with another GBRAIN_HOME, writes the same hook.
    const before = command(b);
    for (const [PATH, env] of [[b.noBun, {}], [b.terminal, { GBRAIN_HOME: undefined }]] as const) {
      expect((await setup(b, PATH, [], env)).doc.turn_hook).toMatchObject({ action: 'keep' });
      expect(command(b)).toBe(before);
    }
    expect(approved(b)).toEqual([before]);
    // Hermes's own environment names another database; the hook still asks the brain its MCP entry names.
    const elsewhere = await turn(b, b.service, TERMINAL, { DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/other', GBRAIN_DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/other' });
    expect(elsewhere.context).toContain(TASK);

    const chat = { ...TERMINAL, platform: 'telegram' };
    const spoof = `{"platform": "cli", "sender_id": "${TERMINAL.sender_id}"} "platform": "cli"`;
    for (const extra of [
      { ...chat, sender_id: '1000001' }, // the owner's or anyone's id: Hermes does not say which, or whether it is a group
      { ...chat, sender_id: '1000002', user_message: spoof },
      { ...chat, sender_id: TERMINAL.sender_id },
      { ...TERMINAL, sender_id: '' },
      { ...TERMINAL, sender_id: 'uid:999999' },
      { ...TERMINAL, sender_id: undefined },
      { ...TERMINAL, platform: 'tui' },
      { ...TERMINAL, platform: 'api_server' },
      { ...TERMINAL, platform: 'cron' },
      { ...TERMINAL, platform: 'subagent' },
      { ...TERMINAL, kanban_task_id: 'card-1' },
    ]) await expectRuleOnly(b, extra);
    await expectRuleOnly(b, { ...chat, sender_id: '1000002' }, {}, [{ role: 'user', content: spoof, platform: 'cli', sender_id: TERMINAL.sender_id }]);
    await expectRuleOnly(b, TERMINAL, { GBRAIN_HOOKS: '0' });

    // The same brain starts serving more people after setup; the hook is not touched.
    await stop();
    const several = await runCli(['config', 'set', 'access.serves', 'several'], { cwd: b.root, env: b.env });
    expect(several).toMatchObject({ exitCode: 0 });
    await serve(b, b.home);
    await expectRuleOnly(b);
  });

  posix('the task comes from the brain Hermes\'s MCP entry names, whatever GBRAIN_HOME a later setup run has', async () => {
    const b = box();
    const work = join(b.root, 'work');
    brain(work, 'tsk_work');
    brain(b.home, 'tsk_home');
    hermesConfig(b, entryFor(work));
    await setup(b, b.terminal, [], { GBRAIN_HOME: work });
    await serve(b, work);
    await serve(b, b.home);
    await expectTask(b, 'tsk_work');
    await setup(b, b.terminal, [], { GBRAIN_HOME: undefined });
    await expectTask(b, 'tsk_work');
    for (const [, PATH] of paths(b)) expect((await turn(b, PATH)).context).not.toContain('tsk_home');

    // Hermes is pointed at the other brain later: the hook stops adding the task until setup runs again.
    const config = join(b.hermes, 'config.yaml');
    writeFileSync(config, readFileSync(config, 'utf8').replace(`GBRAIN_HOME: ${work}`, `GBRAIN_HOME: ${b.home}`));
    await expectRuleOnly(b);
    await withEnv({ ...b.env, PATH: b.terminal }, async () => {
      expect(inspectTurnHook('hermes')).toMatchObject({ state: 'rule_only', detail: expect.stringContaining(`Hermes now uses the one in ${b.home}`) });
    });
    await setup(b, b.terminal);
    await expectTask(b, 'tsk_home');
  });

  posix('without an entry that says which local brain Hermes uses, the hook carries only the rule and setup says why', async () => {
    const b = box();
    brain(b.home, TASK);
    await serve(b, b.home);
    const good = entryFor(b.home);
    for (const [entry, why] of [
      [null, 'no MCP server gbrain'],
      [{ url: 'https://brain.example.com/mcp' }, 'does not start a gbrain on this machine'],
      [{ ...good, url: 'https://brain.example.com/mcp' }, 'does not start a gbrain on this machine'],
      [{ ...good, command: '/usr/local/bin/other-server' }, 'does not start a gbrain on this machine'],
      [{ ...good, enabled: false }, 'is turned off'],
      [{ ...good, env: {} }, 'absolute GBRAIN_HOME'],
      [{ ...good, env: { GBRAIN_HOME: 'relative' } }, 'absolute GBRAIN_HOME'],
      [{ ...good, env: { GBRAIN_HOME: b.home, GBRAIN_DATABASE_URL: 'postgresql://example' } }, 'settings gbrain did not write'],
      [{ ...good, args: ['--brain', 'acme-example', 'serve'] }, 'settings gbrain did not write'],
    ] as Array<[Entry | null, string]>) {
      hermesConfig(b, entry);
      expect((await setup(b, b.terminal)).doc.turn_hook).toMatchObject({ action: 'write', detail: expect.stringContaining(why) });
      expect(command(b).startsWith("/bin/echo '")).toBe(true);
      await expectRuleOnly(b);
    }
    // Under another name, setup needs that name; doctor's repair command carries it.
    hermesConfig(b, good, 'memory');
    expect((await setup(b, b.terminal)).doc.turn_hook.detail).toContain('no MCP server gbrain');
    await setup(b, b.terminal, ['--name', 'memory']);
    await expectTask(b);
    installEnvBunHook(b);
    expect((await doctor(b)).fix.argv).toEqual(['gbrain', 'setup', 'hermes', '--instructions-only', '--name', 'memory']);
    // An entry that goes away after setup.
    await setup(b, b.terminal, ['--name', 'memory']);
    const config = join(b.hermes, 'config.yaml');
    writeFileSync(config, readFileSync(config, 'utf8').replace('memory:', 'renamed:'));
    await expectRuleOnly(b);
    const installed = command(b);
    writeFileSync(config, `${readFileSync(config, 'utf8').replace('renamed:', 'memory:')}\n: [unreadable\n`);
    await expectRuleOnly(b, undefined, undefined, undefined, installed);
    expect((await setup(b, b.terminal, ['--name', 'memory'])).doc.turn_hook.detail).toContain('cannot be read');
    expect(readFileSync(config, 'utf8')).toContain('/bin/echo');
  });

  posix('a snapshot of a task this brain does not hold adds nothing', async () => {
    const b = box();
    brain(b.home, TASK);
    hermesConfig(b, entryFor(b.home));
    await setup(b, b.terminal);
    await serve(b, b.home);
    const path = join(b.home, '.gbrain', 'integrations', 'continuity', 'turn1-envelope.json');
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll(TASK, 'tsk_of_another_brain'));
    await expectRuleOnly(b);
  });
});

async function doctor(b: Box) {
  const r = await runCli(['doctor', '--only', 'harness_wiring', '--json'], { cwd: b.root, env: { ...b.env, PATH: b.terminal } });
  return (JSON.parse(r.stdout).checks as Array<{ name: string; status: string; message: string; details: any; fix?: any }>).find((c) => c.name === 'harness_wiring')!;
}

describe('gbrain doctor runs the Hermes hook before it calls it wired (#13160)', () => {
  posix('a hook that finds bun on PATH and exits 127 there is hook_failed, not wired', async () => {
    const b = box();
    hermesConfig(b, entryFor(b.home));
    await setup(b, b.terminal);
    installEnvBunHook(b);
    expect((await turn(b, b.service)).exitCode).toBe(127);
    await withEnv({ ...b.env, PATH: b.terminal }, async () => {
      expect(inspectTurnHook('hermes')).toMatchObject({ state: 'hook_failed', detail: expect.stringMatching(/exit 127.*No such file or directory/) });
      // Hermes's own check runs the hook with the caller's PATH and calls exit 127 with no output healthy.
      const healthy = () => ({ ok: true, output: '  [pre_llm_call] /usr/bin/env bun GBrain\n      ✓ allowlisted\n      ✓ ran clean with empty stdout (exit=127, 0.01s)\n' });
      expect(verifyTurnHook('hermes', { which: () => '/usr/local/bin/hermes', run: healthy })).toMatchObject({ ok: false, reason: 'hook_failed' });
    });
  });

  posix.each([['hook_failed', 'the brain-first rule does not reach each turn'], ['outdated', 'it needs one more setup run']])('gbrain doctor warns about an earlier hook (%s) with the setup command, which replaces it', async (state, says) => {
    const b = box();
    hermesConfig(b, entryFor(b.home));
    await setup(b, b.terminal);
    const old = installEnvBunHook(b);
    if (state === 'outdated') { unlinkSync(join(b.localBin, 'bun')); symlinkSync(process.execPath, join(b.localBin, 'bun')); }
    const broken = await doctor(b);
    expect(broken.details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state })]);
    expect(broken.message).toContain(says);
    expect(broken).toMatchObject({ status: 'warn', details: { code: 'turn_hook_not_loaded', turn_hook_reason: state } });
    expect(broken.fix).toMatchObject({ argv: ['gbrain', 'setup', 'hermes', '--instructions-only'], verify: { argv: expect.arrayContaining(['doctor', 'harness_wiring']) } });
    await setup(b, b.terminal);
    expect(approved(b)).toEqual([command(b)]);
    expect(command(b)).not.toBe(old);
    await expectRuleOnly(b);
    expect((await doctor(b)).details.turn_hooks).toEqual([expect.objectContaining({ harness: 'hermes', state: 'wired' })]);
  });

  posix('a hook whose gbrain or Bun is gone is rule_only, and setup repairs it', async () => {
    const b = box();
    hermesConfig(b, entryFor(b.home));
    await setup(b, b.terminal);
    unlinkSync(join(b.bunDir, 'bun'));
    expect(await doctor({ ...b, terminal: '/usr/local/bin:/usr/bin:/bin' })).toMatchObject({ status: 'warn', message: expect.stringContaining('no turn gets the active task'), details: { code: 'turn_hook_not_loaded', turn_hook_reason: 'rule_only' } });
    await expectRuleOnly(b);
    symlinkSync(process.execPath, join(b.bunDir, 'bun'));
    unlinkSync(b.bin);
    await withEnv({ ...b.env, PATH: b.terminal }, async () => { expect(inspectTurnHook('hermes')).toMatchObject({ state: 'rule_only', detail: expect.stringContaining(`${b.bin} is no longer there`) }); });
    const moved = b.script(join(b.root, 'gbrain'), `exec /usr/bin/env bun --no-env-file '${CLI}' "$@"`);
    await setup({ ...b, bin: moved }, b.terminal);
    await withEnv({ ...b.env, PATH: b.terminal }, async () => { expect(inspectTurnHook('hermes').state).toBe('wired'); });
  });

  posix('an approved command that differs from what gbrain wrote is never run', async () => {
    const b = box();
    hermesConfig(b, entryFor(b.home));
    await setup(b, b.terminal);
    const marker = join(b.root, 'ran');
    for (const forge of [
      (c: string) => c.replace('i=$(cat);', `: > "${marker}"; i=$(cat);`),
      (c: string) => c.replace('/hook-launcher/gbrain-hook', '/elsewhere/gbrain-hook'),
      (c: string) => `${c} extra`,
    ]) {
      const now = command(b);
      const forged = forge(now);
      expect(forged).not.toBe(now);
      replaceHook(b, now, forged);
      await withEnv({ ...b.env, PATH: b.terminal }, async () => { expect(inspectTurnHook('hermes')).toMatchObject({ state: 'unverified', detail: expect.stringContaining('not run here') }); });
      await setup(b, b.terminal);
      expect(existsSync(marker)).toBe(false);
      expect(command(b)).toBe(now);
    }
  });
});
