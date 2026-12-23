/**
 * gbrain setup on a brain one person uses: the agent it wires reads as the owner, so it finds what is marked private.
 *
 * 1. Protects: a new brain and one without private pages get an owner and a tied entry; a brain that holds private pages
 *    or facts, or pages of an owner-only source, is asked about first with their number, and only --as-owner ties it;
 *    --no-stdio-member, OpenClaw or Hermes on the host, a brain with another member, an owner that is no longer enabled
 *    and a re-run never tie by themselves.
 * 2. Fails when: a private page becomes readable without a yes, the wrong member is named owner, or the entry is tied where
 *    other people talk to the agent.
 * 3. Real seams: `bun src/cli.ts setup` spawned against a temp HOME, and `serve` started with the entry it wrote.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loginOwnerId, soloOwner } from '../src/commands/setup-serves.ts';
import type { ServesStatus } from '../src/commands/access-serves.ts';
import { box, entry, entryArgs, fakeOpenclaw, gbrain, removeTempDirs, setup, type Box } from './helpers/setup-serves-box.ts';

afterAll(removeTempDirs);
const me = loginOwnerId()!;
const TIED = ['--stdio-member', me];
const put = async (b: Box, slug: string, visibility?: string) =>
  expect((await gbrain(b, ['put', slug, '--content', `---\ntype: note\ntitle: ${slug}\n${visibility ? `visibility: ${visibility}\n` : ''}---\n# ${slug}\n\nHarbor notes.\n`])).exitCode).toBe(0);
const owner = async (b: Box) => JSON.parse((await gbrain(b, ['access', 'serves', '--json'])).stdout).owner as string | null;
const init = async (b: Box) => expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);

/** get_page through the MCP entry setup wrote, as the harness starts it. */
async function readThroughEntry(b: Box, slug: string, e = entry(b)): Promise<string> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: e.command, args: e.args, stderr: 'ignore',
    env: { PATH: process.env.PATH!, HOME: b.home, GBRAIN_HOME: b.home, OPENCLAW_STATE_DIR: join(b.root, 'openclaw-state'), HERMES_HOME: join(b.root, 'hermes') } }));
  try { return ((await client.callTool({ name: 'get_page', arguments: { slug } })) as { content: Array<{ text: string }> }).content.map(c => c.text).join('\n'); }
  finally { await client.close(); }
}

