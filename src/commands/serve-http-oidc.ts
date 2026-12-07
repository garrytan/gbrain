/**
 * External OIDC authorization server for `gbrain serve --http` (docs/mcp/EXTERNAL_OIDC.md). Off unless
 * GBRAIN_OIDC_CONFIG is set; with it unset nothing here is mounted and no request takes a different path.
 *
 * - Startup: the configuration is validated and every mapped client must exist (fail closed: serve refuses to start).
 * - /mcp: a JWT whose `iss` is the configured issuer is validated against the issuer's keys and mapped to a client;
 *   every other bearer token is verified exactly as before.
 * - Discovery: the protected-resource metadata names the external issuer (or this server's /oidc shim) first.
 * - Optional shim for IdPs without RFC 8414 metadata or dynamic client registration: path-based AS metadata under
 *   /oidc, a registration endpoint that hands out one pre-registered public client, and a token pass-through that
 *   can answer a dead grant's `invalid_request` as `invalid_grant` (so MCP clients start a fresh login).
 * The owner dashboard, owner consent and the bootstrap credential are never federated.
 */
import express, { type Express, type NextFunction, type Request, type Response, type RequestHandler } from 'express';
import cors from 'cors';
import { readFileSync } from 'node:fs';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { loadOidcConfig, OidcConfigError, type ExternalOidcConfig, type OidcShimConfig } from '../core/oidc/config.ts';
import { ExternalOidcVerifier, type ExternalOidcVerifierOptions } from '../core/oidc/verifier.ts';
import type { GBrainOAuthProvider, SqlQuery } from '../core/oauth-provider.ts';
import { parseScopeString } from '../core/scope.ts';
import type { ServeHttpContext } from './serve-http.ts';

export interface ExternalOidc {
  config: ExternalOidcConfig;
  verifier: ExternalOidcVerifier;
  /** Issuer URL of the /oidc shim (null when the shim is off). */
  shimIssuer: string | null;
  /** HTTP seam for the token pass-through (tests inject a stub). */
  fetch: typeof fetch;
}

export interface ExternalOidcOptions extends ExternalOidcVerifierOptions { fetch?: typeof fetch }

/**
 * Load GBRAIN_OIDC_CONFIG and check it against the brain. Null when unset. Throws OidcConfigError on any mistake:
 * invalid configuration, a mapped client that does not exist or is deleted, or discovery naming another issuer.
 */
export async function createExternalOidc(sql: SqlQuery, mcpResourceUrl: URL, env: Record<string, string | undefined>, opts: ExternalOidcOptions = {}): Promise<ExternalOidc | null> {
  const config = loadOidcConfig(env, mcpResourceUrl, path => readFileSync(path, 'utf8'));
  if (!config) return null;
  const log = opts.log ?? ((line: string) => console.error(line));
  for (const clientId of new Set(config.mappings.map(m => m.client))) {
    const rows = await sql`SELECT client_id, scope FROM oauth_clients WHERE client_id = ${clientId} AND (to_jsonb(oauth_clients)->>'deleted_at') IS NULL`;
    if (rows.length === 0) throw new OidcConfigError(`mapped client ${clientId} does not exist or is deleted (register it with gbrain auth register-client, then map its client_id)`);
    if (parseScopeString(String(rows[0].scope ?? '')).includes('admin')) {
      log(`[serve-http] WARNING: external OIDC maps a group to client ${clientId}, which holds the admin scope. Every member of that group gets it.`);
    }
  }
  const verifier = new ExternalOidcVerifier(config, { ...opts, log });
  try {
    await verifier.discovery.metadata();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // A document that names another issuer or plain-http endpoints is a misconfiguration; an unreachable IdP is not
    // (discovery retries on the first token).
    if (/does not match|must be an https|has no jwks_uri/.test(message)) throw new OidcConfigError(message);
    log(`[serve-http] WARNING: external OIDC issuer ${config.issuer} unreachable at startup (${message}); retrying on the first token.`);
  }
  log(`[serve-http] external OIDC: issuer ${config.issuer}, ${config.mappings.length} mapping(s), audiences ${config.audiences.join(' ')}${config.shim ? ', /oidc shim on' : ''}`);
  return { config, verifier, shimIssuer: config.shim ? new URL('/oidc', mcpResourceUrl).toString() : null, fetch: opts.fetch ?? globalThis.fetch };
}

