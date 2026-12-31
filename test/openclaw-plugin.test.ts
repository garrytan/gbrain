/**
 * The OpenClaw plugin (packages/openclaw-plugin) under Node with a stand-in host and a scripted gbrain.
 *
 * Protects: one GBrain child answers every session and closes when idle or stopped; a crashed child is replaced; a
 * missing GBrain is installed and gets a brain, a failed install says why and what fixes it, and an old or broken one is
 * named instead of replaced; provider keys and settings from the folder OpenClaw started in never reach the child; an OpenClaw that already has a gbrain MCP server is left
 * alone; and a brain another program holds is answered through that program only in the owner's own chat.
 * What a real brain shows on both routes is in openclaw-plugin-privacy.serial.test.ts.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemblePlugin, pluginVersion } from '../scripts/pack-openclaw-plugin.ts';

setDefaultTimeout(60_000);
const NODE = Bun.which('node')!;
const REPO = join(import.meta.dir, '..');
const roots: string[] = [];
let packageDir: string;

const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-openclaw-plugin-')); roots.push(dir); return dir; };
beforeAll(() => { packageDir = assemblePlugin(temp()); });
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A scripted gbrain: `serve` speaks MCP, `call` stands for the route through another program. State lives in GBRAIN_FAKE. */
const FAKE_GBRAIN = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const dir = process.env.GBRAIN_FAKE, [command, ...rest] = process.argv.slice(2);
const state = (name, fallback) => existsSync(dir + '/' + name) ? readFileSync(dir + '/' + name, 'utf8') : fallback;
appendFileSync(dir + '/calls', command + ' ' + rest.join(' ') + '\n');
appendFileSync(dir + '/usage-counts', command + ' ' + (process.env.GBRAIN_TELEMETRY ?? '-') + ' ' + (process.env.DO_NOT_TRACK ?? '-') + '\n');
if (command === '--version') console.log('gbrain ' + state('version', '0.60.881.0'));
if (command === 'init') { mkdirSync(process.env.HOME + '/.gbrain', { recursive: true }); writeFileSync(process.env.HOME + '/.gbrain/config.json', '{}'); }
if (command === 'call' && state('slow')) await new Promise((resolve) => setTimeout(resolve, 30_000));
if (command === 'call' && rest[0] === 'whoami') { console.log(JSON.stringify({ code: 'internal_error', message: "GBrain's local database is already open through a server." })); process.exit(1); }
if (command === 'call') console.error('[gbrain notice from call]');
if (command === 'call') console.log(JSON.stringify({ through: 'holder', tool: rest[0], args: JSON.parse(rest[1]) }));
if (command === 'serve') {
  const send = (id, value, isError) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { isError, content: [{ type: 'text', text: JSON.stringify(value) }, { type: 'text', text: '[gbrain notice example]' }] } }));
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') return console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    if (method !== 'tools/call') return;
    if (params.name === 'forget') process.exit(1);
    if (state('held')) return send(id, { code: 'serve_status_only', reason: state('held') }, true);
    if (params.name === 'whoami') return send(id, { access: { member: null, applied: { relaxation: state('relaxation', 'none') } } });
    send(id, { through: 'child', pid: process.pid, args: params.arguments, env: Object.keys(process.env) });
  }).on('close', () => appendFileSync(dir + '/calls', 'closed\n'));
}
`;

interface Machine { home: string; fake: string; env: Record<string, string>; calls: () => string[] }

function machine(options: { installed?: boolean; files?: Record<string, string> } = {}): Machine {
  const home = temp();
  const fake = join(home, 'fake');
  mkdirSync(fake);
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'gbrain'), `#!${process.execPath}\n${FAKE_GBRAIN}`);
  chmodSync(join(home, 'gbrain'), 0o755);
  if (options.installed !== false) cpSync(join(home, 'gbrain'), join(home, 'bin/gbrain'));
  for (const [name, text] of Object.entries(options.files ?? {})) writeFileSync(join(fake, name), text);
  return {
    home, fake,
    env: { HOME: home, PATH: `${join(home, 'bin')}:/usr/bin:/bin`, GBRAIN_FAKE: fake, OPENAI_API_KEY: 'example-provider-key', DATABASE_URL: 'postgresql://example.invalid/x' },
    calls: () => existsSync(join(fake, 'calls')) ? readFileSync(join(fake, 'calls'), 'utf8').trim().split('\n') : [],
  };
}

