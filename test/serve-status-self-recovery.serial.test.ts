/**
 * Two agent sessions on one local PGLite brain (GBRA-2120's finding): the second `gbrain serve` (stdio) starts
 * status-only because the first holds the brain, and once the first closes it opens the brain by itself. No test here
 * sends a waiting server a tool call before it has recovered: only the prompt hook (`gbrain hook user-prompt`, a real
 * process) asks for memory, as in a session whose agent never touches a gbrain tool.
 *
 * Serial: real subprocesses over one temp GBRAIN_HOME (PGLite lock).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const RECOVERY_MS = 45_000;

interface Session { client: Client; pid: number; stderr: () => string; listChanged: () => boolean }

let home: string;
let env: Record<string, string>;
const opened = new Set<Session>();

function cli(args: string[], input = '') {
  return spawnSync('bun', ['--no-env-file', 'run', 'src/cli.ts', ...args], { cwd: process.cwd(), env, input, encoding: 'utf8', timeout: 60_000 });
}

async function openSession(): Promise<Session> {
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', 'run', 'src/cli.ts', 'serve'], cwd: process.cwd(), env, stderr: 'pipe' });
  const client = new Client({ name: 'self-recovery-test', version: '1.0.0' }, { capabilities: {} });
  let stderr = '';
  let changed = false;
  transport.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed = true; });
  await client.connect(transport);
  const session = { client, pid: transport.pid!, stderr: () => stderr, listChanged: () => changed };
  opened.add(session);
  return session;
}

async function close(session: Session): Promise<void> {
  opened.delete(session);
  await session.client.close();
}

async function waitFor(pred: () => boolean, ms = RECOVERY_MS): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise(r => setTimeout(r, 250));
  }
  return pred();
}

const toolNames = async (s: Session) => (await s.client.listTools()).tools.map(t => t.name);
const recovered = (s: Session) => s.stderr().includes('"event":"serve_status_mode_recovered"');
const brainDir = () => join(home, '.gbrain', 'brain.pglite');
const holderPid = (): number | null => {
  try { return JSON.parse(readFileSync(join(brainDir(), '.gbrain-lock', 'lock'), 'utf8')).pid; } catch { return null; }
};

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** What a prompt that names a page the brain knows gets pushed. */
function pushedMemory(): string {
  const r = cli(['hook', 'user-prompt'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'Write to Alice Example', cwd: home, session_id: '11111111-1111-4111-8111-111111111111' }));
  expect(r.status).toBe(0);
  return r.stdout;
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gb-self-'));
  env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_REMOTE_CLIENT_SECRET: undefined });
  delete env.GBRAIN_SOURCE;
  delete env.GBRAIN_SERVE_FAIL_FAST;
  delete env.GBRAIN_HOOKS;
  expect(cli(['init', '--pglite', '--no-embedding', '--non-interactive']).status).toBe(0);
  const notes = join(home, 'notes', 'people');
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, 'alice-example.md'), '---\ntitle: Alice Example\ntype: person\n---\n\n# Alice Example\n\nAlice Example runs the invented Acme Example project.\n');
  expect(cli(['import', join(home, 'notes'), '--no-embed']).status).toBe(0);
}, 120_000);

afterEach(async () => {
  for (const s of [...opened]) { try { await close(s); } catch { /* best-effort */ } }
});

afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('a waiting stdio serve opens the brain by itself', () => {
  test('the first session closes: the second serves the prompt hook and the full tool list with no tool call in between', async () => {
    const first = await openSession();
    expect(await toolNames(first)).toContain('search');
    const second = await openSession();
    expect(await toolNames(second)).toEqual(['gbrain_status']);
    await close(first);

    expect(await waitFor(() => pushedMemory().includes('Alice Example'))).toBe(true);
    expect(holderPid()).toBe(second.pid);
    expect(await waitFor(second.listChanged, 10_000)).toBe(true);
    expect(await toolNames(second)).toContain('search');
  }, 180_000);

  test('while the first session is open, the second neither takes the brain nor writes to its log, and either can leave at once', async () => {
    const first = await openSession();
    expect(await toolNames(first)).toContain('search');
    const second = await openSession();
    expect(await toolNames(second)).toEqual(['gbrain_status']);
    const quietFrom = second.stderr().length;
    await new Promise(r => setTimeout(r, 12_000));
    expect(second.stderr().slice(quietFrom)).toBe('');
    expect(holderPid()).toBe(first.pid);

    await close(second);
    expect(await waitFor(() => !alive(second.pid), 10_000)).toBe(true);
    expect(second.stderr()).toContain('graceful exit');
    const found = await first.client.callTool({ name: 'search', arguments: { query: 'Alice Example' } });
    expect(found.isError).toBeFalsy();

    const third = await openSession();
    await close(first);
    expect(await waitFor(() => !alive(first.pid), 10_000)).toBe(true);
    expect(first.stderr()).toContain('graceful exit');
    expect(first.stderr()).not.toContain('forcing exit');
    expect(await waitFor(() => recovered(third))).toBe(true);
  }, 180_000);

  test('two waiting servers: one takes the brain, the other stays quiet and takes it next', async () => {
    const first = await openSession();
    expect(await toolNames(first)).toContain('search');
    const waiting = [await openSession(), await openSession()];
    for (const s of waiting) expect(await toolNames(s)).toEqual(['gbrain_status']);
    const quietFrom = new Map(waiting.map(s => [s, s.stderr().length]));
    await close(first);

    expect(await waitFor(() => waiting.some(recovered))).toBe(true);
    const winner = waiting.find(recovered)!;
    const loser = waiting.find(s => s !== winner)!;
    await new Promise(r => setTimeout(r, 12_000));
    expect(recovered(loser)).toBe(false);
    expect(loser.stderr().slice(quietFrom.get(loser))).toBe('');
    expect(holderPid()).toBe(winner.pid);
    const found = await winner.client.callTool({ name: 'search', arguments: { query: 'Alice Example' } });
    expect(found.isError).toBeFalsy();

    await close(winner);
    expect(await waitFor(() => recovered(loser))).toBe(true);
    expect(await waitFor(() => pushedMemory().includes('Alice Example'))).toBe(true);
  }, 240_000);
});
