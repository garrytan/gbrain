// MCP legs of the C1 probe over stdio `gbrain serve`.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', '/var/tmp/j14/wt-probe/src/cli.ts', 'serve'], env, stderr: 'inherit' });
const client = new Client({ name: 'c1-probe', version: '0' });
await client.connect(transport);
const tools = (await client.listTools()).tools.map(t => t.name);
console.log('TOOLS', tools.length, ['search', 'query', 'get_page', 'remember', 'recall', 'put_page'].filter(n => !tools.includes(n)).join(',') || 'all-present');
const calls: [string, Record<string, unknown>][] = [
  ['search', { query: 'keyword ranking' }],
  ['query', { query: 'what does widget co build' }],
  ['get_page', { slug: 'people/alice-example' }],
  ['remember', { fact: 'Alice likes tea', entity: 'people/alice-example', provenance: 'probe-mcp', content_origin: 'user_said' }],
  ['recall', { entity: 'people/alice-example' }],
  ['recall', { question: 'what does alice like' }],
  ['put_page', { slug: 'concepts/probe-page', content: '---\ntitle: Probe page\n---\n# Probe page\n\nA page written over MCP.\n' }],
];
for (const [name, args] of calls) {
  const { appendFileSync } = await import('node:fs');
  if (process.env.GBRAIN_PROBE_LOG) appendFileSync(process.env.GBRAIN_PROBE_LOG, JSON.stringify({ leg: `mcp:${name}` }) + '\n');
  try {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text?: string }[]).map(c => c.text ?? '').join('\n');
    console.log(`== ${name} isError=${r.isError === true}\n${text.slice(0, 1500)}`);
  } catch (e) {
    console.log(`== ${name} THREW ${(e as Error).message}`);
  }
}
await client.close();
