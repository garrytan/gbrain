/**
 * gbrain setup on a brain one person uses: the agent it wires reads as the owner, so it finds what is marked private.
 *
 * 1. Protects: a brain setup creates gets an owner and a tied entry, and what is saved private reads back through it; an
 *    existing brain is tied only with --as-owner; OpenClaw, Hermes or a chat-channel plugin on the host, another member,
 *    another owner, other brains and --no-stdio-member never tie.
 * 2. Fails when: the agent on a new brain gets page_not_found for a private page, or a private page becomes readable
 *    without a yes or where other people talk to the agent.
 * 3. Real seams: `bun src/cli.ts setup` spawned against a temp HOME, and `serve` started with the entry it wrote.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { nameOwner } from '../src/commands/setup-owner-tie.ts';
import { loginOwnerId } from '../src/commands/setup-serves.ts';
import { claudeCodeMayBeShared } from '../src/commands/shared-exposure-local.ts';
import { box, entry, entryArgs, fakeOpenclaw, gbrain, removeTempDirs, setup, tempDir, type Box } from './helpers/setup-serves-box.ts';

afterAll(removeTempDirs);
const me = loginOwnerId()!;
const TIED = ['--stdio-member', me];
type Entry = { command: string; args: string[]; env?: Record<string, string> };
const claude = (b: Box) => entry(b) as Entry;
const codex = (b: Box) => (Bun.TOML.parse(readFileSync(join(b.home, '.codex', 'config.toml'), 'utf8')) as any).mcp_servers.gbrain as Entry;
const ok = async (b: Box, args: string[], env: Record<string, string> = {}) => expect(await gbrain(b, args, env)).toMatchObject({ exitCode: 0 });
const init = (b: Box) => ok(b, ['init', '--pglite', '--no-embedding', '--json']);
const put = (b: Box, slug: string, visibility?: string) => ok(b, ['put', slug, '--content', `---\ntype: note\ntitle: ${slug}\n${visibility ? `visibility: ${visibility}\n` : ''}---\n# ${slug}\n\nHarbor notes.\n`]);
const owner = async (b: Box) => JSON.parse((await gbrain(b, ['access', 'serves', '--json'])).stdout).owner as string | null;
const untied = async (b: Box, who: string | null = null) => { expect(entryArgs(b)).not.toContain('--stdio-member'); expect(await owner(b)).toBe(who); };

/** One tool call through the MCP entry setup wrote, as the harness starts it. */
async function call(b: Box, e: Entry, name: string, args: Record<string, unknown>): Promise<string> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: e.command, args: e.args, stderr: 'ignore',
    env: { ...(e.env ?? {}), PATH: process.env.PATH!, HOME: b.home, GBRAIN_HOME: b.home, OPENCLAW_STATE_DIR: join(b.root, 'openclaw-state'), HERMES_HOME: join(b.root, 'hermes-home') } }));
  try { return ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content.map(c => c.text).join('\n'); }
  finally { await client.close(); }
}
const read = (b: Box, slug: string, e: Entry = claude(b)) => call(b, e, 'get_page', { slug });

