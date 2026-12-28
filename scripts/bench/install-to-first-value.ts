#!/usr/bin/env bun
/**
 * Install to first value, timed end to end. Opt-in, never run in CI.
 *
 *   bun run bench:ttfv [--runs 10] [--version v<release>] [--mirror <dir of release assets>] [--mbit 50] [--rtt-ms 20]
 *     [--harness claude-code|none] [--concurrency 8] [--out <file.json>] [--keep]
 *
 * Each run starts from an empty HOME and times what a new user does: the one-line installer
 * (scripts/install.sh --unattended --json, provenance checked against the real GitHub attestation API), gbrain setup
 * for the harness, a remembered fact written through the MCP server exactly as the harness registration launches it,
 * then a fresh session of that registration recalling the fact. The brain, the registration and the fact all live in
 * the disposable HOME and are deleted afterwards; nothing touches the caller's brain. A run passes only when the
 * recall returns the run's nonce.
 *
 * Without --mirror, downloads come from github.com (the network you have). With --mirror, a local server serves the
 * release files in that directory (its own name for each asset, as published) at --mbit megabits a second with
 * --rtt-ms of delay before each response, so runs are comparable across machines; the attestation check still reads
 * GitHub, so the mirror must hold the real published bytes.
 *
 * After the timed runs, --concurrency N opens N sessions of the registration at once against the last run's brain
 * (each one call, then exit), and counts how many answered serve_status_only, the PGLite single-owner refusal
 * (HARN-188).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SCRIPT = resolve(import.meta.dir, '../install.sh');
const args = process.argv.slice(2);
const flag = (name: string, fallback?: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const runs = Number(flag('--runs', '10'));
const version = flag('--version');
const mirror = flag('--mirror');
const mbit = Number(flag('--mbit', '50'));
const rttMs = Number(flag('--rtt-ms', '20'));
const harness = flag('--harness', 'claude-code')!;
const concurrency = Number(flag('--concurrency', '8'));
const out = flag('--out');
const keep = args.includes('--keep');
if (harness !== 'claude-code' && harness !== 'none') throw new Error('--harness takes claude-code or none');

/** Serves a release directory the way github.com/<repo>/releases does, throttled to mbit with rttMs before each answer. */
function startMirror(dir: string, tag: string) {
  const bytesPerMs = (mbit * 1_000_000) / 8 / 1000;
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      await Bun.sleep(rttMs);
      const path = new URL(req.url).pathname;
      if (path === '/releases/latest') return new Response(null, { status: 302, headers: { Location: `/releases/tag/${tag}` } });
      if (path.startsWith('/releases/tag/')) return new Response('ok');
      const m = path.match(/^\/releases\/download\/[^/]+\/([^/]+)$/);
      const file = m && join(dir, m[1]!);
      if (!file || !existsSync(file)) return new Response('Not Found', { status: 404 });
      const data = readFileSync(file);
      const chunk = 256 * 1024;
      return new Response(new ReadableStream({
        async pull(ctl) {
          const at = (ctl as unknown as { at?: number }).at ?? 0;
          if (at >= data.length) return ctl.close();
          const end = Math.min(at + chunk, data.length);
          await Bun.sleep((end - at) / bytesPerMs);
          ctl.enqueue(data.subarray(at, end));
          (ctl as unknown as { at?: number }).at = end;
        },
      }), { headers: { 'Content-Length': String(data.length) } });
    },
  });
}

type Registration = { command: string; args: string[]; env: Record<string, string> };

function registrationFor(home: string, bin: string): Registration {
  if (harness === 'none') return { command: bin, args: ['serve'], env: {} };
  const config = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  const entry = config?.mcpServers?.gbrain;
  if (!entry?.command) throw new Error('setup claude-code wrote no gbrain entry to ~/.claude.json');
  return { command: entry.command, args: entry.args ?? [], env: entry.env ?? {} };
}

