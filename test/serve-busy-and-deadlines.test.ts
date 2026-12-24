/**
 * CLI commands beside a live `gbrain serve` on a PGLite brain that is slow to answer. A stopped process (SIGSTOP) stands
 * in for one in a long statement: PGLite runs it on the serve's only thread, which then answers nobody.
 * - #12324: a command waits for a busy serve instead of failing after two seconds.
 * - #12391: a read that reaches its deadline is a timeout (exit 124), as without a serve; a write that was never sent says so.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersistenceIpcTransportError, persistenceSocketPathForConfig, requestPersistenceCapabilities } from '../src/core/persistence/ipc.ts';
import { atCallerDeadline, OWNER_BUSY_WAIT_MS } from '../src/core/persistence/local-client.ts';

const cliPath = join(import.meta.dir, '..', 'src/cli.ts');
const home = mkdtempSync(join(tmpdir(), 'gbrain-busy-'));
const socket = persistenceSocketPathForConfig({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') })!;
const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined,
  OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, VOYAGE_API_KEY: undefined, GEMINI_API_KEY: undefined, GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0',
  GBRAIN_SKIP_STARTUP_HOOKS: '1', NO_COLOR: '1' };

async function cli(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, '--no-env-file', cliPath, ...args], { cwd: home, env, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}
const page = (title: string) => `---\ntitle: ${title}\n---\n# ${title}\n\nalpha bravo\n`;
const READS = [['get', 'notes/hub'], ['search', 'alpha'], ['list'], ['waiting']];

let serve: ReturnType<typeof Bun.spawn>;
beforeAll(async () => {
  for (const [args, stdin] of [[['init', '--pglite', '--non-interactive', '--no-embedding']], [['put', 'notes/hub'], page('Hub')]] as Array<[string[], string?]>) {
    const ran = await cli(args, stdin);
    if (ran.code !== 0) throw new Error(`gbrain ${args.join(' ')} exited ${ran.code}: ${ran.err}`);
  }
  serve = Bun.spawn([process.execPath, '--no-env-file', cliPath, 'serve'], { cwd: home, env, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
  (serve.stdin as unknown as { write(text: string): void }).write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'example-test', version: '1' } } }) + '\n');
  for (const end = Date.now() + 60_000; ; await new Promise(r => setTimeout(r, 50))) {
    try { await requestPersistenceCapabilities(socket, 500); return; } catch (error) { if (Date.now() > end) throw error; }
  }
}, 180_000);
afterAll(async () => {
  serve?.kill('SIGCONT');
  serve?.kill('SIGTERM');
  await serve?.exited;
  rmSync(home, { recursive: true, force: true });
});

test('a read that reaches its --timeout exits 124 beside a serve as it does without one', async () => {
  const ran = await Promise.all(READS.map(read => cli([...read, '--timeout', '1ms'])));
  expect(ran.map(({ code, err }) => ({ code, err: err.trim() }))).toEqual(READS.map(([read]) => ({ code: 124, err: `gbrain ${read} timed out.` })));
}, 120_000);

test('reads, a write and a hosted command wait for a serve that is busy', async () => {
  serve.kill('SIGSTOP');
  const waiting = Promise.all([cli(['get', 'notes/hub']), cli(['put', 'notes/during'], page('During')), cli(['sources', 'list'])]);
  await new Promise(r => setTimeout(r, 8_000));
  serve.kill('SIGCONT');
  const ran = await waiting;
  expect(ran.map(({ code, err }) => ({ code, failed: /unavailable|busy|Error/.test(err) }))).toEqual([0, 0, 0].map(code => ({ code, failed: false })));
  expect(ran[0]!.out).toContain('alpha bravo');
  expect((await cli(['get', 'notes/during'])).out).toContain('# During');
}, 120_000);

test('a deadline that passes while the serve is busy: reads timed out, writes were not sent', async () => {
  serve.kill('SIGSTOP');
  const [read, write, recall, config] = await Promise.all([cli(['get', 'notes/hub', '--timeout', '3s']), cli(['put', 'notes/never', '--timeout', '3s'], page('Never')),
    cli(['recall', 'alpha', '--timeout', '3s']), cli(['config', 'set', 'memory.example', 'on', '--timeout', '3s'])]);
  serve.kill('SIGCONT');
  expect({ code: recall!.code, err: recall!.err.trim() }).toEqual({ code: 124, err: 'gbrain recall timed out.' });
  expect(config!.code).toBe(1);
  expect(config!.err).toContain('The command was not sent to it, so it changed nothing.');
  expect({ code: read!.code, err: read!.err.trim() }).toEqual({ code: 124, err: 'gbrain get timed out.' });
  expect(write!.code).toBe(1);
  expect(write!.err).toContain('is busy and did not answer in time. The command was not sent to it, so it changed nothing.');
  expect(write!.err).not.toContain('acknowledgment');
  expect((await cli(['get', 'notes/never'])).code).not.toBe(0);
}, 120_000);

test('a wait on a busy serve that ends before the caller\'s own deadline is not that deadline', () => {
  const marked = (timeoutMs: number | undefined, timedOut = true) => (atCallerDeadline(new PersistenceIpcTransportError(false, undefined, timedOut), 'recall', timeoutMs) as PersistenceIpcTransportError).readDeadlineMs;
  expect([marked(3_000), marked(OWNER_BUSY_WAIT_MS), marked(OWNER_BUSY_WAIT_MS * 2), marked(undefined), marked(3_000, false)]).toEqual([3_000, OWNER_BUSY_WAIT_MS, undefined, undefined, undefined]);
});
