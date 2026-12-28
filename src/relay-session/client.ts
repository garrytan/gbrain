/**
 * Zero-dependency HTTP MCP (Era 2 2026-07-28) and SSE client for
 * GBrain Agent Relay v2 CLI subcommands (`gbrain relay session ...` &
 * `gbrain relay attach <session_id>`).
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isLoopbackAddress, isTailnetAddress } from './auth.ts';
import { RELAY_V2_SESSION_SCOPED_TOOLS, type RelayV2ToolName } from './operations.ts';
import {
  RelayV2StoreSecurityError,
  resolveDefaultRelayV2OperatorTokenPath,
  resolveRelayV2CoreUrl,
  resolveRelayV2TokenFile,
} from './paths.ts';
import { RELAY_V2_DEFAULT_HOST, RELAY_V2_DEFAULT_PORT } from './types.ts';

export interface RelayV2ClientConfig {
  coreUrl: string;
  token: string;
}

export function readPrivateTokenFile(tokenPath: string): string {
  if (!existsSync(tokenPath)) {
    throw new Error('Relay v2 token file not found: ' + tokenPath);
  }
  const st = lstatSync(tokenPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new RelayV2StoreSecurityError('Refusing symlink or non-file Relay v2 token path: ' + tokenPath);
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new RelayV2StoreSecurityError(
      'Refusing Relay v2 token file with loose permissions (' + (st.mode & 0o777).toString(8) + '): ' + tokenPath,
    );
  }
  const token = readFileSync(tokenPath, 'utf8').trim();
  if (!token) throw new Error('Relay v2 token file is empty: ' + tokenPath);
  return token;
}

export function assertSafeRelayV2CoreUrl(coreUrl: string): URL {
  const parsed = new URL(coreUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RelayV2StoreSecurityError('Unsupported Relay v2 Core URL scheme: ' + parsed.protocol);
  }
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!isLoopbackAddress(host) && !isTailnetAddress(host)) {
      throw new RelayV2StoreSecurityError(
        'Refusing cleartext http:// Relay v2 Core URL on remote host (' + host + '); use https:// or an encrypted loopback/tailnet address',
      );
    }
  }
  return parsed;
}

export function resolveRelayV2ClientConfig(opts: {
  coreUrl?: string;
  tokenFile?: string;
  env?: Record<string, string | undefined>;
} = {}): RelayV2ClientConfig {
  const env = opts.env ?? process.env;
  const rawUrl =
    opts.coreUrl ??
    resolveRelayV2CoreUrl(env) ??
    ('http://' + RELAY_V2_DEFAULT_HOST + ':' + RELAY_V2_DEFAULT_PORT);
  const coreUrl = rawUrl.replace(/\/+$/, '');
  const parsed = assertSafeRelayV2CoreUrl(coreUrl);
  const isLoopback = isLoopbackAddress(parsed.hostname.replace(/^\[|\]$/g, ''));
  const explicitTokenFile = opts.tokenFile ?? resolveRelayV2TokenFile(env);
  const tokenPath = explicitTokenFile ?? (isLoopback ? resolveDefaultRelayV2OperatorTokenPath(env) : undefined);
  if (!tokenPath) {
    throw new Error(
      'Remote Relay v2 Core requires --token-file <path> or GBRAIN_RELAY_V2_TOKEN_FILE (loopback auto-token applies only on 127.0.0.1/::1)',
    );
  }
  return { coreUrl, token: readPrivateTokenFile(tokenPath) };
}

export interface RelayV2RpcCallResult {
  ok: boolean;
  status: number;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  raw: unknown;
}

export async function callRelayV2McpTool(
  cfg: RelayV2ClientConfig,
  toolName: RelayV2ToolName,
  args: Record<string, unknown>,
  opts: { signal?: AbortSignal; protocolVersion?: string } = {},
): Promise<RelayV2RpcCallResult> {
  assertSafeRelayV2CoreUrl(cfg.coreUrl);
  const protocolVersion = opts.protocolVersion ?? '2026-07-28';
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + cfg.token,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': protocolVersion,
  };
  if (protocolVersion === '2026-07-28') {
    headers['mcp-method'] = 'tools/call';
    headers['mcp-name'] = toolName;
    if (RELAY_V2_SESSION_SCOPED_TOOLS.has(toolName) && typeof args.session_id === 'string') {
      headers['mcp-param-session-id'] = args.session_id;
    }
  }
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 'cli_' + Date.now(),
    method: 'tools/call',
    params: { name: toolName, arguments: args },
  });
  const res = await fetch(cfg.coreUrl + '/relay/v2/mcp', {
    method: 'POST',
    headers,
    body,
    signal: opts.signal,
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !json || 'error' in json) {
    return { ok: false, status: res.status, isError: true, raw: json };
  }
  const result = json.result as { structuredContent?: Record<string, unknown>; isError?: boolean } | undefined;
  return {
    ok: result?.isError !== true,
    status: res.status,
    structuredContent: result?.structuredContent,
    isError: result?.isError === true,
    raw: json,
  };
}

export interface ParsedSseEvent {
  id?: string;
  event?: string;
  data: string;
}

export async function streamRelayV2SessionEvents(
  cfg: RelayV2ClientConfig,
  sessionId: string,
  opts: {
    afterSeq?: number;
    view?: 'events' | 'compact';
    from?: 'latest' | 'min_retained';
    kinds?: string[];
    signal?: AbortSignal;
    onEvent: (ev: ParsedSseEvent) => boolean | void | Promise<boolean | void>;
  },
): Promise<void> {
  assertSafeRelayV2CoreUrl(cfg.coreUrl);
  const params = new URLSearchParams();
  if (opts.afterSeq !== undefined) params.set('after_seq', String(opts.afterSeq));
  if (opts.view) params.set('view', opts.view);
  if (opts.from) params.set('from', opts.from);
  if (opts.kinds && opts.kinds.length > 0) params.set('kinds', opts.kinds.join(','));
  const qs = params.toString();
  const url = cfg.coreUrl + '/relay/v2/sessions/' + encodeURIComponent(sessionId) + '/events' + (qs ? '?' + qs : '');
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + cfg.token,
    accept: 'text/event-stream',
  };
  if (opts.afterSeq !== undefined && opts.afterSeq > 0) {
    headers['last-event-id'] = String(opts.afterSeq);
  }
  const res = await fetch(url, { method: 'GET', headers, signal: opts.signal });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error('SSE stream failed (' + res.status + '): ' + text);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let curId: string | undefined;
  let curEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          if (dataLines.length > 0) {
            const keepGoing = await opts.onEvent({ id: curId, event: curEvent, data: dataLines.join('\n') });
            curId = undefined;
            curEvent = undefined;
            dataLines = [];
            if (keepGoing === false) return;
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        const val = colonIdx === -1 ? '' : line.slice(colonIdx + 1).replace(/^ /, '');
        if (field === 'id') curId = val;
        else if (field === 'event') curEvent = val;
        else if (field === 'data') dataLines.push(val);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch { // silent-read-ok: reader already closed on disconnect
    }
  }
}
