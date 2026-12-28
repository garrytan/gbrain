import { openSync, closeSync, fstatSync, readFileSync, constants, mkdirSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import { atomicWriteTextFile as atomicWrite } from '../bootstrap/atomic-write.ts';
import { normalizeMcpUrl, validateToken } from '../mcp-registration.ts';
import { assertNoSymlinks } from '../agent-install/state.ts';

/** Private handoff, never serialized into a public receipt. */
export interface HarnessCredentials {
  version: 1;
  mcp_url: string;
  issuer_url: string;
  client_id: string;
  client_secret?: string;
  token_endpoint_auth_method?: 'client_secret_post' | 'client_secret_basic';
  access_token?: string;
  expires_at?: number;
  profile?: string;
  harness?: string;
  source_id?: string;
  shared_skills?: { follow: boolean; source_ids?: string[] };
}

export function validateCredentials(value: unknown): HarnessCredentials {
  if (!value || typeof value !== 'object') throw new Error('Invalid credential handoff');
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.client_id !== 'string' || !v.client_id || typeof v.mcp_url !== 'string') {
    throw new Error('Unsupported or incomplete credential handoff');
  }
  const url = normalizeMcpUrl(v.mcp_url);
  if (!url.ok) throw new Error('Invalid endpoint in credential handoff');
  assertSecureEndpoint(url.url);
  const issuer = typeof v.issuer_url === 'string' ? v.issuer_url.replace(/\/+$/, '') : url.url.replace(/\/mcp$/, '');
  assertSecureEndpoint(issuer);
  if (new URL(issuer).search) throw new Error('Credential issuer must not contain a query');
  if (new URL(issuer).origin !== new URL(url.url).origin) throw new Error('Credential issuer and MCP endpoint must have the same origin');
  if (typeof v.client_secret !== 'string' && typeof v.access_token !== 'string') throw new Error('Credential handoff has no access credential');
  if (v.token_endpoint_auth_method !== undefined && v.token_endpoint_auth_method !== 'client_secret_post' && v.token_endpoint_auth_method !== 'client_secret_basic') {
    throw new Error('Machine credential authentication must be client_secret_post or client_secret_basic');
  }
  for (const key of ['client_secret', 'access_token'] as const) {
    if (v[key] !== undefined && (typeof v[key] !== 'string' || !validateToken(v[key] as string).ok)) throw new Error('Invalid private credential');
  }
  if (v.expires_at !== undefined && (typeof v.expires_at !== 'number' || !Number.isFinite(v.expires_at))) throw new Error('Invalid credential expiration');
  const shared = v.shared_skills as HarnessCredentials['shared_skills'];
  if (shared !== undefined && (!shared || typeof shared.follow !== 'boolean' ||
    (shared.source_ids !== undefined && (!Array.isArray(shared.source_ids) || shared.source_ids.length > 64 || shared.source_ids.some(s => typeof s !== 'string' || !s || s.length > 128))))) throw new Error('Invalid shared-skills follow policy');
  return { version: 1, mcp_url: url.url, issuer_url: issuer, client_id: v.client_id,
    ...(typeof v.client_secret === 'string' ? { client_secret: v.client_secret } : {}),
    ...(v.token_endpoint_auth_method !== undefined ? { token_endpoint_auth_method: v.token_endpoint_auth_method } : {}),
    ...(typeof v.access_token === 'string' ? { access_token: v.access_token } : {}),
    ...(typeof v.expires_at === 'number' ? { expires_at: v.expires_at } : {}),
    ...(typeof v.profile === 'string' ? { profile: v.profile } : {}),
    ...(typeof v.harness === 'string' ? { harness: v.harness } : {}),
    ...(typeof v.source_id === 'string' ? { source_id: v.source_id } : {}),
    ...(shared ? { shared_skills: { follow: shared.follow, ...(shared.source_ids ? { source_ids: [...shared.source_ids] } : {}) } } : {}),
  };
}

export function assertSecureEndpoint(endpoint: string): void {
  const u = new URL(endpoint);
  if (u.username || u.password || u.hash) throw new Error('Endpoint URLs must not contain credentials or fragments');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) {
    throw new Error('Use HTTPS for credential delivery; HTTP is supported only on loopback');
  }
}

