/**
 * GBrain Connect: an MCP server for one client that relays the tools its owner
 * granted it: read-only ones, and ones that change data if the owner named them
 * as such. The saved credential is added on the way out and never reaches the
 * client. There is no database, no listener and no second credential store:
 * grants come from grants.ts, secrets from the credential vault, and each
 * harness starts its own process.
 *
 * Every request re-reads the grant and the credential, opens its own connection
 * and closes it, so the key is never used outside a call. A tools/call is sent at
 * most once; if its answer is lost, it is reported as unknown, never resent, and
 * a tool that changes data then waits for the owner (writes.ts).
 *
 * `--client` is a label the harness's own config supplies. It keeps honest
 * clients inside their grants; a program running as the same OS user can start
 * this with another label, just as it can read the vault file.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, CallToolResultSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type RequestId, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { toAgentError } from '../core/agent-output.ts';
import { openVault, type CredentialVault } from '../core/creds/vault.ts';
import { OperationError } from '../core/ops/contract.ts';
import { VERSION } from '../version.ts';
import { neverSent, serviceFetch } from './address.ts';
import { grantedServices, readRules, slotOf, type GrantedService, type Principal } from './grants.ts';
import { noteUse } from './last-used.ts';
import { agentRefusal, ownerRefusal } from './refusal.ts';
import { secretFor, type ServiceAccount } from './tokens.ts';
import { beginWrite, endWrite, loseWrite, stillNoted, type Write } from './writes.ts';

const SEPARATOR = '__';
const CALL_TIMEOUT_MS = 60_000;
/** Connecting and reading the whole tool list, for a call and for a list. Agents give up on a slow start after about 10 seconds. */
const CONNECT_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 5_000;
/** Stands in the list for a service that did not answer, so the agent knows it is missing. */
const UNAVAILABLE = 'unavailable';
const MAX_TOOL_PAGES = 20;
/** Answers that mean the service turned the request away. Others, such as a proxy's 408, can follow a call that ran. */
const TURNED_AWAY = new Set([400, 401, 403, 404, 405, 406, 413, 415, 422, 429]);
const GOODBYE_MS = 2_000;

/** The service refused the secret before any call was sent. */
class Rejected extends Error {}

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
  if (neverSent(e) || e instanceof OperationError) return true;
  if (e instanceof StreamableHTTPError) return e.code !== undefined && TURNED_AWAY.has(e.code);
  const code = (e as { code?: unknown })?.code;
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED' || code === 'ENOTFOUND';
}

interface Limits { withinMs?: number; signal?: AbortSignal; mayGo?: () => void }

/**
 * Run `use` on a connection that lives only as long as it does. The SDK gets no
 * redirects and no GET stream, and after `use` it may only end the session: it
 * would otherwise answer a service's pings with a key the owner has revoked.
 * If the agent cancels before `use`, nothing more is sent. `mayGo` runs right before
 * every request leaves and stops it by throwing a refusal.
 */
