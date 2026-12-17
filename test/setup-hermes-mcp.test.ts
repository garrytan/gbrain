/**
 * `gbrain setup hermes` registers gbrain's MCP server through Hermes's own CLI
 * (`hermes mcp add`), so no agent has to edit Hermes's protected config.yaml.
 * A fake hermes stands in for the CLI: it answers `mcp add/test/remove` the
 * way Hermes v2026.9.24 does, including rewriting config.yaml as plain YAML
 * (comments dropped), and logs every call with its stdin. FAKE_HERMES_MODE makes
 * it fail the way Hermes can: save-nothing (add exits 0 and writes nothing),
 * test-fails (the handshake fails), hooks (the rewrite adds its own hooks: key).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { dump, load } from 'js-yaml';
import { runCli } from './helpers/cli-spawn.ts';
import { syncHermesMcp } from '../src/commands/setup-hermes-mcp.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const FAKE_HERMES = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump, load } from 'JS_YAML';
const argv = process.argv.slice(2);
const home = process.env.HERMES_HOME || join(process.env.HOME, '.hermes');
const path = join(home, 'config.yaml');
const stdin = argv[1] === 'test' ? '' : readFileSync(0, 'utf8');
appendFileSync(process.env.FAKE_HERMES_LOG, JSON.stringify({ argv, stdin }) + '\\n');
const doc = existsSync(path) ? (load(readFileSync(path, 'utf8')) || {}) : {};
const servers = doc.mcp_servers || {};
const answers = stdin.split('\\n');
const name = argv[2];
const modes = new Set((process.env.FAKE_HERMES_MODE || '').split(',').filter(Boolean));
if (argv[0] === 'config' && argv[1] === 'set') {
  if (modes.has('config-set-timeout-fails') && argv[2].endsWith('.connect_timeout')) {
    console.error('hermes: error: cannot set connect_timeout');
    process.exit(1);
  }
  if (modes.has('config-set-timeout-noop') && argv[2].endsWith('.connect_timeout')) {
    process.exit(0);
  }
  const parts = argv[2].split('.');
  let cur = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = JSON.parse(argv[3]);
  writeFileSync(path, dump(doc));
} else if (argv[1] === 'add') {
  if (modes.has('no-timeout-flag') && argv.includes('--connect-timeout')) {
    console.error('hermes: error: unrecognized arguments: --connect-timeout');
    process.exit(2);
  }
  if (servers[name] && answers.shift() !== 'y') process.exit(0);
  const env = {}; let i = 3; const entry = {};
  for (; i < argv.length; i++) {
    if (argv[i] === '--env') { while (argv[i + 1] && !argv[i + 1].startsWith('--')) { const [k, ...v] = argv[++i].split('='); env[k] = v.join('='); } }
    else if (argv[i] === '--connect-timeout') entry.connect_timeout = Number(argv[++i]);
    else if (argv[i] === '--command') entry.command = argv[++i];
    else if (argv[i] === '--args') { entry.args = argv.slice(i + 1); break; }
  }
  if (answers.shift() !== 'y') { console.log('Cancelled.'); process.exit(0); }
  if (modes.has('save-nothing')) process.exit(0);
  servers[name] = { command: entry.command, args: entry.args, env, ...(entry.connect_timeout !== undefined ? { connect_timeout: entry.connect_timeout } : {}), enabled: true };
  writeFileSync(path, dump({ ...doc, ...(modes.has('hooks') ? { hooks: {} } : {}), mcp_servers: servers }));
} else if (argv[1] === 'remove') {
  delete servers[name];
  const next = { ...doc, mcp_servers: servers };
  if (!Object.keys(servers).length) delete next.mcp_servers;
  writeFileSync(path, dump(next));
} else if (argv[1] === 'test') {
  process.exit(servers[name]?.enabled && !modes.has('test-fails') ? 0 : 1);
}
`;

interface Box { root: string; home: string; bin: string; log: string; env: Record<string, string | undefined> }

function box(opts: { hermes: boolean }): Box {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-hermes-mcp-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(join(home, '.hermes'), { recursive: true });
  writeFileSync(join(home, '.hermes', 'SOUL.md'), 'You are Hermes.\n');
  writeFileSync(join(home, '.hermes', 'config.yaml'), 'model:\n  default: x\n');
  mkdirSync(join(root, 'bin'));
  const bin = join(root, 'bin', 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  const log = join(root, 'hermes.log');
  if (opts.hermes) {
    // Where Hermes's installer links it, and not on PATH: setup must still find it.
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(root, 'fake-hermes.mjs'), FAKE_HERMES.replace('JS_YAML', require.resolve('js-yaml')));
    const hermes = join(home, '.local', 'bin', 'hermes');
    writeFileSync(hermes, `#!/bin/sh\nexec '${process.execPath}' '${join(root, 'fake-hermes.mjs')}' "$@"\n`);
    chmodSync(hermes, 0o755);
  }
  return { root, home, bin, log, env: {
    HOME: home, GBRAIN_HOME: home, HERMES_HOME: join(home, '.hermes'), FAKE_HERMES_LOG: log, FAKE_HERMES_MODE: undefined,
    // No host hermes: only the fake under HOME, which setup must find off PATH.
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    GBRAIN_AGENT_INSTRUCTIONS: undefined, GBRAIN_SURFACE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_HOOKS: '0',
  } };
}

async function setup(b: Box, args: string[], gbrainBin = b.bin) {
  const r = await runCli(['setup', 'hermes', '--gbrain-bin', gbrainBin, ...args, '--json'], { env: b.env, cwd: b.root });
  let doc: any = null;
  try { doc = JSON.parse(r.stdout); } catch { doc = null; }
  return { ...r, doc };
}

const config = (b: Box) => readFileSync(join(b.home, '.hermes', 'config.yaml'), 'utf8');
const calls = (b: Box) => (existsSync(b.log) ? readFileSync(b.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const launcher = (b: Box) => join(b.home, '.gbrain', 'hook-launcher', 'gbrain-hook');

describe('gbrain setup hermes registers MCP through hermes mcp add', () => {
  test('registers gbrain with Hermes\'s CLI, keeps the turn-hook markers, and a re-run changes nothing', async () => {
    const b = box({ hermes: true });
    const first = await setup(b, []);
    expect(first.exitCode).toBe(0);
    expect(first.doc.mcp).toMatchObject({ setup: 'write', docs: 'docs/mcp/HERMES.md' });
    const add = calls(b).find((c) => c.argv[1] === 'add');
    expect(add.argv).toEqual(['mcp', 'add', 'gbrain', '--env', `GBRAIN_HOME=${b.home}`, '--connect-timeout', '60', '--command', launcher(b),
      '--args', b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs']);
    expect(add.stdin).toBe('y\ny\n');
    const entry = (load(config(b)) as any).mcp_servers.gbrain;
    expect(entry).toMatchObject({ command: launcher(b), enabled: true, env: { GBRAIN_HOME: b.home } });
    expect(config(b)).toContain('# gbrain:turn-rule:begin');
    const before = config(b);
    const again = await setup(b, []);
    expect(again.doc.mcp.setup).toBe('keep');
    expect(config(b)).toBe(before);
    expect(calls(b).filter((c) => c.argv[1] === 'add')).toHaveLength(1);
  });

  test('an update goes through hermes mcp add again and the marked hook block survives Hermes\'s rewrite', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const changed = await setup(b, ['--surface', 'full']);
    expect(changed.doc.mcp.setup).toBe('write');
    const doc = load(config(b)) as any;
    expect(doc.mcp_servers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'full']);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
    expect(doc.hooks.pre_llm_call).toHaveLength(1);
  });

  test('a bare re-run keeps the surface an earlier --surface chose', async () => {
    const b = box({ hermes: true });
    await setup(b, ['--surface', 'full']);
    const again = await setup(b, []);
    expect(again.doc.mcp.setup).toBe('keep');
    expect((load(config(b)) as any).mcp_servers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'full']);
    expect(calls(b).filter((c) => c.argv[1] === 'add')).toHaveLength(1);
  });

  test('a bare re-run writes the turn rule for the full surface the entry keeps', async () => {
    const b = box({ hermes: true });
    await setup(b, ['--surface', 'full']);
    await setup(b, []);
    expect(config(b)).toContain('mcp__gbrain__get_page');
  });

  test('a bare re-run writes the brain-first block and turn rule for the verbs surface the entry keeps', async () => {
    const v = box({ hermes: true });
    await setup(v, ['--surface', 'verbs']);
    const again = await setup(v, []);
    expect(again.doc.mcp.setup).toBe('keep');
    expect(readFileSync(join(v.home, '.hermes', 'SOUL.md'), 'utf8')).toContain('`recall` for what was said or decided');
    expect(config(v)).toContain('mcp__gbrain__remember');
  });

  test('a malformed config.yaml is an MCP error on a bare run, and the rest of setup still runs', async () => {
    const b = box({ hermes: true });
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), 'mcp_servers: {gbrain: [a b\n');
    const r = await setup(b, []);
    expect(r.doc, r.stderr).not.toBeNull();
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.instructions).toBeDefined();
  });

  test('without a hermes command, setup prints the one command to run and writes no MCP entry', async () => {
    const b = box({ hermes: false });
    const r = await setup(b, []);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('print');
    expect(r.doc.mcp.command).toContain("printf 'y\\ny\\n' | hermes mcp add gbrain");
    expect((load(config(b)) as any).mcp_servers).toBeUndefined();
  });

  test('an mcp_servers.gbrain entry gbrain did not write is left alone', async () => {
    const b = box({ hermes: true });
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), 'mcp_servers:\n  gbrain:\n    url: https://brain.example/mcp\n');
    const r = await setup(b, []);
    expect(r.doc.mcp.setup).toBe('skip');
    expect(calls(b).some((c) => c.argv[1] === 'add')).toBe(false);
    expect((load(config(b)) as any).mcp_servers.gbrain).toEqual({ url: 'https://brain.example/mcp' });
  });

  test('--remove takes the entry out with hermes mcp remove', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const r = await setup(b, ['--remove']);
    expect(r.doc.mcp.setup).toBe('remove');
    expect(calls(b).some((c) => c.argv[1] === 'remove')).toBe(true);
    expect((load(config(b)) as any)?.mcp_servers).toBeUndefined();
  });
  test('an add that saves nothing fails setup with exit 1', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'save-nothing';
    const r = await setup(b, []);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.mcp.detail).toContain('did not save the requested gbrain entry');
    expect((load(config(b)) as any).mcp_servers).toBeUndefined();
  });

  test('an update whose handshake fails puts the working entry back and exits 1', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const before = (load(config(b)) as any).mcp_servers.gbrain;
    b.env.FAKE_HERMES_MODE = 'test-fails';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.mcp.detail).toContain('the previous entry was put back');
    expect(calls(b).some((c) => c.argv[0] === 'config' && c.argv[1] === 'set')).toBe(true);
    expect((load(config(b)) as any).mcp_servers.gbrain).toEqual(before);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
  });

  test('a run without GBRAIN_HOME keeps the brain the entry already points at', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const doc = load(config(b)) as any;
    doc.mcp_servers.gbrain.env.GBRAIN_HOME = '/srv/brain-example';
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), dump(doc));
    b.env.GBRAIN_HOME = undefined;
    const r = await setup(b, []);
    expect(r.doc.mcp.setup).toBe('keep');
    expect(calls(b).filter((c) => c.argv[1] === 'add')).toHaveLength(1);
    expect((load(config(b)) as any).mcp_servers.gbrain.env.GBRAIN_HOME).toBe('/srv/brain-example');
  });

  test('when Hermes writes its own hooks: key, the hook block stays out instead of becoming a duplicate key', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    b.env.FAKE_HERMES_MODE = 'hooks';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.doc.mcp.setup).toBe('write');
    expect(config(b).split('\n').filter((l) => /^hooks\s*:/.test(l))).toHaveLength(1);
    expect(() => load(config(b))).not.toThrow();
  });

  test('--dry-run names the command and calls nothing', async () => {
    const b = box({ hermes: true });
    const r = await setup(b, ['--dry-run']);
    expect(r.doc.mcp.setup).toBe('write');
    expect(r.doc.mcp.detail).toContain('would register MCP server gbrain');
    expect(calls(b)).toHaveLength(0);
    expect((load(config(b)) as any).mcp_servers).toBeUndefined();
  });

  test('a relative --gbrain-bin is never registered', async () => {
    const b = box({ hermes: true });
    const r = await setup(b, [], 'gbrain');
    expect(r.doc.mcp.setup).toBe('print');
    expect(calls(b)).toHaveLength(0);
  });

  test('--instructions-only leaves Hermes\'s MCP config alone', async () => {
    const b = box({ hermes: true });
    const r = await setup(b, ['--instructions-only']);
    expect(r.doc.mcp.setup).toBe('unchanged');
    expect(calls(b)).toHaveLength(0);
    expect((load(config(b)) as any).mcp_servers).toBeUndefined();
  });
  test('an update keeps the member binding and connect timeout', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const doc = load(config(b)) as any;
    doc.mcp_servers.gbrain.args.push('--stdio-member', 'alice-example');
    doc.mcp_servers.gbrain.connect_timeout = 120;
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), dump(doc));
    const r = await setup(b, ['--surface', 'full']);
    expect(r.doc.mcp.setup).toBe('write');
    const entry = (load(config(b)) as any).mcp_servers.gbrain;
    expect(entry.args).toEqual([b.bin, 'serve', '--surface', 'full', '--stdio-member', 'alice-example']);
    expect(entry.connect_timeout).toBe(120);
  });

  test('an entry with environment beyond GBRAIN_HOME is left alone, so no value travels on a command line', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const doc = load(config(b)) as any;
    doc.mcp_servers.gbrain.env.GBRAIN_DATABASE_URL = 'postgresql://brain.example/db';
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), dump(doc));
    const r = await setup(b, ['--surface', 'full']);
    expect(r.doc.mcp.setup).toBe('skip');
    expect(r.doc.mcp.detail).toContain('env GBRAIN_DATABASE_URL');
    expect(calls(b).filter((c) => c.argv[1] === 'add')).toHaveLength(1);
    expect(calls(b).some((c) => c.argv.some((a: string) => a.includes('brain.example')))).toBe(false);
    expect((load(config(b)) as any).mcp_servers.gbrain.env.GBRAIN_DATABASE_URL).toBe('postgresql://brain.example/db');
  });

  test('an entry with settings hermes mcp add would drop is left alone', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    const doc = load(config(b)) as any;
    doc.mcp_servers.gbrain.tools = { include: ['recall'] };
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), dump(doc));
    const r = await setup(b, ['--surface', 'full']);
    expect(r.doc.mcp.setup).toBe('skip');
    expect(r.doc.mcp.detail).toContain('tools');
    expect(calls(b).filter((c) => c.argv[1] === 'add')).toHaveLength(1);
    expect((load(config(b)) as any).mcp_servers.gbrain.tools).toEqual({ include: ['recall'] });
  });

  test('an update that Hermes does not save is an error, not a success', async () => {
    const b = box({ hermes: true });
    await setup(b, []);
    b.env.FAKE_HERMES_MODE = 'save-nothing';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect((load(config(b)) as any).mcp_servers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs']);
  });

  test('Hermes 1.x without --connect-timeout retries add, sets connect_timeout via config set, and keeps turn-hook markers', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    const first = await setup(b, []);
    expect(first.exitCode).toBe(0);
    expect(first.doc.mcp).toMatchObject({ setup: 'write', docs: 'docs/mcp/HERMES.md' });
    const log = calls(b);
    const adds = log.filter((c) => c.argv[1] === 'add');
    expect(adds).toHaveLength(2);
    expect(adds[0].argv).toContain('--connect-timeout');
    expect(adds[1].argv).not.toContain('--connect-timeout');
    expect(adds[1].argv).toEqual(['mcp', 'add', 'gbrain', '--env', `GBRAIN_HOME=${b.home}`, '--command', launcher(b),
      '--args', b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs']);
    const cfgSets = log.filter((c) => c.argv[0] === 'config' && c.argv[1] === 'set');
    expect(cfgSets.map((c) => c.argv)).toEqual([['config', 'set', 'mcp_servers.gbrain.connect_timeout', '60']]);
    expect((load(config(b)) as any).mcp_servers.gbrain.connect_timeout).toBe(60);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
    const before = config(b);
    const again = await setup(b, []);
    expect(again.exitCode).toBe(0);
    expect(again.doc.mcp.setup).toBe('keep');
    expect(config(b)).toBe(before);
    expect(calls(b)).toHaveLength(log.length);
  });

  test('Hermes 1.x update preserves custom connect_timeout, member binding, and single hook block', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    await setup(b, []);
    const doc = load(config(b)) as any;
    delete doc.hooks;
    doc.mcp_servers.gbrain.args.push('--stdio-member', 'alice-example');
    doc.mcp_servers.gbrain.connect_timeout = 120;
    const raw = config(b);
    const markerIdx = raw.indexOf('# gbrain:turn-rule:begin');
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), dump(doc) + '\n' + raw.slice(markerIdx));
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('write');
    const entry = (load(config(b)) as any).mcp_servers.gbrain;
    expect(entry.args).toEqual([b.bin, 'serve', '--surface', 'full', '--stdio-member', 'alice-example']);
    expect(entry.connect_timeout).toBe(120);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
  });

  test('Hermes 1.x skips config set for dotted server names so config.yaml is never split into nested keys', () => {
    const b = box({ hermes: true });
    const hermesHome = join(b.home, '.hermes');
    const cfgPath = join(hermesHome, 'config.yaml');
    const seen: string[][] = [];
    const outcome = syncHermesMcp({
      hermesHome, name: 'my.gbrain', command: launcher(b), gbrainBin: b.bin,
      surface: 'starter', advertise: 'verbs', gbrainHome: b.home, dryRun: false, bin: '/fake/hermes',
      run: (argv) => {
        seen.push(argv);
        if (argv[1] === 'mcp' && argv[2] === 'add' && argv.includes('--connect-timeout')) {
          return { ok: false, output: 'hermes: error: unrecognized arguments: --connect-timeout' };
        }
        if (argv[1] === 'mcp' && argv[2] === 'add') {
          writeFileSync(cfgPath, dump({
            model: { default: 'x' },
            mcp_servers: { 'my.gbrain': { command: launcher(b), args: [b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs'], env: { GBRAIN_HOME: b.home }, enabled: true } },
          }));
          return { ok: true, output: 'Saved' };
        }
        return { ok: true, output: 'Connected' };
      },
    });
    expect(outcome.action).toBe('write');
    expect(seen.some((a) => a[1] === 'config' && a[2] === 'set')).toBe(false);
    const doc = load(config(b)) as any;
    expect(doc.mcp_servers['my.gbrain']).toMatchObject({ command: launcher(b), enabled: true });
    expect(doc.mcp_servers.my).toBeUndefined();
    expect(outcome.detail).toContain('connect_timeout');
  });

  test('Hermes 1.x retry that saves nothing fails without calling config set for connect_timeout and rolls back', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    await setup(b, []);
    const before = (load(config(b)) as any).mcp_servers.gbrain;
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag,save-nothing';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.mcp.detail).toContain('the previous entry was put back');
    expect(r.doc.mcp.command).not.toContain('--connect-timeout');
    expect(calls(b).filter((c) => c.argv[0] === 'config' && c.argv[2]?.endsWith('.connect_timeout'))).toHaveLength(1);
    expect((load(config(b)) as any).mcp_servers.gbrain).toEqual(before);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
  });

  test('Hermes 1.x config set failure on connect_timeout fails setup and restores previous entry', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    await setup(b, []);
    const doc = load(config(b)) as any;
    delete doc.hooks;
    doc.mcp_servers.gbrain.connect_timeout = 120;
    const raw = config(b);
    const markerIdx = raw.indexOf('# gbrain:turn-rule:begin');
    writeFileSync(join(b.home, '.hermes', 'config.yaml'), dump(doc) + '\n' + raw.slice(markerIdx));
    const before = (load(config(b)) as any).mcp_servers.gbrain;
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag,config-set-timeout-fails';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.mcp.detail).toContain('connect_timeout');
    expect(r.doc.mcp.detail).toContain('the previous entry was put back');
    expect((load(config(b)) as any).mcp_servers.gbrain).toEqual(before);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
  });

  test('Hermes 1.x config set silent no-op on connect_timeout fails setup and restores previous entry', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    await setup(b, []);
    const before = (load(config(b)) as any).mcp_servers.gbrain;
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag,config-set-timeout-noop';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.mcp.detail).toContain('connect_timeout');
    expect(r.doc.mcp.detail).toContain('the previous entry was put back');
    expect((load(config(b)) as any).mcp_servers.gbrain).toEqual(before);
  });

  test('Hermes 1.x handshake failure after setting connect_timeout puts the previous entry back', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    await setup(b, []);
    const before = (load(config(b)) as any).mcp_servers.gbrain;
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag,test-fails';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
    expect(r.doc.mcp.detail).toContain('the previous entry was put back');
    expect((load(config(b)) as any).mcp_servers.gbrain).toEqual(before);
    expect(config(b).split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
  });

  test('Hermes 1.x writing its own hooks: key keeps gbrain hook block out across add + config set', async () => {
    const b = box({ hermes: true });
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag';
    await setup(b, []);
    b.env.FAKE_HERMES_MODE = 'no-timeout-flag,hooks';
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('write');
    expect((load(config(b)) as any).mcp_servers.gbrain.connect_timeout).toBe(60);
    expect(config(b).split('\n').filter((l) => /^hooks\s*:/.test(l))).toHaveLength(1);
    expect(() => load(config(b))).not.toThrow();
  });

  test('syncHermesMcp sets the hook block aside once across add retry + config set and does not retry unrelated errors', () => {
    const b = box({ hermes: false });
    const hermesHome = join(b.home, '.hermes');
    const cfgPath = join(hermesHome, 'config.yaml');
    const hookBlock = '# gbrain:turn-rule:begin\nhooks:\n  pre_llm_call:\n    - command: "/bin/echo x"\n      timeout: 10\n# gbrain:turn-rule:end\n';
    writeFileSync(cfgPath, `model:\n  default: x\n${hookBlock}`);

    // Unrelated failure must NOT retry without --connect-timeout.
    const unrelatedCalls: string[][] = [];
    const unrelated = syncHermesMcp({
      hermesHome, name: 'gbrain', command: launcher(b), gbrainBin: b.bin,
      surface: 'starter', advertise: 'verbs', gbrainHome: b.home, dryRun: false, bin: '/fake/hermes',
      run: (argv) => {
        unrelatedCalls.push(argv);
        return { ok: false, output: 'hermes: error: unrecognized arguments: --env' };
      },
    });
    expect(unrelated.action).toBe('error');
    expect(unrelatedCalls).toHaveLength(1);
    expect(readFileSync(cfgPath, 'utf8')).toContain('# gbrain:turn-rule:begin');

    // Hermes 1.x fallback keeps the hook block set aside during both retry add and config set.
    const seenMarkersDuringRun: boolean[] = [];
    const outcome = syncHermesMcp({
      hermesHome, name: 'gbrain', command: launcher(b), gbrainBin: b.bin,
      surface: 'starter', advertise: 'verbs', gbrainHome: b.home, dryRun: false, bin: '/fake/hermes',
      run: (argv) => {
        seenMarkersDuringRun.push(readFileSync(cfgPath, 'utf8').includes('# gbrain:turn-rule:begin'));
        if (argv[1] === 'mcp' && argv[2] === 'add' && argv.includes('--connect-timeout')) {
          return { ok: false, output: 'hermes: error: unrecognized arguments: --connect-timeout 60' };
        }
        if (argv[1] === 'mcp' && argv[2] === 'add') {
          writeFileSync(cfgPath, dump({
            model: { default: 'x' },
            mcp_servers: { gbrain: { command: launcher(b), args: [b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs'], env: { GBRAIN_HOME: b.home }, enabled: true } },
          }));
          return { ok: true, output: 'Saved' };
        }
        if (argv[1] === 'config' && argv[2] === 'set') {
          const doc = load(readFileSync(cfgPath, 'utf8')) as any;
          doc.mcp_servers.gbrain.connect_timeout = Number(argv[4]);
          writeFileSync(cfgPath, dump(doc));
          return { ok: true, output: 'Updated' };
        }
        return { ok: true, output: 'Connected' };
      },
    });
    expect(outcome.action).toBe('write');
    // Calls 0 (failed add), 1 (retry add), 2 (config set) run with markers set aside; call 3 (mcp test) sees markers restored.
    expect(seenMarkersDuringRun).toEqual([false, false, false, true]);
    expect(readFileSync(cfgPath, 'utf8').split('\n').filter((l) => l === '# gbrain:turn-rule:begin')).toHaveLength(1);
  });

  test('syncHermesMcp defaults non-positive connect_timeout to 60, preserves string timeouts across updates, and validates string savedTimeout', () => {
    const b = box({ hermes: false });
    const hermesHome = join(b.home, '.hermes');
    const cfgPath = join(hermesHome, 'config.yaml');

    // Non-positive connect_timeout (0, -5) falls back to 60 and string savedTimeout ("60") is accepted.
    for (const invalid of [0, -5]) {
      writeFileSync(cfgPath, dump({
        model: { default: 'x' },
        mcp_servers: { gbrain: { command: launcher(b), args: [b.bin, 'serve', '--surface', 'starter'], env: { GBRAIN_HOME: b.home }, connect_timeout: invalid, enabled: true } },
      }));
      const seenCfgArgs: string[][] = [];
      const res = syncHermesMcp({
        hermesHome, name: 'gbrain', command: launcher(b), gbrainBin: b.bin,
        surface: 'full', advertise: null, gbrainHome: b.home, dryRun: false, bin: '/fake/hermes',
        run: (argv) => {
          if (argv[1] === 'mcp' && argv[2] === 'add' && argv.includes('--connect-timeout')) {
            return { ok: false, output: 'hermes: error: unrecognized arguments: --connect-timeout' };
          }
          if (argv[1] === 'mcp' && argv[2] === 'add') {
            writeFileSync(cfgPath, dump({
              model: { default: 'x' },
              mcp_servers: { gbrain: { command: launcher(b), args: [b.bin, 'serve', '--surface', 'full'], env: { GBRAIN_HOME: b.home }, enabled: true } },
            }));
            return { ok: true, output: 'Saved' };
          }
          if (argv[1] === 'config' && argv[2] === 'set') {
            seenCfgArgs.push(argv);
            const doc = load(readFileSync(cfgPath, 'utf8')) as any;
            doc.mcp_servers.gbrain.connect_timeout = argv[4]; // string "60"
            writeFileSync(cfgPath, dump(doc));
            return { ok: true, output: 'Updated' };
          }
          return { ok: true, output: 'Connected' };
        },
      });
      expect(res.action).toBe('write');
      expect(seenCfgArgs).toEqual([['/fake/hermes', 'config', 'set', 'mcp_servers.gbrain.connect_timeout', '60']]);
    }

    // String-stored connect_timeout ("120") is symmetrically preserved on subsequent updates.
    writeFileSync(cfgPath, dump({
      model: { default: 'x' },
      mcp_servers: { gbrain: { command: launcher(b), args: [b.bin, 'serve', '--surface', 'starter'], env: { GBRAIN_HOME: b.home }, connect_timeout: '120', enabled: true } },
    }));
    const preview = syncHermesMcp({
      hermesHome, name: 'gbrain', command: launcher(b), gbrainBin: b.bin,
      surface: 'full', advertise: null, gbrainHome: b.home, dryRun: true, bin: '/fake/hermes',
    });
    expect(preview.action).toBe('write');
    expect(preview.command).toContain('--connect-timeout 120');
  });
});
