/**
 * `gbrain setup antigravity` registers gbrain's MCP server through the
 * Antigravity CLI's own command (`agy mcp add`) and writes the brain-first
 * block into ~/.gemini/GEMINI.md. A fake agy stands in for the CLI: it answers
 * `mcp add/remove` the way agy 1.5.16 does (no prompts, an add replaces the
 * entry, mcp_config.json under ~/.gemini/config) and logs every call.
 * FAKE_AGY_MODE=save-nothing makes add exit 0 and write nothing.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const FAKE_AGY = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const argv = process.argv.slice(2);
const path = join(process.env.HOME, '.gemini', 'config', 'mcp_config.json');
appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ argv }) + '\\n');
const doc = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
const servers = doc.mcpServers || {};
const save = () => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify({ ...doc, mcpServers: servers }, null, 2)); };
if (argv[1] === 'add') {
  const env = {}; let i = 2;
  for (; argv[i] === '--env'; i += 2) { const [k, ...v] = argv[i + 1].split('='); env[k] = v.join('='); }
  const name = argv[i++];
  if (argv[i] === '--') i++;
  if (process.env.FAKE_AGY_MODE === 'save-nothing') process.exit(0);
  servers[name] = { args: argv.slice(i + 1), command: argv[i], disabled: false, ...(Object.keys(env).length ? { env } : {}) };
  save();
} else if (argv[1] === 'remove') {
  if (!servers[argv[2]]) { console.error('Error: MCP server "' + argv[2] + '" not found'); process.exit(1); }
  delete servers[argv[2]];
  save();
}
`;

interface Box { root: string; home: string; bin: string; log: string; env: Record<string, string | undefined> }

function box(opts: { agy: boolean }): Box {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-agy-mcp-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'bin'));
  const bin = join(root, 'bin', 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  const log = join(root, 'agy.log');
  mkdirSync(join(root, 'agybin'));
  if (opts.agy) {
    writeFileSync(join(root, 'fake-agy.mjs'), FAKE_AGY);
    const agy = join(root, 'agybin', 'agy');
    writeFileSync(agy, `#!/bin/sh\nexec '${process.execPath}' '${join(root, 'fake-agy.mjs')}' "$@"\n`);
    chmodSync(agy, 0o755);
  }
  return { root, home, bin, log, env: {
    HOME: home, GBRAIN_HOME: undefined, FAKE_AGY_LOG: log, FAKE_AGY_MODE: undefined,
    // No host agy: only the fake, when the box has one.
    PATH: [join(root, 'agybin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    GBRAIN_AGENT_INSTRUCTIONS: undefined, GBRAIN_SURFACE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_HOOKS: '0',
  } };
}

async function setup(b: Box, args: string[], gbrainBin = b.bin) {
  const r = await runCli(['setup', 'antigravity', '--gbrain-bin', gbrainBin, ...args, '--json'], { env: b.env, cwd: b.root });
  let doc: any = null;
  try { doc = JSON.parse(r.stdout); } catch { doc = null; }
  return { ...r, doc };
}

const configPath = (b: Box) => join(b.home, '.gemini', 'config', 'mcp_config.json');
const hooksPath = (b: Box) => join(b.home, '.gemini', 'config', 'hooks.json');
const config = (b: Box) => JSON.parse(readFileSync(configPath(b), 'utf8'));
const hooks = (b: Box) => JSON.parse(readFileSync(hooksPath(b), 'utf8'));
const rules = (b: Box) => readFileSync(join(b.home, '.gemini', 'GEMINI.md'), 'utf8');
const calls = (b: Box) => (existsSync(b.log) ? readFileSync(b.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const launcher = (b: Box) => join(b.home, '.gbrain', 'hook-launcher', 'gbrain-hook');
const seed = (b: Box, servers: object) => { mkdirSync(dirname(configPath(b)), { recursive: true }); writeFileSync(configPath(b), JSON.stringify({ mcpServers: servers })); };

describe('gbrain setup antigravity registers MCP through agy mcp add', () => {
  test('registers gbrain with the Antigravity CLI, writes the block into GEMINI.md, and a re-run changes nothing', async () => {
    const b = box({ agy: true });
    const first = await setup(b, []);
    expect(first.exitCode).toBe(0);
    expect(first.doc.mcp).toMatchObject({ setup: 'write', docs: 'docs/mcp/ANTIGRAVITY.md' });
    expect(calls(b)[0].argv).toEqual(['mcp', 'add', 'gbrain', '--', launcher(b), b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs']);
    expect(config(b).mcpServers.gbrain).toEqual({ args: [b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs'], command: launcher(b), disabled: false });
    expect(first.doc.instructions.action).toBe('write');
    expect(rules(b)).toContain('gbrain:brain-first:begin');
    expect(rules(b)).toContain('`gbrain` MCP server');
    const before = readFileSync(configPath(b), 'utf8');
    const again = await setup(b, []);
    expect(again.doc.mcp.setup).toBe('keep');
    expect(readFileSync(configPath(b), 'utf8')).toBe(before);
    expect(calls(b)).toHaveLength(1);
  });

  test('text already in GEMINI.md stays, and --surface updates the entry; a bare re-run keeps that surface', async () => {
    const b = box({ agy: true });
    mkdirSync(join(b.home, '.gemini'), { recursive: true });
    writeFileSync(join(b.home, '.gemini', 'GEMINI.md'), '# My rules\n\nAnswer in German.\n');
    await setup(b, []);
    expect(rules(b).startsWith('# My rules\n\nAnswer in German.\n')).toBe(true);
    const changed = await setup(b, ['--surface', 'full']);
    expect(changed.doc.mcp.setup).toBe('write');
    expect(config(b).mcpServers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'full']);
    const again = await setup(b, []);
    expect(again.doc.mcp.setup).toBe('keep');
    expect(config(b).mcpServers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'full']);
  });

  test('GBRAIN_HOME travels as --env, and a later run without it keeps the brain the entry points at', async () => {
    const b = box({ agy: true });
    const brain = join(b.root, 'brain');
    mkdirSync(brain);
    const first = await setup({ ...b, env: { ...b.env, GBRAIN_HOME: brain } }, []);
    expect(first.exitCode).toBe(0);
    expect(calls(b)[0].argv.slice(0, 5)).toEqual(['mcp', 'add', '--env', `GBRAIN_HOME=${brain}`, 'gbrain']);
    expect(config(b).mcpServers.gbrain.env).toEqual({ GBRAIN_HOME: brain });
    const kept = await setup(b, []);
    expect(kept.exitCode).toBe(0);
    expect(kept.doc.mcp.setup).toBe('keep');
    expect(calls(b)).toHaveLength(1);
    expect(config(b).mcpServers.gbrain.env).toEqual({ GBRAIN_HOME: brain });
    const updated = await setup(b, ['--surface', 'full']);
    expect(updated.exitCode).toBe(0);
    expect(updated.doc.mcp.setup).toBe('write');
    expect(config(b).mcpServers.gbrain.env).toEqual({ GBRAIN_HOME: brain });
    expect(config(b).mcpServers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'full']);
  });

  test('an update keeps the entry\'s --stdio-member binding', async () => {
    const b = box({ agy: true });
    await setup(b, []);
    const current = config(b).mcpServers.gbrain;
    seed(b, { gbrain: { ...current, args: [...current.args, '--stdio-member', 'alice-example'] } });
    const r = await setup(b, ['--surface', 'full']);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('write');
    expect(config(b).mcpServers.gbrain.args).toEqual([b.bin, 'serve', '--surface', 'full', '--stdio-member', 'alice-example']);
  });

  test('a bare gbrain serve entry is not silently narrowed to starter', async () => {
    const b = box({ agy: true });
    seed(b, { gbrain: { command: '/opt/bin/gbrain', args: ['serve'], disabled: false } });
    const r = await setup(b, []);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('write');
    expect(config(b).mcpServers.gbrain.args).toEqual([b.bin, 'serve']);
  });

  test('gbrain setup agy resolves the alias to antigravity', async () => {
    const b = box({ agy: true });
    const r = await runCli(['setup', 'agy', '--gbrain-bin', b.bin, '--json'], { env: b.env, cwd: b.root });
    const doc = JSON.parse(r.stdout);
    expect(r.exitCode).toBe(0);
    expect(doc.harness).toBe('antigravity');
    expect(doc.mcp.setup).toBe('write');
  });

  test('an entry that is not gbrain\'s is left alone, and --name registers gbrain beside it', async () => {
    const b = box({ agy: true });
    seed(b, { gbrain: { serverUrl: 'https://brain.example.com/mcp', disabled: false } });
    const r = await setup(b, []);
    expect(r.doc.mcp.setup).toBe('skip');
    expect(calls(b)).toHaveLength(0);
    const beside = await setup(b, ['--name', 'gbrain-local']);
    expect(beside.doc.mcp.setup).toBe('write');
    expect(config(b).mcpServers.gbrain).toEqual({ serverUrl: 'https://brain.example.com/mcp', disabled: false });
    expect(config(b).mcpServers['gbrain-local'].command).toBe(launcher(b));
  });

  test('a gbrain entry with settings setup would drop is left alone and named', async () => {
    const b = box({ agy: true });
    seed(b, { gbrain: { command: '/opt/bin/gbrain', args: ['serve'], env: { OTHER: '1' }, disabled: false } });
    const r = await setup(b, []);
    expect(r.doc.mcp.setup).toBe('skip');
    expect(r.doc.mcp.detail).toContain('env OTHER');
    expect(calls(b)).toHaveLength(0);
  });

  test('a gbrain entry with flags before serve is left alone and named', async () => {
    const b = box({ agy: true });
    seed(b, { gbrain: { command: '/opt/bin/gbrain', args: ['--profile', 'work', 'serve'], disabled: false } });
    const r = await setup(b, []);
    expect(r.doc.mcp.setup).toBe('skip');
    expect(r.doc.mcp.detail).toContain('--profile');
    expect(calls(b)).toHaveLength(0);
  });

  test('an unrelated antigravity binary on PATH is not called when agy is absent', async () => {
    const b = box({ agy: false });
    const ide = join(b.root, 'agybin', 'antigravity');
    writeFileSync(ide, '#!/bin/sh\necho IDE_LAUNCHED >&2\nexit 99\n');
    chmodSync(ide, 0o755);
    const r = await setup(b, []);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('print');
    expect(r.stderr).not.toContain('IDE_LAUNCHED');
  });

  test('a disabled gbrain entry is registered again', async () => {
    const b = box({ agy: true });
    await setup(b, []);
    seed(b, { gbrain: { ...config(b).mcpServers.gbrain, disabled: true } });
    const r = await setup(b, []);
    expect(r.doc.mcp.setup).toBe('write');
    expect(config(b).mcpServers.gbrain.disabled).toBe(false);
  });

  test('without an agy command setup prints the command to run and still writes the block', async () => {
    const b = box({ agy: false });
    const r = await setup(b, []);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('print');
    expect(r.doc.mcp.command).toBe(`agy mcp add gbrain -- ${launcher(b)} ${b.bin} serve --surface starter --advertise verbs`);
    expect(existsSync(configPath(b))).toBe(false);
    expect(rules(b)).toContain('gbrain:brain-first:begin');
  });

  test('--dry-run writes nothing', async () => {
    const b = box({ agy: true });
    const r = await setup(b, ['--dry-run']);
    expect(r.doc.mcp.setup).toBe('write');
    expect(r.doc.mcp.detail).toContain('would register');
    expect(calls(b)).toHaveLength(0);
    expect(existsSync(configPath(b))).toBe(false);
    expect(existsSync(join(b.home, '.gemini', 'GEMINI.md'))).toBe(false);
  });

  test('an add that saves nothing exits 1', async () => {
    const b = box({ agy: true });
    const r = await setup({ ...b, env: { ...b.env, FAKE_AGY_MODE: 'save-nothing' } }, []);
    expect(r.exitCode).toBe(1);
    expect(r.doc.mcp.setup).toBe('error');
  });

  test('--instructions-only leaves MCP alone', async () => {
    const b = box({ agy: true });
    const r = await setup(b, ['--instructions-only']);
    expect(r.doc.mcp.setup).toBe('unchanged');
    expect(calls(b)).toHaveLength(0);
    expect(rules(b)).toContain('gbrain:brain-first:begin');
  });

  test('--remove --dry-run previews without duplicating the command or changing files', async () => {
    const b = box({ agy: true });
    await setup(b, []);
    const r = await runCli(['setup', 'antigravity', '--gbrain-bin', b.bin, '--remove', '--dry-run'], { env: b.env, cwd: b.root });
    expect(r.exitCode).toBe(0);
    expect(calls(b)).toHaveLength(1);
    const cmd = `${join(b.root, 'agybin', 'agy')} mcp remove gbrain`;
    expect(r.stdout.split(cmd)).toHaveLength(2);
    expect(config(b).mcpServers.gbrain).toBeDefined();
    expect(rules(b)).toContain('gbrain:brain-first:begin');
  });

  test('--remove takes out gbrain\'s entry and the block, and leaves another server', async () => {
    const b = box({ agy: true });
    seed(b, { web: { serverUrl: 'https://example.com/mcp', disabled: false } });
    await setup(b, []);
    const r = await setup(b, ['--remove']);
    expect(r.exitCode).toBe(0);
    expect(r.doc.mcp.setup).toBe('remove');
    expect(calls(b).at(-1).argv).toEqual(['mcp', 'remove', 'gbrain']);
    expect(config(b).mcpServers).toEqual({ web: { serverUrl: 'https://example.com/mcp', disabled: false } });
    expect(existsSync(join(b.home, '.gemini', 'GEMINI.md')) ? rules(b) : '').not.toContain('gbrain:brain-first:begin');
  });

  test('installs and verifies the PreInvocation per-turn hook, preserves other hooks, updates with --surface, and removes cleanly', async () => {
    const b = box({ agy: true });
    b.env.GBRAIN_HOOKS = undefined;
    mkdirSync(dirname(hooksPath(b)), { recursive: true });
    const otherHook = { PreInvocation: [{ type: 'command', command: 'echo other', timeout: 10 }] };
    writeFileSync(hooksPath(b), JSON.stringify({ herdr: otherHook }, null, 2));

    const first = await setup(b, []);
    expect(first.exitCode).toBe(0);
    expect(first.doc.turn_hook).toMatchObject({ action: 'write', path: hooksPath(b) });
    expect(first.doc.turn_hook_check).toMatchObject({ ok: true, reason: 'ran' });
    expect(hooks(b).herdr).toEqual(otherHook);
    expect(hooks(b)['gbrain-turn-rule'].PreInvocation[0].command).toContain('invocationNum');
    expect(hooks(b)['gbrain-turn-rule'].PreInvocation[0].command).toContain('search');

    const again = await setup(b, []);
    expect(again.exitCode).toBe(0);
    expect(again.doc.turn_hook.action).toBe('keep');

    const verbs = await setup(b, ['--surface', 'verbs']);
    expect(verbs.exitCode).toBe(0);
    expect(verbs.doc.turn_hook.action).toBe('write');
    expect(hooks(b)['gbrain-turn-rule'].PreInvocation[0].command).toContain('recall');

    const removed = await setup(b, ['--remove']);
    expect(removed.exitCode).toBe(0);
    expect(removed.doc.turn_hook.action).toBe('remove');
    expect(hooks(b)).toEqual({ herdr: otherHook });
  });

  test('a hand-edited gbrain-turn-rule hook is left alone, and --no-hooks skips installing it', async () => {
    const b = box({ agy: true });
    b.env.GBRAIN_HOOKS = undefined;
    const skipped = await setup(b, ['--no-hooks']);
    expect(skipped.exitCode).toBe(0);
    expect(skipped.doc.turn_hook.action).toBe('skip');
    expect(existsSync(hooksPath(b))).toBe(false);

    mkdirSync(dirname(hooksPath(b)), { recursive: true });
    const custom = { PreInvocation: [{ type: 'command', command: 'echo custom' }] };
    writeFileSync(hooksPath(b), JSON.stringify({ 'gbrain-turn-rule': custom }, null, 2));
    const left = await setup(b, []);
    expect(left.exitCode).toBe(0);
    expect(left.doc.turn_hook.action).toBe('print');
    expect(hooks(b)['gbrain-turn-rule']).toEqual(custom);
  });
});
