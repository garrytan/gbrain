import {
  OIDC_MAX_RESPONSE_BYTES,
  oidcPinnedHttpsGet,
  type OidcHttpsFetchFn,
  type OidcHttpsFetchOptions,
  type OidcHttpsFetchResponse,
} from '../net-guard.ts';
import { oidcHttpsUrl, type OidcConfig } from './config.ts';
import { OidcConfigError, OidcProviderUnavailableError } from './errors.ts';
import { compileJwkSigningKey, decodeJsonObject, keyMatchesAlg, type CompiledSigningKey } from './jwt.ts';

export { OIDC_MAX_RESPONSE_BYTES };
export type { OidcHttpsFetchFn, OidcHttpsFetchOptions, OidcHttpsFetchResponse };

export const META_TTL_MS = 3_600_000;
export const JWKS_TTL_MS = 600_000;
export const MIN_REFETCH_MS = 30_000;
export const MAX_STALE_KEYS_MS = 3_600_000;
export const MAX_RAW_JWKS_ENTRIES = 256;
export const MAX_COMPILED_KEYS = 64;

export interface OidcDiscoveryMetadata {
  readonly issuer: string;
  readonly jwksUri: string;
  readonly userinfoEndpoint: string | null;
}

export interface OidcDiscoveryOptions {
  config: OidcConfig;
  fetchHttps?: OidcHttpsFetchFn;
  now?: () => number;
  onDiagnostic?: (msg: string) => void;
}

