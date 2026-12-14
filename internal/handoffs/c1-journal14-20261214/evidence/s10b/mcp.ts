// 10b probe MCP legs over stdio `gbrain serve`. PROBE_CALLS = JSON [[tool, args], ...]; PROBE_MEMBER binds --stdio-member.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { appendFileSync } from 'node:fs';
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
const args = ['--no-env-file', '/var/tmp/j14/wt-probe/src/cli.ts', 'serve', ...(process.env.PROBE_MEMBER ? ['--stdio-member', process.env.PROBE_MEMBER] : [])];
const transport = new StdioClientTransport({ command: 'bun', args, env, stderr: 'inherit' });
const client = new Client({ name: 'probe10b', version: '0' });
await client.connect(transport);
const calls: [string, Record<string, unknown>][] = JSON.parse(process.env.PROBE_CALLS ?? '[]');
for (const [name, a] of calls) {
  const tag = `mcp${process.env.PROBE_MEMBER ? '@' + process.env.PROBE_MEMBER : ''}:${name}`;
  if (process.env.GBRAIN_PROBE_LOG) appendFileSync(process.env.GBRAIN_PROBE_LOG, JSON.stringify({ leg: tag }) + '\n');
  try {
    const r = await client.callTool({ name, arguments: a });
    const text = (r.content as { type: string; text?: string }[]).map(c => c.text ?? '').join('\n');
    console.log(`== ${tag} ${JSON.stringify(a)} isError=${r.isError === true}\n${text}`);
  } catch (e) { console.log(`== ${tag} THREW ${(e as Error).message}`); }
}
await client.close();
