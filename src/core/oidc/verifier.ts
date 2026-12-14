import { createHash } from 'node:crypto';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { oidcPinnedHttpsGet, type OidcHttpsFetchFn } from '../net-guard.ts';
import type { OidcAlgorithm, OidcConfig } from './config.ts';
import {
  OIDC_MAX_RESPONSE_BYTES, OidcDiscoveryCache, oidcJsonResponse, type OidcDiscoveryOptions,
} from './discovery.ts';
import { OIDC_TOKEN_REJECTED_MESSAGE, OidcAccessDeniedError, OidcProviderUnavailableError } from './errors.ts';
import { keyMatchesAlg, parseUnverifiedJwt, verifyJwsSignature } from './jwt.ts';

export interface VerifiedOidcIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly subjectKey: string;
  readonly actorTag: string;
  readonly matchedGroup: string;
  readonly clientId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export const OIDC_MAX_GROUPS = 256;
export const MAX_UNKEYED_CANDIDATES = 8;
export const USERINFO_CACHE_MAX_ENTRIES = 1_000;
export const USERINFO_MAX_INFLIGHT = 64;

const deniedTypes = new Set(['id', 'id-token', 'id_token', 'idtoken', 'refresh', 'offline', 'logout', 'secevent']);
const forbiddenHeaders = ['crit', 'enc', 'zip', 'cty', 'jwk', 'jku', 'x5u'];
const nonAccessClaims = ['nonce', 'at_hash', 'c_hash', 's_hash', 'events'];

function reject(): never {
  throw new InvalidTokenError(OIDC_TOKEN_REJECTED_MESSAGE);
}

