/**
 * C1 carry: a stdio `gbrain serve` on a fresh Rust brain with embeddings answers an MCP query that the engine refuses
 * with that refusal's error envelope, and stays up for the next call.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the query reply is the refusal envelope (engine_capability_missing); the process reports no unhandled
 *    rejection, answers a whoami call after it, and exits 0 when stdin closes. A fresh PGLite brain built the same way
 *    answers the same query with results. The vector read for the stdio caller's record is served on Rust
 *    (test/engine-parity/c1-carry-caller-vector-search.test.ts), so the query now stops on the page trust read that
 *    stamps the results (readPageTrustRows, pages capability), which this case pins by its whole envelope.
 *  - Regression: hybrid search starts its vector side early and awaits it only after the keyword arms. A Rust
 *    refusal of the vector read (before that read was served for the stdio caller) rejected that promise first, nothing handles it yet, and serve's unhandledRejection handler exits the
 *    process (code 1) after the envelope is written, so the agent loses its MCP server.
 *  - Why existing coverage misses it: the engine-parity cases call dispatchToolCall in the test process, where bun
 *    test reports the rejection as a failed test, not a dead server.
 *  - Seam: an OpenAI-compatible embedding server on 127.0.0.1 (OPENAI_BASE_URL) that returns deterministic
 *    bag-of-words vectors. Real CLI init, import and serve in child processes.
 *
 * The Rust case is gated like test/c1-carry-fresh-rust-doctor.test.ts: it skips without the built addon; any
 * addon-requiring flag with no addon fails the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { fnv1a } from '../src/eval/deterministic-embed.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-small';
const QUERY = 'where do rivers meet the sea';
/** The refusal of the page trust read that stamps a query's results (a store member the Rust engine does not serve yet). */
const TRUST_REFUSAL = {
  class: 'caller',
  code: 'engine_capability_missing',
  contract_version: 1,
  detail: 'member=readPageTrustRows capability=pages outcome=none written=nothing',
  docs: 'https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell',
  docs_cmd: ['gbrain', 'errors', 'engine_capability_missing'],
  error: 'engine_capability_missing',
  message: "This brain's engine does not support readPageTrustRows yet (it needs the pages capability), so nothing ran.",
  reason: 'pages',
  retryable: false,
  suggestion: 'Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.',
};
const PAGES: Record<string, string> = {
  'rivers.md': '---\ntype: note\ntitle: Rivers\n---\n\nRivers carry water and silt to the sea. The delta grows where the river slows.\n',
  'mountains.md': '---\ntype: note\ntitle: Mountains\n---\n\nMountains rise where plates meet. Snow on the peaks feeds the rivers below.\n',
};

/** A unit bag-of-words vector of the text: a word adds 1 at fnv1a(word) mod DIMS. */
function bagOfWords(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) v[fnv1a(word) % DIMS] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  if (norm === 0) v[0] = 1;
  return norm === 0 ? v : v.map(x => x / norm);
}

let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.method !== 'POST' || !new URL(req.url).pathname.endsWith('/embeddings')) return new Response('not found', { status: 404 });
      const body = await req.json() as { input: string | string[]; encoding_format?: string };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const data = inputs.map((text, index) => {
        const vector = bagOfWords(String(text));
        const embedding = body.encoding_format === 'base64' ? Buffer.from(new Float32Array(vector).buffer).toString('base64') : vector;
        return { object: 'embedding', index, embedding };
      });
      return Response.json({ object: 'list', data, model: 'text-embedding-3-small', usage: { prompt_tokens: inputs.length, total_tokens: inputs.length } });
    },
  });
});

const homes: string[] = [];
afterAll(() => { server?.stop(true); for (const home of homes) rmSync(home, { recursive: true, force: true }); });

function cliEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC',
    GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_BACKUP_CHECK: 'off',
    GBRAIN_SURFACE: 'full', OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
  };
}

async function ok(home: string, args: string[]): Promise<void> {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: cliEnv(home), stdout: 'pipe', stderr: 'pipe' });
  const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ args, code, err: code === 0 ? '' : err }).toEqual({ args, code: 0, err: '' });
}

