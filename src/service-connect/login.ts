/**
 * The owner's OAuth login to a service, saved in the credential vault, and its
 * removal. The service names its own sign-in server; every address it hands
 * out goes through the same address check as a call.
 */
import { randomBytes } from 'node:crypto';
import { discoverOAuthServerInfo, exchangeAuthorization, registerClient, selectClientAuthMethod, selectResourceURL, startAuthorization, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { isCredentialError } from '../core/creds/errors.ts';
import { startLoopback } from '../core/creds/redirect.ts';
import { credentialId, grantGeneration, type CredentialEntry, type FileVaultBackend, type ServiceLogin } from '../core/creds/vault.ts';
import { OperationError } from '../core/ops/contract.ts';
import { assertServiceAddress, neverSent, serviceFetch } from './address.ts';
import { assertAccount } from './grants.ts';
import { ownerRefusal } from './refusal.ts';
import { clientInformation, tokenEndpoint, tokenFields, type ServiceAccount } from './tokens.ts';

export interface LoginOptions {
  scope?: string;
  clientId?: string;
  /** Shows the owner the sign-in page; returns a pasted code when the browser is on another computer. */
  signIn(url: URL, redirect: { code: Promise<string>; state: string }): Promise<string>;
}

const loginRefused = (service: ServiceAccount, why: string, ask: string) => ownerRefusal('service_login_failed', `Could not log in to ${service.name}: ${why}. Nothing was saved.`, ask);

/** Says what went wrong without repeating a server's text, which could hold a code or a token. */
function explained(e: unknown, service: ServiceAccount): Error {
  if (e instanceof OperationError) return e;
  if (neverSent(e)) return ownerRefusal('service_address_refused', `GBrain can't safely reach ${service.name} or its sign-in server: ${(e as Error).message}. Nothing was saved.`, `Ask the owner to check the address of ${service.name}.`);
  const why = isCredentialError(e) ? `the sign-in stopped (${e.code})` : e instanceof OAuthError ? `its sign-in server answered ${e.errorCode}` : 'its sign-in server gave no usable answer';
  return loginRefused(service, why, 'Ask the owner to try the login again.');
}

export async function login(vault: FileVaultBackend, service: ServiceAccount, opts: LoginOptions): Promise<CredentialEntry> {
  assertAccount(service.account);
  try {
    return await signInAndSave(vault, service, opts);
  } catch (e) {
    throw explained(e, service);
  }
}

async function signInAndSave(vault: FileVaultBackend, service: ServiceAccount, opts: LoginOptions): Promise<CredentialEntry> {
  const id = credentialId(service.name, service.account);
  const existing = await vault.get(id);
  if (existing && !existing.meta.service_login) {
    throw loginRefused(service, `${id} already holds a key or login that GBrain Connect didn't make`, `Use another account name, or remove it first with gbrain creds remove ${id}.`);
  }
  const fetchFn = serviceFetch(service.url);
  const info = await discoverOAuthServerInfo(service.url, { fetchFn });
  const server = info.authorizationServerMetadata;
  if (!server) throw loginRefused(service, 'it offers no OAuth sign-in', `Save a key instead: gbrain creds set ${service.name} --account ${service.account} --kind bearer --stdin`);
  assertServiceAddress(server.authorization_endpoint, service.url);
  assertServiceAddress(server.token_endpoint, service.url);
  if (!opts.clientId && !server.registration_endpoint) {
    throw loginRefused(service, "it doesn't register new apps by itself", 'Create an app at the service, then pass its ID with --client-id.');
  }

  const state = randomBytes(32).toString('base64url');
  const listener = startLoopback({ state });
  try {
    const redirect = listener.redirectUri;
    const client = opts.clientId ? { client_id: opts.clientId } : await registerClient(info.authorizationServerUrl, {
      metadata: server, fetchFn, ...(opts.scope ? { scope: opts.scope } : {}),
      clientMetadata: { client_name: 'GBrain Connect', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    });
    const resource = await selectResourceURL(service.url, {} as OAuthClientProvider, info.resourceMetadata);
    const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, {
      metadata: server, clientInformation: client, redirectUrl: redirect, state, ...(opts.scope ? { scope: opts.scope } : {}), ...(resource ? { resource } : {}),
    });
    const code = await opts.signIn(authorizationUrl, { code: listener.codePromise, state });
    const tokens = await exchangeAuthorization(info.authorizationServerUrl, {
      metadata: server, clientInformation: client, authorizationCode: code, codeVerifier, redirectUri: redirect, fetchFn, ...(resource ? { resource } : {}),
    });
    const now = new Date().toISOString();
    const revocation = 'revocation_endpoint' in server && typeof server.revocation_endpoint === 'string' ? server.revocation_endpoint : undefined;
    const serviceLogin: ServiceLogin = {
      service_url: service.url, token_endpoint: server.token_endpoint,
      ...(server.token_endpoint_auth_methods_supported ? { token_endpoint_auth_methods: server.token_endpoint_auth_methods_supported } : {}),
      ...(revocation ? { revocation_endpoint: revocation } : {}), ...(resource ? { resource: resource.href } : {}),
    };
    const granted = tokens.scope ?? opts.scope;
    return await vault.commitGrant({
      expectedGeneration: grantGeneration(existing),
      client: { provider: service.name, account: service.account, client_id: client.client_id, client_secret: ('client_secret' in client ? client.client_secret : undefined) ?? '', created_at: now },
      entry: {
        id, provider: service.name, kind: 'oauth2', client_ref: 'byo', secret: tokenFields(tokens),
        meta: { account: service.account, client_id: client.client_id, connected_at: now, ...(granted ? { scopes: granted.split(' ').filter(Boolean) } : {}), service_login: serviceLogin },
      },
    });
  } finally {
    listener.close();
  }
}

/** Removes the login here first, then asks the service to end it. `ended` says whether the service confirmed that. */
export async function logout(vault: FileVaultBackend, name: string, account: string): Promise<{ removed: boolean; ended: boolean }> {
  const id = credentialId(name, account);
  const entry = await vault.get(id);
  if (!entry?.meta.service_login) return { removed: false, ended: false };
  const client = entry.meta.client_id ? await vault.getClientById(name, entry.meta.client_id, account) : null;
  const { removed } = await vault.disconnectAccountWithEntry(id, name, account, true);
  const saved = removed?.meta.service_login;
  const token = removed?.secret.refresh_token ?? removed?.secret.access_token;
  if (!saved?.revocation_endpoint || !token || !client) return { removed: removed !== null, ended: false };
  const body = new URLSearchParams({ token, client_id: client.client_id });
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  if (client.client_secret) {
    const method = selectClientAuthMethod(clientInformation(client), tokenEndpoint(saved).token_endpoint_auth_methods_supported ?? []);
    if (method === 'client_secret_basic') headers.set('authorization', `Basic ${btoa(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`)}`);
    else body.set('client_secret', client.client_secret);
  }
  const answer = await serviceFetch(saved.service_url)(saved.revocation_endpoint, { method: 'POST', headers, body: body.toString() })
    .catch(() => null); // silent-read-ok: the login is already gone here; the caller tells the owner that the service did not confirm
  return { removed: true, ended: answer?.ok === true };
}
