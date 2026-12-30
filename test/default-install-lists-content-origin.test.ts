/**
 * The tool list a default install gives its agent shows `remember` with content_origin, for one fact and for items.
 *
 * 1. Protects: the agent can say that a pasted page is tool_output and the user's own words are user_said on the list
 *    `gbrain setup claude-code` (starter listing the verbs), `gbrain setup codex` (core) and opencode's printed line get.
 * 2. Fails when: the small surfaces drop the field or items stops naming it, so the agent can only save without it.
 * 3. Real seams: `bun src/cli.ts setup` against a temp HOME, then the registered command itself, started over stdio.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { registrationProfile, stdioServeArgv } from '../src/core/mcp-registration.ts';
import { type Box, CLEAN, claudeJson, createSetupFixture, readJson, setup, TIED_ARGS, toml } from './helpers/setup-fixture.ts';

const { box, cleanup } = createSetupFixture();
afterAll(cleanup);

interface Entry { command: string; args: string[]; env?: Record<string, string> }
type Session = { client: Client; remember: { description?: string; inputSchema: { properties?: Record<string, any> } } };

async function withRegistered(b: Box, entry: Entry, fn: (s: Session) => Promise<void>): Promise<void> {
  const base = Object.fromEntries(Object.entries({ ...process.env, ...CLEAN, HOME: b.home, GBRAIN_HOME: b.gbrainHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined })
    .filter((kv): kv is [string, string] => kv[1] !== undefined));
  const client = new Client({ name: 'default-install', version: '1' }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...base, ...entry.env }, cwd: b.root, stderr: 'ignore' }));
  try {
    const remember = (await client.listTools()).tools.find(t => t.name === 'remember');
    expect(remember).toBeDefined();
    await fn({ client, remember: remember as Session['remember'] });
  } finally { await client.close().catch(() => {}); }
}

const json = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text);

/** What the list says, then a save that follows it: the web page stays outside text, the user's words stay the agent's. */
async function agentCanSayWhereItCameFrom({ client, remember }: Session): Promise<void> {
  const { content_origin, items } = remember.inputSchema.properties!;
  expect(content_origin?.enum).toEqual(['user_said', 'tool_output', 'inferred']);
  expect(content_origin.description).toContain('Set it');
  expect(items.description).toContain('content_origin');

  const one = await client.callTool({ name: 'remember', arguments: { fact: 'Acme Example moved to Lisbon.', entity: 'companies/acme-example', provenance: 'web page', content_origin: 'tool_output' } });
  expect(one.isError ?? false, JSON.stringify(one.content)).toBe(false);
  const batch = await client.callTool({ name: 'remember', arguments: { provenance: 'user in chat', items: [
    { fact: 'Acme Example pays by invoice.', entity: 'companies/acme-example', content_origin: 'user_said' },
    { fact: 'Acme Example has a new phone number.', entity: 'companies/acme-example', content_origin: 'tool_output' },
  ] } });
  expect(batch.isError ?? false, JSON.stringify(batch.content)).toBe(false);
  const { facts } = json(await client.callTool({ name: 'recall', arguments: { entity: 'companies/acme-example' } }));
  expect(Object.fromEntries(facts.map((f: any) => [/Lisbon|invoice|phone/.exec(f.fact)![0], f.trust_tier]))).toEqual({ Lisbon: 'external_untrusted', invoice: 'agent_written', phone: 'external_untrusted' });
}

describe('a default install shows the agent content_origin on remember', () => {
  test('Claude Code: the command gbrain setup claude-code writes', async () => {
    const b = box();
    const r = await setup(b, ['claude-code', '--json']);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    const entry = readJson(claudeJson(b)).mcpServers.gbrain as Entry;
    expect(entry.args).toEqual([b.bin, 'serve', '--surface', 'starter', '--advertise', 'verbs', ...TIED_ARGS]);
    await withRegistered(b, entry, agentCanSayWhereItCameFrom);
  }, 300_000);

  test('Codex: the command gbrain setup codex writes', async () => {
    const b = box();
    const r = await setup(b, ['codex', '--json']);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    const entry = toml(b).mcp_servers.gbrain as Entry;
    expect(entry.args).toEqual([b.bin, 'serve', '--surface', 'core', ...TIED_ARGS]);
    await withRegistered(b, entry, agentCanSayWhereItCameFrom);
  }, 300_000);

  test('opencode: the line gbrain prints for it', async () => {
    const b = box();
    const r = await setup(b, ['claude-code', '--json']);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    const { surface, advertise } = registrationProfile('opencode');
    const [command, ...args] = stdioServeArgv(b.bin, surface, advertise);
    await withRegistered(b, { command: command!, args, env: { GBRAIN_HOME: b.gbrainHome } }, agentCanSayWhereItCameFrom);
  }, 300_000);
});