export function matchWildcardLinear(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let resume = 0;
  while (v < value.length) {
    if (pattern[p] === '*') {
      star = p++;
      resume = v;
    } else if (pattern[p] === value[v]) {
      p++;
      v++;
    } else if (star >= 0) {
      p = star + 1;
      v = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

export function extractGroupsFromObject(obj: Record<string, unknown>, groupClaims: readonly string[]): string[] {
  const groups = new Set<string>();
  function add(group: unknown): void {
    if (typeof group !== 'string') reject();
    groups.add(group);
    if (groups.size > OIDC_MAX_GROUPS) reject();
  }
  for (const [name, value] of Object.entries(obj)) {
    if (!Object.hasOwn(obj, name) || !groupClaims.some(pattern => matchWildcardLinear(pattern, name))) continue;
    if (typeof value === 'string') add(value);
    else if (Array.isArray(value)) {
      for (const group of value) add(group);
    } else if (value && typeof value === 'object' &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
      for (const group of Object.keys(value)) add(group);
    } else reject();
  }
  return [...groups];
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function computeOidcSubjectKey(issuer: string, sub: string): string {
  return 'oidc:' + digest(issuer + '\0' + sub).slice(0, 32);
}

export function computeOidcActorTag(issuer: string, sub: string): string {
  return 'oidc:' + digest(issuer).slice(0, 8) + ':' + digest(issuer + '\0' + sub).slice(0, 12);
}

function numericDate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 9_999_999_999;
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function validateClaims(payload: Record<string, unknown>, config: OidcConfig, nowSec: number) {
  const iss = own(payload, 'iss');
  const sub = own(payload, 'sub');
  const aud = own(payload, 'aud');
  const exp = own(payload, 'exp');
  const iat = own(payload, 'iat');
  const nbf = own(payload, 'nbf');
  const azp = own(payload, 'azp');
  const client_id = own(payload, 'client_id');
  const scope = own(payload, 'scope');
  const scp = own(payload, 'scp');
  const skew = config.clockSkewSeconds;
  if (iss !== config.issuer || typeof sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(sub)) reject();
  if (!numericDate(exp) || !numericDate(iat) || iat > exp || exp + skew <= nowSec || iat - skew > nowSec) reject();
  if (nbf !== undefined && (!numericDate(nbf) || nbf - skew > nowSec)) reject();
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.every(item => typeof item === 'string' && item.length > 0) ||
      !audiences.some(item => config.audiences.includes(item))) reject();
  if (nonAccessClaims.some(name => Object.hasOwn(payload, name))) reject();
  for (const type of [own(payload, 'typ'), own(payload, 'type'), own(payload, 'token_type')]) {
    if (typeof type === 'string' && deniedTypes.has(type.toLowerCase())) reject();
  }
  if (config.requiredAzp) {
    if (typeof azp === 'string' && typeof client_id === 'string' && azp !== client_id) reject();
    const authorizedParty = typeof azp === 'string' ? azp : client_id;
    if (typeof authorizedParty !== 'string' || !config.requiredAzp.includes(authorizedParty)) reject();
  }
  if (config.requiredClaims) {
    for (const [name, value] of Object.entries(config.requiredClaims)) {
      if (!Object.hasOwn(payload, name) || payload[name] !== value) reject();
    }
  }
  if (config.requiredScopes) {
    const scopes = typeof scope === 'string' ? scope.split(' ').filter(Boolean) : scp;
    if (!Array.isArray(scopes) || !scopes.every(item => typeof item === 'string') ||
        !config.requiredScopes.every(item => scopes.includes(item))) reject();
  }
  return { sub, exp, iat };
}

interface Match {
  matchedClientId: string;
  matchedGroup: string;
}

export class ExternalOidcVerifier {
  private readonly discovery: OidcDiscoveryCache;
  private readonly fetchHttps: OidcHttpsFetchFn;
  private readonly algorithms: ReadonlySet<string>;
  private readonly now: () => number;
  private readonly userinfoCache = new Map<string, Match & { until: number }>();
  private readonly inflight = new Map<string, Promise<Match>>();

  constructor(private readonly opts: OidcDiscoveryOptions & { discovery?: OidcDiscoveryCache }) {
    this.discovery = opts.discovery ?? new OidcDiscoveryCache(opts);
    this.fetchHttps = opts.fetchHttps ?? oidcPinnedHttpsGet;
    this.algorithms = new Set(opts.config.algorithms);
    this.now = opts.now ?? Date.now;
  }

  claims(token: string): boolean {
    const parsed = parseUnverifiedJwt(token);
    return parsed !== null && own(parsed.payload, 'iss') === this.opts.config.issuer;
  }

  private screenHeader(header: Record<string, unknown>) {
    const { alg, kid, b64, typ } = header;
    if (typeof alg !== 'string' || !this.algorithms.has(alg)) reject();
    if (forbiddenHeaders.some(name => Object.hasOwn(header, name)) || (b64 !== undefined && b64 !== true)) reject();
    if (kid !== undefined && (typeof kid !== 'string' || !kid || kid.length > 256)) reject();
    if (this.opts.config.requireAtJwt || typ !== undefined) {
      if (typeof typ !== 'string') reject();
      const type = typ.toLowerCase();
      if (type !== 'at+jwt' && type !== 'application/at+jwt' &&
          (this.opts.config.requireAtJwt || (type !== 'jwt' && type !== 'application/jwt'))) reject();
    }
    return { alg: alg as OidcAlgorithm, kid };
  }

  async verifyIdentity(token: string): Promise<VerifiedOidcIdentity> {
    const parsed = parseUnverifiedJwt(token);
    if (!parsed) reject();
    const { header, payload, signingInput, signature } = parsed;
    const { alg, kid } = this.screenHeader(header);
    const { config } = this.opts;
    const nowMs = this.now();
    const nowSec = nowMs / 1000;
    validateClaims(payload, config, nowSec);
    let keys = await this.discovery.getSigningKeys();
    if (kid !== undefined && !keys.some(key => key.kid === kid && keyMatchesAlg(key, alg))) {
      keys = await this.discovery.getSigningKeys({ forceRefetchForUnknownKid: true });
    }
    const candidates = kid === undefined
      ? keys.filter(key => keyMatchesAlg(key, alg)).slice(0, MAX_UNKEYED_CANDIDATES)
      : keys.filter(key => key.kid === kid && keyMatchesAlg(key, alg));
    if (!candidates.some(key => verifyJwsSignature(signingInput, signature, alg, key))) reject();
    const { sub, iat, exp } = validateClaims(payload, config, nowSec);
    const issuer = config.issuer;
    const subjectKey = computeOidcSubjectKey(issuer, sub);
    const match = config.groupsFrom === 'userinfo'
      ? await this.userinfo(token, sub, subjectKey, nowMs, exp)
      : this.match(payload, subjectKey);
    return {
      issuer, subject: sub, subjectKey, actorTag: computeOidcActorTag(issuer, sub),
      matchedGroup: match.matchedGroup, clientId: match.matchedClientId, issuedAt: iat, expiresAt: exp,
    };
  }

  private match(claims: Record<string, unknown>, subjectKey: string): Match {
    const config = this.opts.config;
    const groups = extractGroupsFromObject(claims, config.groupClaims);
    const mapping = config.mappings.find(row => row.group === '*' || groups.includes(row.group));
    if (!mapping) throw new OidcAccessDeniedError(config.issuer, subjectKey, groups.length);
    return { matchedClientId: mapping.client, matchedGroup: mapping.group };
  }

  private async fetchUserinfo(token: string, sub: string, subjectKey: string): Promise<Match> {
    const { userinfoEndpoint } = await this.discovery.getMetadata();
    if (!userinfoEndpoint) throw new OidcProviderUnavailableError();
    let response;
    try {
      response = await this.fetchHttps({
        url: userinfoEndpoint, headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        timeoutMs: 10_000, maxResponseBytes: OIDC_MAX_RESPONSE_BYTES,
        allowedPrivateCidrs: this.opts.config.allowedPrivateCidrs,
      });
    } catch {
      throw new OidcProviderUnavailableError();
    }
    if (response.statusCode === 401 || response.statusCode === 403) reject();
    if (response.statusCode !== 200) throw new OidcProviderUnavailableError();
    const info = oidcJsonResponse(response, this.opts.onDiagnostic);
    if (!info) throw new OidcProviderUnavailableError();
    if (own(info, 'sub') !== sub) reject();
    return this.match(info, subjectKey);
  }

  private async userinfo(token: string, sub: string, subjectKey: string, nowMs: number, exp: number): Promise<Match> {
    const hash = digest(token);
    const cached = this.userinfoCache.get(hash);
    if (cached) {
      this.userinfoCache.delete(hash);
      if (cached.until > nowMs) {
        this.userinfoCache.set(hash, cached);
        return cached;
      }
    }
    const pending = this.inflight.get(hash);
    if (pending) return pending;
    if (this.inflight.size >= USERINFO_MAX_INFLIGHT) throw new OidcProviderUnavailableError();
    const request = this.fetchUserinfo(token, sub, subjectKey);
    this.inflight.set(hash, request);
    try {
      const match = await request;
      const until = Math.min(nowMs + this.opts.config.userinfoCacheSeconds * 1000, exp * 1000);
      if (until > nowMs) {
        if (this.userinfoCache.size >= USERINFO_CACHE_MAX_ENTRIES) {
          const oldest = this.userinfoCache.keys().next();
          if (!oldest.done) this.userinfoCache.delete(oldest.value);
        }
        this.userinfoCache.set(hash, { ...match, until });
      }
      return match;
    } finally {
      this.inflight.delete(hash);
    }
  }
}
