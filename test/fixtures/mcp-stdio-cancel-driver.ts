// Real stdio MCP server (startMcpServer) for test/mcp-stdio-cancel.test.ts, with the tool dispatcher replaced: each
// call reports on stderr whether it runs under a request signal, parks until that signal aborts (or PARK_MS pass), then
// sends one statement and reports how it ended. CANCEL_DRIVER_DATABASE_URL: serve that (migrated) Postgres database;
// otherwise an in-memory PGLite brain.
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';

const PARKING = `
import { requestSignal as parkedRequestSignal } from '../core/request-signal.ts';
export async function dispatchToolCall(engine: BrainEngine, name: string, params?: Record<string, unknown>): Promise<ToolResult> {
  const signal = parkedRequestSignal();
  const tag = String(params?.tag ?? '');
  process.stderr.write(JSON.stringify({ event: 'parked', name, tag, signal: signal !== undefined }) + '\\n');
  const aborted = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), Number(process.env.PARK_MS ?? 3000));
    if (!signal) return;
    if (signal.aborted) { clearTimeout(timer); resolve(true); return; }
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, { once: true });
  });
  const statement = await engine.executeRaw('SELECT 1').then(() => 'ran', (e: Error) => e.name);
  process.stderr.write(JSON.stringify({ event: 'done', name, tag, aborted, statement }) + '\\n');
  return { content: [{ type: 'text', text: '{}' }] };
}
`;
plugin({
  name: 'parking-dispatch',
  setup(build) {
    build.onLoad({ filter: /src\/mcp\/dispatch\.ts$/ }, ({ path }) => ({
      loader: 'ts',
      contents: readFileSync(path, 'utf8').replace('export async function dispatchToolCall(', 'async function realDispatchToolCall(') + PARKING,
    }));
  },
});

const { configureGateway } = await import('../../src/core/ai/gateway.ts');
configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
const { startMcpServer } = await import('../../src/mcp/server.ts');
const url = process.env.CANCEL_DRIVER_DATABASE_URL;
let engine;
if (url) {
  const { PostgresEngine } = await import('../../src/core/postgres-engine.ts');
  engine = new PostgresEngine();
  await engine.connect({ database_url: url, poolSize: 4 });
} else {
  const { PGLiteEngine } = await import('../../src/core/pglite-engine.ts');
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}
await startMcpServer(engine, {});
process.stderr.write(JSON.stringify({ event: 'ready' }) + '\n');
