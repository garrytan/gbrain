/**
 * A `gbrain serve --http` scope refusal must name every scope the tool needs, not only its base scope.
 * join_brain needs `read` plus `skills_member_self`: a read,write token used to be told it lacked 'read',
 * and the printed fix rescoped it to read,write, the scopes it already held, so following it changed nothing.
 *
 * Serial: real subprocesses, PGLite locks, an HTTP port.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureBrain, gb, journeyEnv } from './helpers/agent-journey.ts';
import { startServeHttp, type ServeHttp } from './helpers/serve-http.ts';

let home = '';
let http: ServeHttp | null = null;

async function mint(name: string, scopes: string): Promise<string> {
  const minted = await gb(home, ['auth', 'create', name, '--scopes', scopes]);
  expect(minted.exitCode, minted.stderr).toBe(0);
  const token = (minted.stdout.match(/gbrain_[a-f0-9]{64}/) ?? [''])[0];
  expect(token).toBeTruthy();
  return token;
}

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${http!.base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.text();
}

function refusal(raw: string): Record<string, any> {
  const data = raw.split('\n').find(line => line.startsWith('data: '));
  const message = JSON.parse(data ? data.slice(6) : raw);
  expect(message.result?.isError).toBe(true);
  return JSON.parse(message.result.content[0].text);
}

describe('serve --http scope refusal names the tool\'s required scopes', () => {
  let joiner = '';
  let reader = '';
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-http-scope-refusal-'));
    await fixtureBrain(home);
    joiner = await mint('scope-joiner', 'read,write');
    reader = await mint('scope-reader', 'read');
    http = await startServeHttp({ cwd: home, env: journeyEnv(home) });
  }, 300_000);
  afterAll(async () => {
    await http?.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test('join_brain with read,write: why and fix name skills_member_self, and the printed fix lets the call through', async () => {
    const denied = refusal(await callTool(joiner, 'join_brain', {}));
    expect(denied.code).toBe('insufficient_scope');
    expect(denied.message).toBe("Operation join_brain requires 'read', 'skills_member_self' scope");
    expect(denied.why).toBe("Client scope-joiner has scopes [read, write]; join_brain needs 'read' and 'skills_member_self'.");
    const argv: string[] = denied.fix.argv;
    expect(argv.slice(0, 3)).toEqual(['gbrain', 'auth', 'rescope-token']);
    expect(argv[argv.indexOf('--scopes') + 1]).toBe('read,write,skills_member_self');

    // Run the printed fix for real (serve holds the PGLite lock, so stop it first), then retry.
    await http!.stop();
    http = null;
    const fixed = await gb(home, argv.slice(1));
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    http = await startServeHttp({ cwd: home, env: journeyEnv(home) });
    const retried = await callTool(joiner, 'join_brain', {});
    expect(retried).not.toContain('insufficient_scope');
    expect(retried).toContain('Missing required parameter: adapter');
  }, 300_000);

  test('a tool with no extra scopes keeps its refusal text', async () => {
    const denied = refusal(await callTool(reader, 'put_page', { slug: 'notes/x', content: 'x' }));
    expect(denied.code).toBe('insufficient_scope');
    expect(denied.message).toBe("Operation put_page requires 'write' scope");
    expect(denied.why).toBe("Client scope-reader has scopes [read]; put_page needs 'write'.");
    const argv: string[] = denied.fix.argv;
    expect(argv[argv.indexOf('--scopes') + 1]).toBe('read,write');
  }, 120_000);
});
