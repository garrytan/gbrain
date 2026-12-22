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

interface Upstream { key: string; client: Client; tools: Tool[] }

class Refusal extends Error {
  constructor(readonly code: string, message: string, readonly suggestion: string) { super(message); }
}

const refused = (e: Refusal): CallToolResult =>
  ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code: e.code, message: e.message, suggestion: e.suggestion }) }] });

/** Replace the secret wherever it appears in a service's answer, object keys included. */
function withoutSecret<T>(value: T, secret: string): T {
  return JSON.parse(JSON.stringify(value).replaceAll(JSON.stringify(secret).slice(1, -1), '[REDACTED]')) as T;
}

/** Whether a failed tools/call certainly did not run: the connection never opened, or the service refused the request. */
function notRun(e: unknown): boolean {
  if (e instanceof StreamableHTTPError) return e.code !== undefined && e.code >= 400 && e.code < 500;
  const code = (e as { code?: unknown })?.code;
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED' || code === 'ENOTFOUND';
}

export function createServiceServer(who: Principal, deps: { vault?: CredentialVault; grantsPath?: string; log?: (line: string) => void } = {}): Server {
  const vault = deps.vault ?? openVault();
  const log = deps.log ?? (line => console.error(line));
  const upstreams = new Map<string, Upstream>();

  function grants(): Map<string, GrantedService> {
    try {
      return grantedServices(who, deps.grantsPath);
    } catch (e) {
      throw new Refusal('service_grants_invalid', `The service rules file can't be used: ${e instanceof SyntaxError ? 'invalid JSON' : (e as Error).message}.`, 'Ask the owner to correct ~/.gbrain/services.json.');
    }
  }

  async function secretFor(service: GrantedService): Promise<string> {
    const id = credentialId(service.name, service.account);
    const token = (await vault.get(id))?.secret.token;
    if (!token) throw new Refusal('service_not_connected', `No saved credential for ${id}.`, `Ask the owner to connect it: gbrain creds set ${service.name} --account ${service.account} --kind bearer --stdin`);
    return token;
  }

  async function upstream(service: GrantedService, secret: string): Promise<Upstream> {
    const key = `${service.url}\0${secret}`;
    const known = upstreams.get(service.name);
    if (known?.key === key) return known;
    await forget(service.name);
    const client = new Client({ name: 'gbrain-connect', version: VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { Authorization: `Bearer ${secret}` } },
      fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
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
      const ready = { key, client, tools };
      upstreams.set(service.name, ready);
      return ready;
    } catch {
      await client.close().catch(() => {});
      throw new Refusal('service_unavailable', `${service.name} did not answer, so the call was not sent.`, 'Try again later. Other services are not affected.');
    }
  }

  async function forget(name: string): Promise<void> {
    const old = upstreams.get(name);
    upstreams.delete(name);
    await old?.client.close().catch(() => {});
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
        return withoutSecret(refused(new Refusal('service_refused', `${service.name} refused the call: ${e.message}`, 'Check the arguments.')), secret);
      }
      await forget(service.name);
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
    try {
      return await call(params.name, params.arguments, signal);
    } catch (e) {
      if (e instanceof Refusal) return refused(e);
      log('[gbrain-connect] internal_error');
      return refused(new Refusal('internal_error', 'GBrain Connect failed before sending anything to the service.', 'Run gbrain doctor --json.'));
    }
  });
  server.onclose = () => { for (const name of [...upstreams.keys()]) void forget(name); };
  return server;
}
