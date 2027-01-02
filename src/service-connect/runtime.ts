/**
 * GBrain Connect: an MCP server for one client that relays read-only tools of
 * the services its owner granted it. The saved credential is added on the way
 * out and never reaches the client. There is no database, no listener and no
 * second credential store: grants come from grants.ts, secrets from the
 * credential vault, and each harness starts its own process.
 *
 * Every request re-reads the grant and the credential, opens its own connection
 * and closes it, so the key is never used outside a call. A tools/call is sent at
 * most once; if its answer is lost, it is reported as unknown, never resent.
 *
 * `--client` is a label the harness's own config supplies. It keeps honest
 * clients inside their grants; a program running as the same OS user can start
 * this with another label, just as it can read the vault file.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { toAgentError } from '../core/agent-output.ts';
import { openVault, type CredentialVault } from '../core/creds/vault.ts';
import { OperationError } from '../core/ops/contract.ts';
import { VERSION } from '../version.ts';
import { neverSent, serviceFetch } from './address.ts';
import { grantedServices, readRules, slotOf, type GrantedService, type Principal } from './grants.ts';
import { noteUse } from './last-used.ts';
import { notReading } from './reading.ts';
import { agentRefusal, ownerRefusal } from './refusal.ts';
import { secretFor, type ServiceAccount } from './tokens.ts';

const SEPARATOR = '__';
const CALL_TIMEOUT_MS = 60_000;
/** Connecting and reading the whole tool list, for a call and for a list. Agents give up on a slow start after about 10 seconds. */
const CONNECT_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 5_000;
/** Stands in the list for a service that did not answer, so the agent knows it is missing. */
const UNAVAILABLE = 'unavailable';
const MAX_TOOL_PAGES = 20;
const GOODBYE_MS = 2_000;

/** Used when a service reports its limit without saying how long, and the longest wait it can ask for. */
const PAUSE_S = 30;
const MAX_PAUSE_S = 3_600;

/** The service refused the secret before any call was sent. */
class Rejected extends Error {}
/** The service's limit is reached, so this request did not run. */
class Paused extends Error {}

/** Until when a service gets no request from this process, per service address and account. */
const pausedUntil = new Map<string, number>();
const pauseKey = (service: ServiceAccount) => JSON.stringify([service.url, service.account]);

/** The wait a 429 asks for: `Retry-After` in seconds or as a date, else `X-RateLimit-Reset` in seconds from now or since 1970. */
function pauseMs(headers: Headers): number {
  const after = headers.get('retry-after')?.trim();
  const reset = Number(headers.get('x-ratelimit-reset') ?? NaN);
  const seconds = after ? (/^\d+$/.test(after) ? Number(after) : (Date.parse(after) - Date.now()) / 1000) : reset > 1e9 ? reset - Date.now() / 1000 : reset;
  return Math.min(Math.max(Number.isFinite(seconds) ? seconds : PAUSE_S, 1), MAX_PAUSE_S) * 1000;
}

function busy(service: ServiceAccount): OperationError {
  const ms = Math.max((pausedUntil.get(pauseKey(service)) ?? 0) - Date.now(), 1_000);
  const seconds = Math.ceil(ms / 1000);
  const e = agentRefusal('service_busy', `The limit of ${service.name} is reached, so the call did not run. GBrain sends it nothing for the next ${seconds} seconds.`, `Try again in ${seconds} seconds, and ask for more at once instead of asking often.`);
  e.detail = `retry_after_ms=${seconds * 1000}`;
  return e;
}

const refused = (e: unknown): CallToolResult => ({ isError: true, content: [{ type: 'text',
  text: JSON.stringify(toAgentError(e, { transport: 'stdio', render: { transport: 'stdio', isCallable: () => false, preapproved: () => false } })) }] });

/** `text` without the escapes of URLs and JSON, and where each character stood. A plus sign counts as a space, as in a query. */
function unescaped(text: string): { plain: string; from: number[]; to: number[] } {
  let plain = '';
  const from: number[] = [], to: number[] = [];
  for (const m of text.matchAll(/\\+(?:u00([0-9a-f]{2}))?|%(?:25)*([0-9a-f]{2})|[^\\%]+|%/gi)) {
    const code = m[1] ?? m[2];
    const one = code !== undefined || m[0] === '%';
    const chars = code !== undefined ? String.fromCharCode(parseInt(code, 16)) : m[0];
    if (chars[0] === '\\') continue;
    plain += chars.replaceAll('+', ' ');
    for (let i = 0; i < chars.length; i++) { from.push(m.index + i); to.push(one ? m.index + m[0].length : m.index + i + 1); }
  }
  return { plain, from, to };
}

