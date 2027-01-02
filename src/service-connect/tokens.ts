/**
 * The secret for one call. A key or login goes only to the address the owner
 * saved it for. A saved key is used as it is. A login's access
 * token is renewed through the vault's own lease and generation check: two
 * agents renew it once, and a renewal that finishes after the owner removed or
 * replaced the login is thrown away.
 *
 * If the process dies between the service's answer and the write, a service
 * that replaces refresh tokens on every use has already dropped the old one,
 * and the owner has to log in again. Nothing on this side can close that gap.
 */
import { refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidClientError, InvalidGrantError, UnauthorizedClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationServerMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { isCredentialError } from '../core/creds/errors.ts';
import { credentialId, grantGeneration, isGrantVault, type CredentialEntry, type CredentialVault, type ProviderClientRecord, type ServiceLogin } from '../core/creds/vault.ts';
import { serviceFetch } from './address.ts';
import type { GrantedService } from './grants.ts';
import { agentRefusal, appSecretRefused, loginCommand, ownerRefusal } from './refusal.ts';

export type ServiceAccount = Pick<GrantedService, 'name' | 'url' | 'account'>;
/** An access token this close to its end is renewed first, so it doesn't run out during the call. */
const RENEW_BEFORE_MS = 60_000;

/** Longer than any real access token lives, and still a valid date. */
const MAX_LIFETIME_S = 10 * 365 * 86_400;

/** The fields of a token answer the vault keeps. Throws when there is no token in it. */
export function tokenFields(tokens: OAuthTokens) {
  if (tokens.access_token.trim() === '') throw new Error('the sign-in server sent an empty token');
  return {
    access_token: tokens.access_token.trim(),
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    expiry: tokens.expires_in === undefined ? undefined : new Date(Date.now() + Math.min(Math.max(tokens.expires_in, 0), MAX_LIFETIME_S) * 1000).toISOString(),
  };
}

/** What the SDK needs to address and authenticate a token request, from the vault instead of a new discovery. */
export function tokenEndpoint(login: ServiceLogin & { token_endpoint: string }): AuthorizationServerMetadata {
  return {
    issuer: login.token_endpoint, authorization_endpoint: login.token_endpoint, token_endpoint: login.token_endpoint, response_types_supported: ['code'],
    ...(login.token_endpoint_auth_methods ? { token_endpoint_auth_methods_supported: login.token_endpoint_auth_methods } : {}),
  };
}

export const clientInformation = (client: ProviderClientRecord) => ({ client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}) });

/** The sign-in server refused the app, not the person's login. */
export const appRefused = (e: unknown) => e instanceof InvalidClientError || e instanceof UnauthorizedClientError;

const notConnected = (s: ServiceAccount) =>
  ownerRefusal('service_not_connected', `No saved login or key for ${s.name}, account ${s.account}.`, `Ask the owner to connect ${s.name}.`, loginCommand(s.name, s.account));
const expired = (s: ServiceAccount) =>
  ownerRefusal('service_login_expired', `${s.name} no longer accepts the saved login or key for ${s.account}.`, `Ask the owner to log in to ${s.name} again, or to replace the saved key.`, loginCommand(s.name, s.account));

/**
 * `rejected` is a secret the service just refused: it is never handed out again. Spaces around a secret
 * never reach the service, so an answer repeats it without them, and it is handed out that way.
 */
export async function secretFor(vault: CredentialVault, service: ServiceAccount, rejected?: string): Promise<string> {
  const id = credentialId(service.name, service.account);

  function current(entry: CredentialEntry | null): { entry: CredentialEntry; usable?: string; login?: ServiceLogin } {
    if (!entry) throw notConnected(service);
    const login = entry.meta.service_login;
    if (login?.service_url !== service.url) {
      throw ownerRefusal('service_login_other_address', `The key or login saved for ${id} was not saved for ${service.url}, so it was not sent there.`, `Ask the owner to connect ${service.name} again at its current address.`, loginCommand(service.name, service.account));
    }
    if (entry.kind !== 'oauth2') {
      const key = entry.secret.token?.trim();
      if (!key) throw notConnected(service);
      if (key === rejected) throw expired(service);
      return { entry, usable: key };
    }
    const { expiry } = entry.secret;
    const token = entry.secret.access_token?.trim();
    const fresh = !expiry || Date.parse(expiry) - RENEW_BEFORE_MS > Date.now();
    return { entry, login, ...(token && token !== rejected && fresh ? { usable: token } : {}) };
  }

  const before = current(await vault.get(id));
  if (before.usable) return before.usable;
  if (!isGrantVault(vault) || !vault.leaseRefresh) throw expired(service);
  let release: () => void;
  try {
    release = await vault.leaseRefresh(id, grantGeneration(before.entry) ?? 0);
  } catch (e) {
    if (isCredentialError(e)) throw agentRefusal('service_unavailable', `Another agent is still renewing the login for ${service.name}, so the call was not sent.`, 'Try again in a minute.');
    throw e;
  }
  try {
    const now = current(await vault.get(id));
    if (now.usable) return now.usable;
    const { entry, login } = now;
    const client = entry.meta.client_id ? await vault.getClientById(service.name, entry.meta.client_id, service.account) : null;
    const endpoint = login?.token_endpoint;
    if (!login || !endpoint || client?.account !== service.account || !entry.secret.refresh_token) throw expired(service);
    let fields: ReturnType<typeof tokenFields>;
    try {
      fields = tokenFields(await refreshAuthorization(endpoint, {
        metadata: tokenEndpoint({ ...login, token_endpoint: endpoint }), clientInformation: clientInformation(client), refreshToken: entry.secret.refresh_token,
        ...(login.resource ? { resource: new URL(login.resource) } : {}), fetchFn: serviceFetch(service.url),
      }));
    } catch (e) {
      if (login.own_app && appRefused(e)) throw appSecretRefused(service, client.client_id, 'The call was not sent.');
      if (e instanceof InvalidGrantError || appRefused(e)) throw expired(service);
      throw agentRefusal('service_unavailable', `The login for ${service.name} could not be renewed right now, so the call was not sent.`, 'Try again later. Other services are not affected.');
    }
    try {
      await vault.casUpdateTokens(id, grantGeneration(entry) ?? 0, { secret: fields, meta: { last_refresh_ok_at: new Date().toISOString() } });
    } catch (e) {
      if (isCredentialError(e) && (e.code === 'not_connected' || e.code === 'vault_generation_changed')) throw notConnected(service);
      throw e;
    }
    return fields.access_token;
  } finally {
    release();
  }
}
