// MCP legs over stdio `gbrain serve` (W from env): the C1 MCP set, then a cross-surface forget of a CLI-remembered fact (FID env).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { appendFileSync } from 'node:fs';
const W = process.env.W!;
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', `${W}/src/cli.ts`, 'serve'], env, stderr: 'inherit' });
const client = new Client({ name: 'c1conf', version: '0' });
await client.connect(transport);
const calls: [string, Record<string, unknown>][] = [
  ['search', { query: 'keyword ranking' }],
  ['query', { query: 'what does widget co build' }],
  ['get_page', { slug: 'people/alice-example' }],
  ['remember', { fact: 'Alice likes tea', entity: 'people/alice-example', provenance: 'probe-mcp' }],
  ['recall', { entity: 'people/alice-example' }],
  ['recall', { question: 'what does alice like' }],
  ['put_page', { slug: 'concepts/probe-page', content: '---\ntitle: Probe page\n---\n# Probe page\n\nA page written over MCP.\n' }],
];
if (process.env.FID) calls.push(['forget', { id: process.env.FID, reason: 'cross-surface probe (not a C1 case)' }]);
for (const [name, args] of calls) {
  if (process.env.GBRAIN_PROBE_LOG) appendFileSync(process.env.GBRAIN_PROBE_LOG, JSON.stringify({ leg: `mcp:${name}` }) + '\n');
  try {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text?: string }[]).map(c => c.text ?? '').join('\n');
    console.log(`== ${name} isError=${r.isError === true}\n${text.slice(0, 1200)}`);
  } catch (e) { console.log(`== ${name} THREW ${(e as Error).message}`); }
}
await client.close();