/** Remove the secret from every string and object key, also where a service nested it in JSON text or a URL. */
export function withoutSecret<T>(value: T, secret: string): T {
  if (secret === '') return value;
  const forms = [secret, encodeURIComponent(secret)];
  for (let i = 0, form = secret; i < 3; i++) forms.push(form = JSON.stringify(form).slice(1, -1));
  forms.sort((a, b) => b.length - a.length);
  const bare = unescaped(secret).plain;
  const clean = (raw: string) => {
    const text = forms.reduce((out, form) => out.replaceAll(form, '[REDACTED]'), raw);
    if (bare === '' || !/[\\%+]/.test(text)) return text;
    const { plain, from, to } = unescaped(text);
    let out = '', done = 0;
    for (let i = plain.indexOf(bare); i >= 0; i = plain.indexOf(bare, i + bare.length)) {
      out += `${text.slice(done, from[i])}[REDACTED]`;
      done = to[i + bare.length - 1]!;
    }
    return out + text.slice(done);
  };
  const walk = (v: unknown): unknown => typeof v === 'string' ? clean(v)
    : Array.isArray(v) ? v.map(walk)
      : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), walk(x)]))
        : v;
  return walk(value) as T;
}

/** Whether a failed tools/call certainly did not run: the connection never opened, or the service refused the request. */
function notRun(e: unknown): boolean {
  if (neverSent(e)) return true;
  if (e instanceof StreamableHTTPError) return e.code !== undefined && e.code >= 400 && e.code < 500;
  const code = (e as { code?: unknown })?.code;
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED' || code === 'ENOTFOUND';
}

interface Limits { withinMs?: number; signal?: AbortSignal }

/**
 * Run `use` on a connection that lives only as long as it does. The SDK gets no
 * redirects and no GET stream, and after `use` it may only end the session: it
 * would otherwise answer a service's pings with a key the owner has revoked.
 * If the agent cancels before `use`, nothing more is sent.
 */
async function connected<T>(service: ServiceAccount, secret: string, { withinMs = CONNECT_TIMEOUT_MS, signal }: Limits, use: (client: Client, tools: Tool[]) => Promise<T>): Promise<T> {
  let open = true;
  const reach = serviceFetch(service.url, method => { if (!open && method !== 'DELETE') throw new Error('connection closed'); });
  const key = pauseKey(service);
  const send = async (url: string | URL, init?: RequestInit) => {
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    if ((pausedUntil.get(key) ?? 0) > Date.now()) throw new Paused();
    const answer = await reach(url, init);
    if (answer.status !== 429) return answer;
    pausedUntil.set(key, Date.now() + pauseMs(answer.headers));
    void answer.body?.cancel();
    throw new Paused();
  };
  const client = new Client({ name: 'gbrain-connect', version: VERSION });
  const transport = new StreamableHTTPClientTransport(new URL(service.url), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } },
    fetch: send,
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  try {
    const tools: Tool[] = [];
    // Closing ends every wait below, also one the SDK gives no time limit.
    const deadline = setTimeout(() => void client.close(), withinMs);
    const cancel = () => { open = false; void client.close(); };
    signal?.addEventListener('abort', cancel);
    if (signal?.aborted) cancel();
    try {
      await client.connect(transport, { timeout: withinMs });
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES && (page === 0 || cursor); page++) {
        const answer = await client.listTools(cursor ? { cursor } : undefined, { timeout: withinMs });
        tools.push(...answer.tools);
        cursor = answer.nextCursor;
      }
    } catch (e) {
      if (e instanceof StreamableHTTPError && e.code === 401) throw new Rejected();
      if (e instanceof Paused) throw busy(service);
      if (neverSent(e)) throw ownerRefusal('service_address_refused', `GBrain can't safely reach ${service.name}, so nothing was sent: ${(e as Error).message}.`, `Ask the owner to check the address of ${service.name}.`);
      throw agentRefusal('service_unavailable', `${service.name} did not answer, so the call was not sent.`, 'Try again later. Other services are not affected.');
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
    }
    return await use(client, tools);
  } finally {
    open = false;
    if (transport.sessionId) await Promise.race([transport.terminateSession().catch(() => {}), Bun.sleep(GOODBYE_MS)]); // silent-read-ok: ending the session is a courtesy to the service
    await client.close().catch(() => {}); // silent-read-ok: the connection is finished either way
  }
}

/** One session with a service. A secret it refuses while connecting is renewed once; `use` runs at most once. */
export async function withService<T>(vault: CredentialVault, service: ServiceAccount, use: (client: Client, tools: Tool[], secret: string) => Promise<T>, limits: Limits = {}): Promise<T> {
  let rejected: string | undefined;
  if ((pausedUntil.get(pauseKey(service)) ?? 0) > Date.now()) throw busy(service);
  for (;;) {
    const secret = await secretFor(vault, service, rejected);
    try {
      return await connected(service, secret, limits, (client, tools) => use(client, tools, secret));
    } catch (e) {
      if (!(e instanceof Rejected)) throw e;
      if (rejected !== undefined) throw agentRefusal('service_unavailable', `${service.name} refused a login it had just renewed, so the call was not sent.`, 'Try again later. Other services are not affected.');
      rejected = secret;
    }
  }
}

