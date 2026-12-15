// C1 bar probe (EMBER-c1-150): per engine, fresh HOME, init, import smoke, the 24 memory-verb cases over CLI and
// MCP (runConformance unchanged, fixed marker), then MCP legs for search, query, get, remember and recall.
// Every call text is recorded. Usage: bun c1bar.ts <engine: rust|pglite-db> <outdir>
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = process.env.C1_REPO ?? '/var/tmp/c1/wt-p8';
const ADDON = process.env.C1_ADDON ?? '/var/tmp/c1/addon-p8j.node';
const engine = process.argv[2]!;
const out = process.argv[3]!;
const { runConformance } = await import(`${REPO}/src/core/verbs/conformance.ts`);
const { Client } = await import(`${REPO}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`);
const { StdioClientTransport } = await import(`${REPO}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const home = join(out, 'home');
mkdirSync(home, { recursive: true });
const env: Record<string, string> = {
  PATH: process.env.PATH!, HOME: home, GBRAIN_RUST_ENGINE_ADDON: ADDON, LANG: 'C.UTF-8',
  ...(process.env.C1_TRACE ? { C1_TRACE: process.env.C1_TRACE } : {}),
};
const CLI = join(REPO, 'src/cli.ts');
type Rec = { surface: string; step: string; name: string; args: unknown; rc?: number; isError: boolean; text: string; stderr?: string };
const recs: Rec[] = [];
const cli = (step: string, args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: out, env, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 << 20 });
  const rec: Rec = { surface: 'cli', step, name: args[0]!, args, rc: r.status ?? -1, isError: r.status !== 0, text: r.stdout ?? '', stderr: r.stderr ?? '' };
  recs.push(rec);
  return rec;
};

const head = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD', 'HEAD^{tree}'], { encoding: 'utf8' }).stdout.trim().split('\n');
const dirty = spawnSync('git', ['-C', REPO, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim();
const sha = spawnSync('sha256sum', [ADDON], { encoding: 'utf8' }).stdout.slice(0, 64);
const meta = { head: head[0], tree: head[1], dirty, addon: sha, engine, started: new Date().toISOString() };
console.log(`HEAD ${meta.head}\nTREE ${meta.tree}\ndirty: [${dirty.replace(/\n/g, ' ')}]\naddon ${sha}\nengine ${engine}`);

// 1. init
const init = engine === 'rust' ? cli('init', ['init', '--rust', '--no-embedding', '--json'])
  : cli('init', ['init', '--pglite', '--db-only', '--no-embedding', '--json']);
console.log(`init rc=${init.rc}`);

// 2. import smoke (as scripts/engine-pregate.ts importSmoke, keyless)
const fix = join(out, 'fixture');
cpSync(join(REPO, 'test/fixtures/rust-cli-parity-brain'), fix, { recursive: true });
const smoke = {
  import: cli('smoke', ['import', fix, '--no-embed', '--json']),
  get: cli('smoke', ['get', 'people/alice-example']),
  search: cli('smoke', ['search', 'Acme', '--json']),
  list: cli('smoke', ['list', '--json', '--limit', '100']),
};
let listed: number | null = null;
try { const v = JSON.parse(smoke.list.text.trim()); listed = Array.isArray(v) ? v.length : null; } catch {}
let hits: number | null = null;
try { const v = JSON.parse(smoke.search.text.trim()); hits = Array.isArray(v) ? v.length : null; } catch {}
const smokeResult = {
  import: smoke.import.rc, get: smoke.get.rc, get_has_alice: smoke.get.text.includes('alice'),
  search: smoke.search.rc, search_rows: hits, list: smoke.list.rc, pages_listed: listed,
  pass: smoke.import.rc === 0 && smoke.get.rc === 0 && smoke.get.text.includes('alice') && smoke.search.rc === 0 && (hits ?? 0) > 0 && listed === 20,
};
console.log(`smoke ${JSON.stringify(smokeResult)}`);

// 3. conformance over CLI and MCP
function recorded(surface: string, inner: { listTools(): Promise<any>; callTool(n: string, a: any): Promise<{ isError?: boolean; text: string }> }) {
  return {
    listTools: () => inner.listTools(),
    async callTool(name: string, args: Record<string, unknown>) {
      if (process.env.C1_TRACE) require('node:fs').appendFileSync(process.env.C1_TRACE, `C1_CASE ${surface} ${name} ${JSON.stringify(args).slice(0, 160)}\n`);
      try {
        const res = await inner.callTool(name, args);
        recs.push({ surface, step: 'verbs', name, args, isError: !!res.isError, text: res.text });
        return res;
      } catch (e) {
        recs.push({ surface, step: 'verbs', name, args, isError: true, text: `transport: ${e instanceof Error ? e.message : String(e)}` });
        throw e;
      }
    },
  };
}
const cliClient = {
  async listTools() {
    const r = spawnSync(process.execPath, [CLI, '--tools-json'], { cwd: out, env, encoding: 'utf8', maxBuffer: 64 << 20 });
    const t = JSON.parse(r.stdout.trim());
    return t.map((x: any) => ({ name: x.name, description: x.description }));
  },
  async callTool(name: string, args: Record<string, unknown>) {
    const r = spawnSync(process.execPath, [CLI, 'call', name, JSON.stringify(args)], { cwd: out, env, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 << 20 });
    let isError = r.status !== 0;
    const text = (r.stdout ?? '').trim();
    try { const b = JSON.parse(text); if (b && typeof b === 'object' && 'error' in b && !('protocol_version' in b && 'facts' in b)) isError = isError || typeof (b as any).error === 'string'; } catch {}
    return { isError, text: text || JSON.stringify({ error: 'no_output', message: (r.stderr ?? '').trim().slice(-2000) }) };
  },
};
async function mcp() {
  const client = new Client({ name: 'c1bar', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'serve'], env, cwd: out, stderr: 'pipe' });
  let serr = '';
  await client.connect(transport);
  (transport as any).stderr?.on('data', (d: Buffer) => { serr += d.toString(); });
  return {
    client,
    serr: () => serr,
    async listTools() { const { tools } = await client.listTools(); return tools.map((t: any) => ({ name: t.name, description: t.description })); },
    async callTool(name: string, args: Record<string, unknown>) {
      const res: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 });
      const first = res.content?.[0];
      return { isError: !!res.isError, text: typeof first?.text === 'string' ? first.text : '' };
    },
  };
}
const cliReport = await runConformance(recorded('cli', cliClient), { marker: 'c1bar-cli', synthesize: true });
console.log(`verbs cli: ${cliReport.passed} pass, ${cliReport.failed} fail, ${cliReport.skipped} skip`);
const m = await mcp();
const mcpReport = await runConformance(recorded('mcp', m), { marker: 'c1bar-mcp', synthesize: true });
console.log(`verbs mcp: ${mcpReport.passed} pass, ${mcpReport.failed} fail, ${mcpReport.skipped} skip`);

// 4. MCP legs (same server)
const legs: Array<[string, string, Record<string, unknown>]> = [
  ['search', 'search', { query: 'Acme' }],
  ['query', 'query', { query: 'who works at Acme' }],
  ['get', 'get_page', { slug: 'people/alice-example' }],
  ['remember', 'remember', { fact: 'Alice Example prefers short board decks', entity: 'people/alice-example', provenance: 'c1bar leg', kind: 'fact' }],
  ['recall', 'recall', { entity: 'people/alice-example' }],
];
const legOut: Record<string, { isError: boolean; text: string }> = {};
for (const [leg, tool, args] of legs) {
  if (process.env.C1_TRACE) require('node:fs').appendFileSync(process.env.C1_TRACE, `C1_CASE leg ${tool}\n`);
  try {
    const r = await m.callTool(tool, args);
    legOut[leg] = r;
  } catch (e) { legOut[leg] = { isError: true, text: `transport: ${e instanceof Error ? e.message : String(e)}` }; }
  recs.push({ surface: 'mcp', step: 'leg', name: tool, args, isError: legOut[leg]!.isError, text: legOut[leg]!.text });
  console.log(`leg ${leg} isError=${legOut[leg]!.isError} bytes=${legOut[leg]!.text.length}`);
}
await m.client.close().catch(() => {});
writeFileSync(join(out, 'mcp-server.err'), m.serr());
writeFileSync(join(out, 'result.json'), JSON.stringify({ meta, smoke: smokeResult, verbs: { cli: cliReport, mcp: mcpReport }, legs: legOut }, null, 2));
writeFileSync(join(out, 'calls.json'), JSON.stringify(recs, null, 2));
for (const [leg, r] of Object.entries(legOut)) writeFileSync(join(out, `leg-${leg}.txt`), r.text);
console.log('done');
process.exit(0);