/** The /mcp bearer verifier: tokens from the configured issuer go to OIDC, every other token to `base` unchanged. */
export function withExternalOidc(base: OAuthTokenVerifier, oidc: ExternalOidc | null, provider: GBrainOAuthProvider): OAuthTokenVerifier {
  if (!oidc) return base;
  return {
    async verifyAccessToken(token: string) {
      if (!oidc.verifier.claims(token)) return base.verifyAccessToken(token);
      const identity = await oidc.verifier.verify(token);
      return provider.verifyMappedClient(token, identity);
    },
  };
}

const TOKEN_RESPONSE_HEADERS = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
/** Error descriptions of a dead refresh token or authorization code (Zitadel answers these with invalid_request). */
const DEAD_GRANT_DESCRIPTION: Record<string, RegExp> = {
  refresh_token: /refresh_?token/i,
  authorization_code: /\bcode\b|AuthRequest/i,
};

/** The body to answer instead of the IdP's, or null to pass the IdP's answer through unchanged. */
export function asInvalidGrant(grantType: string | null, status: number, body: unknown): Record<string, unknown> | null {
  if (status !== 400 || !body || typeof body !== 'object' || (body as Record<string, unknown>).error !== 'invalid_request') return null;
  const pattern = grantType ? DEAD_GRANT_DESCRIPTION[grantType] : undefined;
  const description = String((body as Record<string, unknown>).error_description ?? '');
  return pattern && pattern.test(description) ? { ...(body as Record<string, unknown>), error: 'invalid_grant' } : null;
}

/** Protected-resource metadata: the external issuer (or the /oidc shim) first, gbrain's own issuer kept after it. */
function prmPatch(oidc: ExternalOidc, prmPath: string): RequestHandler {
  const { config, shimIssuer } = oidc;
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' && (req.path === prmPath || req.path === '/.well-known/oauth-protected-resource')) {
      const origJson = res.json.bind(res);
      (res as any).json = (body: any) => {
        if (body && Array.isArray(body.authorization_servers)) {
          const external = shimIssuer ?? config.issuer;
          body.authorization_servers = [external, ...body.authorization_servers.filter((s: unknown) => s !== external)];
          body.scopes_supported = config.scopes;
        }
        return origJson(body);
      };
    }
    next();
  };
}

/** The shim's authorization-server metadata, built from the issuer's own endpoints. */
function shimMetadata(oidc: ExternalOidc, shim: OidcShimConfig, shimIssuer: string): RequestHandler {
  return async (_req: Request, res: Response) => {
    let upstream;
    try {
      upstream = await oidc.verifier.discovery.metadata();
    } catch (e) {
      console.error(`[oidc] shim metadata: issuer discovery failed: ${e instanceof Error ? e.message : String(e)}`);
      res.status(503).json({ error: 'temporarily_unavailable', error_description: 'authorization server metadata unavailable' });
      return;
    }
    if (!upstream.authorization_endpoint || !upstream.token_endpoint) {
      res.status(503).json({ error: 'temporarily_unavailable', error_description: 'issuer publishes no authorization or token endpoint' });
      return;
    }
    res.set('Cache-Control', 'public, max-age=300').json({
      issuer: shimIssuer,
      authorization_endpoint: upstream.authorization_endpoint,
      token_endpoint: shim.tokenProxy ? `${shimIssuer}/token` : upstream.token_endpoint,
      ...(shim.publicClientId ? { registration_endpoint: `${shimIssuer}/register` } : {}),
      ...(upstream.revocation_endpoint ? { revocation_endpoint: upstream.revocation_endpoint } : {}),
      jwks_uri: upstream.jwks_uri,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: oidc.config.scopes,
    });
  };
}

