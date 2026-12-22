/**
 * GBrain Connect: an MCP server for one client that relays read-only tools of
 * the services its owner granted it. The saved credential is added on the way
 * out and never reaches the client. There is no database, no listener and no
 * second credential store: grants come from grants.ts, secrets from the
 * credential vault, and each harness starts its own process.
 *
 * Every tools/call re-reads the grant and the credential, then sends at most
 * one request. A call whose answer is lost is reported as unknown, never resent.
 *
 * `--client` is a label the harness's own config supplies. It keeps honest
 * clients inside their grants; a program running as the same OS user can start
 * this with another label, just as it can read the vault file.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { credentialId, openVault, type CredentialVault } from '../core/creds/vault.ts';
import { VERSION } from '../version.ts';
import { grantedServices, type GrantedService, type Principal } from './grants.ts';

const SEPARATOR = '__';
const CALL_TIMEOUT_MS = 60_000;

interface Upstream { client: Client; tools: Tool[] }

class Refusal extends Error {
  constructor(readonly code: string, message: string, readonly suggestion: string) { super(message); }
}

const refused = (e: Refusal): CallToolResult =>
  ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code: e.code, message: e.message, suggestion: e.suggestion }) }] });

/** Remove the secret from every string and object key, also where a service nested it in JSON text or a URL. */
function withoutSecret<T>(value: T, secret: string): T {
  const forms = [secret, encodeURIComponent(secret)];
  for (let i = 0, form = secret; i < 3; i++) forms.push(form = JSON.stringify(form).slice(1, -1));
  forms.sort((a, b) => b.length - a.length);
  const clean = (text: string) => forms.reduce((out, form) => out.replaceAll(form, '[REDACTED]'), text);
  const walk = (v: unknown): unknown => typeof v === 'string' ? clean(v)
    : Array.isArray(v) ? v.map(walk)
      : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), walk(x)]))
        : v;
  return walk(value) as T;
}

/**
 * The SDK's requests, limited to what a call needs: no redirects, and no GET
 * stream. That stream would stay open after a call and make the SDK answer the
 * service's pings with the key, even after the owner revoked it.
 */
const callOnlyFetch: typeof fetch = Object.assign(
  async (url: Parameters<typeof fetch>[0], init?: RequestInit) => init?.method === 'GET' ? new Response(null, { status: 405 }) : fetch(url, { ...init, redirect: 'error' }),
  { preconnect: fetch.preconnect },
);

/** Whether a failed tools/call certainly did not run: the connection never opened, or the service refused the request. */
function notRun(e: unknown): boolean {
  if (e instanceof StreamableHTTPError) return e.code !== undefined && e.code >= 400 && e.code < 500;
  const code = (e as { code?: unknown })?.code;
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED' || code === 'ENOTFOUND';
}

