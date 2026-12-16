import { assertStrictLoopbackUrl } from './auth.js';
import { sha256Hex } from './state.js';
import type { OpenClawPluginRuntime, PluginLogger } from './types.js';

type Config = Record<string, unknown>;
type Ownership = { url: string; tokenSha256: string; previousTokenSha256?: string; previousUrl?: string };

function isObject(value: unknown): value is Config {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseJson5Safe(raw: string): { ok: true; value: Config } | { ok: false; error: string } {
  let pos = 0;
  const invalid = new Error('Invalid OpenClaw configuration.');
  function skip() {
    while (pos < raw.length) {
      if (/\s/.test(raw[pos])) pos++;
      else if (raw.startsWith('//', pos)) {
        pos += 2;
        while (pos < raw.length && !/[\r\n\u2028\u2029]/.test(raw[pos])) pos++;
      } else if (raw.startsWith('/*', pos)) {
        const end = raw.indexOf('*/', pos + 2);
        if (end === -1) throw invalid;
        pos = end + 2;
      } else break;
    }
  }

  function string(): string {
    const quote = raw[pos++];
    let text = '';
    while (pos < raw.length) {
      const char = raw[pos++];
      if (char === quote) return text;
      if (char === '\\') {
        const escaped = raw[pos++];
        if (escaped === "'") text += "'";
        else if (escaped === 'u') {
          const hex = raw.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw invalid;
          text += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else {
          text += JSON.parse(`"\\${escaped}"`);
        }
      } else {
        if (char < ' ') throw invalid;
        text += char;
      }
    }
    throw invalid;
  }

  function word(pattern: RegExp): string {
    pattern.lastIndex = pos;
    const match = pattern.exec(raw);
    if (!match) throw invalid;
    pos = pattern.lastIndex;
    return match[0];
  }

  function value(depth: number): unknown {
    if (depth > 128) throw invalid;
    skip();
    const char = raw[pos];
    if (char === '"' || char === "'") return string();
    if (char !== '{' && char !== '[') {
      return JSON.parse(word(/true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y));
    }
    const end = char === '[' ? ']' : '}';
    const container: Config | unknown[] = char === '[' ? [] : {};
    pos++;
    skip();
    while (raw[pos] !== end) {
      if (Array.isArray(container)) {
        container.push(value(depth + 1));
      } else {
        const key = raw[pos] === '"' || raw[pos] === "'" ? string() : word(/[$a-zA-Z_][$\w]*/y);
        skip();
        if (raw[pos++] !== ':' || Object.hasOwn(container, key)) throw invalid;
        Object.defineProperty(container, key, {
          value: value(depth + 1), writable: true, configurable: true, enumerable: true,
        });
      }
      skip();
      if (raw[pos] === end) break;
      if (raw[pos++] !== ',') throw invalid;
      skip();
    }
    pos++;
    return container;
  }

  try {
    const parsed = value(0);
    skip();
    if (!isObject(parsed) || pos !== raw.length) throw invalid;
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: invalid.message };
  }
}

export function isLoopbackMcpUrl(url: string): boolean {
  try {
    assertStrictLoopbackUrl(url);
    return true;
  } catch {
    return false;
  }
}

export function extractBearerTokenFromEntry(entry: unknown): string | null {
  if (!isObject(entry) || !isObject(entry.headers)) return null;
  const matches = Object.entries(entry.headers).filter(([name]) => name.toLowerCase() === 'authorization');
  if (matches.length !== 1 || typeof matches[0][1] !== 'string') return null;
  return /^Bearer\s+(\S+)$/i.exec(matches[0][1].trim())?.[1] ?? null;
}

export type ExistingEntryInspection =
  | { kind: 'absent' }
  | { kind: 'parse_error'; detail: string }
  | { kind: 'owned'; url: string; token: string | null; tokenSha256: string | null; matchesDesired?: boolean }
  | { kind: 'preserved_include'; detail: string }
  | { kind: 'preserved_env_template'; detail: string }
  | { kind: 'preserved_remote'; url: string; detail: string }
  | { kind: 'preserved_custom'; detail: string; isLocalStdio: boolean };

function custom(isLocalStdio = false): ExistingEntryInspection {
  return { kind: 'preserved_custom', detail: 'Existing custom GBrain configuration was left untouched.', isLocalStdio };
}

function inspect(config: Config, owner?: Ownership | null, desired?: { url: string; bearer: string }): ExistingEntryInspection {
  let entry = config;
  for (const key of ['mcp', 'servers', 'gbrain', null]) {
    if (Object.hasOwn(entry, '$include')) {
      return { kind: 'preserved_include', detail: 'Configuration uses $include; edit the source file instead.' };
    }
    if (!key) break;
    if (!Object.hasOwn(entry, key)) return { kind: 'absent' };
    const next = entry[key];
    if (!isObject(next)) return custom();
    entry = next;
  }
  const url = typeof entry.url === 'string' ? entry.url : '';
  if (/\$\{[^}]*\}/.test(url) || /\$\{[^}]*\}/.test(JSON.stringify(entry.headers ?? {}))) {
    return { kind: 'preserved_env_template', detail: 'Configuration uses an environment template.' };
  }
  if (entry.auth === 'oauth' || (url && !isLoopbackMcpUrl(url))) {
    return { kind: 'preserved_remote', url, detail: 'Existing remote or OAuth GBrain server was left untouched.' };
  }
  if (Object.hasOwn(entry, 'command')) {
    return custom(typeof entry.command === 'string' && /(?:^|[\\/])gbrain(?:\.exe)?$/i.test(entry.command.trim()));
  }
  const token = extractBearerTokenFromEntry(entry);
  const tokenSha256 = token ? sha256Hex(token) : null;
  const matchesDesired = !!desired && url === desired.url && entry.transport === 'streamable-http' &&
    isObject(entry.headers) && entry.headers.Authorization === desired.bearer;
  const urlMatchesCurrent = !!url && owner?.url === url;
  const urlMatchesPrevious = !!url && !!owner?.previousUrl && owner.previousUrl === url;
  const tokenMatchesCurrent = tokenSha256 !== null && tokenSha256 === owner?.tokenSha256;
  const tokenMatchesPrevious =
    tokenSha256 !== null && !!owner?.previousTokenSha256 && tokenSha256 === owner.previousTokenSha256;
  const ownedByState =
    (urlMatchesCurrent && tokenMatchesCurrent) ||
    (urlMatchesPrevious && (tokenMatchesPrevious || (!owner?.previousTokenSha256 && tokenMatchesCurrent))) ||
    (urlMatchesCurrent && tokenMatchesPrevious && !owner?.previousUrl);
  if (matchesDesired || ownedByState) {
    return { kind: 'owned', url, token, tokenSha256, matchesDesired };
  }
  return custom();
}

