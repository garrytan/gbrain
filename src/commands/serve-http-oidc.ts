/**
 * External OIDC authorization server for `gbrain serve --http` (docs/mcp/EXTERNAL_OIDC.md). Off unless
 * GBRAIN_OIDC_CONFIG is set; with it unset nothing here is mounted and no request takes a different path.
 *
 * - Startup: the configuration is validated and every mapped client must exist (fail closed: serve refuses to start).
 * - /mcp: a JWT whose `iss` is the configured issuer is validated against the issuer's keys and mapped to a client;
 *   every other bearer token is verified exactly as before.
 * - Discovery: the protected-resource metadata names the external issuer first, so MCP clients log in there. The
 *   issuer is named as itself, never behind a gbrain-hosted alias: MCP clients check the RFC 9207 `iss` of the
 *   authorization response against the issuer they discovered, so an alias breaks every IdP that sends `iss`.
 * The owner dashboard, owner consent and the bootstrap credential are never federated.
 */
import type { Express, NextFunction, Request, Response, RequestHandler } from 'express';
import { readFileSync } from 'node:fs';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { loadOidcConfig, OidcConfigError, type ExternalOidcConfig } from '../core/oidc/config.ts';
import { ExternalOidcVerifier, type ExternalOidcVerifierOptions } from '../core/oidc/verifier.ts';
import type { GBrainOAuthProvider, SqlQuery } from '../core/oauth-provider.ts';
import { parseScopeString } from '../core/scope.ts';
import type { ServeHttpContext } from './serve-http.ts';

export interface ExternalOidc {
  config: ExternalOidcConfig;
  verifier: ExternalOidcVerifier;
}

/**
 * Load GBRAIN_OIDC_CONFIG and check it against the brain. Null when unset. Throws OidcConfigError on any mistake:
 * invalid configuration, a mapped client that does not exist or is deleted, or discovery naming another issuer.
 */
export async function createExternalOidc(sql: SqlQuery, mcpResourceUrl: URL, env: Record<string, string | undefined>, opts: ExternalOidcVerifierOptions = {}): Promise<ExternalOidc | null> {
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
  log(`[serve-http] external OIDC: issuer ${config.issuer}, ${config.mappings.length} mapping(s), audiences ${config.audiences.join(' ')}`);
  return { config, verifier };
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

/** Protected-resource metadata: the external issuer first, gbrain's own issuer kept after it. */
function prmPatch(oidc: ExternalOidc, prmPath: string): RequestHandler {
  const { config } = oidc;
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' && (req.path === prmPath || req.path === '/.well-known/oauth-protected-resource')) {
      const origJson = res.json.bind(res);
      (res as any).json = (body: any) => {
        if (body && Array.isArray(body.authorization_servers)) {
          body.authorization_servers = [config.issuer, ...body.authorization_servers.filter((s: unknown) => s !== config.issuer)];
          body.scopes_supported = config.scopes;
        }
        return origJson(body);
      };
    }
    next();
  };
}

/**
 * Mount the protected-resource metadata patch. Called by mountOAuth before the SDK auth router, so the patch sees the
 * SDK's document. With OIDC off or not advertised, nothing is mounted.
 */
export function mountExternalOidc(app: Express, ctx: ServeHttpContext): void {
  const oidc = ctx.externalOidc;
  if (oidc && oidc.config.advertise) app.use(prmPatch(oidc, new URL(ctx.resourceMetadataUrl).pathname));
}