export function createServiceServer(who: Principal, deps: { vault?: CredentialVault; grantsPath?: string; log?: (line: string) => void } = {}): { server: Server; pendingCalls: () => number } {
  const vault = deps.vault ?? openVault();
  const log = deps.log ?? (line => console.error(line));
  const upstreams = new Map<string, { key: string; ready: Promise<Upstream> }>();
  let pending = 0;

  /** The current grants. A connection whose grant is gone is dropped here. */
  function grants(): Map<string, GrantedService> {
    let now = new Map<string, GrantedService>();
    try {
      now = grantedServices(who, deps.grantsPath);
      return now;
    } catch (e) {
      throw new Refusal('service_grants_invalid', `The service rules file can't be used: ${e instanceof SyntaxError ? 'invalid JSON' : (e as Error).message}.`, 'Ask the owner to correct ~/.gbrain/services.json.');
    } finally {
      for (const name of [...upstreams.keys()]) if (!now.has(name)) drop(name);
    }
  }

  async function secretFor(service: GrantedService): Promise<string> {
    const id = credentialId(service.name, service.account);
    const token = (await vault.get(id))?.secret.token;
    if (!token) {
      drop(service.name);
      throw new Refusal('service_not_connected', `No saved credential for ${id}.`, `Ask the owner to connect it: gbrain creds set ${service.name} --account ${service.account} --kind bearer --stdin`);
    }
    return token;
  }

  /** The shared connection for this service, opened once per address and key. */
  function upstream(service: GrantedService, secret: string): Promise<Upstream> {
    const key = `${service.url}\0${secret}`;
    const known = upstreams.get(service.name);
    if (known?.key === key) return known.ready;
    drop(service.name);
    const entry = { key, ready: open(service, secret) };
    upstreams.set(service.name, entry);
    entry.ready.catch(() => { if (upstreams.get(service.name) === entry) upstreams.delete(service.name); });
    return entry.ready;
  }

  async function open(service: GrantedService, secret: string): Promise<Upstream> {
    const client = new Client({ name: 'gbrain-connect', version: VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { Authorization: `Bearer ${secret}` } },
      fetch: callOnlyFetch,
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    try {
      await client.connect(transport, { timeout: CALL_TIMEOUT_MS });
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: CALL_TIMEOUT_MS });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return { client, tools };
    } catch {
      await client.close().catch(() => {}); // silent-read-ok: this connection never opened, and the refusal below reports it
      throw new Refusal('service_unavailable', `${service.name} did not answer, so the call was not sent.`, 'Try again later. Other services are not affected.');
    }
  }

  /** Forget a connection and close it, which also ends a call still running on it. */
  function drop(name: string): void {
    const old = upstreams.get(name);
    upstreams.delete(name);
    void old?.ready.then(({ client }) => client.close()).catch(() => {}); // silent-read-ok: the connection is being dropped either way
  }

  const readable = (service: GrantedService, tool: Tool) => service.tools.has(tool.name) && tool.annotations?.readOnlyHint === true;

  async function list(service: GrantedService): Promise<Tool[]> {
    try {
      const secret = await secretFor(service);
      const { tools } = await upstream(service, secret);
      return withoutSecret(tools.filter(t => readable(service, t)).map(t => ({ ...t, name: `${service.name}${SEPARATOR}${t.name}` })), secret);
    } catch (e) {
      log(`[gbrain-connect] ${service.name}: ${e instanceof Refusal ? e.code : 'internal_error'}`);
      return [];
    }
  }

  async function call(fullName: string, args: Record<string, unknown> | undefined, signal: AbortSignal): Promise<CallToolResult> {
    const at = fullName.indexOf(SEPARATOR);
    const service = at > 0 ? grants().get(fullName.slice(0, at)) : undefined;
    const toolName = fullName.slice(at + SEPARATOR.length);
    if (!service?.tools.has(toolName)) {
      throw new Refusal('service_not_granted', `${who.client} may not use ${fullName}.`, 'Ask the owner to allow it for this client.');
    }
    const secret = await secretFor(service);
    const { client, tools } = await upstream(service, secret);
    const tool = tools.find(t => t.name === toolName);
    if (!tool) throw new Refusal('service_tool_unknown', `${service.name} has no tool named ${toolName}.`, 'List the tools again.');
    if (!readable(service, tool)) throw new Refusal('service_tool_not_read_only', `${fullName} can change data, and only reading is supported.`, 'Make the change in the service itself.');
    try {
      return withoutSecret(await client.callTool({ name: toolName, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal }) as CallToolResult, secret);
    } catch (e) {
      if (e instanceof McpError && e.code <= -32600 && e.code >= -32603) {
        throw new Refusal('service_refused', `${service.name} refused the call: ${withoutSecret(e.message, secret)}`, 'Check the arguments.');
      }
      upstreams.delete(service.name);
      if (notRun(e)) throw new Refusal('service_unavailable', `${service.name} did not accept the call.`, 'Check that the service is up and its credential is still valid.');
      throw new Refusal('service_result_unknown', `The call reached ${service.name}, but its answer was lost. It was sent once and not repeated.`, 'Check the service before trying again.');
    }
  }

  const server = new Server({ name: 'gbrain-connect', version: VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return { tools: (await Promise.all([...grants().values()].map(list))).flat() };
    } catch (e) {
      log(`[gbrain-connect] ${e instanceof Refusal ? `${e.code}: ${e.message}` : 'internal_error'}`);
      return { tools: [] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    pending++;
    try {
      return await call(params.name, params.arguments, signal);
    } catch (e) {
      if (e instanceof Refusal) return refused(e);
      log('[gbrain-connect] internal_error');
      return refused(new Refusal('internal_error', 'GBrain Connect failed before sending anything to the service.', 'Run gbrain doctor --json.'));
    } finally {
      pending--;
    }
  });
  server.onclose = () => { for (const name of [...upstreams.keys()]) drop(name); };
  return { server, pendingCalls: () => pending };
}