async function connected<T>(service: ServiceAccount, secret: string, { withinMs = CONNECT_TIMEOUT_MS, signal, mayGo = () => {} }: Limits, use: (client: Client, tools: Tool[]) => Promise<T>): Promise<T> {
  let open = true;
  const reach = serviceFetch(service.url, method => {
    if (method === 'DELETE') return;
    if (!open) throw new Error('connection closed');
    mayGo();
  });
  const send = async (url: string | URL, init?: RequestInit) => init?.method === 'GET' ? new Response(null, { status: 405 }) : reach(url, init);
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
      if (e instanceof OperationError) throw e;
      if (e instanceof StreamableHTTPError && e.code === 401) throw new Rejected();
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

export function createServiceServer(who: Principal, deps: {
  vault?: CredentialVault; grantsPath?: string; log?: (line: string) => void;
  /** Whether what was just sent left this process while the agent was still there. */
  delivered?: () => Promise<boolean>;
} = {}): { server: Server; pendingCalls: () => number } {
  const vault = deps.vault ?? openVault();
  const log = deps.log ?? (line => console.error(line));
  let pending = 0;

  const grants = () => grantedServices(who, deps.grantsPath);

  const readable = (service: GrantedService, tool: Tool) => service.tools.has(tool.name) && tool.annotations?.readOnlyHint === true;

  /** What the agent sees. The owner's word that a tool changes data overrides the service's, so the agent's own approval still asks. */
  function offered(service: GrantedService, tool: Tool): Tool[] {
    const name = `${service.name}${SEPARATOR}${tool.name}`;
    if (service.writes.has(tool.name)) return [{ ...tool, name, annotations: { ...tool.annotations, readOnlyHint: false, idempotentHint: false } }];
    return readable(service, tool) ? [{ ...tool, name }] : [];
  }

  /** Requests without an answer so far. The SDK ignores that request 0 was cancelled and mixes up requests with the same id, so this is kept here. */
  const waiting = new Map<RequestId, AbortController>();
  const cancelled = (extra: { signal: AbortSignal; requestId: RequestId }) => AbortSignal.any([extra.signal, waiting.get(extra.requestId)!.signal]);
  /** Changes whose answer is on its way to the agent, by request. */
  const delivering = new Map<RequestId, Write>();
  /** A note that can't be updated stays, and so its tool stays blocked. */
  const settle = (write: Write, how: typeof endWrite) => { try { how(write); } catch { log('[gbrain-connect] could not update the note of a change'); } };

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
        withoutSecret(tools.flatMap(t => offered(service, t)), secret), { withinMs: LIST_TIMEOUT_MS, signal });
      // A login that is being renewed can take longer than the connection. It is still saved after the list has gone out.
      const late = Bun.sleep(LIST_TIMEOUT_MS).then(() => { throw agentRefusal('service_unavailable', `${service.name} did not answer in time.`, 'List the tools again.'); });
      return await Promise.race([listed, late]);
    } catch (e) {
      log(`[gbrain-connect] ${service.name}: ${e instanceof OperationError ? e.code : 'internal_error'}`);
      if (!(e instanceof OperationError) || e.code !== 'service_unavailable') return [];
      return [{ name: `${service.name}${SEPARATOR}${UNAVAILABLE}`, description: `${service.name} did not answer, so its tools are missing from this list. Call this to try again. Other services are not affected.`, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }];
    }
  }

  /** The agent asked whether a service is back. If it is, the agent is told to read the tool list again, so nobody has to restart it. */
  async function lookAgain(service: GrantedService, signal: AbortSignal): Promise<CallToolResult> {
    const names = (await list(service, signal)).map(t => t.name);
    if (names.length === 0 || names[0] === `${service.name}${SEPARATOR}${UNAVAILABLE}`) throw agentRefusal('service_unavailable', `${service.name} still does not answer.`, 'Try again later. Other services are not affected.');
    await server.sendToolListChanged();
    return { content: [{ type: 'text', text: `${service.name} answers again. Its tools: ${names.join(', ')}.` }] };
  }

  async function call(fullName: string, args: Record<string, unknown> | undefined, signal: AbortSignal): Promise<{ answer: CallToolResult; write?: Write }> {
    const at = fullName.indexOf(SEPARATOR);
    const toolName = fullName.slice(at + SEPARATOR.length);
    const allowed = () => {
      const service = at > 0 ? grants().get(fullName.slice(0, at)) : undefined;
      if (service && (toolName === UNAVAILABLE || service.tools.has(toolName) || service.writes.has(toolName))) return service;
      throw ownerRefusal('service_not_granted', `${who.client} may not use ${fullName}.`, 'Ask the owner to allow it for this client with gbrain services allow.');
    };
    const service = allowed();
    const changes = service.writes.has(toolName);
    if (toolName === UNAVAILABLE && !service.tools.has(toolName) && !changes) return { answer: await lookAgain(service, signal) };
    let write: Write | undefined;
    /** The owner may have changed the rule while the service was answering, or cleared the note while the computer slept. */
    const mayGo = () => {
      const now = allowed();
      if (now.url !== service.url || now.account !== service.account || now.writes.has(toolName) !== changes || (write && !stillNoted(write))) {
        throw agentRefusal('service_not_granted', `The owner changed the rule for ${fullName} just now, so nothing was sent.`, 'Try again.');
      }
    };
    return withService(vault, service, async (client, tools, secret) => {
      const tool = tools.find(t => t.name === toolName);
      if (!tool) throw agentRefusal('service_tool_unknown', `${service.name} has no tool named ${toolName}.`, 'List the tools again.');
      if (!changes && !readable(service, tool)) throw ownerRefusal('service_tool_not_read_only', `${fullName} can change data, and the owner's rule only lets ${who.client} read with it.`, 'Ask the owner to name it with --writes in gbrain services allow, or to make the change in the service itself.');
      await secretFor(vault, service); // refuses if the owner has logged out since the connection began
      if (signal.aborted) throw agentRefusal('service_unavailable', `The call to ${service.name} was cancelled before it was sent.`, 'Try again if it is still needed.');
      if (changes) write = beginWrite(who, { service: service.name, account: service.account, tool: toolName });
      try {
        // Not client.callTool: it reports an answer that breaks the tool's own schema like a refusal, although the tool ran.
        const answer = withoutSecret(await client.request({ method: 'tools/call', params: { name: toolName, arguments: args } }, CallToolResultSchema, { timeout: CALL_TIMEOUT_MS, signal }), secret);
        used(service);
        return { answer, write };
      } catch (e) {
        // An internal error can come after the change was made.
        const answered = e instanceof McpError && e.code <= ErrorCode.InvalidRequest && e.code >= ErrorCode.InternalError && !(changes && e.code === ErrorCode.InternalError);
        if (write) settle(write, answered || notRun(e) ? endWrite : loseWrite);
        if (e instanceof OperationError) throw e;
        if (answered) throw agentRefusal('service_refused', `${service.name} refused the call: ${withoutSecret(e.message, secret)}`, 'Check the arguments.');
        if (notRun(e)) {
          if (changes && e instanceof StreamableHTTPError) throw agentRefusal('service_refused', `${service.name} refused the change with HTTP status ${e.code}.`, `Check in ${service.name} that the change isn't there before you send it again.`);
          throw agentRefusal('service_unavailable', `${service.name} did not accept the call.`, 'Try again later. If it keeps failing, ask the owner to check the login.');
        }
        throw agentRefusal('service_result_unknown', `The call reached ${service.name}, account ${service.account}, but its answer was lost. It was sent once and not repeated.`, changes ? `Don't send it again, also not in other words. Tell the owner what ${toolName} was going to change, and ask them to look for it in ${service.name} as ${service.account}.` : 'Check the service before trying again.', ...(changes ? [['gbrain', 'services', 'writes', '--json']] : []));
      }
    }, { mayGo, signal });
  }

  const server = new Server({ name: 'gbrain-connect', version: VERSION }, { capabilities: { tools: { listChanged: true } } });
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    pending++;
    try {
      const signal = cancelled(extra);
      return { tools: (await Promise.all([...grants().values()].map(service => list(service, signal)))).flat() };
    } catch (e) {
      log(`[gbrain-connect] ${e instanceof OperationError ? `${e.code}: ${e.message}` : 'internal_error'}`);
      return { tools: [] };
    } finally {
      pending--;
      if (extra.signal.aborted) waiting.delete(extra.requestId); // the SDK sends no answer to a cancelled request
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    pending++;
    try {
      const signal = cancelled(extra);
      const { answer, write } = await call(params.name, params.arguments, signal);
      if (write && signal.aborted) settle(write, loseWrite);
      else if (write) delivering.set(extra.requestId, write);
      return answer;
    } catch (e) {
      if (e instanceof OperationError) return refused(e);
      log('[gbrain-connect] internal_error');
      return refused(agentRefusal('internal_error', 'GBrain Connect failed before sending anything to the service.', 'Run gbrain doctor --json.', ['gbrain', 'doctor', '--json']));
    } finally {
      pending--;
      if (extra.signal.aborted) waiting.delete(extra.requestId); // the SDK sends no answer to a cancelled request
    }
  });
  /** A change counts as answered only once the agent has the answer. One that was cancelled or not delivered keeps its note. */
  function watched(transport: Transport): Transport {
    const outer: Transport = {
      start: () => {
        transport.onclose = () => outer.onclose?.();
        transport.onerror = e => outer.onerror?.(e);
        transport.onmessage = (message, extra) => {
          if ('method' in message && 'id' in message) {
            if (waiting.has(message.id)) return log('[gbrain-connect] ignored a request with an id that is already in use');
            waiting.set(message.id, new AbortController());
          } else if ('method' in message && message.method === 'notifications/cancelled') {
            const id = message.params?.requestId as RequestId;
            waiting.get(id)?.abort();
            const write = delivering.get(id);
            if (write && delivering.delete(id)) settle(write, loseWrite);
          }
          outer.onmessage?.(message, extra);
        };
        return transport.start();
      },
      close: () => transport.close(),
      send: async (message, options) => {
        const id = 'method' in message ? undefined : message.id;
        const write = id === undefined ? undefined : delivering.get(id);
        if (id === undefined || !write) {
          if (id !== undefined) waiting.delete(id);
          return transport.send(message, options);
        }
        const { signal } = waiting.get(id)!;
        let arrived = false;
        try {
          await transport.send(message, options);
          arrived = 'result' in message && (await deps.delivered?.() ?? true);
        } finally {
          waiting.delete(id);
          if (delivering.delete(id)) settle(write, arrived && !signal.aborted ? endWrite : loseWrite);
        }
      },
    };
    return outer;
  }
  const connect = server.connect.bind(server);
  server.connect = transport => connect(watched(transport));
  return { server, pendingCalls: () => pending + delivering.size };
}
