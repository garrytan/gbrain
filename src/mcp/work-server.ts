#!/usr/bin/env bun
/**
 * Narrow Scoped GBrain Work MCP Server.
 *
 * Official @modelcontextprotocol/sdk stdio Server backed strictly by GBrain Postgres
 * work_* tables:
 *   - Lists ONLY 11 narrow work_* tools by default (zero broad memory/pages/raw SQL/hold-release);
 *     --shadow-tools adds the recovery and reconciliation tools, which otherwise do not exist for a caller
 *   - Enforces presented-token server-side principal & disjoint scope binding on every call
 *   - Suppresses _meta.brain_hot_memory unconditionally on all work_* responses & errors
 *   - Emits AGENT_OPERATOR_v1 CallToolResult envelopes ({ code, error, message })
 *   - Sends zero stdout replies to notifications lacking id
 *   - Survives a hard SIGKILL and a cold restart from the Postgres ledger alone
 *
 * The operator routes repositories to projects with --routes <file> or
 * GBWORK_ROUTES_FILE. Without one, work can only be created by project_id.
 */
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { BrainEngine } from '../core/engine.ts';
import { PostgresEngine } from '../core/postgres-engine.ts';
import { redirectStdoutLoggingToStderr } from '../core/console-prefix.ts';
import {
  addMissingWorkRoutes,
  ensureWorkGraphBootstrapped,
  invokeWorkGraphTool,
  parseWorkRoutes,
  toWorkErrorEnvelope,
  type WorkStoreClock,
} from '../core/work-graph/index.ts';
import { VERSION } from '../version.ts';
import { mcpStdioTransport } from './stdio-lifecycle.ts';
import { WORK_MCP_TOOL_DEFS, WORK_SHADOW_TOOL_DEFS } from './work-tool-defs.ts';

export interface WorkMcpServerOptions {
  engine: BrainEngine;
  principalToken: string | null | undefined;
  clock?: WorkStoreClock;
  includeShadowTools?: boolean;
}

export function createWorkMcpServer(opts: WorkMcpServerOptions): Server {
  const server = new Server(
    { name: 'gbrain-work', version: VERSION },
    { capabilities: { tools: {} } },
  );
  const listedDefs = [
    ...WORK_MCP_TOOL_DEFS,
    ...(opts.includeShadowTools ? WORK_SHADOW_TOOL_DEFS : []),
  ];
  const offered = new Set(listedDefs.map((t) => t.name));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listedDefs.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request: any): Promise<any> => {
    const name: string = typeof request?.params?.name === 'string' ? request.params.name : '';
    const args: Record<string, unknown> =
      request?.params?.arguments && typeof request.params.arguments === 'object'
        ? (request.params.arguments as Record<string, unknown>)
        : {};
    try {
      const data = await invokeWorkGraphTool(opts.engine, opts.principalToken, name, args, opts.clock, (tool) => offered.has(tool));
      return {
        content: [{ type: 'text', text: JSON.stringify(data) }],
      };
    } catch (err) {
      const envelope = toWorkErrorEnvelope(err);
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(envelope) }],
      };
    }
  });

  return server;
}

function parseFlag(argv: readonly string[], name: string): string | null {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
}

export async function runWorkMcpStdioCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  // Never allow console.log or schema init banners to corrupt stdio JSON-RPC framing.
  redirectStdoutLoggingToStderr();

  const pgDsn = parseFlag(argv, '--pg-dsn') ?? process.env.GBWORK_PG_DSN ?? process.env.DATABASE_URL;
  if (!pgDsn) {
    process.stderr.write('[gbrain-work] Missing GBWORK_PG_DSN / --pg-dsn / DATABASE_URL\n');
    process.exit(1);
  }
  const principalToken = parseFlag(argv, '--token') ?? process.env.GBWORK_PRINCIPAL_TOKEN ?? null;
  const routesFile = parseFlag(argv, '--routes') ?? process.env.GBWORK_ROUTES_FILE;
  const routes = routesFile ? parseWorkRoutes(readFileSync(routesFile, 'utf8')) : [];

  const engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: pgDsn, poolSize: 4 });
  await ensureWorkGraphBootstrapped(engine);
  for (const repo of await addMissingWorkRoutes(engine, routes)) {
    process.stderr.write(`[gbrain-work] Kept the stored route for ${repo}; the routes file has a different one.\n`);
  }

  const includeShadowTools = argv.includes('--shadow-tools') || process.env.GBWORK_ENABLE_SHADOW_TOOLS === '1';
  const server = createWorkMcpServer({ engine, principalToken, includeShadowTools });
  const transport = mcpStdioTransport();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try { await server.close(); } catch { /* best-effort */ }
    try { await engine.disconnect(); } catch { /* best-effort */ }
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
  process.stdin.on('end', () => { void shutdown(); });

  await server.connect(transport);
}

if (import.meta.main) {
  runWorkMcpStdioCli().catch((err) => {
    process.stderr.write(`[gbrain-work] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