/**
 * RFC 7591 answer that always names the one public client pre-registered at the IdP. Nothing is stored and no secret
 * is issued; which redirect URIs work is decided by the IdP's client configuration, not by this request.
 */
function shimRegistration(clientId: string): RequestHandler {
  return (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string').slice(0, 10) : [];
    res.status(201).set(TOKEN_RESPONSE_HEADERS).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(typeof body.client_name === 'string' ? { client_name: body.client_name.slice(0, 200) } : {}),
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  };
}

/** Pass-through to the issuer's token endpoint; with rewriteInvalidGrant a dead grant's invalid_request is invalid_grant. */
function shimTokenProxy(oidc: ExternalOidc, shim: OidcShimConfig): RequestHandler {
  return async (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const contentType = req.get('content-type') ?? 'application/x-www-form-urlencoded';
    const grantType = /x-www-form-urlencoded/i.test(contentType) ? new URLSearchParams(raw.toString('utf8')).get('grant_type') : null;
    let upstream: globalThis.Response;
    try {
      const { token_endpoint } = await oidc.verifier.discovery.metadata();
      if (!token_endpoint) throw new Error('issuer publishes no token endpoint');
      const headers: Record<string, string> = { 'Content-Type': contentType, Accept: 'application/json' };
      const authorization = req.get('authorization');
      if (authorization) headers.Authorization = authorization;
      upstream = await oidc.fetch(token_endpoint, { method: 'POST', body: new Uint8Array(raw), headers, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      console.error(`[oidc] token proxy: issuer unreachable: ${e instanceof Error ? e.message : String(e)}`);
      res.status(503).set(TOKEN_RESPONSE_HEADERS).json({ error: 'temporarily_unavailable', error_description: 'authorization server unreachable' });
      return;
    }
    const text = await upstream.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = null; }
    const rewritten = shim.rewriteInvalidGrant ? asInvalidGrant(grantType, upstream.status, body) : null;
    if (rewritten) {
      console.error(`[oidc] token proxy: issuer rejected a ${grantType} grant with invalid_request; answering invalid_grant`);
      res.status(400).set(TOKEN_RESPONSE_HEADERS).json(rewritten);
      return;
    }
    res.status(upstream.status).set(TOKEN_RESPONSE_HEADERS).type(upstream.headers.get('content-type') ?? 'application/json').send(text);
  };
}

/** RFC 8414 path insertion, OIDC Discovery path append, and the path-inserted OIDC variant MCP clients also probe. */
const SHIM_METADATA_PATHS = ['/.well-known/oauth-authorization-server/oidc', '/.well-known/openid-configuration/oidc',
  '/oidc/.well-known/openid-configuration', '/oidc/.well-known/oauth-authorization-server'];

/**
 * Mount the discovery patch and (when configured) the /oidc shim. Called by mountOAuth before the SDK auth router, so
 * the protected-resource metadata patch sees the SDK's document. `oauthCors` is mountOAuth's default-deny gate.
 * Every registration sits under a condition: with OIDC off or not advertised, nothing is mounted.
 */
export function mountExternalOidc(app: Express, ctx: ServeHttpContext, oauthCors: RequestHandler): void {
  const oidc = ctx.externalOidc;
  if (oidc && oidc.config.advertise) {
    app.use(prmPatch(oidc, new URL(ctx.resourceMetadataUrl).pathname));
    const shim = oidc.config.shim;
    if (shim && oidc.shimIssuer) {
      for (const path of SHIM_METADATA_PATHS) app.get(path, cors(), shimMetadata(oidc, shim, oidc.shimIssuer));
      if (shim.publicClientId) app.post('/oidc/register', oauthCors, express.json({ limit: '16kb' }), shimRegistration(shim.publicClientId));
      if (shim.tokenProxy) app.post('/oidc/token', oauthCors, ctx.ccRateLimiter, express.raw({ type: () => true, limit: '16kb' }), shimTokenProxy(oidc, shim));
    }
  }
}
