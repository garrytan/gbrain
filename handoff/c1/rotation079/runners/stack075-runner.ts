#!/usr/bin/env bun
/**
 * C1 round-3 stack-top probe (scratch evidence, not product code).
 * Fresh brains per arm (pglite, pg17, pg16, rust) and per surface (cli, mcp), real CLI child
 * processes and real MCP stdio children. No config is written by hand. Raw stdout/stderr/exit
 * for every step is written under OUT/<arm>/<surface>/<nn>-<step>.{stdout,stderr,exit}.
 * Usage: bun probe-r3/matrix.ts <out-dir> [arms comma list]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PAGES, fixedVector } from '/var/tmp/c1r3/stack075/scripts/fresh-init/fixture.ts';

const ROOT = resolve(process.env.C1_MATRIX_ROOT ?? '/var/tmp/c1r3/stack075');
const CLI = join(ROOT, 'src/cli.ts');
const MODEL = 'ollama:all-minilm';
const OUT = resolve(process.argv[2] ?? '/var/tmp/c1r3/stack075-out');
const ARMS = (process.argv[3] ?? 'pglite,pg17,pg16,rust').split(',');
const PG: Record<string, string> = { pg17: '55432', pg16: '55433' };
const PERSON = 'people/alice-example';
const STEPS = [
  { verb: 'search', cli: ['search', 'tide table', '--match', 'keyword', '--json'], tool: 'search', args: { query: 'tide table', match: 'keyword' } },
  { verb: 'query', cli: ['query', 'oil my bike chain', '--no-expand', '--json'], tool: 'query', args: { query: 'oil my bike chain', expand: false } },
  { verb: 'get', cli: ['get', 'notes/bicycle'], tool: 'get_page', args: { slug: 'notes/bicycle' } },
  { verb: 'remember', cli: ['remember', 'Alice Example prefers green tea', '--entity', PERSON, '--content-origin', 'user_said', '--provenance', 'fresh-init diagnostic', '--json'], tool: 'remember', args: { fact: 'Alice Example prefers green tea', entity: PERSON, provenance: 'fresh-init diagnostic' } },
  { verb: 'recall', cli: ['recall', 'green tea', '--json'], tool: 'recall', args: { query: 'green tea' } },
];

const scratch = '/var/tmp/c1r3/stack075-homes';
mkdirSync(scratch, { recursive: true });
const corpus = join(scratch, 'corpus');
for (const [path, body] of Object.entries(PAGES)) { mkdirSync(join(corpus, path, '..'), { recursive: true }); writeFileSync(join(corpus, path), body); }

const embedder = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  if (!new URL(req.url).pathname.endsWith('/embeddings')) return Response.json({ data: [{ id: 'all-minilm' }] });
  const body = await req.json() as { input: string | string[] };
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  return Response.json({ model: 'all-minilm', data: inputs.map((text, index) => ({ index, embedding: fixedVector(text) })), usage: { prompt_tokens: inputs.length, total_tokens: inputs.length } });
} });

const env = (home: string): Record<string, string> => ({ HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), PATH: process.env.PATH ?? '', LANG: 'C.UTF-8', TZ: 'UTC',
  OLLAMA_BASE_URL: `http://127.0.0.1:${embedder.port}/v1`, GBRAIN_NO_ONBOARD_NUDGE: '1',
  ...(process.env.GBRAIN_RUST_ENGINE_ADDON ? { GBRAIN_RUST_ENGINE_ADDON: process.env.GBRAIN_RUST_ENGINE_ADDON } : {}), ...(process.env.GBRAIN_DIAG_EXECUTE_RAW_STACK ? { GBRAIN_DIAG_EXECUTE_RAW_STACK: process.env.GBRAIN_DIAG_EXECUTE_RAW_STACK } : {}) });

let seq = 0;
function save(dir: string, step: string, code: number, stdout: string, stderr: string, ms: number) {
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `${String(++seq).padStart(2, '0')}-${step}`);
  writeFileSync(`${base}.stdout`, stdout); writeFileSync(`${base}.stderr`, stderr); writeFileSync(`${base}.exit`, `${code}\n${ms}\n`);
  console.log(`${dir.slice(OUT.length + 1)} ${step} exit=${code} ${ms}ms`);
}
async function cli(home: string, args: string[], timeout = 300_000) {
  const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd: home, env: env(home), stdout: 'pipe', stderr: 'pipe', timeout, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}
function psql(port: string, db: string, sql: string) {
  const r = Bun.spawnSync(['psql', '-h', '127.0.0.1', '-p', port, '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-Atc', sql]);
  if (r.exitCode !== 0) throw new Error(`psql ${sql}: ${r.stderr.toString()}`);
}

for (const arm of ARMS) for (const surface of ['cli', 'mcp'] as const) {
  seq = 0;
  const dir = join(OUT, arm, surface);
  const home = join(scratch, `${arm}-${surface}`);
  if (existsSync(home)) throw new Error(`home exists, refusing reuse: ${home}`);
  mkdirSync(join(home, 'tmp'), { recursive: true });
  const engineArgs = arm === 'rust' ? ['--rust'] : arm === 'pglite' ? ['--pglite', '--db-only'] : ['--url', `postgresql://postgres@127.0.0.1:${PG[arm]}/r3_${arm}_${surface}`, '--db-only'];
  if (PG[arm]) {
    psql(PG[arm], 'postgres', `drop database if exists r3_${arm}_${surface}`);
    psql(PG[arm], 'postgres', `create database r3_${arm}_${surface}`);
  }
  let t = Date.now();
  const init = await cli(home, ['init', ...engineArgs, '--embedding-model', MODEL, '--non-interactive', '--json']);
  save(dir, 'init', init.code, init.stdout, init.stderr, Date.now() - t);
  if (init.code !== 0) continue;
  if (surface === 'cli') {
    t = Date.now(); const imp = await cli(home, ['import', corpus, '--json']); save(dir, 'import', imp.code, imp.stdout, imp.stderr, Date.now() - t);
    t = Date.now(); const emb = await cli(home, ['embed', '--stale']); save(dir, 'embed', emb.code, emb.stdout, emb.stderr, Date.now() - t);
    for (const step of STEPS) { t = Date.now(); const r = await cli(home, step.cli); save(dir, step.verb, r.code, r.stdout, r.stderr, Date.now() - t); }
  } else {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve'], cwd: home, env: env(home), stderr: 'pipe' });
    let serverErr = '';
    transport.stderr?.on('data', (b: Buffer) => { serverErr += b.toString(); });
    const client = new Client({ name: 'c1-r3-probe', version: '1.0.0' }, { capabilities: {} });
    const call = async (name: string, args: Record<string, unknown>) => {
      try { const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 }); return { code: r.isError ? 1 : 0, stdout: JSON.stringify(r, null, 1) }; }
      catch (e) { return { code: 2, stdout: `call_threw: ${String(e)}` }; }
    };
    try {
      t = Date.now(); await client.connect(transport, { timeout: 120_000 }); save(dir, 'connect', 0, '', '', Date.now() - t);
      const request = '0c1e0000-0000-4000-8000-00000000c1a1';
      t = Date.now();
      const imp = await call('put_pages', { pages: Object.entries(PAGES).map(([path, content]) => ({ slug: path.replace(/\.md$/, ''), content })), request_id: request, wait_ms: 25000 });
      save(dir, 'import', imp.code, imp.stdout, '', Date.now() - t);
      // Poll the import receipt to a terminal state (same request id), as the C1 runner does.
      t = Date.now(); let last = imp;
      for (let i = 0; i < 300; i++) {
        last = await call('put_pages', { request_id: request });
        try { const body = JSON.parse(JSON.parse(last.stdout).content[0].text); if (body.terminal || ['failed', 'rejected', 'refused'].includes(body.state) || last.code) break; } catch { break; }
        await Bun.sleep(100);
      }
      save(dir, 'import-receipt', last.code, last.stdout, '', Date.now() - t);
      for (const step of STEPS) {
        t = Date.now(); const r = await call(step.tool, step.args); save(dir, step.verb, r.code, r.stdout, '', Date.now() - t);
        if (step.verb === 'remember') {
          let id: string | undefined;
          try { const body = JSON.parse(JSON.parse(r.stdout).content[0].text); id = body.write_request?.request_id; } catch { /* no receipt */ }
          if (id) {
            t = Date.now(); let rr = r;
            for (let i = 0; i < 300; i++) {
              rr = await call('get_write_request', { request_id: id });
              try { const body = JSON.parse(JSON.parse(rr.stdout).content[0].text); if (rr.code || body.terminal || ['committed', 'failed', 'rejected', 'refused', 'conflict', 'cancelled'].includes(body.state)) break; } catch { break; }
              await Bun.sleep(100);
            }
            save(dir, 'remember-receipt', rr.code, rr.stdout, '', Date.now() - t);
            // C1-075: replace the earlier committed fact with an explicitly older version.
            let factId: string | undefined;
            try { const body = JSON.parse(JSON.parse(rr.stdout).content[0].text); factId = body.outcome?.id ?? body.id; } catch { /* no terminal fact id */ }
            if (factId) {
              t = Date.now();
              const replacement = await call('remember', { fact: 'Alice Example preferred green tea before 2020', entity: PERSON,
                provenance: 'fresh-init earlier-version diagnostic', valid_from: '2019-01-01', replaces: String(factId) });
              save(dir, 'remember-replaces-earlier', replacement.code, replacement.stdout, '', Date.now() - t);
              let replacementId: string | undefined;
              try { const body = JSON.parse(JSON.parse(replacement.stdout).content[0].text); replacementId = body.write_request?.request_id; } catch { /* no receipt */ }
              if (replacementId) {
                t = Date.now(); let receipt = replacement;
                for (let i = 0; i < 300; i++) {
                  receipt = await call('get_write_request', { request_id: replacementId });
                  try { const body = JSON.parse(JSON.parse(receipt.stdout).content[0].text); if (receipt.code || body.terminal || ['committed', 'failed', 'rejected', 'refused', 'conflict', 'cancelled'].includes(body.state)) break; } catch { break; }
                  await Bun.sleep(100);
                }
                save(dir, 'remember-replaces-earlier-receipt', receipt.code, receipt.stdout, '', Date.now() - t);
              }
            }
          }
        }
      }
    } catch (e) { save(dir, 'mcp-error', 2, String(e), '', 0); }
    finally { await client.close().catch(() => {}); writeFileSync(join(dir, 'server.stderr'), serverErr); }
  }
}
embedder.stop(true);
console.log('MATRIX_DONE');