export function oidcJsonResponse(
  response: OidcHttpsFetchResponse, onDiagnostic?: (msg: string) => void, opts?: { allowJwkSet?: boolean },
): Record<string, unknown> | null {
  const types = Object.entries(response.headers).filter(([name]) => name.toLowerCase() === 'content-type');
  if (types.length !== 1 || response.body.length > OIDC_MAX_RESPONSE_BYTES) return null;
  const type = types[0][1].trim();
  if (/^application\/jwt(?:\s*;|$)/i.test(type)) onDiagnostic?.('Expected application/json; provider returned application/jwt');
  const pattern = opts?.allowJwkSet
    ? /^application\/(?:json|jwk-set\+json)(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i
    : /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
  if (!pattern.test(type)) return null;
  return decodeJsonObject(response.body);
}

function failure(): OidcConfigError {
  return new OidcConfigError('oidc_invalid_provider', 'Invalid external identity provider response');
}

const transientCodes = new Set([
  'request_timeout', 'socket_error', 'connect_failed', 'dns_lookup_failed', 'dns_timeout', 'dns_no_records', 'truncated_response',
]);

function transportError(error: unknown): OidcConfigError | OidcProviderUnavailableError {
  if (error instanceof OidcProviderUnavailableError) return error;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (!(error instanceof OidcConfigError) && typeof code === 'string' && transientCodes.has(code)) {
    return new OidcProviderUnavailableError();
  }
  return new OidcConfigError('oidc_transport_rejected', 'External identity provider request rejected');
}

class Backoff {
  private attempts = 0;
  private retryAt = 0;
  private error?: OidcConfigError | OidcProviderUnavailableError;

  check(now: number): void {
    if (this.error && now < this.retryAt) throw this.error;
  }

  record(now: number, error: unknown): never {
    this.retryAt = now + [2_000, 4_000, 8_000, 30_000][Math.min(this.attempts++, 3)];
    this.error = error instanceof OidcConfigError || error instanceof OidcProviderUnavailableError ? error : failure();
    throw this.error;
  }

  reset(): void {
    this.attempts = 0;
    this.error = undefined;
  }
}

type Keys = readonly CompiledSigningKey[];

class KeyState {
  readonly backoff = new Backoff();
  snapshot?: { keys: Keys; fetchedAt: number };
  keysInflight?: Promise<Keys>;
  lastAttempt = -Infinity;

  constructor(readonly issuer: string, readonly jwksUri: string) {}
}

export class OidcDiscoveryCache {
  private readonly now: () => number;
  private readonly fetchHttps: OidcHttpsFetchFn;
  private readonly metaBackoff = new Backoff();
  private meta?: { value: OidcDiscoveryMetadata; fetchedAt: number };
  private metaInflight?: Promise<OidcDiscoveryMetadata>;
  private keyState?: KeyState;

  constructor(private readonly opts: OidcDiscoveryOptions) {
    this.now = opts.now ?? Date.now;
    this.fetchHttps = opts.fetchHttps ?? oidcPinnedHttpsGet;
  }

  private async fetch(url: string, accept = 'application/json'): Promise<OidcHttpsFetchResponse> {
    try {
      return await this.fetchHttps({
        url, headers: { Accept: accept }, timeoutMs: 10_000,
        maxResponseBytes: OIDC_MAX_RESPONSE_BYTES, allowedPrivateCidrs: this.opts.config.allowedPrivateCidrs,
      });
    } catch (error) {
      throw transportError(error);
    }
  }

  private document(response: OidcHttpsFetchResponse, allowJwkSet = false): Record<string, unknown> {
    if (response.statusCode === 429 || (response.statusCode >= 500 && response.statusCode < 600)) {
      throw new OidcProviderUnavailableError();
    }
    if (response.statusCode !== 200) throw failure();
    const body = oidcJsonResponse(response, this.opts.onDiagnostic, { allowJwkSet });
    if (!body) throw failure();
    return body;
  }

  private endpoint(value: unknown, pinOrigin: boolean): string {
    if (typeof value !== 'string') throw failure();
    const url = oidcHttpsUrl(value, 'discovery endpoint');
    const { issuerOrigin, allowedEndpointOrigins } = this.opts.config;
    if (pinOrigin && url.origin !== issuerOrigin && !allowedEndpointOrigins.includes(url.origin)) {
      throw new OidcConfigError('oidc_endpoint_origin', 'External identity provider endpoint origin not allowed');
    }
    return value;
  }

  private async loadMetadata(): Promise<OidcDiscoveryMetadata> {
    const config = this.opts.config;
    let response = await this.fetch(`${config.discoveryBase}/.well-known/openid-configuration`);
    if ([404, 405, 501].includes(response.statusCode)) {
      response = await this.fetch(`${config.issuerOrigin}/.well-known/oauth-authorization-server${config.issuerPath}`);
    }
    const body = this.document(response);
    if (body.issuer !== config.issuer) throw new OidcConfigError('oidc_issuer_mismatch', 'External issuer mismatch');
    const jwksUri = this.endpoint(body.jwks_uri, config.allowedPrivateCidrs.length > 0);
    const userinfoEndpoint = config.groupsFrom !== 'userinfo'
      ? null : this.endpoint(body.userinfo_endpoint, true);
    const value = Object.freeze({ issuer: config.issuer, jwksUri, userinfoEndpoint });
    if (this.keyState?.issuer !== value.issuer || this.keyState.jwksUri !== value.jwksUri) {
      this.keyState = new KeyState(value.issuer, value.jwksUri);
    }
    this.meta = { value, fetchedAt: this.now() };
    this.metaBackoff.reset();
    return value;
  }

  async getMetadata(opts: { force?: boolean } = {}): Promise<OidcDiscoveryMetadata> {
    if (this.metaInflight) return this.metaInflight;
    const now = this.now();
    if (!opts.force && this.meta && now - this.meta.fetchedAt < META_TTL_MS) return this.meta.value;
    this.metaBackoff.check(now);
    this.metaInflight = this.loadMetadata().catch(error => {
      if (!(error instanceof OidcProviderUnavailableError)) {
        this.meta = undefined;
        this.keyState = undefined;
      }
      return this.metaBackoff.record(this.now(), error);
    }).finally(() => { this.metaInflight = undefined; });
    return this.metaInflight;
  }

  private async loadKeys(state: KeyState): Promise<Keys> {
    const body = this.document(await this.fetch(state.jwksUri, 'application/jwk-set+json, application/json'), true);
    if (!Array.isArray(body.keys)) throw failure();
    const keys: CompiledSigningKey[] = [];
    for (const raw of body.keys.slice(0, MAX_RAW_JWKS_ENTRIES)) {
      const key = compileJwkSigningKey(raw);
      if (!key || !this.opts.config.algorithms.some(alg => keyMatchesAlg(key, alg))) continue;
      keys.push(Object.freeze(key));
      if (keys.length === MAX_COMPILED_KEYS) break;
    }
    if (!keys.length) throw failure();
    if (state !== this.keyState) throw new OidcProviderUnavailableError();
    state.snapshot = { keys: Object.freeze(keys), fetchedAt: this.now() };
    state.backoff.reset();
    return keys;
  }

  async getSigningKeys(opts: { forceRefetchForUnknownKid?: boolean } = {}): Promise<Keys> {
    try {
      const meta = await this.getMetadata();
      const state = this.keyState;
      if (!state || state.issuer !== meta.issuer || state.jwksUri !== meta.jwksUri) throw failure();
      const now = this.now();
      if (!opts.forceRefetchForUnknownKid && state.snapshot && now - state.snapshot.fetchedAt < JWKS_TTL_MS) {
        return state.snapshot.keys;
      }
      if (state.keysInflight) return await state.keysInflight;
      const force = opts.forceRefetchForUnknownKid && now - state.lastAttempt >= MIN_REFETCH_MS;
      if (!force && state.snapshot && now - state.snapshot.fetchedAt < JWKS_TTL_MS) return state.snapshot.keys;
      state.backoff.check(now);
      state.lastAttempt = now;
      state.keysInflight = this.loadKeys(state).catch(error => {
        if (!force && !(error instanceof OidcProviderUnavailableError)) state.snapshot = undefined;
        return state.backoff.record(this.now(), error);
      }).finally(() => { state.keysInflight = undefined; });
      return await state.keysInflight;
    } catch (error) {
      const snapshot = this.keyState?.snapshot;
      if (error instanceof OidcProviderUnavailableError && snapshot && this.now() - snapshot.fetchedAt <= MAX_STALE_KEYS_MS) {
        return snapshot.keys;
      }
      throw error;
    }
  }

  async warmStartup(): Promise<OidcDiscoveryMetadata> {
    const metadata = await this.getMetadata();
    await this.getSigningKeys();
    return metadata;
  }
}
