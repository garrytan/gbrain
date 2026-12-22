/** Entry point: one stdio MCP server for one harness. */
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServiceServer } from './runtime.ts';

const { values } = parseArgs({ options: { user: { type: 'string' }, brain: { type: 'string' }, client: { type: 'string' } }, strict: true });
if (!values.user || !values.brain || !values.client) {
  console.error('[gbrain-connect] --user, --brain and --client are all required');
  process.exit(2);
}
const server = createServiceServer({ user: values.user, brain: values.brain, client: values.client });
process.stdin.on('end', () => { void server.close().finally(() => process.exit(0)); });
await server.connect(new StdioServerTransport());
