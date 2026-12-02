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
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { opError } from '../core/ops/contract.ts';

export type HttpRequestHandler = (req: IncomingMessage, res: ServerResponse) => void;
export interface AdoptableServer { server: Server; adopt(handler: HttpRequestHandler): void }

/** The port `gbrain serve --http` listens on when `--port` is missing or not a number. */
export const DEFAULT_SERVE_HTTP_PORT = 3131;

/**
 * `--port` for `gbrain serve --http`. An explicit 0 asks the operating system for a free port
 * (the server then reports the port it got); only a missing or non-numeric value means 3131.
 */
export function parseServeHttpPort(raw: string | undefined): number {
  const n = raw === undefined ? NaN : parseInt(raw, 10);
  return Number.isNaN(n) ? DEFAULT_SERVE_HTTP_PORT : n;
}

/** The port `server` really listens on (the one the OS picked for port 0), else `requested`. */
export function boundPort(server: Server, requested: number): number {
  const address = server.address();
  return address && typeof address === 'object' ? address.port : requested;
}

/**
 * Binds `bind` on a port the OS picks and answers 503 until the full app is adopted, so the
 * app is built knowing the port it serves on (its OAuth issuer URL and banner carry it).
 */
export async function reserveListener(bind: string): Promise<AdoptableServer> {
  let handler: HttpRequestHandler = (_req, res) => { res.writeHead(503, { 'Retry-After': '1' }); res.end(); };
  const dispatch: HttpRequestHandler = (req, res) => handler(req, res);
  const server = await listenOrRefuse(Object.assign(dispatch, { listen: (p: number, h: string) => createServer(dispatch).listen(p, h) }), 0, bind);
  return { server, adopt(next: HttpRequestHandler) { handler = next; } };
}

/**
 * The listener `runServeHttp` hands its app to and the port it serves on: the adopted one, or for
 * `--port 0` one reserved now so the port is known before the app is built. `release` closes a
 * reserved listener when the app fails to build.
 */
export async function serveListener(port: number, bind: string, adopt?: AdoptableServer): Promise<{ port: number; adopt?: AdoptableServer; release(): void }> {
  const reserved = !adopt && port === 0 ? await reserveListener(bind) : undefined;
  const chosen = adopt ?? reserved;
  return { port: chosen ? boundPort(chosen.server, port) : port, adopt: chosen, release: () => { reserved?.server.close(); } };
}

export async function listenOrRefuse(app: HttpRequestHandler & { listen(port: number, host: string): Server }, port: number, bind: string, adopt?: AdoptableServer): Promise<Server> {
  if (adopt) { adopt.adopt(app); return adopt.server; }
  const server = app.listen(port, bind);
  const failure = await new Promise<Error | null>(resolve => {
    if (server.listening) return resolve(null);
    server.once('listening', () => resolve(null));
    server.once('error', (e: Error) => resolve(e));
  });
  if (!failure) return server;
  try { server.close(); } catch { /* never listened */ }
  throw opError('serve_port_in_use', `gbrain serve --http could not listen on ${bind}:${port}: ${failure.message}`,
    'Nothing was started and the brain is free again. Stop the process holding the port, or pass another --port (and point the harnesses at that URL).', {
      why: 'Another process (often an earlier gbrain serve --http) already listens on that address.',
      fix: {
        argv: ['gbrain', 'serve', '--http', '--bind', bind, '--port', String(port + 1)], consent: ['persistent_install'], actor: 'user', requires_exclusive: true,
        why: 'Starts the shared server on the next port; every harness must then use that URL.',
      },
    });
}
