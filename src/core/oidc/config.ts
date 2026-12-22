import { parseStrictCidr } from '../net-guard.ts';
import { OidcConfigError } from './errors.ts';

export const OIDC_MAX_CONFIG_BYTES = 65_536;
export const OIDC_ALLOWED_ALGORITHMS = [
  'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA',
] as const;
export type OidcAlgorithm = (typeof OIDC_ALLOWED_ALGORITHMS)[number];
export const OIDC_DEFAULT_SCOPES = ['openid', 'profile', 'email', 'groups', 'offline_access'] as const;
export const OIDC_SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

export interface OidcMapping {
  readonly group: string;
  readonly client: string;
}

type RequiredClaims = Readonly<Record<string, string | boolean | number>>;
export interface OidcConfig {
  readonly issuer: string;
  readonly issuerOrigin: string;
  readonly issuerPath: string;
  readonly discoveryBase: string;
  readonly audiences: readonly string[];
  readonly algorithms: readonly OidcAlgorithm[];
  readonly clockSkewSeconds: number;
  readonly requiredAzp: readonly string[] | null;
  readonly requiredClaims: RequiredClaims | null;
  readonly requiredScopes: readonly string[] | null;
  readonly requireAtJwt: boolean;
  readonly groupClaims: readonly string[];
  readonly groupsFrom: 'token' | 'userinfo';
  readonly userinfoCacheSeconds: number;
  readonly mappings: readonly OidcMapping[];
  readonly advertise: boolean;
  readonly scopes: readonly string[];
  readonly allowedPrivateCidrs: readonly string[];
  readonly allowedEndpointOrigins: readonly string[];
  readonly warnings: readonly string[];
}

export interface ParseOidcConfigOptions {
  mcpResourceUrl: URL;
  ownIssuerUrl?: URL;
  validateCidr?: (cidr: string) => boolean;
}

const fields = new Set([
  'issuer', 'audiences', 'algorithms', 'clock_skew_seconds', 'required_azp', 'required_claims',
  'required_scopes', 'require_at_jwt', 'group_claims', 'groups_from', 'userinfo_cache_seconds',
  'mappings', 'advertise', 'scopes', 'allowed_private_cidrs', 'allowed_endpoint_origins',
]);
const mappingFields = new Set(['group', 'client']);
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const loginScopes = new Set(['openid', 'profile', 'email', 'offline_access']);

function invalid(field: string): never {
  throw new OidcConfigError('oidc_invalid_config', `Invalid OIDC configuration: ${field}`);
}

function record(value: unknown, field: string, allowed?: ReadonlySet<string>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid(field);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || forbidden.has(key) || (allowed && !allowed.has(key))) invalid(field);
    if (Object.hasOwn(value, key)) result[key] = (value as Record<string, unknown>)[key];
  }
  return result;
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f-\x9f]/.test(value)) invalid(field);
  return value;
}

function strings(value: unknown, field: string, limit: number, length: number, min = 1): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > limit) invalid(field);
  return Array.from(value, item => text(item, field, length));
}

function scopes(value: unknown, field: string, limit: number): string[] {
  const values = strings(value, field, limit, 128);
  if (!values.every(scope => OIDC_SCOPE_TOKEN_RE.test(scope))) invalid(field);
  return values;
}

function integer(value: unknown, field: string, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) invalid(field);
  return value;
}

function flag(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') invalid(field);
  return value;
}

function parseClaims(value: unknown): RequiredClaims | null {
  if (value === undefined) return null;
  const claims = record(value, 'required_claims');
  if (Object.keys(claims).length > 16) invalid('required_claims');
  for (const item of Object.values(claims)) {
    if (typeof item !== 'string' && typeof item !== 'boolean' && !Number.isFinite(item)) invalid('required_claims');
  }
  return claims as RequiredClaims;
}

function parseMappings(value: unknown): OidcMapping[] {
  if (!Array.isArray(value) || !value.length || value.length > 128) invalid('mappings');
  return Array.from(value, (entry, index) => {
    const row = record(entry, 'mappings', mappingFields);
    const group = text(row.group, 'mappings.group', 256);
    if (group === '*' && index !== value.length - 1) invalid('wildcard mapping must be last');
    return { group, client: text(row.client, 'mappings.client', 256) };
  });
}

function validCidr(value: string): boolean {
  const parts = value.split('/');
  if (value !== value.trim() || parts.length !== 2 || !/^(?:0|[1-9]\d{0,2})$/.test(parts[1])) return false;
  return parseStrictCidr(value) !== null;
}