async function session<T>(home: string, reg: Registration, fn: (c: Client) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({ command: reg.command, args: reg.args, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...reg.env }, cwd: home, stderr: 'ignore' });
  const client = new Client({ name: 'bench-ttfv', version: '1' }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

const text = (r: unknown) => JSON.stringify((r as { content?: unknown }).content ?? r);

async function sh(argv: string[], env: Record<string, string>) {
  const proc = Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const stableVersion = version ? null : (await (await fetch('https://raw.githubusercontent.com/garrytan/gbrain/stable/VERSION')).text()).trim();
const tag = version ?? (stableVersion ? `v${stableVersion}` : undefined);
if (!tag) throw new Error('could not read the stable release version; pass --version');
const server = mirror ? startMirror(resolve(mirror), tag) : null;
const results: Array<Record<string, unknown>> = [];
let last: { home: string; reg: Registration } | null = null;

for (let i = 0; i < runs; i++) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-ttfv-'));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    ...(process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {}),
    ...(server ? { GBRAIN_INSTALL_RELEASES_URL: `http://127.0.0.1:${server.port}/releases` } : {}),
  };
  const nonce = `ttfv-${randomBytes(6).toString('hex')}`;
  const t0 = performance.now();
  const install = await sh(['bash', SCRIPT, '--unattended', '--json', '--version', tag, ...(harness === 'none' ? [] : ['--setup', harness])], env);
  const tInstall = performance.now();
  const base = { run: i + 1, install_exit: install.code };
  let row: Record<string, unknown>;
  try {
    if (install.code !== 0) throw new Error(`install exited ${install.code}: ${install.stdout.trim() || install.stderr.trim().split('\n').pop()}`);
    const doc = JSON.parse(install.stdout);
    const reg = registrationFor(home, doc.path);
    await session(home, reg, (c) => c.callTool({ name: 'remember', arguments: { fact: `The bench marker for this run is ${nonce}.`, entity: 'bench-example', provenance: 'install-to-first-value benchmark run' } }, undefined, { timeout: 60_000 }));
    const tRemember = performance.now();
    const hit = await session(home, reg, (c) => c.callTool({ name: 'search', arguments: { query: nonce } }, undefined, { timeout: 60_000 }));
    const tRecall = performance.now();
    if (!text(hit).includes(nonce)) throw new Error(`the recall session did not return ${nonce}: ${text(hit).slice(0, 300)}`);
    row = { ...base, via: doc.via, ok: true, install_s: (tInstall - t0) / 1000, remember_s: (tRemember - tInstall) / 1000, recall_s: (tRecall - tRemember) / 1000, total_s: (tRecall - t0) / 1000 };
    if (last && !keep) rmSync(last.home, { recursive: true, force: true });
    last = { home, reg };
  } catch (e) {
    row = { ...base, ok: false, error: e instanceof Error ? e.message : String(e) };
    if (!keep) rmSync(home, { recursive: true, force: true });
  }
  results.push(row);
  console.error(JSON.stringify(row));
}

let concurrent: Record<string, unknown> | null = null;
if (last && concurrency > 0) {
  const outcomes = await Promise.all(Array.from({ length: concurrency }, () =>
    session(last!.home, last!.reg, (c) => c.callTool({ name: 'search', arguments: { query: 'bench marker' } }, undefined, { timeout: 60_000 }))
      .then((r) => (text(r).includes('serve_status_only') ? 'serve_status_only' : (r as { isError?: boolean }).isError ? 'error' : 'ok'))
      .catch((e) => `failed: ${e instanceof Error ? e.message : String(e)}`)));
  concurrent = { sessions: concurrency, ok: outcomes.filter((o) => o === 'ok').length, serve_status_only: outcomes.filter((o) => o === 'serve_status_only').length, other: outcomes.filter((o) => o !== 'ok' && o !== 'serve_status_only') };
}
if (last && !keep) rmSync(last.home, { recursive: true, force: true });
server?.stop(true);

const totals = results.filter((r) => r.ok).map((r) => r.total_s as number).sort((a, b) => a - b);
const pct = (p: number) => (totals.length ? totals[Math.min(totals.length - 1, Math.ceil((p / 100) * totals.length) - 1)] : null);
const assetBytes = mirror ? Object.fromEntries(readdirSync(resolve(mirror)).map((n) => [n, statSync(join(resolve(mirror), n)).size])) : null;
const summary = {
  tag, platform: `${process.platform}-${process.arch}`, harness, network: mirror ? { mirror: true, mbit, rtt_ms: rttMs, asset_bytes: assetBytes } : { mirror: false },
  runs, passed: totals.length, p50_s: pct(50), p90_s: pct(90), under_60s: totals.filter((t) => t < 60).length, concurrent, results,
};
const json = JSON.stringify(summary, null, 2);
if (out) writeFileSync(out, json + '\n');
console.log(json);
process.exit(totals.length === runs ? 0 : 1);
