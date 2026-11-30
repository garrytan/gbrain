/**
 * Transports and samplers of the shadow-seed synthetic bench (`shadow-seed-synthetic.ts`).
 *
 *   - `startDelayProxy`    a tiny TCP proxy that holds every chunk for half the round trip in each direction
 *   - `startPgbouncer`     a transaction-mode pgbouncer in docker (host network, trust auth), named by run id
 *   - `startBackendSampler` samples `pg_stat_activity.xact_start` every 250 ms on a direct connection: the longest
 *                          open transaction as the server saw it, not as the client clock saw it
 *   - `startMemorySampler` samples this process's RSS and heap every 100 ms; peak RSS comes from VmHWM
 *
 * Everything here is bounded: a proxy or container that does not stop in time is reported by name, never ignored.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import postgres from '#postgres';

export const SAMPLER_APPLICATION = 'bench-backend-sampler';
const PGBOUNCER_IMAGE = 'edoburu/pgbouncer:latest';
const DOCKER_TIMEOUT_MS = 60_000;

export interface DelayProxy {
  port: number;
  /** Bytes forwarded in each direction. */
  bytes: { up: number; down: number };
  close(): Promise<void>;
}

/** Holds each chunk `rttMs / 2` before forwarding it, in order, in both directions. */
export async function startDelayProxy(target: { host: string; port: number }, rttMs: number): Promise<DelayProxy> {
  const sockets = new Set<net.Socket>();
  const bytes = { up: 0, down: 0 };
  const half = Math.max(0, Math.round(rttMs / 2));
  const pipe = (from: net.Socket, to: net.Socket, dir: 'up' | 'down'): void => {
    from.on('data', chunk => {
      bytes[dir] += chunk.length;
      setTimeout(() => { if (!to.destroyed) to.write(chunk); }, half);
    });
    from.on('end', () => setTimeout(() => to.end(), half));
    from.on('error', () => to.destroy());
    to.on('close', () => from.destroy());
  };
  const server = net.createServer(client => {
    const upstream = net.connect(target.port, target.host);
    for (const s of [client, upstream]) { sockets.add(s); s.setNoDelay(true); s.on('close', () => sockets.delete(s)); }
    pipe(client, upstream, 'up');
    pipe(upstream, client, 'down');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port, bytes,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/** Runs docker with stdin closed (an open stdin pipe makes `docker run` fail here) and a hard timeout. */
function docker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'inherit'], timeout: DOCKER_TIMEOUT_MS });
    let out = '';
    child.stdout.on('data', d => { out += String(d); });
    child.on('error', () => reject(new Error('docker_failed')));
    child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error('docker_failed')));
  });
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => s.close(() => resolve()));
  return port;
}

export interface Pgbouncer {
  port: number;
  container: string;
  stop(): Promise<{ removed: boolean }>;
}

export type DockerRunner = (args: string[]) => Promise<string>;

/**
 * Transaction-mode pgbouncer in front of `upstream`. Clients must not use prepared statements.
 * It removes only containers this call created: each carries a label unique to the call, and every removal and check goes by
 * that label, never by the requested name. A container that already has the name belongs to someone else (another benchmark's
 * pooler): the call stops with `pgbouncer_name_in_use` and leaves it alone.
 */
export async function startPgbouncer(runId: string, upstream: { host: string; port: number; user: string }, run: DockerRunner = docker): Promise<Pgbouncer> {
  const container = `gbrain-seedbench-pgb-${runId}`;
  const owner = `gbrain-seedbench-owner=${randomUUID()}`;
  const mine = (): Promise<string> => run(['ps', '-aq', '--filter', `label=${owner}`]);
  const stop = async (): Promise<{ removed: boolean }> => {
    try {
      const ids = (await mine()).split(/\s+/).filter(Boolean);
      if (ids.length > 0) await run(['rm', '-f', ...ids]);
    } catch { /* checked below */ }
    const left = await mine().catch(() => 'unknown');
    return { removed: left === '' };
  };
  // `docker run` sometimes leaves a container in "Created" state on this host: remove ours and start again, with a new port.
  let port = 0;
  for (let attempt = 1; ; attempt++) {
    port = await freePort();
    try { await run(runArgs(container, port, upstream, owner)); break; } catch (e) {
      // A container with the name that is not ours is someone else's: no retry will get the name, and it must not be touched.
      const named = (await run(['ps', '-aq', '--filter', `name=^/${container}$`]).catch(() => '')).split(/\s+/).filter(Boolean);
      const ours = (await mine().catch(() => '')).split(/\s+/).filter(Boolean);
      if (named.some(id => !ours.some(o => id.startsWith(o) || o.startsWith(id)))) throw new Error('pgbouncer_name_in_use');
      await stop();
      if (attempt >= 3) throw e;
    }
  }
  const until = Date.now() + 20_000;
  for (;;) {
    if (await accepts(port)) return { port, container, stop };
    if (Date.now() > until) { await stop(); throw new Error('pgbouncer_not_ready'); }
    await new Promise(r => setTimeout(r, 200));
  }
}

function runArgs(container: string, port: number, upstream: { host: string; port: number; user: string }, owner: string): string[] {
  const env = {
    DB_HOST: upstream.host, DB_PORT: String(upstream.port), DB_USER: upstream.user, AUTH_TYPE: 'trust', LISTEN_ADDR: '127.0.0.1',
    LISTEN_PORT: String(port), POOL_MODE: 'transaction', DEFAULT_POOL_SIZE: '20', MAX_CLIENT_CONN: '200',
    IGNORE_STARTUP_PARAMETERS: 'extra_float_digits,options,statement_timeout,idle_in_transaction_session_timeout',
  };
  return ['run', '-d', '--rm', '--name', container, '--label', owner, '--network', 'host', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), PGBOUNCER_IMAGE];
}