/** A fresh brain of `shape` with embeddings from the local server and the pages imported. */
async function embeddedBrain(shape: string[]): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-serve-vector-'));
  homes.push(home);
  mkdirSync(join(home, 'tmp'), { recursive: true });
  const notes = join(home, 'notes');
  mkdirSync(notes, { recursive: true });
  for (const [name, text] of Object.entries(PAGES)) writeFileSync(join(notes, name), text);
  await ok(home, ['init', ...shape, '--embedding-model', MODEL, '--embedding-dimensions', String(DIMS), '--json']);
  await ok(home, ['import', notes]);
  return home;
}

type Reply = { id?: number; result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };

/** Starts stdio serve; `call` sends one request and waits for its reply (or the process's exit). */
function serve(home: string) {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, 'serve'], { cwd: home, env: cliEnv(home), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const replies = new Map<number, Reply>();
  const waiters = new Map<number, () => void>();
  let exited = false;
  const stderr = new Response(child.stderr).text();
  const exit = child.exited.then((code) => { exited = true; for (const wake of waiters.values()) wake(); return code; });
  void (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try {
          const message = JSON.parse(line) as Reply;
          if (typeof message.id === 'number') { replies.set(message.id, message); waiters.get(message.id)?.(); }
        } catch { /* a non-JSON line is not a reply */ }
      }
    }
  })();
  let next = 1;
  const send = (body: Record<string, unknown>) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  async function call(method: string, params: Record<string, unknown>): Promise<Reply | undefined> {
    const id = next++;
    const got = new Promise<void>((wake) => waiters.set(id, wake));
    send({ id, method, params });
    if (!exited) await Promise.race([got, exit, Bun.sleep(60_000)]);
    return replies.get(id);
  }
  return {
    async start() {
      await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c1-carry-test', version: '1' } });
      send({ method: 'notifications/initialized' });
    },
    tool: (name: string, args: Record<string, unknown>) => call('tools/call', { name, arguments: args }),
    async stop() { child.stdin.end(); const code = await exit; return { code, stderr: await stderr }; },
    alive: () => !exited,
  };
}

const text = (reply: Reply | undefined) => reply?.result?.content?.[0]?.text ?? '';

/** The envelope's code and the member a capability refusal names. */
function refusal(reply: Reply | undefined) {
  const envelope = JSON.parse(text(reply) || '{}') as { code?: string; message?: string };
  return { isError: reply?.result?.isError ?? false, code: envelope.code ?? null, member: /does not support (\w+)/.exec(envelope.message ?? '')?.[1] ?? null };
}

describe('C1 carry: serve stays up after a refused query', () => {
  withAddon('a fresh Rust brain: each query answers the page trust refusal, the next call is answered, and serve exits 0', async () => {
    const home = await embeddedBrain(['--rust']);
    const mcp = serve(home);
    await mcp.start();
    const first = await mcp.tool('query', { query: QUERY, limit: 5 });
    // The same query again reads its vector from the query-embedding cache, so the refusal comes before the keyword arms finish.
    const again = await mcp.tool('query', { query: QUERY, limit: 5 });
    const whoami = await mcp.tool('whoami', {});
    const alive = mcp.alive();
    const { code, stderr } = await mcp.stop();
    const stop = { isError: true, code: 'engine_capability_missing', member: 'readPageTrustRows' };
    expect({ first: refusal(first), again: refusal(again), whoami: whoami?.result?.isError ?? (whoami ? false : 'no reply'), alive, unhandled: stderr.includes('[unhandledRejection]'), code })
      .toEqual({ first: stop, again: stop, whoami: false, alive: true, unhandled: false, code: 0 });
    // The whole envelope, so a change to any field of the refusal shows here; both replies are the same bytes.
    expect(text(again)).toBe(text(first));
    expect(JSON.parse(text(first))).toEqual(TRUST_REFUSAL);
  }, 180_000);

  test('a fresh PGLite brain built the same way answers both queries with results', async () => {
    const home = await embeddedBrain(['--pglite', '--db-only']);
    const mcp = serve(home);
    await mcp.start();
    const first = await mcp.tool('query', { query: QUERY, limit: 5 });
    const again = await mcp.tool('query', { query: QUERY, limit: 5 });
    const whoami = await mcp.tool('whoami', {});
    const { code, stderr } = await mcp.stop();
    expect({ first: refusal(first).isError, rivers: text(first).includes('rivers'), same: text(again) === text(first), whoami: whoami?.result?.isError ?? (whoami ? false : 'no reply'), unhandled: stderr.includes('[unhandledRejection]'), code })
      .toEqual({ first: false, rivers: true, same: true, whoami: false, unhandled: false, code: 0 });
  }, 180_000);
});
