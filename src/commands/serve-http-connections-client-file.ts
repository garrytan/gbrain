/**
 * The "Web application" client file Google gives the owner for one account,
 * for a page that takes Google's return at its own address.
 *
 * It stays in memory until a sign-in with it succeeds. The vault holds one
 * client per account, so writing it on arrival would cut off a login that
 * still renews with the old one; completeOAuth writes both together.
 */
import { ConnectionProblemError, buildProblemDetails } from '../core/creds/problem-details.ts';
import { GOOGLE_PROVIDER, parseWebClientJson } from '../core/creds/providers/google.ts';
import type { ProviderClientRecord } from '../core/creds/vault.ts';
import { CONNECTIONS_API_VERSION, parseConnectionId, parseOptionalHttpUrl } from './serve-http-connections-model.ts';

const KEPT_MS = 60 * 60_000;

/** Where Google sends the owner back to: the page's address, or this server's own callback. */
export function oauthRedirectUri(body: Record<string, unknown>, provider: string, issuerUrl: URL, correlationId: string): string {
  return parseOptionalHttpUrl(body.redirect_uri, 'redirect_uri', correlationId) ?? new URL(`/oauth/callback/${provider}`, issuerUrl).toString();
}

function assertRegistered(registered: string[], redirectUri: string, correlationId: string): void {
  if (registered.includes(redirectUri)) return;
  throw new ConnectionProblemError(buildProblemDetails({
    code: 'OAUTH_REDIRECT_NOT_REGISTERED',
    detail: `The client file does not list ${redirectUri} under its redirect URIs, so Google would refuse the sign-in.`,
    upstream: GOOGLE_PROVIDER,
    correlationId,
  }));
}

export class UploadedClients {
  private readonly files = new Map<string, { record: ProviderClientRecord; redirectUris: string[]; expiresAt: number }>();

  constructor(private readonly issuerUrl: URL, private readonly now: () => number) {}

  save(rawId: string, body: Record<string, unknown>, correlationId: string, secretsOut: string[]) {
    const { provider, account, credentialId } = parseConnectionId(rawId, correlationId);
    if (provider !== GOOGLE_PROVIDER) {
      throw new ConnectionProblemError(buildProblemDetails({ code: 'OAUTH_NOT_SUPPORTED', detail: `Provider "${provider}" does not take an OAuth client file.`, upstream: provider, correlationId }));
    }
    const file = parseWebClientJson(body.client_json);
    if (!file) {
      throw new ConnectionProblemError(buildProblemDetails({
        code: 'OAUTH_CLIENT_FILE_INVALID',
        detail: 'client_json must be the JSON file of a Google OAuth client of type "Web application", with its client ID and secret.',
        upstream: provider,
        correlationId,
      }));
    }
    const { client_id, client_secret, redirect_uris } = file;
    secretsOut.push(client_secret);
    const redirectUri = oauthRedirectUri(body, provider, this.issuerUrl, correlationId);
    assertRegistered(redirect_uris, redirectUri, correlationId);
    const nowMs = this.now();
    const expiresAt = nowMs + KEPT_MS;
    this.files.set(credentialId, {
      record: { provider, client_id, client_secret, created_at: new Date(nowMs).toISOString(), account, mode: 'personal', application: 'web' },
      redirectUris: redirect_uris,
      expiresAt,
    });
    return {
      api_version: CONNECTIONS_API_VERSION,
      credential_id: credentialId,
      provider,
      client_id,
      redirect_uri: redirectUri,
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  /** The client the owner sent for this account, unless `clientId` asks for another one. */
  forSignIn(credentialId: string, redirectUri: string, clientId: string | undefined, correlationId: string): ProviderClientRecord | undefined {
    for (const [id, f] of this.files) if (f.expiresAt <= this.now()) this.files.delete(id);
    const file = this.files.get(credentialId);
    if (!file || (clientId && file.record.client_id !== clientId)) return undefined;
    assertRegistered(file.redirectUris, redirectUri, correlationId);
    return file.record;
  }

  /** Forgets the account's file; with `used`, only if a newer one hasn't replaced it. */
  drop(credentialId: string, used?: ProviderClientRecord): void {
    if (!used || this.files.get(credentialId)?.record === used) this.files.delete(credentialId);
  }
}
