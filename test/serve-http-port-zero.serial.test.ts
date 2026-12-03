/**
 * `gbrain serve --http --port 0` asks the operating system for a free port.
 *
 * Protects: an explicit `--port 0` listens on the port the OS picks and reports that port
 * (banner, OAuth issuer URL, status marker); a missing or non-numeric `--port` still means 3131.
 * Fails on: `parseInt(x) || 3131`, which read 0 as unset, so `--port 0` bound 3131 and, with
 * 3131 taken, refused with serve_port_in_use.
 *
 * Serial: real ports (3131 is held for the whole file when free), a child serve process and
 * process-wide GBRAIN_HOME.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runServe } from '../src/commands/serve.ts';
import { runHttpStatusServe } from '../src/commands/serve-http-status.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { initialStatusState } from '../src/mcp/status-mode.ts';
import { readStatusMarkers } from '../src/core/serve-http-status-marker.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

/** Hold 127.0.0.1:3131 so a server that falls back to it cannot start; null when something already holds it. */
function hold3131(): Promise<Server | null> {
  return new Promise(resolve => {
    const s = createServer();
    s.once('error', () => resolve(null));
    s.listen(3131, '127.0.0.1', () => resolve(s));
  });
}

let held: Server | null = null;
beforeAll(async () => { held = await hold3131(); });
afterAll(async () => { await new Promise<void>(r => (held ? held.close(() => r()) : r())); });

describe('serve --http reads --port', () => {
  const portFor = async (args: string[]) => {
    let port: number | undefined;
    await runServe({ disconnect: async () => {} } as unknown as BrainEngine, ['--http', ...args], {
      exit: () => {}, log: () => {}, stallWatchdogMs: 0, sweepEnabled: false,
      armCorpusDrain: () => ({ tick: async () => {}, cancel: () => {} }),
      runServeHttp: async (_e: unknown, o: { port: number }) => { port = o.port; },
    });
    return port;
  };

  test('an explicit 0 asks the OS for a port', async () => {
    expect(await portFor(['--port', '0'])).toBe(0);
  });
  test('no flag, or a value that is not a number, is 3131', async () => {
    expect(await portFor([])).toBe(3131);
    expect(await portFor(['--port', 'abc'])).toBe(3131);
  });
  test('a number is that port', async () => {
    expect(await portFor(['--port', '8080'])).toBe(8080);
  });
});

describe('the status-only listener with --port 0', () => {
  let home = '';
  const prevHome = process.env.GBRAIN_HOME;
  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-port0-status-')); process.env.GBRAIN_HOME = home; });
  afterAll(() => {
    if (prevHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  test('listens on the OS port and records that port in its marker', async () => {
    let handle: { server: HttpServer; shutdown(): Promise<void> } | undefined;
    let exitCode: number | undefined;
    let failure: unknown;
    let ready!: () => void;
    const started = new Promise<void>(r => { ready = r; });
    const done = runHttpStatusServe(initialStatusState('no_brain'), ['serve', '--http', '--bind', '127.0.0.1', '--port', '0'], async () => null, {
      tickMs: 60_000, log: () => {}, exit: c => { exitCode = c; ready(); }, onReady: h => { handle = h; ready(); },
    }).catch((e: unknown) => { failure = e; ready(); });
    await started;
    expect(failure).toBeUndefined();
    expect(exitCode).toBeUndefined();
    expect(handle).toBeDefined();
    const port = (handle!.server.address() as AddressInfo).port;
    expect(port).not.toBe(0);
    expect(port).not.toBe(3131);
    expect(readStatusMarkers().map(m => m.port)).toContain(port);
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(503);
    await handle!.shutdown();
    await done;
  });
});

/**
 * Read a server's stderr until its banner names a port, or the time limit passes.
 * Polls once a second so the time limit holds while the server is quiet. A read the timer
 * beat stays pending and is awaited again: a new read would let the next chunk go to the
 * abandoned one and drop the banner.
 */
async function readBannerPort(
  reader: ReadableStreamDefaultReader<Uint8Array>, limitMs: number,
): Promise<{ port: number | undefined; output: string }> {
  let output = '';
  const decoder = new TextDecoder();
  const deadline = Date.now() + limitMs;
  let port: number | undefined;
  let pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> | undefined;
  while (port === undefined && Date.now() < deadline) {
    pending ??= reader.read();
    const next = await Promise.race([pending, Bun.sleep(1000).then(() => null)]);
    if (next === null) continue;
    pending = undefined;
    if (next.done) break;
    output += decoder.decode(next.value, { stream: true });
    const m = /Port:\s+(\d+)/.exec(output);
    if (m) port = Number(m[1]);
  }
  // A read still pending at the time limit rejects when the caller kills the child; ignore it.
  pending?.catch(() => {});
  return { port, output };
}

describe('readBannerPort', () => {
  test('keeps a banner that arrives after a quiet second', async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await Bun.sleep(1500);
        controller.enqueue(new TextEncoder().encode('  Port:      45678\n'));
        await Bun.sleep(1500);
        controller.close();
      },
    });
    const { port } = await readBannerPort(stream.getReader(), 10_000);
    expect(port).toBe(45678);
  }, 20_000);
});

describe('the full server with --port 0', () => {
  let home = '';
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-port0-serve-'));
    const init = Bun.spawn([process.execPath, '--no-env-file', CLI, 'init', '--pglite', '--no-embedding', '--json'],
      { cwd: home, env: keylessBrainEnv(process.env, home), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    expect(await init.exited).toBe(0);
  }, 120_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('serves on the OS port and its banner and OAuth issuer name that port', async () => {
    const child = Bun.spawn([process.execPath, '--no-env-file', CLI, 'serve', '--http', '--bind', '127.0.0.1', '--port', '0'],
      { cwd: home, env: keylessBrainEnv(process.env, home), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const reader = child.stderr.getReader();
    try {
      const { port, output } = await readBannerPort(reader, 90_000);
      expect(port, `no banner port in serve output:\n${output.slice(-3000)}`).toBeDefined();
      expect(port).not.toBe(0);
      expect(port).not.toBe(3131);
      expect(output).toContain(`http://localhost:${port}/mcp`);
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.ok).toBe(true);
      const meta = await (await fetch(`http://127.0.0.1:${port}/.well-known/oauth-authorization-server`)).json() as { issuer?: string };
      expect(meta.issuer).toBe(`http://localhost:${port}/`);
    } finally {
      child.kill('SIGTERM');
      await child.exited;
    }
  }, 120_000);
});
