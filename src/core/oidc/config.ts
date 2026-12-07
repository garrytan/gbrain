/**
 * External OIDC authorization server for `gbrain serve --http` (docs/mcp/EXTERNAL_OIDC.md). Off unless
 * GBRAIN_OIDC_CONFIG is set. The identity provider only answers who the caller is and which groups or roles they
 * hold; what they may do is the stored grant of an existing OAuth client the operator maps a group to. This module
 * parses and validates the configuration: every mistake refuses to start rather than serving with a weaker check.
 */
export const OIDC_CONFIG_ENV = 'GBRAIN_OIDC_CONFIG';

/** Asymmetric JWS algorithms only: `none` and the HMAC family (HS*) can never verify an IdP token here. */
export const ASYMMETRIC_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'] as const;
export const DEFAULT_OIDC_SCOPES = ['openid', 'profile', 'email', 'groups', 'offline_access'];
/** `group: "*"` matches any authenticated identity (for example a read-only client every user of the IdP gets). */
export const ANY_GROUP = '*';
const MAX_CLOCK_SKEW_SECONDS = 300;
const MAX_USERINFO_CACHE_SECONDS = 600;

export interface OidcMapping { group: string; client: string }
export interface OidcShimConfig {
  /** The one public client registered at the IdP that the registration shim hands out; null = no /oidc/register. */
  publicClientId: string | null;
  /** Serve /oidc/token as a pass-through to the IdP's token endpoint. */
  tokenProxy: boolean;
  /** In the token proxy, answer a dead code or refresh token's `invalid_request` as RFC 6749 `invalid_grant`. */
  rewriteInvalidGrant: boolean;
}
export interface ExternalOidcConfig {
  issuer: string;
  audiences: string[];
  algorithms: string[];
  clockSkewSeconds: number;
  requiredAzp: string[] | null;
  groupClaims: string[];
  groupsFrom: 'token' | 'userinfo';
  userinfoCacheSeconds: number;
  mappings: OidcMapping[];
  advertise: boolean;
  scopes: string[];
  shim: OidcShimConfig | null;
}

export class OidcConfigError extends Error {
  constructor(message: string) {
    super(`${OIDC_CONFIG_ENV}: ${message} (docs/mcp/EXTERNAL_OIDC.md)`);
    this.name = 'OidcConfigError';
  }
}

const TOP_KEYS = new Set(['issuer', 'audiences', 'algorithms', 'clock_skew_seconds', 'required_azp', 'group_claims', 'groups_from',
  'userinfo_cache_seconds', 'mappings', 'advertise', 'scopes', 'shim']);
const SHIM_KEYS = new Set(['public_client_id', 'token_proxy', 'rewrite_invalid_grant']);

function fail(message: string): never { throw new OidcConfigError(message); }

function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string): void {
  const extra = Object.keys(obj).filter(k => !allowed.has(k));
  if (extra.length) fail(`unknown key${extra.length > 1 ? 's' : ''} ${extra.join(', ')} in ${where}`);
}

function httpsUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${field} must be an https URL`);
  let url: URL;
  try { url = new URL(value); } catch { fail(`${field} is not a URL: ${JSON.stringify(value)}`); }
  if (url.protocol !== 'https:') fail(`${field} must use https (got ${url.protocol})`);
  if (url.username || url.password || url.search || url.hash) fail(`${field} must not carry credentials, a query or a fragment`);
  return value;
}

function stringList(value: unknown, field: string, opts: { min?: number } = {}): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v.trim() || v.length > 512)) fail(`${field} must be a list of non-empty strings`);
  if (value.length < (opts.min ?? 0)) fail(`${field} needs at least ${opts.min} entr${opts.min === 1 ? 'y' : 'ies'}`);
  return [...new Set(value as string[])];
}

function boundedInt(value: unknown, field: string, dflt: number, max: number): number {
  if (value === undefined) return dflt;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) fail(`${field} must be an integer from 0 to ${max}`);
  return value;
}

function bool(value: unknown, field: string, dflt: boolean): boolean {
  if (value === undefined) return dflt;
  if (typeof value !== 'boolean') fail(`${field} must be true or false`);
  return value;
}

/**
 * Parse and validate a configuration object. `resourceUrl` (gbrain's canonical /mcp URL) is the default audience:
 * a token the IdP minted for this resource (RFC 8707 `resource`) and nothing else.
 */
export function parseOidcConfig(raw: unknown, resourceUrl: URL): ExternalOidcConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('must be a JSON object');
  const obj = raw as Record<string, unknown>;
  unknownKeys(obj, TOP_KEYS, 'the configuration');
  const issuer = httpsUrl(obj.issuer, 'issuer');
  const audiences = obj.audiences === undefined ? [resourceUrl.toString()] : stringList(obj.audiences, 'audiences', { min: 1 });
  const algorithms = obj.algorithms === undefined ? [...ASYMMETRIC_ALGORITHMS] : stringList(obj.algorithms, 'algorithms', { min: 1 });
  const refused = algorithms.filter(a => !(ASYMMETRIC_ALGORITHMS as readonly string[]).includes(a));
  if (refused.length) fail(`algorithms may only name asymmetric algorithms (${ASYMMETRIC_ALGORITHMS.join(', ')}); refused: ${refused.join(', ')}`);
  const groupsFrom = obj.groups_from ?? 'token';
  if (groupsFrom !== 'token' && groupsFrom !== 'userinfo') fail('groups_from must be "token" or "userinfo"');
  if (!Array.isArray(obj.mappings) || obj.mappings.length === 0) fail('mappings must list at least one {"group", "client"} entry');
  const mappings = (obj.mappings as unknown[]).map((m, i): OidcMapping => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) fail(`mappings[${i}] must be an object`);
    const entry = m as Record<string, unknown>;
    unknownKeys(entry, new Set(['group', 'client']), `mappings[${i}]`);
    if (typeof entry.group !== 'string' || !entry.group.trim()) fail(`mappings[${i}].group must be a non-empty string`);
    if (typeof entry.client !== 'string' || !entry.client.trim()) fail(`mappings[${i}].client must be an OAuth client id`);
    return { group: entry.group, client: entry.client };
  });
  let shim: OidcShimConfig | null = null;
  if (obj.shim !== undefined && obj.shim !== null) {
    if (typeof obj.shim !== 'object' || Array.isArray(obj.shim)) fail('shim must be an object');
    const s = obj.shim as Record<string, unknown>;
    unknownKeys(s, SHIM_KEYS, 'shim');
    if (s.public_client_id !== undefined && (typeof s.public_client_id !== 'string' || !s.public_client_id.trim())) fail('shim.public_client_id must be a non-empty string');
    shim = {
      publicClientId: typeof s.public_client_id === 'string' ? s.public_client_id : null,
      tokenProxy: bool(s.token_proxy, 'shim.token_proxy', false),
      rewriteInvalidGrant: bool(s.rewrite_invalid_grant, 'shim.rewrite_invalid_grant', true),
    };
  }
  const advertise = bool(obj.advertise, 'advertise', true);
  if (shim && !advertise) fail('shim needs advertise: true (the shim is only reachable through the advertised metadata)');
  return {
    issuer,
    audiences,
    algorithms,
    clockSkewSeconds: boundedInt(obj.clock_skew_seconds, 'clock_skew_seconds', 60, MAX_CLOCK_SKEW_SECONDS),
    requiredAzp: obj.required_azp === undefined ? null : stringList(obj.required_azp, 'required_azp', { min: 1 }),
    groupClaims: obj.group_claims === undefined ? ['groups'] : stringList(obj.group_claims, 'group_claims', { min: 1 }),
    groupsFrom,
    userinfoCacheSeconds: boundedInt(obj.userinfo_cache_seconds, 'userinfo_cache_seconds', 60, MAX_USERINFO_CACHE_SECONDS),
    mappings,
    advertise,
    scopes: obj.scopes === undefined ? [...DEFAULT_OIDC_SCOPES] : stringList(obj.scopes, 'scopes', { min: 1 }),
    shim,
  };
}

/**
 * Parse GBRAIN_OIDC_CONFIG: inline JSON (starts with `{`) or the path of a JSON file, read through `readFile` (the
 * caller supplies it: src/core never reads the filesystem itself). Unset or empty = null (the feature is off).
 * Anything unreadable or invalid throws OidcConfigError.
 */
export function loadOidcConfig(env: Record<string, string | undefined>, resourceUrl: URL, readFile: (path: string) => string = () => fail('a file path needs a file reader')): ExternalOidcConfig | null {
  const value = env[OIDC_CONFIG_ENV]?.trim();
  if (!value) return null;
  let text = value;
  if (!value.startsWith('{')) {
    try { text = readFile(value); } catch (e) { if (e instanceof OidcConfigError) throw e; fail(`cannot read ${value}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { fail(`is not valid JSON: ${e instanceof Error ? e.message : String(e)}`); }
  return parseOidcConfig(parsed, resourceUrl);
}
