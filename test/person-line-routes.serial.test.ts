/**
 * The person line (access/person-line.ts) where a person's agent meets it outside MCP dispatch.
 *
 * 1. Protects: a CLI read made for a member, in enforced member mode or on a thin client, prints the line on stderr and
 *    leaves stdout byte for byte as it was; `gbrain serve --about` gives a stdio server that belongs to nobody its line;
 *    the owner writes, sees and clears a line with `gbrain access member set` and `gbrain auth rescope`.
 * 2. Fails when: a script that parses stdout meets the block, a route drops it, or an over-long line starts a server.
 * 3. Existing coverage: test/access-person-line.test.ts pins whose line a read carries, in process.
 * 4. Real seams: src/cli.ts as a child process, the MCP SDK's stdio client, and the production serve-http app.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { takeBindingFlags } from '../src/commands/auth-binding.ts';
import { addMember, bindCredential, disableMember } from '../src/core/access/members.ts';
import { PERSON_LINE_MARKER, personLineOf } from '../src/core/access/person-line-text.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { _clearMcpClientTokenCache, callRemoteTool, unpackToolResult } from '../src/core/mcp-client.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseStdioAboutFlag } from '../src/core/stdio-member-flag.ts';
import { CLI, enforcedMemberBrain, MEMBER, NOTICE, PAGES } from './helpers/enforced-member-brain.ts';
import { ownerCookie, registerOAuthClient, startServeHttp, thinClientConfig, type LiveServeHttp } from './helpers/live-mcp-servers.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ABOUT = 'Our outside accountant. Works on budget and invoices.';

test('--about is read from a credential command and from serve, checked before anything starts', () => {
  expect(takeBindingFlags(['--token', 'x', '--about', ABOUT])).toEqual({ args: ['--token', 'x'], patch: { about: ABOUT } });
  expect(takeBindingFlags(['--about=none'])).toEqual({ args: [], patch: { about: null } });
  expect(() => takeBindingFlags(['--about', 'x'.repeat(201)])).toThrow('201 characters');
  expect(parseStdioAboutFlag(['serve'], false)).toBeUndefined();
  expect(parseStdioAboutFlag(['serve', '--about', ABOUT], false)).toBe(ABOUT);
  expect(parseStdioAboutFlag([`--about=${ABOUT}`], false)).toBe(ABOUT);
  expect(() => parseStdioAboutFlag(['--about'], false)).toThrow('empty');
});

for (const kind of testBackends()) {
  describe(`the line on the command line and a local server (${kind})`, () => {
    const brain = enforcedMemberBrain(kind);
    const { cli } = brain;

    test('the owner writes it, an enforced read prints it on stderr only, and clearing it takes it away', async () => {
      const reads = [['get', PAGES.open.slug], ['search', 'harbor ledger', '--json'], ['list', '--json']];
      const before: string[] = [];
      for (const args of reads) before.push((await cli(args)).stdout);
      const set = await cli(['access', 'member', 'set', MEMBER, '--about', ABOUT], { member: null });
      expect(set).toMatchObject({ exitCode: 0 });
      expect(set.stdout).toContain(`about: ${ABOUT}`);
      for (const [i, args] of reads.entries()) {
        const r = await cli(args);
        expect({ args, exit: r.exitCode, stdout: r.stdout }).toEqual({ args, exit: 0, stdout: before[i]! });
        expect(r.stderr).toContain(NOTICE);
        expect(r.stderr).toContain(`${PERSON_LINE_MARKER}\nWho this answer is for, in the brain owner's words: "${ABOUT}"`);
      }
      const owner = await cli(['get', PAGES.open.slug], { member: null });
      expect(owner.stdout + owner.stderr).not.toContain(PERSON_LINE_MARKER);
      expect((await cli(['access', 'member', 'set', MEMBER], { member: null })).stderr).toContain('--about');
      const listed = JSON.parse((await cli(['access', 'member', 'list', '--json'], { member: null })).stdout) as { members: Array<{ id: string; about: string | null }> };
      expect(listed.members.find(m => m.id === MEMBER)?.about).toBe(ABOUT);
      expect((await cli(['access', 'member', 'set', MEMBER, '--about', 'none'], { member: null })).exitCode).toBe(0);
      expect((await cli(reads[0]!)).stderr).not.toContain(PERSON_LINE_MARKER);
    }, 300_000);

    test('auth rescope writes a connection\'s line and access check shows it', async () => {
      const minted = await cli(['auth', 'create', 'office-bot', '--scopes', 'read', '--reads-unscoped', '--yes', '--about', 'Our shared office assistant.'], { member: null });
      expect(minted).toMatchObject({ exitCode: 0 });
      expect(minted.stdout).toContain('about: "Our shared office assistant."');
      const check = async () => (JSON.parse((await cli(['access', 'check', '--token', 'office-bot', '--json'], { member: null })).stdout) as { about: string | null }).about;
      expect(await check()).toBe('Our shared office assistant.');
      expect((await cli(['auth', 'rescope', '--token', 'office-bot', '--about', 'none'], { member: null })).exitCode).toBe(0);
      expect(await check()).toBeNull();
      const mintBound = await cli(['auth', 'create', 'bobs-laptop', '--scopes', 'read', '--member', 'bob-example', '--about', 'Bob.'], { member: null });
      expect({ failed: mintBound.exitCode !== 0, says: mintBound.stderr.includes('belongs to "bob-example"') }).toEqual({ failed: true, says: true });
      expect((await cli(['auth', 'create', 'bobs-laptop', '--scopes', 'read', '--member', 'bob-example'], { member: null })).exitCode).toBe(0);
      const scopes = async () => JSON.stringify(await brain.withBrain(engine => engine.executeRaw(`SELECT scopes, about FROM access_tokens WHERE name = 'bobs-laptop' AND revoked_at IS NULL`)));
      const before = await scopes();
      const refused = await cli(['auth', 'rescope', '--token', 'bobs-laptop', '--scopes', 'read,write', '--about', 'Bob.'], { member: null });
      expect({ failed: refused.exitCode !== 0, says: refused.stderr.includes('belongs to "bob-example"') }).toEqual({ failed: true, says: true });
      expect(await scopes()).toBe(before);
    }, 300_000);

    test('serve --about gives a server that belongs to nobody its line; it refuses --http and a line that is too long', async () => {
      const env = (extra: Record<string, string> = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/DATABASE_URL|API_KEY|GBRAIN_/.test(k))) as Record<string, string>,
        HOME: join(brain.root, 'home'), GBRAIN_HOME: join(brain.root, 'home'), GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', ...extra });
      const read = async (args: string[]) => {
        const client = new Client({ name: 'line-test', version: '0' });
        await client.connect(new StdioClientTransport({ command: 'bun', args: ['run', CLI, 'serve', ...args], cwd: brain.root, env: env(), stderr: 'ignore' }));
        try { return await client.callTool({ name: 'get_page', arguments: { slug: PAGES.open.slug } }) as { content: Array<{ text: string }>; isError?: boolean }; } finally { await client.close(); }
      };
      const named = await read(['--stdio-member', 'bob-example', '--about', 'The warehouse group chat.']);
      expect([named.isError ? named.content[0]!.text : null, personLineOf(named.content)]).toEqual([null, null]);
      // A brain with one member serves one person, so a server bound to nobody may read.
      await brain.withBrain(async engine => { for (const id of [MEMBER, 'bob-example']) await disableMember(engine, id); });
      const unbound = await read(['--about', 'The warehouse group chat.']);
      expect({ error: unbound.isError ? unbound.content[0]!.text : null }).toEqual({ error: null });
      expect(personLineOf(unbound.content)).toContain('in the brain owner\'s words: "The warehouse group chat."');
      for (const args of [['serve', '--http', '--about', 'x'], ['serve', '--about', 'x'.repeat(201)]]) {
        const r = await cli(args, { member: null });
        expect({ args: args.length, failed: r.exitCode !== 0, names: /--about|201 characters/.test(r.stderr) }).toEqual({ args: args.length, failed: true, names: true });
      }
    }, 300_000);
  });
}

describe('the line on a thin client', () => {
  let engine: PGLiteEngine;
  let serve: LiveServeHttp;
  let config: GBrainConfig;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-person-line-'));
  const inHome = (fn: () => Promise<void>) => () => withEnv({ GBRAIN_HOME: home }, fn);

  beforeAll(inHome(async () => {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    serve = await startServeHttp(engine);
    await addMember(engine, 'bob-example', { about: ABOUT });
    await importFromContent(engine, 'notes/open-plan', '# Open plan\nQuarry ledger open notes.', { noEmbed: true });
    const client = await registerOAuthClient(serve, await ownerCookie(serve), 'read');
    await bindCredential(engine, { kind: 'client', id: client.clientId }, { member: 'bob-example' });
    config = thinClientConfig(serve, client);
  }), 120_000);
  afterAll(async () => {
    _clearMcpClientTokenCache();
    await serve?.close();
    await engine?.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('a routed read prints the line on stderr once and unpacks to the same result', inHome(async () => {
    const written: string[] = [];
    const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { written.push(String(chunk)); return true; }) as never);
    let raw: unknown;
    try { raw = await callRemoteTool(config, 'get_page', { slug: 'notes/open-plan' }); } finally { spy.mockRestore(); }
    expect((unpackToolResult(raw) as { slug: string }).slug).toBe('notes/open-plan');
    const printed = written.join('');
    expect(printed.split(PERSON_LINE_MARKER)).toHaveLength(2);
    expect(printed).toContain(`in the brain owner's words: "${ABOUT}"`);
    expect(printed).toContain('No writer is recorded for these pages.');
  }), 60_000);
});
