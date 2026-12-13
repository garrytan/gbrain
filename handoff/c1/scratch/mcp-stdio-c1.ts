#!/usr/bin/env bun
/**
 * Real MCP stdio C1 runner. It dynamically inspects tools/list, then records
 * one durable row for every requested verb, including absent tools. It never
 * imports or invokes dispatchToolCall.
 *
 * Usage: bun mcp-stdio-c1.ts <repo-root> <brain-home> <out-json>
 */
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [repoArg, homeArg, outArg] = process.argv.slice(2);
if (!repoArg || !homeArg || !outArg) throw new Error('usage: mcp-stdio-c1.ts <repo-root> <brain-home> <out-json>');
const repo = resolve(repoArg), home = resolve(homeArg), out = resolve(outArg);
const addon = process.env.GBRAIN_RUST_ENGINE_ADDON;
if (!addon || !existsSync(addon)) throw new Error('GBRAIN_RUST_ENGINE_ADDON must name the supplied built addon');
const { Client } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`) as { Client: new (...args: any[]) => any };
const { StdioClientTransport } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`) as { StdioClientTransport: new (...args: any[]) => any };

const cleanEnv: Record<string, string> = {
  PATH: process.env.PATH ?? '', HOME: home, TMPDIR: '/var/tmp', TZ: 'UTC',
  GBRAIN_HOME: '', GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_SELF_UPGRADE_MODE: 'off',
  GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_SURFACE: 'full',
  OPENAI_API_KEY: 'archival-placeholder', OPENAI_BASE_URL: process.env.C1_EMBED_BASE_URL ?? '',
  C1_EMBED_DIMS: process.env.C1_EMBED_DIMS ?? '1536', GBRAIN_INIT_SKIP_EMBED_CHECK: '1', GBRAIN_NO_ONBOARD_NUDGE: '1',
};
const timeoutMs = Number(process.env.C1_MCP_TIMEOUT_MS ?? '30000');
const stderrChunks: string[] = [];
const transportErrors: string[] = [];
const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', 'run', 'src/cli.ts', 'serve'], cwd: repo, env: cleanEnv, stderr: 'pipe' });
transport.stderr?.on('data', (chunk: Uint8Array) => stderrChunks.push(Buffer.from(chunk).toString('utf8')));
transport.onerror = error => transportErrors.push(`${error.name}: ${error.message}`);
const client = new Client({ name: 'c1-stop-map-probe', version: '1.0.0' }, { capabilities: {} });
type Row = { requested_verb: string; actual_tool: string | null; semantics: string; arguments: Record<string, unknown> | null; outcome: 'ok' | 'error' | 'timeout' | 'not_advertised'; response?: unknown; error?: { name: string; message: string } };
const rows: Row[] = [];
const withTimeout = async <T>(f: () => Promise<T>): Promise<T> => await Promise.race([f(), new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs))]);
const propertyNames = (tool: any): Set<string> => new Set(Object.keys(tool?.inputSchema?.properties ?? {}));
const requiredNames = (tool: any): string[] => Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : [];
const fillRequired = (tool: any, values: Record<string, unknown>): Record<string, unknown> => {
  const props = tool?.inputSchema?.properties ?? {};
  for (const key of requiredNames(tool)) if (!(key in values)) {
    const p = props[key] ?? {}; values[key] = p.default ?? (p.type === 'array' ? [] : p.type === 'boolean' ? false : p.type === 'number' || p.type === 'integer' ? 1 : `c1-${key}`);
  }
  return values;
};
const call = async (requested: string, tool: any | undefined, args: Record<string, unknown>, semantics: string) => {
  if (!tool) { rows.push({ requested_verb: requested, actual_tool: null, semantics, arguments: null, outcome: 'not_advertised' }); return; }
  const filled = fillRequired(tool, args);
  try { rows.push({ requested_verb: requested, actual_tool: tool.name, semantics, arguments: filled, outcome: 'ok', response: await withTimeout(() => client.callTool({ name: tool.name, arguments: filled })) }); }
  catch (error) { const e = error instanceof Error ? error : new Error(String(error)); rows.push({ requested_verb: requested, actual_tool: tool.name, semantics, arguments: filled, outcome: e.message.startsWith('timeout after') ? 'timeout' : 'error', error: { name: e.name, message: e.message } }); }
};
try {
  await withTimeout(() => client.connect(transport));
  const listed = await withTimeout(() => client.listTools());
  const byName = new Map((listed.tools as any[]).map(tool => [tool.name, tool]));
  const oneOf = (...names: string[]) => names.map(name => byName.get(name)).find(Boolean);
  await call('import', oneOf('import_file', 'import'), {}, 'No MCP bulk-import tool is assumed. If absent, this row states that host-local `gbrain import <file|dir>` is the actual import surface and MCP does not accept a client filesystem path.');
  await call('search', oneOf('search'), { query: 'rivers sea', limit: 5 }, 'search existing imported data');
  await call('query', oneOf('query'), { query: 'where do rivers meet the sea', limit: 5 }, 'query existing imported data');
  await call('get', oneOf('get_page', 'get'), { slug: 'notes/rivers' }, 'read imported page');
  const remember = oneOf('remember');
  if (remember) {
    const names = propertyNames(remember);
    const args: Record<string, unknown> = {};
    if (names.has('claim')) args.claim = 'Alice Example prefers green tea'; else if (names.has('fact')) args.fact = 'Alice Example prefers green tea';
    if (names.has('entity')) args.entity = 'people/alice-example';
    if (names.has('provenance')) args.provenance = 'C1 deterministic MCP'; else if (names.has('source')) args.source = 'C1 deterministic MCP';
    if (names.has('content_origin')) args.content_origin = 'inferred';
    await call('remember', remember, args, `Arguments derive from the registered schema; payload property is ${names.has('claim') ? 'claim' : names.has('fact') ? 'fact' : 'none'}, not an assumed contract.`);
  } else await call('remember', undefined, {}, 'remember is not advertised');
  await call('recall', oneOf('recall'), { entity: 'people/alice-example', query: 'green tea', limit: 5 }, 'read remembered claim/fact');
  const put = oneOf('put_page');
  if (put) {
    const names = propertyNames(put); const args: Record<string, unknown> = {};
    if (names.has('slug')) args.slug = 'notes/c1-effect-source';
    if (names.has('content')) args.content = '---\ntitle: C1 effect source\ntype: note\n---\nA real post-commit link points to [[notes/rivers]].\n';
    if (names.has('source_id')) args.source_id = 'default';
    await call('put_page', put, args, 'Post-commit positive-control write for effect inspection; arguments derive from tools/list.');
  } else await call('put_page', undefined, {}, 'No put_page tool advertised; effect probe records this lack of a post-commit write.');
  writeFileSync(out, JSON.stringify({ transport: 'real-mcp-stdio', timeout_ms: timeoutMs, pid: transport.pid, advertised_tools: (listed.tools as any[]).map(tool => ({ name: tool.name, inputSchema: tool.inputSchema })), rows, transport_errors: transportErrors, stderr: stderrChunks.join('') }, null, 2) + '\n');
} catch (error) {
  const e = error instanceof Error ? error : new Error(String(error));
  writeFileSync(out, JSON.stringify({ transport: 'real-mcp-stdio', timeout_ms: timeoutMs, rows, transport_errors: [...transportErrors, `${e.name}: ${e.message}`], stderr: stderrChunks.join('') }, null, 2) + '\n');
} finally { await client.close().catch(() => undefined); await transport.close().catch(() => undefined); }
