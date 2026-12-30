/**
 * `gbrain serve --http`'s listen step (agent operator wave H2): a taken port
 * fails the start with `serve_port_in_use` and a next step, instead of the
 * server announcing itself and holding the brain lock while serving nothing
 * (Bun runs a listen callback with `listening: false` and then emits `error`
 * to no listener). Resolves only once the socket really listens.
 *
 * `adopt`: a listener the status-only serve already bound on this port
 * (serve-http-status.ts). Recovery hands the full app to it as the request
 * handler instead of binding again, so the port is never released.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { opError } from '../core/ops/contract.ts';
import { intFlagValue } from '../cli/flag-values.ts';

export type HttpRequestHandler = (req: IncomingMessage, res: ServerResponse) => void;
export interface AdoptableServer { server: Server; adopt(handler: HttpRequestHandler): void }

/**
 * `--port` for `serve --http` and its status-only server: absent means 3131.
 * The CLI refuses out-of-range values pre-connect via `src/cli/help/serve.ts`;
 * this enforces the same `invalid_params` contract for direct callers.
 */
export function parseServePort(args: readonly string[]): number {
  let first: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let raw: string | undefined;
    if (arg === '--port') raw = args[++i];
    else if (arg.startsWith('--port=')) raw = arg.slice('--port='.length);
    else continue;
    const parsed = intFlagValue(raw, '--port', { min: 1, max: 65535, example: 3131 });
    if (first === undefined) first = parsed;
  }
  return first ?? 3131;
}

export async function listenOrRefuse(app: HttpRequestHandler & { listen(port: number, host: string): Server }, port: number, bind: string, adopt?: AdoptableServer): Promise<Server> {
  if (adopt) { adopt.adopt(app); return adopt.server; }
  const server = app.listen(port, bind);
  const failure = await new Promise<Error | null>(resolve => {
    if (server.listening) return resolve(null);
    server.once('listening', () => resolve(null));
    server.once('error', (e: Error) => resolve(e));
  });
  if (!failure) {
    // Node's 5 s default closes a connection just as a client reuses it (ECONNRESET). Outlast the usual 60 s idle of clients and proxies.
    server.keepAliveTimeout = 65_000;
    return server;
  }
  try { server.close(); } catch { /* never listened */ }
  const nextPort = port < 65535;
  throw opError('serve_port_in_use', `gbrain serve --http could not listen on ${bind}:${port}: ${failure.message}`,
    'Nothing was started and the brain is free again. Stop the process holding the port, or pass another --port (and point the harnesses at that URL).', {
      why: 'Another process (often an earlier gbrain serve --http) already listens on that address.',
      fix: {
        argv: ['gbrain', 'serve', '--http', '--bind', bind, '--port', nextPort ? String(port + 1) : '<port>'], consent: ['persistent_install'], actor: 'user', requires_exclusive: true,
        ...(nextPort ? {} : { inputs: [{ name: 'port', how: 'A free port from 1 to 65535.' }] }),
        why: `Starts the shared server on ${nextPort ? 'the next' : 'a free'} port; every harness must then use that URL.`,
      },
    });
}
