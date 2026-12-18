/**
 * A stdio read op whose client sends `notifications/cancelled` stops; a write does not.
 *
 * The stdio server ignored the cancellation: the MCP SDK aborted its own controller and then dropped the answer, but
 * the tool call ran to the end, so every request a client gave up on (an interrupt, a client-side timeout) still sent
 * all of its statements and held its pool connections. A CLI-socket read already stops when its client disconnects
 * (request-signal.ts).
 *
 * The real server runs in a child process (test/fixtures/mcp-stdio-cancel-driver.ts) whose dispatcher parks each
 * call until its request signal aborts, so each case is decided by ordering: the client cancels while the call is
 * parked, and the driver reports the signal the call ran under and how its next statement ended.
 *
 * Regression that fails it on the base branch: no request signal reaches dispatch, so nothing aborts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const DRIVER = join(resolve(import.meta.dir, '..'), 'test', 'fixtures', 'mcp-stdio-cancel-driver.ts');
const CHILD_STRIP = ['GBRAIN_DATABASE_URL', 'DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_SURFACE', 'GBRAIN_MCP_FORCE_SURFACE', 'GBRAIN_MCP_INSTRUCTIONS'];

interface DriverEvent { event: string; name?: string; tag?: string; signal?: boolean; aborted?: boolean; statement?: string }

describe.each(testBackends())('stdio tools/call cancelled by its client (%s)', backend => {
  let proc: ReturnType<typeof Bun.spawn>;
  let home = '';
  let closeDb: (() => Promise<unknown>) | undefined;
  const events: DriverEvent[] = [];
  const responses = new Map<number, unknown>();

  const send = (msg: unknown) => { (proc.stdin as import('bun').FileSink).write(JSON.stringify(msg) + '\n'); (proc.stdin as import('bun').FileSink).flush(); };
  async function until<T>(find: () => T | undefined, what: string, ms = 30_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (proc.exitCode !== null) throw new Error(`driver exited ${proc.exitCode} waiting for ${what}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(10);
    }
  }
  const event = (kind: string, tag: string) => until(() => events.find(e => e.event === kind && e.tag === tag), `${kind} ${tag}`);

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gb-stdio-cancel-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const env = { ...process.env } as Record<string, string>;
    for (const k of CHILD_STRIP) delete env[k];
    if (backend === 'postgres') {
      const db = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2);
      closeDb = db.close;
      env.CANCEL_DRIVER_DATABASE_URL = db.databaseUrl;
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: db.databaseUrl, embedding_dimensions: 1536 }));
    } else {
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), embedding_dimensions: 1536 }));
    }
    Object.assign(env, { GBRAIN_HOME: home, HOME: home, GBRAIN_SWEEP: '0', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SERVE_SYNC_IPC: '0', PARK_MS: '3000' });
    proc = Bun.spawn([process.execPath, DRIVER], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    void (async () => {
      let buf = '';
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (typeof msg.id === 'number') responses.set(msg.id, msg.result ?? msg.error);
        }
      }
    })();
    void (async () => {
      let buf = '';
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.startsWith('{"event"')) events.push(JSON.parse(line));
        }
      }
    })();
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-cancel', version: '0' } } });
    await until(() => responses.get(1), 'initialize', 60_000);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }, 120_000);

  afterAll(async () => {
    if (proc) { proc.kill('SIGKILL'); await proc.exited; }
    await closeDb?.();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('a read op runs under the request signal and stops when its client cancels it', async () => {
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'synthetic', tag: 'cancelled-read' } } });
    const parked = await event('parked', 'cancelled-read');
    expect(parked.signal).toBe(true);
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'client gave up' } });
    const done = await event('done', 'cancelled-read');
    expect(done.aborted).toBe(true);
    // The Postgres engine refuses every later statement of an aborted request; PGLite has no pool to free.
    if (backend === 'postgres') expect(done.statement).toBe('AbortError');
    await Bun.sleep(200);
    expect(responses.has(2)).toBe(false);
  }, 30_000);

  test('a read op nobody cancels is not aborted', async () => {
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search', arguments: { query: 'synthetic', tag: 'kept-read' } } });
    const parked = await event('parked', 'kept-read');
    expect(parked.signal).toBe(true);
    const done = await event('done', 'kept-read');
    expect(done).toMatchObject({ aborted: false, statement: 'ran' });
    await until(() => responses.get(3), 'answer 3');
  }, 30_000);

  test('a write op is not cancelled', async () => {
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'put_page', arguments: { slug: 'notes/cancel-probe', content: 'x', tag: 'cancelled-write' } } });
    const parked = await event('parked', 'cancelled-write');
    expect(parked.signal).toBe(false);
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4, reason: 'client gave up' } });
    const done = await event('done', 'cancelled-write');
    expect(done).toMatchObject({ aborted: false, statement: 'ran' });
  }, 30_000);
});