describe('gbrain setup ties the agent to the owner of a brain one person uses', () => {
  test('a new brain: private pages read back through the Claude Code entry; a re-run keeps it, Codex added later is tied too, and a later member never reads them', async () => {
    const b = box();
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect(await owner(b)).toBe(me);
    await put(b, 'notes/health', 'private');
    expect(await read(b, 'notes/health')).toContain('Harbor notes.');
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
    expect(codex(b).args.slice(-2)).toEqual(TIED);
    expect(await read(b, 'notes/health', codex(b))).toContain('Harbor notes.');
    await ok(b, ['access', 'member', 'add', 'ben-example']);
    const unbound = { ...claude(b), args: claude(b).args.slice(0, -2) };
    for (const e of [unbound, { ...unbound, args: [...unbound.args, '--stdio-member', 'ben-example'] }]) expect(await read(b, 'notes/health', e)).toContain('page_not_found');
  }, 360_000);

  test('a new brain through Codex: a dry run names the owner and writes nothing, then the entry is tied', async () => {
    const b = box();
    expect((await setup(b, ['codex', '--dry-run', '--json'])).doc.target.stdio_member).toBe(me);
    expect(existsSync(join(b.home, '.gbrain', 'brain.pglite'))).toBe(false);
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
    expect(codex(b).args.slice(-2)).toEqual(TIED);
    expect(await owner(b)).toBe(me);
  }, 360_000);

  test('an entry that outlived its brain reads the new one setup creates', async () => {
    for (const [harness, of] of [['claude-code', claude], ['codex', codex]] as const) {
      const b = box();
      expect((await setup(b, [harness, '--json'])).exitCode).toBe(0);
      const before = of(b);
      rmSync(join(b.home, '.gbrain'), { recursive: true });
      const again = await setup(b, [harness, '--json']);
      expect(again.exitCode, again.stderr).toBe(0);
      expect(of(b)).toEqual(before);
      expect(await owner(b)).toBe(me);
      await put(b, 'notes/health', 'private');
      expect(await read(b, 'notes/health', of(b))).toContain('Harbor notes.');
    }
  }, 360_000);

  test('an existing brain stays closed until --as-owner, which the note names', async () => {
    const b = box();
    await init(b);
    await put(b, 'notes/health', 'private');
    const r = await setup(b, ['claude-code', '--json']);
    expect(r.doc.notes.join('\n')).toContain('gbrain setup claude-code --as-owner');
    await untied(b);
    expect(await read(b, 'notes/health')).toContain('page_not_found');
    expect((await setup(b, ['claude-code', '--as-owner', '--dry-run', '--json'])).exitCode).toBe(0);
    await untied(b);
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect(await read(b, 'notes/health')).toContain('Harbor notes.');
    expect((await setup(b, ['claude-code', '--no-stdio-member', '--json'])).exitCode).toBe(0);
    await untied(b, me);
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    await untied(b, me);
  }, 360_000);

  test('a new brain is not tied where OpenClaw, Hermes or a chat-channel plugin runs, or with --no-stdio-member', async () => {
    const plugin = box();
    mkdirSync(join(plugin.home, '.claude'), { recursive: true });
    writeFileSync(join(plugin.home, '.claude', 'settings.local.json'), '{"enabledPlugins":{"telegram@official":true}}');
    const oc = box(), hermes = box(), no = box();
    for (const [b, args, env] of [[oc, [], { PATH: `${fakeOpenclaw(oc)}:${process.env.PATH}` }], [hermes, [], { HERMES_HOME: hermes.root }], [plugin, [], {}], [no, ['--no-stdio-member'], {}]] as Array<[Box, string[], Record<string, string>]>) {
      await ok(b, ['setup', 'claude-code', ...args, '--gbrain-bin', b.bin], env);
      await untied(b);
    }
    expect((await setup(plugin, ['claude-code', '--as-owner', '--json'])).doc.code).toBe('invalid_params');
    await untied(plugin);
    const dir = tempDir('gbrain-claude-settings-');
    expect(claudeCodeMayBeShared(dir, dir)).toBe(false);
    writeFileSync(join(dir, 'settings.json'), '{not json');
    expect(claudeCodeMayBeShared(dir, dir)).toBe(true);
  }, 360_000);

  test('a brain of another owner is never tied by itself, one with another member not even with --as-owner; a hand-written entry stays, and a brain whose config.json is gone names no owner', async () => {
    const b = box();
    await init(b);
    await ok(b, ['access', 'member', 'add', 'alice-example']);
    await ok(b, ['access', 'owner', 'set', 'alice-example']);
    await put(b, 'notes/health', 'private');
    renameSync(join(b.home, '.gbrain', 'config.json'), join(b.root, 'config.json'));
    await setup(b, ['claude-code', '--json']);
    if (!existsSync(join(b.home, '.gbrain', 'config.json'))) renameSync(join(b.root, 'config.json'), join(b.home, '.gbrain', 'config.json'));
    expect(await owner(b)).toBe('alice-example');
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    await untied(b, 'alice-example');
    expect(await read(b, 'notes/health')).toContain('page_not_found');

    const c = box();
    await init(c);
    await ok(c, ['access', 'member', 'add', 'ben-example']);
    expect((await setup(c, ['claude-code', '--as-owner', '--json'])).doc.code).toBe('invalid_params');
    expect((await setup(c, ['claude-code', '--json'])).exitCode).toBe(0);
    await untied(c);

    const d = box();
    await init(d);
    const byHand = JSON.stringify({ mcpServers: { gbrain: { type: 'stdio', command: d.bin, args: ['serve'], env: { GBRAIN_HOME: d.home } } } });
    writeFileSync(join(d.home, '.claude.json'), byHand);
    expect((await setup(d, ['claude-code', '--as-owner', '--json'])).doc.code).toBe('invalid_params');
    expect(readFileSync(join(d.home, '.claude.json'), 'utf8')).toBe(byHand);
    await untied(d);
  }, 360_000);

  test('setup never takes a mounted brain for a new one, and never names an owner over one who is switched off', async () => {
    const b = box(), team = box();
    await init(team);
    for (const id of ['alice-example', 'charlie-example']) await ok(team, ['access', 'member', 'add', id]);
    await ok(team, ['access', 'owner', 'set', 'alice-example']);
    mkdirSync(join(b.home, '.gbrain'), { recursive: true });
    writeFileSync(join(b.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: team.home, engine: 'pglite', database_path: join(team.home, '.gbrain', 'brain.pglite') }] }), { mode: 0o600 });
    for (const env of [{}, { GBRAIN_BRAIN_ID: 'team' }]) {
      await gbrain(b, ['setup', 'claude-code', '--gbrain-bin', b.bin], env);
      if (existsSync(join(b.home, '.claude.json'))) expect(entryArgs(b)).not.toContain('--stdio-member');
      expect(await owner(team)).toBe('alice-example');
    }

    const c = box();
    await init(c);
    for (const id of ['alice-example', me]) await ok(c, ['access', 'member', 'add', id]);
    await ok(c, ['access', 'owner', 'set', 'alice-example']);
    await ok(c, ['access', 'member', 'disable', 'alice-example']);
    const refused = await setup(c, ['claude-code', '--as-owner']);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain('already named (alice-example)');
    expect(existsSync(join(c.home, '.claude.json'))).toBe(false);
    expect((await gbrain(c, ['access', 'owner'])).stdout).toContain('"alice-example"');
  }, 360_000);

  test('an owner setup could not read is never replaced', () => {
    const dir = tempDir('gbrain-owner-unread-'), launcher = join(dir, 'gbrain'), calls = join(dir, 'calls');
    writeFileSync(launcher, `#!/bin/sh\necho "$*" >> '${calls}'\n[ "$2 $3" = 'owner --json' ] || exit 0\necho '{"error":"pglite_busy","code":"pglite_busy"}'\nexit 1\n`, { mode: 0o755 });
    expect(() => nameOwner(launcher, me, null)).toThrow("couldn't read this brain's owner");
    expect(readFileSync(calls, 'utf8')).toBe('access owner --json\n');
  });

  test('with another brain mounted, a new entry on the owner\'s brain waits for --as-owner, which keeps its sessions on this brain', async () => {
    const b = box(), other = box();
    await init(b);
    await init(other);
    await ok(b, ['access', 'member', 'add', me]);
    await ok(b, ['access', 'owner', 'set', me]);
    writeFileSync(join(b.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'example-mount', path: other.home, engine: 'pglite', database_path: join(other.home, '.gbrain', 'brain.pglite') }] }), { mode: 0o600 });
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    await untied(b, me);
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect(claude(b).env?.GBRAIN_BRAIN_ID).toBe('host');
  }, 360_000);
});
