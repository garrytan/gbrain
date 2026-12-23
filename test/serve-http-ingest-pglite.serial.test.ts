/**
 * What `gbrain serve --http` accepts and holds on PGLite gets done while it runs (#13296).
 *
 * Value: protects=a capture answered 202 becomes a page, the 51st capture is not refused for good, and older mail can
 * be approved without stopping serve; fails_when=nothing in the process that owns the brain runs `ingest_capture`, or
 * `gbrain loops read-older` cannot reach a brain that serve holds;
 * why_new=the /ingest suites run the queued job themselves and never start the server;
 * seam=the real CLI: init, serve --http, HTTP requests with a token, MCP reads;
 * no_claim=reading the approved mail, which needs a model (test/loops-drain-pglite.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
let home = '';
let base = '';
let token = '';
let server: ChildProcess | null = null;
let stderr = '';

const env = () => keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined,
  GBRAIN_NON_INTERACTIVE: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', NO_COLOR: '1', ANTHROPIC_API_KEY: 'test-only-not-a-credential' });
const cli = (...args: string[]) => {
  const run = spawnSync(process.execPath, ['--no-env-file', CLI, ...args], { cwd: home, env: env(), encoding: 'utf8', timeout: 120_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
};
const ok = (...args: string[]) => {
  const run = cli(...args);
  if (run.status !== 0) throw new Error(`gbrain ${args.join(' ')} exited ${run.status}\n${run.stderr}\n${run.stdout}`);
  return run.stdout;
};

async function start(extra: Record<string, string> = {}): Promise<void> {
  const port = await new Promise<number>((resolve, reject) => {
    const s = createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port: free } = s.address() as AddressInfo; s.close(() => resolve(free)); });
  });
  base = `http://127.0.0.1:${port}`;
  stderr = '';
  server = spawn(process.execPath, ['--no-env-file', CLI, 'serve', '--http', '--bind', '127.0.0.1', '--port', String(port), '--public-url', base],
    { cwd: home, env: { ...env(), ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
  server.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  for (let i = 0; i < 240; i++) {
    if (await fetch(`${base}/health`).then(r => r.ok, () => false)) return;
    await Bun.sleep(500);
  }
  throw new Error(`serve --http did not become ready:\n${stderr}`);
}
async function stop(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  const child = server;
  server = null;
  if (!child || child.exitCode !== null) return;
  const gone = new Promise(resolve => child.once('exit', resolve));
  child.kill(signal);
  await gone;
}

async function withBrain(run: (engine: PGLiteEngine) => Promise<void>): Promise<void> {
  const { database_path } = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string };
  const engine = new PGLiteEngine();
  await engine.connect({ database_path } as never);
  try {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await run(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
  } finally { await engine.disconnect(); }
}

const captured = (content: string) => ({ source_id: 'webhook:test', source_kind: 'webhook', source_uri: 'webhook://test', received_at: new Date().toISOString(),
  content_type: 'text/markdown', content, content_hash: createHash('sha256').update(content).digest('hex'), untrusted_payload: true });
const post = (slug: string, body: string) => fetch(`${base}/ingest`, { method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'text/markdown', 'x-gbrain-slug': slug }, body: `---\ntype: note\ntitle: ${slug}\n---\n${body}\n` });
async function page(slug: string): Promise<string> {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug } } }) });
  return res.text();
}
async function pageOnce(slug: string, needle: string, withinMs = 30_000): Promise<string> {
  const end = Date.now() + withinMs;
  for (;;) {
    const text = await page(slug);
    if (text.includes(needle) || Date.now() > end) return text;
    await Bun.sleep(250);
  }
}

describe('gbrain serve --http on PGLite', () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-ingest-pglite-'));
    ok('init', '--pglite', '--no-embedding', '--non-interactive');
    token = /gbrain_[a-f0-9]{64}/.exec(ok('auth', 'create', 'phone-shortcut', '--scopes', 'read,write'))![0];
    await start();
  }, 240_000);
  afterAll(async () => { await stop(); if (home) rmSync(home, { recursive: true, force: true }); }, 60_000);

  test('an accepted capture becomes a page', async () => {
    expect((await post('notes/phone', 'The espresso machine needs descaling.')).status).toBe(202);
    expect(await pageOnce('notes/phone', 'needs descaling')).toContain('The espresso machine needs descaling.');
  }, 60_000);

  test('60 captures sent at once all get in: a sender that waits out a 429 is accepted', async () => {
    const end = Date.now() + 120_000;
    const send = async (n: number): Promise<number> => {
      for (;;) {
        const res = await post(`notes/batch-${n}`, `Reading number ${n} of the kiln.`);
        await res.arrayBuffer();
        if (res.status !== 429 || Date.now() > end) return res.status;
        await Bun.sleep(500);
      }
    };
    const statuses = await Promise.all(Array.from({ length: 60 }, (_, i) => send(i + 1)));
    expect(statuses.filter(s => s !== 202)).toEqual([]);
    for (const n of [1, 30, 60]) expect(await pageOnce(`notes/batch-${n}`, `Reading number ${n} of the kiln.`, 60_000)).toContain(`Reading number ${n} of the kiln.`);
  }, 240_000);

  test('a capture that serve was killed on is written after it starts again', async () => {
    await Bun.sleep(10_000); // serve takes 100 captures in 10 seconds from one address, and the batch above used some of them
    const sent = await Promise.all(Array.from({ length: 20 }, (_, i) => post(`notes/killed-${i}`, `Last words ${i}.`).then(r => r.status)));
    expect(new Set(sent)).toEqual(new Set([202]));
    await stop('SIGTERM');
    await start();
    for (let i = 0; i < 20; i++) expect(await pageOnce(`notes/killed-${i}`, `Last words ${i}.`, 60_000)).toContain(`Last words ${i}.`);
  }, 240_000);

  test('a full queue empties while captures are refused, also with background work turned off', async () => {
    await stop();
    await withBrain(async (engine) => {
      for (let i = 0; i < 50; i++) await new MinionQueue(engine).add('ingest_capture', { slug: `notes/left-${i}`, sourceId: 'default', event: captured(`Left over ${i}.`) });
    });
    await start({ GBRAIN_SWEEP: '0' });
    const first = await post('notes/after-the-queue', 'Room again.');
    expect(first.status).toBe(429);
    const end = Date.now() + 60_000;
    let status = first.status;
    while (status === 429 && Date.now() < end) { await Bun.sleep(500); status = (await post('notes/after-the-queue', 'Room again.')).status; }
    expect(status).toBe(202);
    expect(await pageOnce('notes/after-the-queue', 'Room again.')).toContain('Room again.');
    expect(await page('notes/left-0')).toContain('Left over 0.');
  }, 240_000);

  test('older mail is counted, asked about and approved while serve holds the brain', async () => {
    expect(JSON.parse(ok('loops', 'read-older', '--json'))).toMatchObject({ ok: true, status: 'nothing_to_read', threads: 0 });
    await stop();
    await withBrain(async (engine) => {
      await engine.setConfig('loops.extraction_enabled', 'false');
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('mail', 'mail', '{"kind":"google"}'::jsonb)`);
      for (const n of [1, 2]) {
        const slug = `emails/old-${n}`;
        await engine.putPage(slug, { type: 'email', title: `Old ${n}`, compiled_truth: 'Me: I will send you the deck by Friday.', timeline: '', frontmatter: {} } as never, { sourceId: 'mail' });
        await new MinionQueue(engine).add('loops_extract', { slug, sourceId: 'mail', newestMs: Date.parse('2026-01-0' + n) }, { idempotency_key: `loops:mail:${slug}` });
      }
    });
    await start();

    const off = cli('loops', 'read-older', '--yes', '--json');
    expect(off.status).toBe(1);
    expect(JSON.parse(off.stdout)).toMatchObject({ code: 'loops_extraction_skipped', reason: 'extraction_disabled' });
    await stop();
    await withBrain(engine => engine.setConfig('loops.extraction_enabled', 'true'));
    await start();

    const asked = cli('loops', 'read-older', '--json');
    expect(asked.status).toBe(3);
    expect(JSON.parse(asked.stdout)).toMatchObject({ code: 'confirmation_required', effects: ['paid'], est_usd: expect.any(Number) });
    expect(JSON.parse(asked.stdout).user_message).toMatch(/Check 2 older mail thread\(s\) \(2026-01-01 to 2026-01-02\) for promises\? It costs about \$0\.\d\d/);
    expect(JSON.parse(ok('loops', 'read-older', '--yes', '--json'))).toMatchObject({ status: 'queued', queued: 2 });
    expect(JSON.parse(ok('loops', 'read-older', '--json'))).toMatchObject({ status: 'nothing_to_read' });
    await stop();
    await withBrain(async (engine) => {
      const rows = await engine.executeRaw<{ status: string; command: string }>("SELECT status, spend_authorization->>'command' AS command FROM minion_jobs WHERE name = 'loops_extract'");
      expect(rows).toEqual([{ status: 'waiting', command: 'loops read-older' }, { status: 'waiting', command: 'loops read-older' }]);
    });
  }, 240_000);
});
