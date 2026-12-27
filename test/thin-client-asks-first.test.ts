/**
 * A brain host's refusal that says "ask the user first" (`fix.next: ask_user`) still says so when a thin client prints it.
 * The host is the production `gbrain serve --http` app over a keyless in-memory PGLite brain; the client is the real
 * callRemoteTool and CLI renderer, and a real `gbrain search` process.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderCliError, type Action, type RenderedAction } from '../src/core/agent-output.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { callRemoteTool } from '../src/core/mcp-client.ts';
import { RemoteMcpError } from '../src/core/remote-mcp-error.ts';
import { opError } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { callTool, clientCredentialsToken, envelopeOf, ownerCookie, registerOAuthClient, startServeHttp, thinClientConfig, withOpHandler, type LiveServeHttp } from './helpers/live-mcp-servers.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-asks-first-'));
const QUESTION = 'Save it to the other source instead?';
const action = (extra: Partial<Action>): Action => ({ ask_user: true, consent: [], actor: 'agent', requires_exclusive: false, why: 'The user decides.', user_message: QUESTION, ...extra });
const argv = ['gbrain', 'get', 'notes/a'];
const mcp = { tool: 'get_page', arguments: { slug: 'notes/a' } };
let engine: PGLiteEngine;
let serve: LiveServeHttp;
let config: GBrainConfig;
let token: string;

beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  serve = await startServeHttp(engine);
  const client = await registerOAuthClient(serve, await ownerCookie(serve), 'read write');
  config = thinClientConfig(serve, client);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  token = await clientCredentialsToken(serve, client.clientId, client.clientSecret, 'read write');
}), 120_000);

afterAll(async () => {
  await serve?.close();
  await engine?.disconnect();
  rmSync(home, { recursive: true, force: true });
});

async function hostAndClient(tool: string, args: Record<string, unknown>): Promise<{ host: RenderedAction; client: RenderedAction }> {
  const host = envelopeOf(await callTool(serve.base, token, tool, args)).fix as RenderedAction;
  const thrown = await callRemoteTool(config, tool, { ...args }).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e);
  const client = (JSON.parse(renderCliError(thrown, { json: true, command: 'get', tty: false }).stdout!) as { fix: RenderedAction }).fix;
  return { host, client };
}

describe('a thin client keeps the host\'s "ask the user first"', () => {
  for (const [name, fix] of [
    ['a command and a tool call', action({ argv, mcp })],
    ['a command only', action({ argv })],
    ['a tool call only', action({ mcp })],
    ['a question only', action({ actor: 'user' })],
    ['a follow-up step that asks', action({ ask_user: undefined, argv, mcp, then: action({ argv, mcp }) })],
  ] as Array<[string, Action]>) {
    test(name, () => withEnv({ GBRAIN_HOME: home }, () => withOpHandler('get_page', async () => {
      throw opError('permission_denied', 'Refused.', 'Ask the user.', { fix });
    }, async () => {
      const { host, client } = await hostAndClient('get_page', { slug: 'notes/a' });
      const asks = (a: RenderedAction) => a.then ?? a;
      expect(asks(host).next).toBe('ask_user');
      expect(asks(client)).toMatchObject({ next: 'ask_user', user_message: QUESTION });
    })), 60_000);
  }

  test('a notice inside the refusal', () => {
    const notice = { code: 'privacy_label_ignored', kind: 'safety', why: 'The label has no effect.', contract_version: 1,
      fix: { argv, consent: [], actor: 'agent', next: 'ask_user', why: 'The user decides.', user_message: QUESTION, requires_exclusive: false } };
    const thrown = new RemoteMcpError('tool_error', 'Refused.', { code: 'permission_denied', message: 'Refused.', notices: [notice] });
    const body = JSON.parse(renderCliError(thrown, { json: true, command: 'get', tty: false }).stdout!) as { notices: Array<{ fix: RenderedAction }> };
    expect(body.notices[0]!.fix.next).toBe('ask_user');
  });

  test('gbrain search --json on the thin client', () => withOpHandler('search', async () => {
    throw opError('permission_denied', 'Refused.', 'Ask the user.', { fix: action({ argv, mcp }) });
  }, async () => {
    const r = await runCli(['search', 'tea', '--json'], { home, cwd: home, timeoutMs: 60_000, env: { GBRAIN_NO_BANNER: '1', GBRAIN_SOURCE: undefined, GBRAIN_BRAIN_ID: undefined } });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ code: 'permission_denied', fix: { next: 'ask_user', user_message: QUESTION } });
  }), 90_000);

  test('a fix the host lets the agent run is still one to run', () => withEnv({ GBRAIN_HOME: home }, () => withOpHandler('get_page', async () => {
    throw opError('permission_denied', 'Refused.', 'Read it first.', { fix: action({ ask_user: undefined, argv, mcp }) });
  }, async () => {
    const { host, client } = await hostAndClient('get_page', { slug: 'notes/a' });
    expect([host.next, client.next]).toEqual(['run', 'run']);
  })), 60_000);
});