export function createServiceServer(who: Principal, deps: { vault?: CredentialVault; grantsPath?: string; log?: (line: string) => void } = {}): { server: Server; pendingCalls: () => number } {
  const vault = deps.vault ?? openVault();
  const log = deps.log ?? (line => console.error(line));
  let pending = 0;

  const grants = () => grantedServices(who, deps.grantsPath);

  /** The agent doesn't wait for this, and a call that worked stays one that worked. */
  function used(service: GrantedService): void {
    pending++;
    noteUse(slotOf({ ...who, service: service.name }), () => readRules(deps.grantsPath).grants.map(slotOf))
      .catch(() => log('[gbrain-connect] the time of this call could not be saved'))
      .finally(() => { pending--; });
  }

  async function list(service: GrantedService, signal: AbortSignal): Promise<Tool[]> {
    try {
      const listed = withService(vault, service, async (_client, tools, secret) =>
        withoutSecret(tools.filter(t => service.tools.has(t.name) && notReading(service.url, tools, t) === null).map(t => ({ ...t, name: `${service.name}${SEPARATOR}${t.name}` })), secret), { withinMs: LIST_TIMEOUT_MS, signal });
      // A login that is being renewed can take longer than the connection. It is still saved after the list has gone out.
      const late = Bun.sleep(LIST_TIMEOUT_MS).then(() => { throw agentRefusal('service_unavailable', `${service.name} did not answer in time.`, 'List the tools again.'); });
      return await Promise.race([listed, late]);
    } catch (e) {
      log(`[gbrain-connect] ${service.name}: ${e instanceof OperationError ? e.code : 'internal_error'}`);
      if (!(e instanceof OperationError) || (e.code !== 'service_unavailable' && e.code !== 'service_busy')) return [];
      return [{ name: `${service.name}${SEPARATOR}${UNAVAILABLE}`, description: `${service.name} ${e.code === 'service_busy' ? 'has reached its limit for now' : 'did not answer'}, so its tools are missing from this list. Other services are not affected.`, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }];
    }
  }

  async function call(fullName: string, args: Record<string, unknown> | undefined, signal: AbortSignal): Promise<CallToolResult> {
    const at = fullName.indexOf(SEPARATOR);
    const service = at > 0 ? grants().get(fullName.slice(0, at)) : undefined;
    const toolName = fullName.slice(at + SEPARATOR.length);
    if (service && toolName === UNAVAILABLE && !service.tools.has(toolName)) {
      throw agentRefusal('service_unavailable', `${service.name} did not answer when its tools were listed.`, 'List the tools again.');
    }
    if (!service?.tools.has(toolName)) {
      throw ownerRefusal('service_not_granted', `${who.client} may not use ${fullName}.`, 'Ask the owner to allow it for this client with gbrain services allow.');
    }
    return withService(vault, service, async (client, tools, secret) => {
      const tool = tools.find(t => t.name === toolName);
      if (!tool) throw agentRefusal('service_tool_unknown', `${service.name} has no tool named ${toolName}.`, 'List the tools again.');
      const why = notReading(service.url, tools, tool);
      if (why === 'not_listed') throw ownerRefusal('service_tool_not_read_only', `${service.name} doesn't mark which of its tools only read, and ${toolName} isn't one its documentation calls reading.`, 'Use another tool of this service, or ask the owner to look it up in the service itself.');
      if (why) throw ownerRefusal('service_tool_not_read_only', `${fullName} can change data, and only reading is supported.`, 'Ask the owner to make the change in the service itself.');
      try {
        const answer = withoutSecret(await client.callTool({ name: toolName, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal }) as CallToolResult, secret);
        used(service);
        return answer;
      } catch (e) {
        if (e instanceof McpError && e.code <= -32600 && e.code >= -32603) {
          throw agentRefusal('service_refused', `${service.name} refused the call: ${withoutSecret(e.message, secret)}`, 'Check the arguments.');
        }
        if (e instanceof Paused) throw busy(service);
        if (notRun(e)) throw agentRefusal('service_unavailable', `${service.name} did not accept the call.`, 'Try again later. If it keeps failing, ask the owner to check the login.');
        throw agentRefusal('service_result_unknown', `The call reached ${service.name}, but its answer was lost. It was sent once and not repeated.`, 'Check the service before trying again.');
      }
    }, { signal });
  }

  const server = new Server({ name: 'gbrain-connect', version: VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async (_request, { signal }) => {
    pending++;
    try {
      return { tools: (await Promise.all([...grants().values()].map(service => list(service, signal)))).flat() };
    } catch (e) {
      log(`[gbrain-connect] ${e instanceof OperationError ? `${e.code}: ${e.message}` : 'internal_error'}`);
      return { tools: [] };
    } finally {
      pending--;
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    pending++;
    try {
      return await call(params.name, params.arguments, signal);
    } catch (e) {
      if (e instanceof OperationError) return refused(e);
      log('[gbrain-connect] internal_error');
      return refused(agentRefusal('internal_error', 'GBrain Connect failed before sending anything to the service.', 'Run gbrain doctor --json.', ['gbrain', 'doctor', '--json']));
    } finally {
      pending--;
    }
  });
  return { server, pendingCalls: () => pending };
}
