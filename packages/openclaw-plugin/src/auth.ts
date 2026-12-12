import { adminTokenPathForBrain, readSecureFile } from './state.js';

interface RequestOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type McpProbeResult =
  | { status: 'ok'; serverName?: string; serverVersion?: string; sessionId?: string }
  | { status: 'unauthorized'; httpStatus: 401 | 403; detail: string }
  | { status: 'status_only'; httpStatus: number; detail: string }
  | { status: 'transient'; httpStatus?: number; retryAfterSeconds?: number; detail: string };

export function assertStrictLoopbackUrl(rawUrl: string): URL {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(rawUrl)) {
    throw new Error('GBrain requires an HTTP loopback URL without credentials.');
  }
  const url = new URL(rawUrl);
  if (url.username || url.password || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('GBrain requires an HTTP loopback URL without credentials.');
  }
  return url;
}

function request(url: URL, opts: RequestOptions, init: RequestInit): Promise<Response> {
  return (opts.fetchImpl ?? fetch)(url.href, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export async function verifyGbrainHealth(baseUrl: string, opts: RequestOptions = {}): Promise<
  | { ok: true; version: string; engine: string }
  | { ok: false; status: number; statusOnly: boolean; reason: string }
> {
  const endpoint = new URL('/health', assertStrictLoopbackUrl(baseUrl));
  let status = 0;
  try {
    const response = await request(endpoint, opts, { method: 'GET' });
    status = response.status;
    if (status === 200) {
      const body = await response.json() as Record<string, unknown>;
      if (body?.status === 'ok' && nonempty(body.version) && nonempty(body.engine)) {
        return { ok: true, version: body.version, engine: body.engine };
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    return { ok: false, status, statusOnly: status === 503, reason: 'GBrain health check failed or timed out.' };
  }
  const reason = status === 503 ? 'GBrain is in status-only mode or unavailable.' : 'Not a healthy GBrain server.';
  return { ok: false, status, statusOnly: status === 503, reason };
}

interface RpcMessage {
  result?: {
    serverInfo?: { name?: unknown; version?: unknown };
    instructions?: unknown;
    tools?: { name?: unknown }[];
  };
  error?: unknown;
}

async function rpcMessage(response: Response): Promise<RpcMessage> {
  if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    return await response.json() as RpcMessage;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing event stream.');
  const decoder = new TextDecoder();
  let pending = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > 8 * 1024 * 1024) throw new Error('MCP probe response too large.');
      pending += decoder.decode(value, { stream: !done });
      const events = pending.split(/\r?\n\r?\n/);
      pending = done ? '' : events.pop()!;
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (!data.trim()) continue;
        const message = JSON.parse(data) as RpcMessage;
        if (message?.result || message?.error) return message;
      }
      if (done) throw new Error('Missing MCP response.');
    }
  } finally {
    await reader.cancel();
  }
}

async function probe(
  method: 'initialize' | 'tools/list', mcpUrl: string, token: string, opts: RequestOptions & { sessionId?: string },
): Promise<McpProbeResult> {
  const endpoint = assertStrictLoopbackUrl(mcpUrl);
  const initialize = method === 'initialize';
  const params = initialize ? {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'gbrain-openclaw-plugin', version: '0.1.0' },
  } : {};
  let httpStatus: number | undefined;
  try {
    const response = await request(endpoint, opts, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...(opts.sessionId ? { 'Mcp-Session-Id': opts.sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: initialize ? 1 : 2, method, params }),
    });
    httpStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      if (httpStatus === 401 || httpStatus === 403) {
        return { status: 'unauthorized', httpStatus, detail: 'GBrain rejected the MCP credential.' };
      }
      const retry = response.headers.get('retry-after');
      const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : Math.ceil((Date.parse(retry ?? '') - Date.now()) / 1000);
      return {
        status: 'transient', httpStatus, detail: `MCP returned HTTP ${httpStatus}.`,
        ...(Number.isFinite(seconds) ? { retryAfterSeconds: Math.max(0, seconds) } : {}),
      };
    }
    const message = await rpcMessage(response);
    const result = message?.result;
    const info = result?.serverInfo;
    const tools = result?.tools;
    const statusOnly = /status[-_ ]only|only gbrain_status/i;
    if ((nonempty(info?.name) && (statusOnly.test(info.name) || info.name === 'gbrain_status')) ||
        (nonempty(result?.instructions) && statusOnly.test(result.instructions)) ||
        (tools?.length === 1 && tools[0]?.name === 'gbrain_status')) {
      return { status: 'status_only', httpStatus, detail: 'GBrain exposes only its status tool.' };
    }
    if (message?.error || (initialize ? !nonempty(info?.name) : !Array.isArray(tools) || !tools.length)) {
      return { status: 'transient', httpStatus, detail: `Invalid MCP ${method} response.` };
    }
    const sessionId = response.headers.get('mcp-session-id');
    return {
      status: 'ok',
      ...(nonempty(info?.name) ? { serverName: info.name } : {}),
      ...(nonempty(info?.version) ? { serverVersion: info.version } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  } catch {
    return { status: 'transient', httpStatus, detail: `MCP ${method} failed or timed out.` };
  }
}

