/** Real public CLI/MCP launcher adapted from the C1 proof; no config or store is written by hand. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PAGES, fixedVector } from './fixture.ts';
import { classify, compareRows, renderReport, importCommitted, hasSavedFact, type ProbeRow } from './report.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CLI = join(ROOT, 'src/cli.ts');
const MODEL = 'ollama:all-minilm';
const VERBS = ['import', 'search', 'query', 'get', 'remember', 'recall'] as const;
const PERSON = 'people/alice-example';
const STEPS = [
  { verb: 'search', cli: ['search', 'tide table', '--match', 'keyword', '--json'], tool: 'search', args: { query: 'tide table', match: 'keyword' } },
  { verb: 'query', cli: ['query', 'oil my bike chain', '--no-expand', '--json'], tool: 'query', args: { query: 'oil my bike chain', expand: false } },
  { verb: 'get', cli: ['get', 'notes/bicycle'], tool: 'get_page', args: { slug: 'notes/bicycle' } },
  { verb: 'remember', cli: ['remember', 'Alice Example prefers green tea', '--entity', PERSON, '--content-origin', 'user_said', '--provenance', 'fresh-init diagnostic', '--json'], tool: 'remember', args: { fact: 'Alice Example prefers green tea', entity: PERSON, provenance: 'fresh-init diagnostic' } },
  { verb: 'recall', cli: ['recall', 'green tea', '--json'], tool: 'recall', args: { query: 'green tea' } },
];

export async function runReport(out: string): Promise<ProbeRow[]> {
  const start = Date.now();
  const scratch = mkdtempSync('/var/tmp/gbrain-fresh-init-');
  const corpus = join(scratch, 'corpus');
  const rows: ProbeRow[] = [];
  mkdirSync(out, { recursive: true });
  for (const [path, body] of Object.entries(PAGES)) { mkdirSync(join(corpus, path, '..'), { recursive: true }); writeFileSync(join(corpus, path), body); }
  const embedder = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (!new URL(req.url).pathname.endsWith('/embeddings')) return Response.json({ data: [{ id: 'all-minilm' }] });
    const body = await req.json() as { input: string | string[] };
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return Response.json({ model: 'all-minilm', data: inputs.map((text, index) => ({ index, embedding: fixedVector(text) })), usage: { prompt_tokens: inputs.length, total_tokens: inputs.length } });
  } });
  const env = (home: string): Record<string, string> => ({ HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), PATH: process.env.PATH ?? '', LANG: 'C.UTF-8', TZ: 'UTC',
    OLLAMA_BASE_URL: `http://127.0.0.1:${embedder.port}/v1`, GBRAIN_NO_ONBOARD_NUDGE: '1',
    ...(process.env.GBRAIN_RUST_ENGINE_ADDON ? { GBRAIN_RUST_ENGINE_ADDON: process.env.GBRAIN_RUST_ENGINE_ADDON } : {}) });
  const record = (arm: string, surface: ProbeRow['surface'], verb: string, code: number, output: string, ms: number, home: string) => {
    const cleaned = output.split(home).join('<home>');
    const outcome = classify(code, cleaned);
    // A successful transport is not a successful operation: check independent known answers.
    const answer = ({ search: 'notes/tides', query: 'notes/bicycle', get: 'Bicycle chain care', recall: 'green tea' } as Record<string, string>)[verb];
    if (outcome.status === 'pass' && ((verb === 'recall' && !hasSavedFact(cleaned)) || (answer && !cleaned.toLowerCase().includes(answer.toLowerCase())))) {
      outcome.status = 'fail'; outcome.code = 'known_answer_missing';
    }
    rows.push({ arm, surface, verb, ...outcome, output: cleaned, ms });
  };
  const cli = async (home: string, args: string[]) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd: home, env: env(home), stdout: 'pipe', stderr: 'pipe', timeout: 60_000, killSignal: 'SIGKILL' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, output: code === 0 ? stdout : `${stdout}\n${stderr}` };
  };
  try {
    for (const arm of ['pglite', 'rust']) for (const surface of ['cli', 'mcp'] as const) {
      const home = mkdtempSync(join(scratch, `${arm}-${surface}-`)); mkdirSync(join(home, 'tmp'));
      let t = Date.now();
      const init = await cli(home, ['init', arm === 'rust' ? '--rust' : '--pglite', ...(arm === 'pglite' ? ['--db-only'] : []), '--embedding-model', MODEL, '--json']);
      record(arm, 'setup', `init ${surface}`, init.code, init.output, Date.now() - t, home);
      if (init.code !== 0) {
        for (const verb of VERBS) record(arm, surface, verb, init.code, init.output, 0, home);
        continue;
      }
      if (surface === 'cli') {
        for (const step of [{ verb: 'import', cli: ['import', corpus, '--json'] }, ...STEPS]) {
          t = Date.now(); const result = await cli(home, step.cli);
          record(arm, surface, step.verb, result.code, result.output, Date.now() - t, home);
          if (step.verb === 'import' && result.code === 0) await cli(home, ['embed', '--stale']);
        }
      } else {
        const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve'], cwd: home, env: env(home), stderr: 'pipe' });
        // Drain diagnostics so the child cannot block on a full stderr pipe.
        transport.stderr?.on('data', () => {});
        const client = new Client({ name: 'fresh-init-diagnostic', version: '1.0.0' }, { capabilities: {} });
        try {
          await client.connect(transport, { timeout: 60_000 });
          const request = '0c1e0000-0000-4000-8000-00000000c1a1';
          const steps = [{ verb: 'import', tool: 'put_pages', args: { pages: Object.entries(PAGES).map(([path, content]) => ({ slug: path.replace(/\.md$/, ''), content })), request_id: request, wait_ms: 25000 } }, ...STEPS];
          for (const step of steps) {
            t = Date.now();
            try {
              const result = await client.callTool({ name: step.tool, arguments: step.args }, undefined, { timeout: 60_000 });
              let output = JSON.stringify(result), code = result.isError ? 1 : 0;
              if (!result.isError && (step.verb === 'import' || step.verb === 'remember')) {
                const text = (result.content as Array<{ text?: string }>).map(c => c.text ?? '').join('\n');
                const id = step.verb === 'import' ? request : JSON.parse(text.split('\n')[0]).request_id;
                const deadline = Date.now() + 30000;
                let done = false;
                while (Date.now() < deadline) {
                  const receipt = await client.callTool({ name: step.verb === 'import' ? 'put_pages' : 'get_write_request', arguments: { request_id: id } }, undefined, { timeout: Math.max(1, deadline - Date.now()) });
                  if (receipt.isError) { code = 1; output = JSON.stringify(receipt); break; }
                  output = JSON.stringify(receipt);
                  const body = JSON.parse((receipt.content as Array<{ text?: string }>)[0].text!);
                  if (['failed', 'rejected', 'refused'].includes(body.state)) { code = 1; output = JSON.stringify(receipt); break; }
                  if (step.verb === 'import') {
                    output = JSON.stringify(receipt);
                    if (importCommitted(body, Object.keys(PAGES).length)) { done = true; break; }
                    if (body.terminal && body.state !== 'committed') { code = 1; break; }
                  } else if (body.state === 'committed' && (body.effects ?? []).every((e: { state: string }) => e.state === 'committed')) { done = true; break; }
                  await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
                }
                if (!done) { code = 1; output += '\nwrite_not_settled'; }
              }
              record(arm, surface, step.verb, code, output, Date.now() - t, home);
            } catch (error) { record(arm, surface, step.verb, 1, String(error), Date.now() - t, home); }
          }
        } catch (error) {
          for (const verb of VERBS) record(arm, surface, verb, 1, `mcp_connect_failed: ${String(error)}`, 0, home);
        } finally { await client.close().catch(() => {}); }
      }
    }
  } finally {
    embedder.stop(true);
    rmSync(scratch, { recursive: true, force: true });
    compareRows(rows);
    writeFileSync(join(out, 'report.json'), JSON.stringify({ reportOnly: true, elapsed_ms: Date.now() - start, rows }, null, 2));
    writeFileSync(join(out, 'report.md'), renderReport(rows, Date.now() - start));
  }
  return rows;
}