function accepts(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

export interface BackendSample {
  /** The longest transaction age the server showed, in ms (a lower bound: the sampler sees it every `intervalMs`). */
  longest_ms: number;
  /** Distinct transactions seen and polls taken. */
  transactions: number;
  /** The longest time one backend was seen holding one `backend_xmin` (first poll to last poll): how long it held back vacuum. */
  longest_xmin_hold_ms: number;
  polls: number;
  interval_ms: number;
}

/** Polls `pg_stat_activity` on its own direct connection; `stop()` returns the longest open transaction seen. */
export async function startBackendSampler(adminDbUrl: string, database: string, intervalMs = 250): Promise<{ stop(): Promise<BackendSample> }> {
  const sql = postgres(adminDbUrl, { max: 1, onnotice: () => undefined, prepare: false, connection: { application_name: SAMPLER_APPLICATION } });
  const seen = new Map<string, number>();
  const xmins = new Map<string, { first: number; last: number }>();
  let polls = 0;
  let running = true;
  const poll = async (): Promise<void> => {
    const rows = await sql.unsafe(
      `SELECT pid::text AS pid, xact_start::text AS xs, (extract(epoch FROM clock_timestamp() - xact_start) * 1000)::float8 AS age, backend_xmin::text AS xmin
         FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND xact_start IS NOT NULL AND application_name <> $2`,
      [database, SAMPLER_APPLICATION]) as unknown as Array<{ pid: string; xs: string; age: number; xmin: string | null }>;
    polls += 1;
    const now = Date.now();
    for (const r of rows) {
      const k = `${r.pid}@${r.xs}`; seen.set(k, Math.max(seen.get(k) ?? 0, Number(r.age)));
      if (r.xmin) { const x = `${r.pid}@${r.xmin}`; const h = xmins.get(x); if (h) h.last = now; else xmins.set(x, { first: now, last: now }); }
    }
  };
  const loop = (async () => {
    while (running) {
      const t = Date.now();
      try { await poll(); } catch { /* a missed poll only lowers the lower bound */ }
      const wait = intervalMs - (Date.now() - t);
      if (wait > 0 && running) await new Promise(r => setTimeout(r, wait));
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      await sql.end({ timeout: 5 }).catch(() => undefined);
      let hold = 0;
      for (const h of xmins.values()) hold = Math.max(hold, h.last - h.first);
      return { longest_ms: Math.round(Math.max(0, ...seen.values())), transactions: seen.size, longest_xmin_hold_ms: hold, polls, interval_ms: intervalMs };
    },
  };
}

export interface MemorySample {
  /** The kernel's high-water mark of resident memory since the reset (VmHWM), in bytes. */
  peak_rss_bytes: number | null;
  peak_rss_sampled_bytes: number;
  /** The JS heap, external and array-buffer bytes at the sampled RSS peak. */
  at_peak: { heap_used: number; external: number; array_buffers: number };
  rss_at_start_bytes: number;
  /** Resident memory split by the kernel at the sampled RSS peak: anonymous (heap, the store's buffers) and file-backed (the mapped store files). */
  split_at_peak: { anon_bytes: number | null; file_bytes: number | null };
  /** About 60 points over the run: seconds since the sampler started, RSS, anonymous, file-backed, JS heap. */
  timeline: Array<{ t_s: number; rss: number; anon: number | null; file: number | null; heap: number }>;
}

function procStatusKb(key: string): number | null {
  try {
    // A fixed field name, read by line prefix (no regular expression built from text).
    const line = readFileSync('/proc/self/status', 'utf8').split('\n').find((l) => l.startsWith(`${key}:`));
    const m = line === undefined ? null : /^\s*(\d+) kB/.exec(line.slice(key.length + 1));
    return m ? Number(m[1]) * 1024 : null;
  } catch { return null; }
}

/** Resets the kernel peak (best effort), then samples RSS every `intervalMs`; `stop()` reads VmHWM. */
export function startMemorySampler(intervalMs = 100): { stop(): MemorySample } {
  try { writeFileSync('/proc/self/clear_refs', '5'); } catch { /* VmHWM then keeps the process-wide peak */ }
  const start = process.memoryUsage();
  let peak = start.rss;
  let atPeak = { heap_used: start.heapUsed, external: start.external, array_buffers: start.arrayBuffers };
  let split = { anon_bytes: procStatusKb('RssAnon'), file_bytes: procStatusKb('RssFile') };
  const timeline: MemorySample['timeline'] = [];
  const began = performance.now();
  let tick = 0;
  let every = 100; // doubles when the timeline is full, so a long run still keeps about 60 points
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    if (m.rss > peak) { peak = m.rss; atPeak = { heap_used: m.heapUsed, external: m.external, array_buffers: m.arrayBuffers }; split = { anon_bytes: procStatusKb('RssAnon'), file_bytes: procStatusKb('RssFile') }; }
    if (++tick % every === 0) {
      timeline.push({ t_s: Math.round((performance.now() - began) / 100) / 10, rss: m.rss, anon: procStatusKb('RssAnon'), file: procStatusKb('RssFile'), heap: m.heapUsed });
      if (timeline.length >= 120) { for (let i = timeline.length - 1; i >= 0; i -= 2) timeline.splice(i, 1); every *= 2; }
    }
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      return { peak_rss_bytes: procStatusKb('VmHWM'), peak_rss_sampled_bytes: peak, at_peak: atPeak, rss_at_start_bytes: start.rss, split_at_peak: split, timeline };
    },
  };
}
