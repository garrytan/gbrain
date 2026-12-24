/**
 * gbrain setup on a brain one person uses: the agent it wires reads as the owner, so it finds what is marked private.
 *
 * 1. Protects: a new brain and one without private pages get an owner and a tied entry; private pages or facts, an owner
 *    who isn't this login and other live connections are asked about first, and only --as-owner ties; a brain with
 *    other members or declared shared, one whose config.json was lost, OpenClaw or Hermes on the host, a no
 *    (--no-stdio-member, for every scope and harness) and a re-run never tie by themselves.
 * 2. Fails when: a private page becomes readable without a yes, the wrong member is named owner, or the entry is tied where
 *    other people talk to the agent.
 * 3. Real seams: `bun src/cli.ts setup` spawned against a temp HOME, and `serve` started with the entry it wrote.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { blankBrain, loginOwnerId, soloOwner, soloOwnerAsk } from '../src/commands/setup-serves.ts';
import { claudeCodeMayBeShared } from '../src/commands/shared-exposure-local.ts';
import { servesStatus, type OwnerOnly, type ServesStatus } from '../src/commands/access-serves.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { box, entry, entryArgs, fakeOpenclaw, gbrain, removeTempDirs, setup, type Box } from './helpers/setup-serves-box.ts';

afterAll(removeTempDirs);
const me = loginOwnerId()!;
const TIED = ['--stdio-member', me];
const put = async (b: Box, slug: string, visibility?: string) =>
  expect((await gbrain(b, ['put', slug, '--content', `---\ntype: note\ntitle: ${slug}\n${visibility ? `visibility: ${visibility}\n` : ''}---\n# ${slug}\n\nHarbor notes.\n`])).exitCode).toBe(0);
const owner = async (b: Box) => JSON.parse((await gbrain(b, ['access', 'serves', '--json'])).stdout).owner as string | null;
const init = async (b: Box) => expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);

/** get_page through the MCP entry setup wrote, as the harness starts it. */
async function readThroughEntry(b: Box, slug: string, e: { command: string; args: string[] } = entry(b)): Promise<string> {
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
    expect(entry(b).env?.GBRAIN_BRAIN_ID).toBeUndefined();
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

  test('never where a chat-channel plugin is enabled in any of Claude Code\'s settings files, or one of them can\'t be read', async () => {
    const b = box();
    await init(b);
    const dir = join(b.home, '.claude');
    mkdirSync(dir, { recursive: true });
    for (const text of ['{"enabledPlugins":{"telegram@official":true}}', '{not json']) {
      writeFileSync(join(dir, 'settings.local.json'), text);
      expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
      expect(entryArgs(b)).not.toContain('--stdio-member');
      expect(await owner(b)).toBeNull();
    }
    const project = join(b.root, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), '{"enabledPlugins":{"slack@official":true}}');
    expect(claudeCodeMayBeShared(join(b.root, 'none'), project)).toBe(true);
    expect(claudeCodeMayBeShared(join(b.root, 'none'), join(b.root, 'none'))).toBe(false);
  }, 360_000);

  test('an entry somebody wrote by hand stays as it is; with other brains mounted, a folder keeps choosing its brain until --as-owner', async () => {
    const b = box();
    await init(b);
    const config = join(b.home, '.claude.json');
    writeFileSync(config, JSON.stringify({ mcpServers: { gbrain: { type: 'stdio', command: b.bin, args: ['serve'], env: { GBRAIN_HOME: b.home } } } }));
    for (let i = 0; i < 2; i++) {
      expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
      expect(entryArgs(b)).not.toContain('--stdio-member');
    }
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).doc.code).toBe('invalid_params');
    expect(await owner(b)).toBeNull();

    const c = box();
    await init(c);
    const other = box();
    await init(other);
    writeFileSync(join(c.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'example-mount', path: other.home, engine: 'pglite', database_path: join(other.home, '.gbrain', 'brain.pglite') }] }), { mode: 0o600 });
    expect((await setup(c, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(c)).not.toContain('--stdio-member');
    expect(entry(c).env?.GBRAIN_BRAIN_ID).toBeUndefined();
    expect((await setup(c, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    expect(entryArgs(c).slice(-2)).toEqual(TIED);
    expect(entry(c).env?.GBRAIN_BRAIN_ID).toBe('host');
  }, 360_000);

  test('config.json gone but the brain still there: setup stops before it names an owner, and the next run finds the real one', async () => {
    const b = box();
    await init(b);
    expect((await gbrain(b, ['access', 'member', 'add', 'alice-example'])).exitCode).toBe(0);
    expect((await gbrain(b, ['access', 'owner', 'set', 'alice-example'])).exitCode).toBe(0);
    await put(b, 'notes/health', 'private');
    renameSync(join(b.home, '.gbrain', 'config.json'), join(b.root, 'config.json'));
    const stopped = await setup(b, ['claude-code', '--json']);
    expect({ code: stopped.exitCode === 0, error: stopped.doc.code }).toEqual({ code: false, error: 'setup_owner_unnamed' });
    const again = await setup(b, ['claude-code', '--json']);
    expect(again.exitCode).toBe(0);
    expect(again.doc.notices.find((n: { code: string }) => n.code === 'setup_private_unread').user_message).toContain("This brain's owner is alice-example");
    expect(await owner(b)).toBe('alice-example');
    expect(entryArgs(b)).not.toContain('--stdio-member');
    expect(await readThroughEntry(b, 'notes/health')).not.toContain('Harbor notes.');
  }, 360_000);

  test('what is marked private counts also with readers or withdrawn; another owner, other connections or a shared brain never tie by themselves', async () => {
    let b = box();
    await init(b);
    const ask = async () => {
      const r = await setup(b, ['claude-code', '--json']);
      expect(r.exitCode).toBe(0);
      expect(entryArgs(b)).not.toContain('--stdio-member');
      return r.doc.notices.find((n: { code: string }) => n.code === 'setup_private_unread')?.why as string | undefined;
    };
    expect((await gbrain(b, ['put', 'notes/salary', '--content', `---\ntype: note\ntitle: Salary\nvisibility: private\nreadable_by: [${me}]\n---\n# Salary\n\nHarbor notes.\n`])).exitCode).toBe(0);
    expect(await ask()).toContain('keeps 1 page from');
    b = box();
    await init(b);
    await put(b, 'notes/plan');
    const saved = await gbrain(b, ['remember', 'Harbor private fact', '--entity', 'notes/plan', '--visibility', 'private', '--provenance', 'test', '--json']);
    expect((await gbrain(b, ['forget', String(JSON.parse(saved.stdout).fact_id ?? JSON.parse(saved.stdout).id)])).exitCode).toBe(0);
    expect(await ask()).toContain('keeps 1 fact from');

    const d = box();
    await init(d);
    for (const id of [me, 'ben-example']) expect((await gbrain(d, ['access', 'member', 'add', id])).exitCode).toBe(0);
    expect((await gbrain(d, ['access', 'owner', 'set', me])).exitCode).toBe(0);
    expect((await gbrain(d, ['config', 'set', 'mcp.stdio_member', 'ben-example'])).exitCode).toBe(0);
    expect((await gbrain(d, ['access', 'member', 'disable', 'ben-example'])).exitCode).toBe(0);
    expect((await setup(d, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(d)).not.toContain('--stdio-member');

    const c = box();
    await init(c);
    expect((await gbrain(c, ['auth', 'create', 'laptop'])).exitCode).toBe(0);
    const keys = await setup(c, ['claude-code', '--json']);
    expect(keys.doc.notices.find((n: { code: string }) => n.code === 'setup_private_unread').user_message).toContain('1 other connection can use this brain');
    expect(await owner(c)).toBeNull();
    expect((await gbrain(c, ['config', 'set', 'brain.audience', 'shared'])).exitCode).toBe(0);
    const shared = await setup(c, ['claude-code', '--json']);
    expect(shared.doc.notices.map((n: { code: string }) => n.code)).not.toContain('setup_private_unread');
    expect((await setup(c, ['claude-code', '--as-owner', '--json'])).doc.code).toBe('invalid_params');
    expect(await owner(c)).toBeNull();
    expect(entryArgs(c)).not.toContain('--stdio-member');
  }, 360_000);

  test('a no holds for a project, for the other harness and after --remove; --as-owner takes it back, also when the member already exists', async () => {
    const b = box();
    await init(b);
    expect((await gbrain(b, ['setup', 'claude-code', '--no-stdio-member', '--gbrain-bin', b.bin])).exitCode).toBe(0);
    expect((await setup(b, ['codex', '--dry-run', '--json'])).doc.target.stdio_member).toBeUndefined();
    expect((await setup(b, ['claude-code', '--scope', 'project', '--dry-run', '--json'])).doc.target.stdio_member).toBeUndefined();
    expect((await gbrain(b, ['setup', 'claude-code', '--remove', '--gbrain-bin', b.bin])).exitCode).toBe(0);
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b)).not.toContain('--stdio-member');
    expect(await owner(b)).toBeNull();
    expect((await gbrain(b, ['access', 'member', 'add', me])).exitCode).toBe(0);
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
    expect((await setup(b, ['codex', '--dry-run', '--json'])).doc.target.stdio_member).toBe(me);
  }, 360_000);

  test('a session that is open holds the brain: a no still counts later, and setup says to close it instead of tying nothing without a word', async () => {
    const b = box();
    await init(b);
    expect((await setup(b, ['claude-code', '--no-stdio-member', '--json'])).exitCode).toBe(0);
    expect((await gbrain(b, ['access', 'serves', 'tie-clear', '--json'])).exitCode).toBe(0);
    rmSync(join(b.home, '.gbrain', 'setup-tie-declined'));
    const e = entry(b);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: e.command, args: e.args, stderr: 'ignore',
      env: { PATH: process.env.PATH!, HOME: b.home, GBRAIN_HOME: b.home, OPENCLAW_STATE_DIR: join(b.root, 'openclaw-state'), HERMES_HOME: join(b.root, 'hermes') } }));
    try {
      const plain = await setup(b, ['claude-code', '--json']);
      expect(plain.exitCode).toBe(0);
      expect(plain.stderr).toContain('quit every session that uses gbrain');
      const yes = await setup(b, ['claude-code', '--as-owner', '--json']);
      expect(yes.exitCode).not.toBe(0);
      expect(yes.stdout).toContain('Quit the claude-code session');
      const no = await setup(b, ['claude-code', '--no-stdio-member', '--json']);
      expect(no.exitCode).toBe(0);
      expect(no.stderr).not.toContain('could not be saved');
    } finally { await client.close(); }
    for (const run of [['claude-code'], ['codex'], ['claude-code', '--brain', 'host']]) expect((await setup(b, [...run, '--dry-run', '--json'])).doc.target.stdio_member).toBeUndefined();
    expect((await setup(b, ['claude-code', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b)).not.toContain('--stdio-member');
    expect(await owner(b)).toBeNull();
    expect((await setup(b, ['claude-code', '--as-owner', '--json'])).exitCode).toBe(0);
    expect(entryArgs(b).slice(-2)).toEqual(TIED);
  }, 360_000);

  test('the decision, case by case', () => {
    const unbound = { member: null, previous: null };
    const flags = { dryRun: false };
    const NOTHING: OwnerOnly = { pages: 0, facts: 0, keys: 0, shared: false, declined: false };
    const status = (s: Partial<ServesStatus>, only: Partial<OwnerOnly> = {}): ServesStatus => ({ serves: 'one', from: 'members', enabled_members: [], since: null, owner: null, stdio_member: null, owner_only: { ...NOTHING, ...only }, ...s });
    const tied = { member: me, name: true, ask: null };
    expect(soloOwner(flags, null, false, unbound, false)).toEqual(tied);
    expect(soloOwner(flags, status({}), true, unbound, false)).toEqual(tied);
    expect(soloOwner(flags, status({ owner: me, enabled_members: [me] }), true, unbound, false)).toEqual({ ...tied, name: false });
    expect(soloOwner(flags, null, true, unbound, false)).toBeNull();
    expect(soloOwner(flags, status({ owner_only: undefined }), true, unbound, false)).toBeNull();
    const alice = status({ owner: 'alice-example', enabled_members: ['alice-example'] });
    expect(soloOwner(flags, alice, true, unbound, false)?.ask?.owner).toBe('alice-example');
    expect(soloOwnerAsk('claude-code', 'Claude Code', soloOwner(flags, alice, true, unbound, false)!, { name: 'work', scope: 'project', source: 'notes' }).fix!.argv)
      .toEqual(['gbrain', 'setup', 'claude-code', '--scope', 'project', '--name', 'work', '--source', 'notes', '--as-owner']);
    expect(soloOwner({ ...flags, asOwner: true }, alice, true, unbound, false)).toEqual({ member: 'alice-example', name: false, ask: null });
    for (const only of [{ facts: 1 }, { pages: 1 }, { keys: 1 }]) {
      expect(soloOwner(flags, status({}, only), true, unbound, false)?.ask).not.toBeNull();
      expect(soloOwner({ ...flags, asOwner: true }, status({}, only), true, unbound, false)?.ask).toBeNull();
      expect(blankBrain(status({}, only))).toBe(false);
    }
    for (const s of [status({ enabled_members: ['ben-example'] }), status({ owner: me, enabled_members: [me, 'ben-example'] }), status({ serves: 'several', owner: me, enabled_members: [me] }), status({}, { shared: true })]) {
      expect(soloOwner({ ...flags, asOwner: true }, s, true, unbound, false)).toBeNull();
      expect(blankBrain(s)).toBe(false);
    }
    expect(soloOwner(flags, status({}, { declined: true }), true, unbound, false)).toBeNull();
    expect(soloOwner({ ...flags, asOwner: true }, status({}, { declined: true }), true, unbound, false)).toEqual(tied);
    expect(soloOwner({ ...flags, noStdioMember: true }, status({}), true, unbound, false)).toBeNull();
    expect(soloOwner(flags, status({}), true, unbound, true)).toBeNull();
    expect(soloOwner(flags, status({}), true, { member: 'alice-example', previous: 'alice-example' }, false)).toBeNull();
    expect(blankBrain(status({}))).toBe(true);
  });
});

describe('what a connection bound to nobody cannot read', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({ database_url: '' }); await engine.initSchema(); }, 60_000);
  afterAll(() => engine.disconnect());

  test('facts nobody but the owner reads count: replaced ones, and open ones from an owner-only source; so does a deleted private page', async () => {
    const facts = async () => (await servesStatus(engine, { openPages: false, ownerOnly: true })).owner_only!.facts;
    const add = (source: string, visibility: string, expired: string) => engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, expired_at) VALUES ($1, NULL, 'Harbor fact', 'fact', $2, 'test', ${expired})`, [source, visibility]);
    await add('default', 'world', 'NULL');
    expect(await facts()).toBe(0);
    await add('default', 'private', 'now()');
    expect(await facts()).toBe(1);
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('messages', 'messages', '{"owner_only": true}'::jsonb)`);
    await add('messages', 'world', 'NULL');
    expect(await facts()).toBe(2);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at) VALUES ('default', 'notes/old', 'note', 'Old', 'Harbor', '{"visibility": "private"}'::jsonb, now())`);
    expect((await servesStatus(engine, { openPages: false, ownerOnly: true })).owner_only!.pages).toBe(1);
  }, 120_000);
});