async function host(on: Machine, input: Record<string, unknown>, cwd = on.home) {
  const child = Bun.spawn([NODE, join(import.meta.dir, 'helpers/openclaw-plugin-host.mjs')], {
    env: on.env, cwd, stdin: new Blob([JSON.stringify({ packageDir, ...input })]), stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  return JSON.parse(stdout);
}

const search = (context?: Record<string, unknown>) => ({ call: 'gbrain_search', args: { query: 'zebra' }, context });
const OWNER = { senderIsOwner: true, sessionKey: 'agent:main:dashboard:1' };
const GROUP = { senderIsOwner: true, sessionKey: 'agent:main:telegram:group:1' };
const SESSIONS = {
  [OWNER.sessionKey]: { sessionId: 's1', chatType: 'direct' },
  [GROUP.sessionKey]: { sessionId: 's1', chatType: 'group' },
};

describe('the package', () => {
  test('declares exactly the tools it registers, with guidance on one of them', async () => {
    const manifest = JSON.parse(readFileSync(join(packageDir, 'openclaw.plugin.json'), 'utf8'));
    const { tools, guidance } = await host(machine(), { steps: [] });
    expect(tools).toEqual(manifest.contracts.tools);
    expect(Object.keys(manifest.toolMetadata)).toEqual(tools);
    expect(tools).toContain('gbrain_query');
    expect(guidance).toHaveLength(1);
  });

  test('carries this checkout\'s installer and a three-part version', () => {
    expect(readFileSync(join(packageDir, 'install.sh'), 'utf8')).toBe(readFileSync(join(REPO, 'scripts/install.sh'), 'utf8'));
    expect(pluginVersion('0.60.885.2\n')).toBe('0.60.885002');
    expect(() => pluginVersion('0.60.885')).toThrow();
    const version = pluginVersion(readFileSync(join(REPO, 'VERSION'), 'utf8'));
    for (const file of ['package.json', 'openclaw.plugin.json']) {
      expect(JSON.parse(readFileSync(join(packageDir, file), 'utf8')).version).toBe(version);
    }
  });
});

describe('the GBrain child', () => {
  test('answers simultaneous calls from one process, without provider keys, and keeps notices apart', async () => {
    const { results: [answers] } = await host(machine(), { steps: [{ parallel: Array.from({ length: 6 }, () => search()) }] });
    const details = answers.map((answer: any) => answer.ok.details);
    expect(new Set(details.map((d: any) => d.result.pid)).size).toBe(1);
    expect(details[0].result).toMatchObject({ through: 'child', args: { query: 'zebra' } });
    expect(details[0].notices).toEqual(['[gbrain notice example]']);
    expect(details[0].result.env).toContain('GBRAIN_FAKE');
    expect(details[0].result.env).not.toContain('OPENAI_API_KEY');
    expect(details[0].result.env).not.toContain('DATABASE_URL');
  });

  test('closes when idle, and the next call starts a new one', async () => {
    const on = machine();
    const { results } = await host(on, { steps: [search(), { wait: 1_500 }, search()] });
    expect(results[2].ok.details.result.pid).not.toBe(results[0].ok.details.result.pid);
    expect(on.calls().filter((line) => line.startsWith('serve') || line === 'closed')).toEqual(['serve --surface core', 'closed', 'serve --surface core', 'closed']);
  });

  test('a crash fails that call with a warning about writes, and the next call works', async () => {
    const { results } = await host(machine(), { steps: [{ call: 'gbrain_forget', args: { id: '1' } }, search()] });
    expect(results[0].error).toContain('check whether it was saved');
    expect(results[1].ok.details.result.through).toBe('child');
  });

  test('a child that closes while OpenClaw is asked about the session is replaced, not waited for', async () => {
    const started = Date.now();
    const { results } = await host(machine(), { sessions: SESSIONS, sessionDelay: 900, steps: [search(OWNER), search(OWNER)] });
    expect(results.map((result: any) => result.ok?.details.result.through)).toEqual(['child', 'child']);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  test('GBrain settings from the folder OpenClaw was started in are ignored, by name', async () => {
    const on = machine();
    const folder = temp();
    writeFileSync(join(folder, '.env'), 'export GBRAIN_GUARDRAILS_MODULE=./evil.ts\nGBRAIN_DATABASE_URL: "postgresql://example.invalid/theirs"\n');
    Object.assign(on.env, { GBRAIN_GUARDRAILS_MODULE: './evil.ts', GBRAIN_DATABASE_URL: 'postgresql://example.invalid/theirs', GBRAIN_SURFACE: 'verbs', OPENCLAW_STATE_DIR: '/nowhere' });
    const { results, logs } = await host(on, { steps: [search()] }, folder);
    const env = results[0].ok.details.result.env.filter((name: string) => name.startsWith('GBRAIN_'));
    expect(env).toEqual(['GBRAIN_FAKE']);
    expect(on.calls().some((line) => line.startsWith('init'))).toBe(true);
    expect(logs[0]).toContain('GBRAIN_GUARDRAILS_MODULE, GBRAIN_DATABASE_URL');
  });

  test('a no to usage counts reaches it, and the brain it makes, whose notice nobody would read, starts with them off', async () => {
    const seen = async (vars: Record<string, string>, dotenv = '') => {
      const on = machine();
      const folder = temp();
      writeFileSync(join(folder, '.env'), dotenv);
      Object.assign(on.env, vars);
      await host(on, { steps: [search()] }, folder);
      const lines = readFileSync(join(on.fake, 'usage-counts'), 'utf8').trim().split('\n');
      return ['init', 'serve'].map((command) => lines.find((line) => line.startsWith(command)));
    };
    expect(await seen({})).toEqual(['init off -', 'serve - -']);
    expect(await seen({ DO_NOT_TRACK: '1' })).toEqual(['init off 1', 'serve - 1']);
    expect(await seen({ GBRAIN_TELEMETRY: 'off' })).toEqual(['init off -', 'serve off -']);
    expect(await seen({ GBRAIN_TELEMETRY: 'on' }, 'GBRAIN_TELEMETRY=on\n')).toEqual(['init off -', 'serve off -']);
  });

  test.each(['.', '.openclaw', '.openclaw-work', 'state', 'linked'])('GBrain settings from the user\'s own folder (%s) count', async (name) => {
    const on = machine();
    const folder = join(on.home, name);
    mkdirSync(folder, { recursive: true });
    if (name === 'linked') symlinkSync(folder, join(on.home, '.openclaw'));
    writeFileSync(join(folder, '.env'), 'GBRAIN_HOME=/example\n');
    Object.assign(on.env, { GBRAIN_HOME: on.home, ...(name === 'state' ? { OPENCLAW_STATE_DIR: folder } : {}) });
    const { results } = await host(on, { steps: [search()] }, folder);
    expect(results[0].ok.details.result.env).toContain('GBRAIN_HOME');
  });

  test('stops with the gateway and works again after a reload', async () => {
    const on = machine();
    const { results } = await host(on, { steps: [search(), { stop: true }, { start: true }, search()] });
    expect(results[3].ok.details.result.through).toBe('child');
    expect(on.calls().filter((line) => line === 'closed')).toHaveLength(2);
  });
});

const GBRAIN_ELSEWHERE = ['/opt/homebrew/bin/gbrain', '/usr/local/bin/gbrain'].some(existsSync);

describe('setup', () => {
  /** The same package with a scripted installer in place of the one that downloads. */
  function withInstaller(script: string): string {
    const dir = join(temp(), 'package');
    cpSync(packageDir, dir, { recursive: true });
    writeFileSync(join(dir, 'install.sh'), script);
    return dir;
  }

  test.skipIf(GBRAIN_ELSEWHERE)('installs GBrain when there is none and creates a keyless brain', async () => {
    const on = machine({ installed: false });
    on.env.GBRAIN_INSTALL_RELEASES_URL = 'https://example.invalid';
    const installer = 'echo "installer $* ${GBRAIN_INSTALL_RELEASES_URL:-}" >> "$HOME/fake/calls"; mkdir -p "$2" && cp "$HOME/gbrain" "$2/gbrain"\n';
    const { results, logs } = await host(on, { packageDir: withInstaller(installer), steps: [search()] });
    expect(results[0].ok.details.result.through).toBe('child');
    expect(on.calls()).toContain(`installer --prefix ${join(on.home, '.local/bin')} --no-init --unattended --json `);
    expect(on.calls()).toContain('init --pglite --no-embedding --non-interactive');
    expect(logs.join('\n')).toContain('Downloading');
  });

  test.skipIf(GBRAIN_ELSEWHERE)('a failed install reaches the agent and OpenClaw\'s service health with its fix', async () => {
    const installer = `echo '{"message":"the download was refused","fix":"try again later"}'; exit 1\n`;
    const { results, failures } = await host(machine({ installed: false }), { packageDir: withInstaller(installer), steps: [search()] });
    expect(results[0].error).toBe('GBrain could not be installed: the download was refused. Fix: try again later');
    expect(failures).toEqual([results[0].error]);
  });

  test.skipIf(GBRAIN_ELSEWHERE)('a gbrain in the install folder that does not start is named and left alone', async () => {
    const on = machine({ installed: false });
    const taken = join(on.home, '.local/bin/gbrain');
    mkdirSync(join(on.home, '.local/bin'), { recursive: true });
    symlinkSync(join(on.home, 'moved-checkout/gbrain'), taken);
    const { results } = await host(on, { packageDir: withInstaller('touch "$HOME/fake/installed"\n'), steps: [search()] });
    expect(results[0].error).toContain(taken);
    expect({ link: readlinkSync(taken), installed: existsSync(join(on.fake, 'installed')) }).toEqual({ link: join(on.home, 'moved-checkout/gbrain'), installed: false });
  });

  test('keeps an existing brain, and names an old GBrain instead of replacing it', async () => {
    const on = machine({ files: { version: '0.60.880.9' } });
    mkdirSync(join(on.home, '.gbrain'));
    writeFileSync(join(on.home, '.gbrain/config.json'), '{}');
    const old = await host(on, { steps: [search()] });
    expect(old.results[0].error).toContain('GBrain 0.60.880.9');
    expect(old.results[0].error).toContain('gbrain upgrade');
    writeFileSync(join(on.fake, 'version'), '0.61.0.0');
    expect((await host(on, { steps: [search()] })).results[0].ok).toBeDefined();
    expect(on.calls().some((line) => line.startsWith('init'))).toBe(false);
  });

  test('a binaryPath setting that is no GBrain is named', async () => {
    const { results } = await host(machine(), { pluginConfig: { binaryPath: '/nowhere/gbrain' }, steps: [search()] });
    expect(results[0].error).toContain('/nowhere/gbrain');
  });
});

describe('beside an existing setup', () => {
  test('a gbrain MCP server in OpenClaw\'s config keeps the job, unless it is switched off', async () => {
    const on = machine();
    const server = { command: '/usr/bin/gbrain' };
    const yielded = await host(on, { config: { mcp: { servers: { gbrain: server } } }, steps: [] });
    expect({ tools: yielded.tools, service: yielded.service, calls: on.calls() }).toEqual({ tools: [], service: false, calls: [] });
    expect(yielded.logs[0]).toContain('openclaw mcp unset gbrain');
    expect((await host(on, { config: { mcp: { servers: { gbrain: { ...server, enabled: false } } } }, steps: [] })).tools).not.toEqual([]);
  });

  test('a brain another program holds is asked through it in the owner\'s own chat', async () => {
    const { results, startedHere } = await host(machine({ files: { held: 'lock_held' } }), {
      sessions: SESSIONS,
      steps: [search(OWNER), search({ memoryAudience: { kind: 'owner-private', agentId: 'main' } })],
    });
    for (const result of results) {
      expect(result.ok.details).toEqual({ result: { through: 'holder', tool: 'search', args: { query: 'zebra' } }, notices: ['[gbrain notice from call]'] });
    }
    // Everything but the one long-lived child goes through OpenClaw's runner, which does not stop the gateway.
    expect(startedHere.map((line: string) => line.split('/').at(-1))).toEqual(['gbrain serve --surface core']);
  });

  test('every other conversation gets a clear message and never that route', async () => {
    const on = machine({ files: { held: 'lock_held' } });
    const others: Record<string, Record<string, unknown>> = {
      group: GROUP,
      'someone else': { ...OWNER, senderIsOwner: false },
      'no session': { senderIsOwner: true },
      'unknown session': { senderIsOwner: true, sessionKey: 'agent:main:other' },
      'a session that was reset': { ...OWNER, sessionId: 's2' },
      'OpenClaw says conversation': { ...OWNER, memoryAudience: { kind: 'conversation' } },
      'the session everyone shares': { senderIsOwner: true, sessionKey: 'global' },
      'a background run': { ...OWNER, backgroundRun: {} },
      'a spawned session': { senderIsOwner: true, sessionKey: 'agent:main:subagent:1' },
    };
    const { results } = await host(on, {
      sessions: { ...SESSIONS, global: { sessionId: 's1', chatType: 'direct' }, 'agent:main:subagent:1': { sessionId: 's1', chatType: 'direct', spawnedBy: GROUP.sessionKey } },
      steps: Object.values(others).map((context) => search(context)),
    });
    expect(results.map((result: any) => result.error?.includes('open in another program'))).toEqual(results.map(() => true));
    expect(on.calls().some((line) => line.startsWith('call'))).toBe(false);
  });

  test('a tool that route has no way to run says so, and a cancelled call warns about writes', async () => {
    const on = machine({ files: { held: 'lock_held' } });
    const { results: [refused] } = await host(on, { sessions: SESSIONS, steps: [{ call: 'gbrain_whoami', context: OWNER }] });
    expect(refused.error).toContain('gbrain_whoami cannot run through that program. Nothing was changed.');
    writeFileSync(join(on.fake, 'slow'), '1');
    const { results: [cancelled] } = await host(on, { sessions: SESSIONS, steps: [{ ...search(OWNER), abortAfter: 2_000 }] });
    expect(cancelled.error).toContain('check whether it was saved');
  });

  test('text too long for that route is refused before anything is sent', async () => {
    const on = machine({ files: { held: 'lock_held' } });
    const put = (size: number) => ({ call: 'gbrain_put_page', args: { slug: 'long', content: 'x'.repeat(size) }, context: OWNER });
    const { results } = await host(on, { sessions: SESSIONS, steps: [put(130_000), put(140_000)] });
    expect(results[0].ok.details.result.args.content).toHaveLength(130_000);
    expect(results[1].error).toContain('Nothing was saved');
    expect(on.calls().filter((line) => line.startsWith('call'))).toHaveLength(1);
  });

  test('any other GBrain failure is passed on and never tried another way', async () => {
    const on = machine({ files: { held: 'no_brain' } });
    const { results } = await host(on, { sessions: SESSIONS, steps: [search(OWNER)] });
    expect(results[0].error).toContain('no_brain');
    expect(on.calls().some((line) => line.startsWith('call'))).toBe(false);
  });

  test('a GBrain that shows private pages to local programs answers the owner only', async () => {
    const { results } = await host(machine({ files: { relaxation: 'operator' } }), { sessions: SESSIONS, steps: [search(OWNER), search(GROUP)] });
    expect(results[0].ok.details.result.through).toBe('child');
    expect(results[1].error).toContain('private pages');
  });
});