describe('gbrain setup on a brain one person uses', () => {
  test('a new brain: the entry is tied to its owner, who reads back what the agent saves as private; a re-run keeps it', async () => {
    const b = box();
    const first = await setup(b, ['claude-code', '--json']);
    expect({ code: first.exitCode, notices: first.doc?.notices?.map((n: { code: string }) => n.code).includes('setup_private_unread') }).toEqual({ code: 0, notices: false });
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect(await owner(b)).toBe(me);
    await put(b, 'notes/health', 'private');
    expect(await readThroughEntry(b, 'notes/health')).toContain('Harbor notes.');
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
  }, 360_000);

  test('a brain that holds private pages is asked about first; only --as-owner opens them to the agent', async () => {
    const b = box();
    await init(b);
    await put(b, 'notes/plan');
    await put(b, 'notes/health', 'private');
    expect((await gbrain(b, ['remember', 'Harbor private fact', '--entity', 'notes/plan', '--visibility', 'private', '--provenance', 'test'])).exitCode).toBe(0);
    const asked = await setup(b, ['claude-code', '--json']);
    expect(asked.exitCode).toBe(0);
    const notice = asked.doc.notices.find((n: { code: string }) => n.code === 'setup_private_unread');
    expect(notice.why).toContain('1 page and 1 fact');
    expect(notice.fix.next).toBe('ask_user');
    expect(notice.fix.argv).toEqual(['gbrain', 'setup', 'claude-code', '--as-owner']);
    expect(entryArgs(b)).not.toContain('--stdio-member');
    expect(await owner(b)).toBeNull();
    expect(await readThroughEntry(b, 'notes/health')).toContain('page_not_found');
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect(await readThroughEntry(b, 'notes/health')).toContain('Harbor notes.');
  }, 360_000);

  test('codex on a brain without private pages is tied; a dry run says so and writes nothing', async () => {
    const b = box();
    await init(b);
    await put(b, 'notes/plan');
    const dry = await setup(b, ['codex', '--dry-run', '--json']);
    expect(dry.doc.target.stdio_member).toBe(me);
    expect(await owner(b)).toBeNull();
    expect(existsSync(join(b.home, '.codex', 'config.toml'))).toBe(false);
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
    expect(((Bun.TOML.parse(readFileSync(join(b.home, '.codex', 'config.toml'), 'utf8')) as any).mcp_servers.gbrain.args as string[]).slice(-2)).toEqual(TIED);
    expect(await owner(b)).toBe(me);
  }, 360_000);

  test('a first other person joins later: the owner\'s entry still reads private pages, every connection that names nobody or them does not', async () => {
    const b = box();
    await init(b);
    await put(b, 'notes/plan');
    await setup(b, ['claude-code', '--no-stdio-member', '--json']);
    const unbound = entry(b);
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    await put(b, 'notes/health', 'private');
    expect(await readThroughEntry(b, 'notes/health', unbound)).not.toContain('Harbor notes.');
    expect((await gbrain(b, ['access', 'member', 'add', 'ben-example'])).exitCode).toBe(0);
    expect(await readThroughEntry(b, 'notes/health')).toContain('Harbor notes.');
    expect(await readThroughEntry(b, 'notes/health', unbound)).not.toContain('Harbor notes.');
    const asBen = { ...unbound, args: [...unbound.args, '--stdio-member', 'ben-example'] };
    expect(await readThroughEntry(b, 'notes/health', asBen)).not.toContain('Harbor notes.');
    expect(await readThroughEntry(b, 'notes/plan', asBen)).toContain('Harbor notes.');
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
  }, 360_000);

  test('never by itself where OpenClaw is installed, with --no-stdio-member, or with another member on the brain', async () => {
    const b = box();
    await init(b);
    for (const [args, env] of [[[], { PATH: `${fakeOpenclaw(b)}:${process.env.PATH}` }], [[], { HERMES_HOME: b.root }], [['--no-stdio-member'], {}]] as Array<[string[], Record<string, string>]>) {
      expect((await gbrain(b, ['setup', 'claude-code', ...args, '--gbrain-bin', b.bin], env)).exitCode).toBe(0);
      expect(entryArgs(b)).not.toContain('--stdio-member');
      expect(await owner(b)).toBeNull();
    }
    expect((await setup(b, ['claude-code'])).exitCode).toBe(0);
    expect(entryArgs(b)).not.toContain('--stdio-member');
    expect(await owner(b)).toBeNull();
    expect((await gbrain(b, ['access', 'member', 'add', 'ben-example'])).exitCode).toBe(0);
    const refused = await setup(b, ['claude-code', '--as-owner', '--json']);
    expect({ code: refused.exitCode === 0, error: refused.doc.code }).toEqual({ code: false, error: 'invalid_params' });
    expect((await setup(b, ['codex'])).exitCode).toBe(0);
    expect(readFileSync(join(b.home, '.codex', 'config.toml'), 'utf8')).not.toContain('--stdio-member');
    expect(entryArgs(b)).not.toContain('--stdio-member');
    expect(await owner(b)).toBeNull();
  }, 360_000);

  test('the decision, case by case', () => {
    const unbound = { member: null, previous: null };
    const flags = { dryRun: false };
    const status = (s: Partial<ServesStatus>): ServesStatus => ({ serves: 'one', from: 'members', enabled_members: [], since: null, owner: null, stdio_member: null, owner_only: { pages: 0, facts: 0 }, ...s });
    expect(soloOwner(flags, false, null, false, unbound, false)).toEqual({ member: me, name: true, ask: null });
    expect(soloOwner(flags, false, null, true, unbound, false)).toBeNull();
    expect(soloOwner(flags, false, status({ owner_only: undefined }), true, unbound, false)).toBeNull();
    expect(soloOwner(flags, false, status({ owner: 'alice-example', enabled_members: ['alice-example'] }), true, unbound, false)).toEqual({ member: 'alice-example', name: false, ask: null });
    expect(soloOwner(flags, false, status({ owner_only: { pages: 0, facts: 1 } }), true, unbound, false)?.ask).toEqual({ pages: 0, facts: 1 });
    expect(soloOwner({ ...flags, asOwner: true }, false, status({ owner_only: { pages: 3, facts: 1 } }), true, unbound, false)?.ask).toBeNull();
    for (const s of [{ enabled_members: ['ben-example'] }, { owner_inactive: true as const }, { serves: 'several' as const, enabled_members: [me, 'ben-example'], owner: me }, { stdio_member: 'ben-example' }]) {
      expect(soloOwner({ ...flags, asOwner: true }, false, status(s), true, unbound, false)).toBeNull();
    }
    expect(soloOwner(flags, false, status({}), true, unbound, true)).toBeNull();
    expect(soloOwner(flags, true, status({}), true, unbound, false)).toBeNull();
    expect(soloOwner(flags, false, status({}), true, { member: 'alice-example', previous: 'alice-example' }, false)).toBeNull();
  });
});
