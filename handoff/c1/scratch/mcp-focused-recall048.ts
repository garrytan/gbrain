#!/usr/bin/env bun
/** Real MCP stdio probe for C1's focused listSlotRows recall path.
 * Deliberately omits query/question/entity resolution beyond the exact stored
 * entity. It does not import dispatchToolCall or invoke an in-process handler.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [repoArg, homeArg, addonArg, outArg] = process.argv.slice(2);
if (!repoArg || !homeArg || !addonArg || !outArg) throw new Error('usage: mcp-focused-recall048.ts <repo> <home> <addon> <out>');
const repo = resolve(repoArg), home = resolve(homeArg), addon = resolve(addonArg), out = resolve(outArg);
if (!existsSync(addon)) throw new Error('addon missing');
const { Client } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`) as { Client: new (...args: any[]) => any };
const { StdioClientTransport } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`) as { StdioClientTransport: new (...args: any[]) => any };
const stderr: string[] = [], transportErrors: string[] = [];
const env = { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: '/var/tmp', TZ: 'UTC', GBRAIN_HOME: '', GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_SURFACE: 'full', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_INIT_SKIP_EMBED_CHECK: '1' };
const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', 'run', 'src/cli.ts', 'serve'], cwd: repo, env, stderr: 'pipe' });
transport.stderr?.on('data', (x: Uint8Array) => stderr.push(Buffer.from(x).toString('utf8')));
transport.onerror = e => transportErrors.push(`${e.name}: ${e.message}`);
const client = new Client({ name: 'c1-focused-recall-probe', version: '1.0.0' }, { capabilities: {} });
try {
  await client.connect(transport);
  const listed = await client.listTools();
  const tool = (listed.tools as any[]).find(t => t.name === 'recall');
  if (!tool) throw new Error('recall tool not advertised');
  // No entity/query/question: this stays on the focused facts/listSlotRows path,
  // with no entity resolver or page-retrieval bridge in the call graph.
  const arguments_ = { limit: 5 };
  const response = await client.callTool({ name: tool.name, arguments: arguments_ });
  writeFileSync(out, JSON.stringify({ transport: 'real-mcp-stdio', requested_tool: 'recall', arguments: arguments_, response, response_is_error: response.isError === true, transport_errors: transportErrors, stderr: stderr.join('') }, null, 2) + '\n');
} catch (e) {
  const error = e instanceof Error ? { name: e.name, message: e.message } : { name: 'Error', message: String(e) };
  writeFileSync(out, JSON.stringify({ transport: 'real-mcp-stdio', requested_tool: 'recall', transport_errors: transportErrors, error, stderr: stderr.join('') }, null, 2) + '\n');
} finally { await client.close().catch(() => undefined); await transport.close().catch(() => undefined); }