export function oidcHttpsUrl(value: string, field: string): URL {
  if (!/^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) || /[\s\\#]/.test(value)) invalid(field);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid(field);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) invalid(field);
  return url;
}

export function normalizeOidcRawConfig(raw: string | undefined): string | null {
  return raw?.trim() || null;
}

export function parseOidcConfigJson(rawText: string, opts: ParseOidcConfigOptions): OidcConfig {
  if (Buffer.byteLength(rawText, 'utf8') > OIDC_MAX_CONFIG_BYTES) invalid('config exceeds 65536 bytes');
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    invalid('expected JSON');
  }
  return validateOidcConfigObject(raw, opts);
}

export function validateOidcConfigObject(raw: unknown, opts: ParseOidcConfigOptions): OidcConfig {
  const obj = record(raw, 'expected object with known fields', fields);
  const issuer = text(obj.issuer, 'issuer', OIDC_MAX_CONFIG_BYTES);
  const url = oidcHttpsUrl(issuer, 'issuer');
  if (issuer.includes('?') || url.search || url.origin === opts.ownIssuerUrl?.origin) invalid('issuer');
  const secureResource = opts.mcpResourceUrl.protocol === 'https:';
  const resource = opts.mcpResourceUrl.toString();
  if (obj.audiences === undefined && !secureResource) invalid('explicit audiences required for non-HTTPS resource');
  const audiences = strings(obj.audiences === undefined ? [resource] : obj.audiences, 'audiences', 32, 512);
  const algorithms = obj.algorithms === undefined ? [...OIDC_ALLOWED_ALGORITHMS]
    : strings(obj.algorithms, 'algorithms', OIDC_ALLOWED_ALGORITHMS.length, 16);
  if (new Set(algorithms).size !== algorithms.length ||
      !algorithms.every((alg): alg is OidcAlgorithm => OIDC_ALLOWED_ALGORITHMS.some(allowed => allowed === alg))) {
    invalid('algorithms');
  }
  const requiredClaims = parseClaims(obj.required_claims);
  const requiredScopes = obj.required_scopes === undefined ? null : scopes(obj.required_scopes, 'required_scopes', 16);
  const requireAtJwt = flag(obj.require_at_jwt, 'require_at_jwt', false);
  const groupsFrom = obj.groups_from === undefined ? 'token' : obj.groups_from;
  if (groupsFrom !== 'token' && groupsFrom !== 'userinfo') invalid('groups_from');
  if ((!secureResource || audiences.some(aud => aud !== resource)) &&
      !requireAtJwt && groupsFrom !== 'userinfo' &&
      !requiredScopes?.some(scope => !loginScopes.has(scope)) &&
      !(requiredClaims && ['typ', 'token_use', 'token_type'].some(key => Object.hasOwn(requiredClaims, key)))) {
    invalid('audiences require a positive access-token discriminator');
  }
  const groupClaims = obj.group_claims === undefined ? ['groups'] : strings(obj.group_claims, 'group_claims', 16, 256);
  if (groupClaims.some(pattern => forbidden.has(pattern) || pattern.split('*').length > 3)) invalid('group_claims');
  const warnings = groupClaims.some(pattern => pattern.includes('*'))
    ? ['Wildcard group claims can match roles across projects or tenants.'] : [];
  const allowedPrivateCidrs = obj.allowed_private_cidrs === undefined ? []
    : strings(obj.allowed_private_cidrs, 'allowed_private_cidrs', 16, 64, 0);
  for (const cidr of allowedPrivateCidrs) {
    if (!(opts.validateCidr ?? validCidr)(cidr)) invalid('allowed_private_cidrs');
  }
  const allowedEndpointOrigins = obj.allowed_endpoint_origins === undefined ? []
    : strings(obj.allowed_endpoint_origins, 'allowed_endpoint_origins', 8, OIDC_MAX_CONFIG_BYTES, 0).map(value => {
      if (!/^https:\/\/[^/?#]+\/?$/i.test(value)) invalid('allowed_endpoint_origins');
      return oidcHttpsUrl(value, 'allowed_endpoint_origins').origin;
    });
  return {
    issuer, issuerOrigin: url.origin, issuerPath: url.pathname.replace(/\/+$/, ''), discoveryBase: issuer.replace(/\/+$/, ''),
    audiences, algorithms, requiredClaims, requiredScopes, requireAtJwt, groupsFrom, groupClaims, warnings,
    allowedPrivateCidrs, allowedEndpointOrigins,
    clockSkewSeconds: integer(obj.clock_skew_seconds, 'clock_skew_seconds', 300, 60),
    requiredAzp: obj.required_azp === undefined ? null : strings(obj.required_azp, 'required_azp', 32, 256),
    userinfoCacheSeconds: integer(obj.userinfo_cache_seconds, 'userinfo_cache_seconds', 600, 60),
    mappings: parseMappings(obj.mappings),
    advertise: flag(obj.advertise, 'advertise', true),
    scopes: obj.scopes === undefined ? [...OIDC_DEFAULT_SCOPES] : scopes(obj.scopes, 'scopes', 32),
  };
}
