/**
 * Issuer discovery and signing keys for external OIDC (docs/mcp/EXTERNAL_OIDC.md). The discovery document must name
 * exactly the configured issuer and https endpoints. Keys are cached; a token naming an unknown `kid` refetches the
 * key set (key rotation), at most once per MIN_REFETCH_MS so a stream of forged kids cannot hammer the IdP.
 */
import type { Jwk } from './jwt.ts';

export interface FetchedJson { status: number; body: unknown }
/** The one network seam: a JSON GET (tests inject a stub; nothing here talks to the network without it). */
export type FetchJson = (url: string, headers?: Record<string, string>) => Promise<FetchedJson>;

export interface OidcMetadata {
  issuer: string;
  jwks_uri: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  userinfo_endpoint?: string;
  revocation_endpoint?: string;
  registration_endpoint?: string;
  [key: string]: unknown;
}

const METADATA_TTL_MS = 60 * 60 * 1000;
const KEYS_TTL_MS = 10 * 60 * 1000;
export const MIN_REFETCH_MS = 30 * 1000;
const MAX_BODY_BYTES = 512 * 1024;

/** Default FetchJson: https only, no redirects, 10 s timeout, body capped. */
export const defaultFetchJson: FetchJson = async (url, headers) => {
  if (!url.startsWith('https://')) throw new Error(`refusing non-https URL ${url}`);
  const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  if (text.length > MAX_BODY_BYTES) throw new Error(`response from ${url} is larger than ${MAX_BODY_BYTES} bytes`);
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body };
};

function httpsEndpoint(meta: Record<string, unknown>, field: string, required: boolean): void {
  const v = meta[field];
  if (v === undefined || v === null) {
    if (required) throw new Error(`discovery document has no ${field}`);
    return;
  }
  if (typeof v !== 'string' || !v.startsWith('https://')) throw new Error(`discovery ${field} must be an https URL`);
}

export class OidcDiscovery {
  private meta: { value: OidcMetadata; at: number } | null = null;
  private metaInflight: Promise<OidcMetadata> | null = null;
  private keys: { value: Jwk[]; at: number } | null = null;
  private keysInflight: Promise<Jwk[]> | null = null;

  constructor(private readonly issuer: string, private readonly fetchJson: FetchJson = defaultFetchJson, private readonly now: () => number = Date.now) {}

  /** The issuer's metadata: OIDC discovery first, then RFC 8414 (path-inserted for an issuer with a path). */
  async metadata(): Promise<OidcMetadata> {
    if (this.meta && this.now() - this.meta.at < METADATA_TTL_MS) return this.meta.value;
    this.metaInflight ??= this.loadMetadata().finally(() => { this.metaInflight = null; });
    return this.metaInflight;
  }

  private async loadMetadata(): Promise<OidcMetadata> {
    const base = this.issuer.replace(/\/+$/, '');
    const url = new URL(this.issuer);
    const path = url.pathname.replace(/\/+$/, '');
    const candidates = [`${base}/.well-known/openid-configuration`, `${url.origin}/.well-known/oauth-authorization-server${path}`];
    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        const { status, body } = await this.fetchJson(candidate);
        if (status !== 200 || !body || typeof body !== 'object' || Array.isArray(body)) { lastError = new Error(`${candidate} answered ${status}`); continue; }
        const meta = body as Record<string, unknown>;
        // OIDC Discovery 4.3 / RFC 8414 3.3: the document must name exactly the issuer it was fetched for.
        if (meta.issuer !== this.issuer) throw new Error(`discovery issuer ${JSON.stringify(meta.issuer)} does not match the configured issuer ${this.issuer}`);
        httpsEndpoint(meta, 'jwks_uri', true);
        for (const f of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'revocation_endpoint']) httpsEndpoint(meta, f, false);
        const value = meta as OidcMetadata;
        this.meta = { value, at: this.now() };
        return value;
      } catch (e) {
        if (e instanceof Error && /does not match|must be an https|has no jwks_uri/.test(e.message)) throw e;
        lastError = e;
      }
    }
    throw new Error(`cannot load the issuer's discovery document: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  private async loadKeys(): Promise<Jwk[]> {
    const { jwks_uri } = await this.metadata();
    const { status, body } = await this.fetchJson(jwks_uri);
    const keys = status === 200 && body && typeof body === 'object' ? (body as { keys?: unknown }).keys : undefined;
    if (!Array.isArray(keys)) throw new Error(`${jwks_uri} answered ${status} without a key set`);
    const value = keys.filter((k): k is Jwk => !!k && typeof k === 'object' && !Array.isArray(k));
    this.keys = { value, at: this.now() };
    return value;
  }

  private async keySet(force: boolean): Promise<Jwk[]> {
    const fresh = this.keys && this.now() - this.keys.at < KEYS_TTL_MS;
    const mayRefetch = !this.keys || this.now() - this.keys.at >= MIN_REFETCH_MS;
    if (this.keys && (fresh && !force || !mayRefetch)) return this.keys.value;
    this.keysInflight ??= this.loadKeys().finally(() => { this.keysInflight = null; });
    try {
      return await this.keysInflight;
    } catch (e) {
      // An unreachable IdP must not lock out tokens signed by keys we already hold; with none held it fails closed.
      if (this.keys) { this.keys.at = this.now(); return this.keys.value; }
      throw e;
    }
  }

  /**
   * The keys that may verify a token with this `kid` (all keys when the token names none). An unknown kid refetches
   * the key set once (rotation), rate-limited by MIN_REFETCH_MS.
   */
  async candidateKeys(kid: string | undefined): Promise<Jwk[]> {
    const pick = (keys: Jwk[]) => kid === undefined ? keys : keys.filter(k => k.kid === kid);
    const found = pick(await this.keySet(false));
    if (found.length || kid === undefined) return found;
    return pick(await this.keySet(true));
  }
}