export function probeMcpInitialize(mcpUrl: string, token: string, opts: RequestOptions = {}): Promise<McpProbeResult> {
  return probe('initialize', mcpUrl, token, opts);
}

export function probeMcpToolsList(
  mcpUrl: string, token: string, opts: RequestOptions & { sessionId?: string } = {},
): Promise<McpProbeResult> {
  return probe('tools/list', mcpUrl, token, opts);
}

export function extractAdminCookie(headers: Headers): string | null {
  const cookies = headers.getSetCookie?.();
  for (const line of cookies?.length ? cookies : [headers.get('set-cookie') ?? '']) {
    const match = /(?:^|,\s*)(gbrain_admin=[^;,\s]+)/.exec(line);
    if (match) return match[1];
  }
  return null;
}

export function readAdminToken(brainDir: string): string {
  const token = readSecureFile(adminTokenPathForBrain(brainDir), { checkMode0600: true, maxBytes: 4096 }).trim();
  if (!token) throw new Error('GBrain owner credential file is empty.');
  return token;
}

function adminPost(endpoint: URL, body: object, opts: RequestOptions, cookie?: string): Promise<Response> {
  return request(endpoint, opts, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
}

export async function loginAdminSession(baseUrl: string, adminToken: string, opts: RequestOptions = {}): Promise<string> {
  const endpoint = new URL('/admin/login', assertStrictLoopbackUrl(baseUrl));
  let status = 0;
  try {
    const response = await adminPost(endpoint, { token: adminToken }, opts);
    status = response.status;
    const cookie = extractAdminCookie(response.headers);
    await response.body?.cancel();
    if (response.ok && cookie) return cookie;
  } catch {
    throw new Error('GBrain owner login failed or timed out.');
  }
  throw new Error(`GBrain owner login did not return a session (HTTP ${status}).`);
}

export async function mintScopedApiKey(
  baseUrl: string, adminCookie: string, keyName: string, opts: RequestOptions = {},
): Promise<
  | { ok: true; id: string; name: string; token: string }
  | { ok: false; code: 'credential_scope_required' | 'unauthorized' | 'http_error'; status: number; message: string }
> {
  const endpoint = new URL('/admin/api/api-keys', assertStrictLoopbackUrl(baseUrl));
  let status = 0;
  try {
    const response = await adminPost(endpoint, { name: keyName, scopes: ['read', 'write'] }, opts, adminCookie);
    status = response.status;
    if (status === 401 || status === 403) {
      await response.body?.cancel();
      return { ok: false, code: 'unauthorized', status, message: 'GBrain rejected the owner session.' };
    }
    const data = await response.json() as Record<string, unknown>;
    if (status === 400 && (data?.error === 'credential_scope_required' || data?.code === 'credential_scope_required')) {
      return { ok: false, code: 'credential_scope_required', status, message: 'This brain requires a member-scoped credential.' };
    }
    if ((status === 200 || status === 201) && nonempty(data?.id) && nonempty(data?.token) && data.id !== data.token) {
      return { ok: true, id: data.id, name: keyName, token: data.token };
    }
  } catch {
    return { ok: false, code: 'http_error', status, message: 'Key creation outcome unknown; inspect the key list before retrying.' };
  }
  return { ok: false, code: 'http_error', status, message: `Could not create a GBrain API key (HTTP ${status}).` };
}

export async function revokeApiKey(
  baseUrl: string, adminCookie: string, keyId: string, opts: RequestOptions = {},
): Promise<boolean> {
  const endpoint = new URL('/admin/api/api-keys/revoke', assertStrictLoopbackUrl(baseUrl));
  try {
    const response = await adminPost(endpoint, { id: keyId }, opts, adminCookie);
    const data = await response.json() as { id?: unknown; revoked?: unknown };
    return response.ok && data?.id === keyId && data.revoked === true;
  } catch {
    return false;
  }
}