export function inspectExistingGbrainEntry(rawConfigText: string | null, expectedOwnership?: Ownership | null): ExistingEntryInspection {
  if (rawConfigText === null) return { kind: 'absent' };
  const parsed = parseJson5Safe(rawConfigText);
  return parsed.ok ? inspect(parsed.value, expectedOwnership) : { kind: 'parse_error', detail: parsed.error };
}

export interface SyncMcpServerConfigOptions {
  runtime: OpenClawPluginRuntime | undefined;
  mcpUrl: string;
  bearerToken: string;
  expectedOwnership: Ownership | null;
  logger?: PluginLogger;
}

export type SyncMcpServerConfigResult =
  | { action: 'written'; url: string }
  | { action: 'unchanged'; url: string }
  | { action: 'preserved'; reason: 'include' | 'env_template' | 'remote' | 'custom' | 'parse_error'; detail: string; isLocalStdio?: boolean }
  | { action: 'unsupported_runtime'; detail: string };

class NoopAbortError extends Error {
  constructor(readonly result: SyncMcpServerConfigResult) {
    super('GBrain config mutation skipped.');
  }
}

function guard(entry: ExistingEntryInspection): void {
  if (entry.kind === 'absent' || entry.kind === 'owned') return;
  const reasons = {
    preserved_include: 'include', preserved_env_template: 'env_template',
    preserved_remote: 'remote', preserved_custom: 'custom', parse_error: 'parse_error',
  } as const;
  throw new NoopAbortError({
    action: 'preserved', reason: reasons[entry.kind], detail: entry.detail,
    ...(entry.kind === 'preserved_custom' ? { isLocalStdio: entry.isLocalStdio } : {}),
  });
}

export async function syncMcpServerConfig(opts: SyncMcpServerConfigOptions): Promise<SyncMcpServerConfigResult> {
  const { runtime, mcpUrl, bearerToken, expectedOwnership } = opts;
  if (!runtime?.config?.mutateConfigFile) {
    return { action: 'unsupported_runtime', detail: 'Upgrade OpenClaw to 2026.4.26 or later for config mutation support.' };
  }
  assertStrictLoopbackUrl(mcpUrl);
  const desired = { url: mcpUrl, bearer: `Bearer ${bearerToken}` };
  try {
    await runtime.config.mutateConfigFile({
      base: 'source',
      afterWrite: { mode: 'auto', changePath: 'mcp.servers.gbrain', note: 'gbrain plugin mcp server sync' },
      mutate(draft, { snapshot }) {
        if (snapshot.valid === false) guard({ kind: 'parse_error', detail: 'OpenClaw rejected the source configuration.' });
        if (typeof snapshot.raw === 'string' && snapshot.raw.trim()) {
          const parsed = parseJson5Safe(snapshot.raw);
          guard(parsed.ok ? inspect(parsed.value, expectedOwnership, desired) : { kind: 'parse_error', detail: parsed.error });
        }
        const current = inspect(draft, expectedOwnership, desired);
        guard(current);
        if (current.kind === 'owned' && current.matchesDesired) {
          throw new NoopAbortError({ action: 'unchanged', url: mcpUrl });
        }
        const mcp = isObject(draft.mcp) ? draft.mcp : {};
        const servers = isObject(mcp.servers) ? mcp.servers : {};
        const existingGbrain = isObject(servers.gbrain) ? servers.gbrain : {};
        const existingHeaders = isObject(existingGbrain.headers) ? existingGbrain.headers : {};
        const preservedHeaders = Object.fromEntries(
          Object.entries(existingHeaders).filter(([k]) => k.toLowerCase() !== 'authorization'),
        );
        const gbrain = {
          ...existingGbrain,
          url: mcpUrl,
          transport: 'streamable-http',
          headers: { ...preservedHeaders, Authorization: desired.bearer },
        };
        draft.mcp = { ...mcp, servers: { ...servers, gbrain } };
      },
    });
    return { action: 'written', url: mcpUrl };
  } catch (error) {
    if (error instanceof NoopAbortError) return error.result;
    throw new Error('OpenClaw configuration mutation failed; verify the config before retrying.');
  }
}
