/**
 * Validates an access token minted by the configured external OIDC issuer and maps its groups to one existing
 * gbrain OAuth client (first mapping in configured order wins). It answers only "who is this and which client's
 * grant applies"; the grant itself is applied by GBrainOAuthProvider.verifyMappedClient, the same projection the
 * client's own tokens get. Never logs a token.
 */
import { createHash } from 'node:crypto';
import type { Jwk } from './jwt.ts';
import { InsufficientScopeError, InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { ANY_GROUP, type ExternalOidcConfig } from './config.ts';
import { decodeJwt, verifyJwsSignature } from './jwt.ts';
import { OidcDiscovery, defaultFetchJson, type FetchJson } from './discovery.ts';

/** The verified caller, attached to AuthInfo as metadata (authorization reads only the mapped client's grant). */
export interface ExternalIdentity {
  issuer: string;
  subject: string;
  /** `oidc:<issuer hash>:<sub>`, the actor id convention of src/core/access/actor.ts. */
  actor: string;
  email?: string;
  name?: string;
  /** The mapping entry that matched (its group, `*` for the catch-all). */
  matchedGroup: string;
  clientId: string;
  expiresAt: number;
  issuedAt?: number;
}

/** Short stable issuer tag for actor ids: the first 8 hex digits of sha256(issuer). */
export function issuerHash(issuer: string): string {
  return createHash('sha256').update(issuer).digest('hex').slice(0, 8);
}

const VISIBLE_ASCII = /^[\x21-\x7e]{1,200}$/;
const ID_TOKEN_TYPES = new Set(['id-token', 'id_token', 'IDToken']);

function names(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
  // Zitadel's role claim is an object keyed by role name ({"editor": {"<org id>": "<org domain>"}}).
  if (value && typeof value === 'object') return Object.keys(value);
  return [];
}

function keyMatches(pattern: string, key: string): boolean {
  if (!pattern.includes('*')) return pattern === key;
  const re = new RegExp(`^${pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(key);
}

/**
 * Group or role names from claims. Each path is a claim name, or a dotted path into nested objects
 * (`realm_access.roles`); a segment may hold `*` wildcards (`urn:zitadel:iam:org:project:*:roles` reads every
 * project's role map). A path that is itself a top-level claim name (a URL-style claim with dots) is read as-is.
 * Values may be a string, a list of strings, or an object whose keys are the names.
 */
export function groupsFromClaims(claims: Record<string, unknown>, paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    if (Object.prototype.hasOwnProperty.call(claims, path)) { for (const n of names(claims[path])) out.add(n); continue; }
    let level: unknown[] = [claims];
    for (const segment of path.split('.')) {
      const next: unknown[] = [];
      for (const node of level) {
        if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) if (keyMatches(segment, k)) next.push(v);
      }
      level = next;
    }
    for (const v of level) for (const n of names(v)) out.add(n);
  }
  return [...out];
}

/** First mapping (configured order) whose group the caller holds; `*` matches anyone. */
export function matchMapping(config: Pick<ExternalOidcConfig, 'mappings'>, groups: readonly string[]): { group: string; client: string } | null {
  const held = new Set(groups);
  return config.mappings.find(m => m.group === ANY_GROUP || held.has(m.group)) ?? null;
}

function strClaim(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined;
}

interface UserinfoEntry { groups: string[]; email?: string; name?: string; until: number }
const USERINFO_CACHE_MAX = 1000;

export interface ExternalOidcVerifierOptions {
  fetchJson?: FetchJson;
  now?: () => number;
  log?: (line: string) => void;
}

export class ExternalOidcVerifier {
  readonly discovery: OidcDiscovery;
  private readonly fetchJson: FetchJson;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly userinfo = new Map<string, UserinfoEntry>();

  constructor(readonly config: ExternalOidcConfig, opts: ExternalOidcVerifierOptions = {}) {
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (line => console.error(line));
    this.discovery = new OidcDiscovery(config.issuer, this.fetchJson, this.now);
  }

  /**
   * Cheap routing test: a JWT whose (still unverified) `iss` is the configured issuer belongs to this verifier.
   * Every other token goes to gbrain's own verifier unchanged, so enabling OIDC never changes how they are judged.
   */
  claims(token: string): boolean {
    const jwt = decodeJwt(token);
    return jwt !== null && jwt.payload.iss === this.config.issuer;
  }

  private reject(reason: string): never {
    this.log(`[oidc] token rejected: ${reason}`);
    throw new InvalidTokenError(`External identity token rejected: ${reason}`);
  }

  /** Full validation, then group mapping. Throws InvalidTokenError (401), InsufficientScopeError (403) or ServerError. */
  async verify(token: string): Promise<ExternalIdentity> {
    const cfg = this.config;
    const jwt = decodeJwt(token);
    if (!jwt) this.reject('not a JWT');
    const { header, payload } = jwt;
    const alg = header.alg;
    if (typeof alg !== 'string' || !cfg.algorithms.includes(alg)) this.reject(`algorithm ${JSON.stringify(alg)} is not allowed`);
    if (header.crit !== undefined) this.reject('unsupported crit header');
    const kid = header.kid === undefined ? undefined : typeof header.kid === 'string' ? header.kid : this.reject('malformed kid');
    let keys: Jwk[];
    try {
      keys = await this.discovery.candidateKeys(kid);
    } catch (e) {
      this.log(`[oidc] cannot load signing keys for ${cfg.issuer}: ${e instanceof Error ? e.message : String(e)}`);
      throw new ServerError('External identity provider keys unavailable');
    }
    if (!keys.length) this.reject(kid === undefined ? 'no signing key' : 'unknown signing key id');
    if (!keys.some(k => verifyJwsSignature(jwt, k, alg))) this.reject('bad signature');

    // Claims (RFC 9068 / RFC 7519). Only now are any of them trusted.
    const nowSec = Math.floor(this.now() / 1000);
    const skew = cfg.clockSkewSeconds;
    if (payload.iss !== cfg.issuer) this.reject('wrong issuer');
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.some(a => typeof a === 'string' && cfg.audiences.includes(a))) this.reject('audience does not name this server');
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) this.reject('no exp');
    if (payload.exp + skew <= nowSec) this.reject('expired');
    if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf - skew > nowSec)) this.reject('not yet valid');
    if (payload.iat !== undefined && (typeof payload.iat !== 'number' || payload.iat - skew > nowSec)) this.reject('issued in the future');
    if (cfg.requiredAzp) {
      const azp = payload.azp ?? payload.client_id;
      if (typeof azp !== 'string' || !cfg.requiredAzp.includes(azp)) this.reject('authorized party not allowed');
    }
    // An ID token is not an access token, even when its audience (the client id) is configured. Pocket ID marks its
    // ID tokens with `type: "id-token"`; any IdP's carry `nonce` or `at_hash` from the authorization request.
    if (payload.nonce !== undefined || payload.at_hash !== undefined || ID_TOKEN_TYPES.has(String(payload.token_type ?? payload.type ?? '')))this.reject('an ID token is not an access token');
    const sub = payload.sub;
    if (typeof sub !== 'string' || !VISIBLE_ASCII.test(sub)) this.reject('missing or malformed sub');

    let groups: string[];
    let email = strClaim(payload.email) ?? strClaim(payload.preferred_username);
    let name = strClaim(payload.name);
    if (cfg.groupsFrom === 'userinfo') {
      const info = await this.userinfoFor(token, sub, payload.exp);
      groups = info.groups;
      email ??= info.email;
      name ??= info.name;
    } else {
      groups = groupsFromClaims(payload, cfg.groupClaims);
    }
    const mapping = matchMapping(cfg, groups);
    if (!mapping) {
      this.log(`[oidc] denied: no mapping matches iss=${cfg.issuer} sub=${sub} groups=[${groups.slice(0, 20).join(',')}]`);
      throw new InsufficientScopeError('This identity holds no group or role mapped to a gbrain client');
    }
    return {
      issuer: cfg.issuer, subject: sub, actor: `oidc:${issuerHash(cfg.issuer)}:${sub}`,
      ...(email ? { email } : {}), ...(name ? { name } : {}),
      matchedGroup: mapping.group, clientId: mapping.client, expiresAt: payload.exp,
      ...(typeof payload.iat === 'number' ? { issuedAt: payload.iat } : {}),
    };
  }

  /**
   * Groups from the issuer's userinfo endpoint, for IdPs that keep them out of the access token (Pocket ID's default
   * claim policy). Cached per token for userinfo_cache_seconds, never past the token's exp; the answer's `sub` must
   * be the token's.
   */
  private async userinfoFor(token: string, sub: string, exp: number): Promise<UserinfoEntry> {
    const key = createHash('sha256').update(token).digest('hex');
    const nowMs = this.now();
    const hit = this.userinfo.get(key);
    if (hit && hit.until > nowMs) return hit;
    let endpoint: string | undefined;
    try { endpoint = (await this.discovery.metadata()).userinfo_endpoint; } catch { endpoint = undefined; }
    if (!endpoint) throw new ServerError('External identity provider publishes no userinfo endpoint');
    let res;
    try {
      res = await this.fetchJson(endpoint, { Authorization: `Bearer ${token}` });
    } catch (e) {
      this.log(`[oidc] userinfo unreachable: ${e instanceof Error ? e.message : String(e)}`);
      throw new ServerError('External identity provider userinfo unavailable');
    }
    if (res.status === 401 || res.status === 403) this.reject(`userinfo refused the token (${res.status})`);
    const body = res.body;
    if (res.status !== 200 || !body || typeof body !== 'object' || Array.isArray(body)) throw new ServerError(`External identity provider userinfo answered ${res.status}`);
    const info = body as Record<string, unknown>;
    if (info.sub !== sub) this.reject('userinfo subject does not match the token');
    const entry: UserinfoEntry = {
      groups: groupsFromClaims(info, this.config.groupClaims),
      email: strClaim(info.email) ?? strClaim(info.preferred_username),
      name: strClaim(info.name),
      until: Math.min(nowMs + this.config.userinfoCacheSeconds * 1000, exp * 1000),
    };
    if (this.userinfo.size >= USERINFO_CACHE_MAX) {
      for (const [k, v] of this.userinfo) if (v.until <= nowMs) this.userinfo.delete(k);
      if (this.userinfo.size >= USERINFO_CACHE_MAX) this.userinfo.delete(this.userinfo.keys().next().value!);
    }
    this.userinfo.set(key, entry);
    return entry;
  }
}