export function readPrivateText(path: string, maximumBytes = 8192): string {
  assertNoSymlinks(resolve(path));
  const fd = openSync(resolve(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximumBytes || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error('Use a small private regular credential file (0600)');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

/** The file holds one bare bearer token (a member key setup minted), not a credential handoff. */
export class PlainBearerKeyFile extends Error {
  constructor() { super('The credential file holds a plain bearer key, not a credential handoff'); }
}

export function readCredentials(path: string): HarnessCredentials {
  assertNoSymlinks(resolve(path));
  const fd = openSync(resolve(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65_536) throw new Error('Credential handoff must be a small regular file');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('Credential handoff must be private: chmod 600 the file');
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('Credential handoff must be owned by the current user');
    const raw = readFileSync(fd, 'utf8');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      if (/^\S+$/.test(raw.trim()) && validateToken(raw.trim()).ok) throw new PlainBearerKeyFile();
      throw new Error('Invalid credential handoff; re-export it from the brain host');
    }
    try { return validateCredentials(parsed); }
    catch { throw new Error('Invalid credential handoff; re-export it from the brain host'); }
  } finally { closeSync(fd); }
}

export function writeCredentials(path: string, credentials: HarnessCredentials): void {
  const target = resolve(path);
  assertNoSymlinks(target);
  const validated = validateCredentials(credentials);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  try {
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Credential destination must be a regular file');
    const existing = readCredentials(target);
    if (existing.client_id !== validated.client_id || existing.mcp_url !== validated.mcp_url) throw new Error('Credential destination belongs to another connection');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  atomicWrite(target, `${JSON.stringify(validated, null, 2)}\n`, { forceMode: 0o600 });
}

export function credentialReceipt(c: HarnessCredentials) {
  return { client_id: c.client_id, mcp_url: c.mcp_url, profile: c.profile ?? null, harness: c.harness ?? null,
    source_id: c.source_id ?? null, expires_at: c.expires_at ?? null,
    renewable: Boolean(c.client_secret), credentials: 'private-file' };
}

export interface ExchangedAccessToken {
  access_token: string;
  expires_in?: number;
}

export async function exchangeCredentialAccessToken(c: HarnessCredentials, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<ExchangedAccessToken> {
  if (!c.client_secret) throw new Error('authentication_failed: credential expired; issue a new access token without rotating the client secret');
  const basic = c.token_endpoint_auth_method === 'client_secret_basic';
  // OAuth Basic encodes each credential as form data BEFORE base64 (RFC 6749 §2.3.1).
  const formEncode = (value: string) => new URLSearchParams({ credential: value }).toString().slice('credential='.length);
  const authorization = basic ? `Basic ${Buffer.from(`${formEncode(c.client_id)}:${formEncode(c.client_secret)}`).toString('base64')}` : undefined;
  const response = await fetchImpl(`${c.issuer_url}/token`, {
    method: 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(authorization ? { Authorization: authorization } : {}) },
    body: new URLSearchParams({ grant_type: 'client_credentials', ...(basic ? {} : { client_id: c.client_id, client_secret: c.client_secret }) }),
  });
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after')?.trim();
    throw new Error(`rate_limited: token exchange returned HTTP 429${retryAfter ? `; retry after ${retryAfter}` : ''}`);
  }
  if (!response.ok) throw new Error(`authentication_failed: token exchange returned HTTP ${response.status}`);
  const body = await response.json() as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || !validateToken(body.access_token).ok) throw new Error('authentication_failed: invalid token response');
  const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : undefined;
  return { access_token: body.access_token, ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}) };
}

export async function credentialAccessToken(c: HarnessCredentials, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (c.access_token && (!c.expires_at || c.expires_at > Date.now() / 1000 + 30)) return c.access_token;
  return (await exchangeCredentialAccessToken(c, signal, fetchImpl)).access_token;
}

export function redactCredentialSecrets(
  text: string,
  c?: Pick<HarnessCredentials, 'client_secret' | 'access_token'>,
  extraSecrets?: readonly (string | undefined)[],
): string {
  let out = text;
  const secrets = [c?.client_secret, c?.access_token, ...(extraSecrets ?? [])];
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/\bBearer\s+(?!key\b|token\b)[A-Za-z0-9._~+\/-]{6,}=*/g, 'Bearer [REDACTED]')
    .replace(/(authorization\s*:\s*bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/client_secret=[^&\s"']+/gi, 'client_secret=[REDACTED]');
}
