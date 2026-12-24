#!/usr/bin/env bun
/**
 * Test-only GBrain Work server whose server clock follows a scripted scenario.
 *
 * Fault scripts replay hours of history in seconds: "reclaim at 04:12,
 * then at 04:16". The production server judges leases and grace on the Postgres
 * clock, so those scripts need the server clock itself moved to scenario time.
 * Only this harness can do that; src/mcp/work-server.ts exposes no clock input.
 */
import { redirectStdoutLoggingToStderr } from '../../src/core/console-prefix.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { mcpStdioTransport } from '../../src/mcp/stdio-lifecycle.ts';
import { createWorkMcpServer } from '../../src/mcp/work-server.ts';

redirectStdoutLoggingToStderr();
const engine = new PostgresEngine();
await engine.connect({ engine: 'postgres', database_url: process.env.GBWORK_PG_DSN!, poolSize: 4 });

let scenarioNow = new Date();
const server = createWorkMcpServer({
  engine,
  principalToken: process.env.GBWORK_PRINCIPAL_TOKEN,
  clock: { now: () => scenarioNow },
  includeShadowTools: process.argv.includes('--shadow-tools') || process.env.GBWORK_ENABLE_SHADOW_TOOLS === '1',
});
const transport = mcpStdioTransport();
await server.connect(transport);
const deliver = transport.onmessage!;
transport.onmessage = (message) => {
  const args = (message as { params?: { arguments?: Record<string, unknown> } }).params?.arguments;
  const scripted = args?.now_utc ?? args?.observed_at_utc;
  if (typeof scripted === 'string' && Number.isFinite(Date.parse(scripted))) scenarioNow = new Date(scripted);
  deliver(message);
};
process.stdin.on('end', () => {
  void engine.disconnect().finally(() => process.exit(0));
});
