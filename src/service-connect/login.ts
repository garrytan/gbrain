/**
 * The owner's OAuth login to a service or a key for it, saved in the credential
 * vault, and its removal. The service names its own sign-in server; every address it hands
 * out goes through the same address check as a call.
 */
import { randomBytes } from 'node:crypto';
import { discoverOAuthServerInfo, exchangeAuthorization, registerClient, selectClientAuthMethod, selectResourceURL, startAuthorization, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { CredentialError, isCredentialError } from '../core/creds/errors.ts';
import { parsePastedRedirect, startLoopback } from '../core/creds/redirect.ts';
import { credentialId, grantGeneration, type CredentialEntry, type FileVaultBackend, type ServiceLogin } from '../core/creds/vault.ts';
import { OperationError } from '../core/ops/contract.ts';
import { neverSent, resolveServiceAddress, serviceFetch } from './address.ts';
import { assertAccount, readRules } from './grants.ts';
import { appSecretRefused, ownerRefusal } from './refusal.ts';
import { appRefused, clientInformation, tokenFields, type ServiceAccount } from './tokens.ts';

interface AppOptions {
  scope?: string;
  /** The app the owner made at the service, for one that registers none by itself. */
  clientId?: string;
  clientSecret?: string;
}
export interface LoginOptions extends AppOptions {
  /** The return address the owner's app is registered with. Nothing listens there, so the owner pastes the answer. */
  redirect?: string;
  /** Shows the owner the sign-in page and returns the code: the one that arrives, or `pasted` when the browser is on another computer. `codeGoesTo` is the host that receives it. */
  signIn(url: URL, answer: { code: Promise<string>; pasted: (text: string) => string; codeGoesTo: string }): Promise<string>;
}

const loginRefused = (service: ServiceAccount, why: string, ask: string) => ownerRefusal('service_login_failed', `Could not log in to ${service.name}: ${why}. Nothing was saved.`, ask);

/**
 * Logins and keys are saved only where the vault encrypts them, unless the owner of
 * this computer agreed to save them without encryption. The variable is for the
 * tests and opens only a made-up service on this computer.
 */
export async function assertMaySave(vault: FileVaultBackend, service: ServiceAccount): Promise<void> {
  if (process.env.GBRAIN_TEST_SERVICE_LOGINS === 'made-up-services-only' && new URL(service.url).protocol === 'http:') return;
  if (readRules().unencrypted_logins_allowed_at || await vault.encrypted()) return;
  throw ownerRefusal('service_login_not_enabled', "Saved keys and logins aren't encrypted on this computer, so GBrain saves none for a service. Nothing was saved.", 'Ask the owner to set up encryption with gbrain custody init, or to accept saving without it by running gbrain services allow-unencrypted in a terminal on this computer.');
}

/** Says what went wrong without repeating a server's text, which could hold a code or a token. */
function explained(e: unknown, service: ServiceAccount): Error {
  if (e instanceof OperationError) return e;
  if (neverSent(e)) return ownerRefusal('service_address_refused', `GBrain can't safely reach ${service.name} or its sign-in server: ${(e as Error).message}. Nothing was saved.`, `Ask the owner to check the address of ${service.name}.`);
  const why = isCredentialError(e) ? `the sign-in stopped (${e.code})` : e instanceof OAuthError ? `its sign-in server answered ${e.errorCode}` : 'its sign-in server gave no usable answer';
  return loginRefused(service, why, 'Ask the owner to try the login again.');
}

export async function login(vault: FileVaultBackend, service: ServiceAccount, opts: LoginOptions): Promise<CredentialEntry> {
  await assertMaySave(vault, service);
  assertAccount(service.account);
  try {
    return await signInAndSave(vault, service, opts);
  } catch (e) {
    throw explained(e, service);
  }
}

/** The place for this account's key or login. Something another part of GBrain saved there is never replaced. */
async function slotFor(vault: FileVaultBackend, service: ServiceAccount): Promise<{ id: string; existing: CredentialEntry | null }> {
  const id = credentialId(service.name, service.account);
  const existing = await vault.get(id);
  if (existing && !existing.meta.service_login) {
    throw loginRefused(service, `${id} already holds a key or login that GBrain Connect didn't save`, `Use another account name, or remove it first with gbrain creds remove ${id}.`);
  }
  return { id, existing };
}

/** Save a key the owner made at the service. Like a login, it goes only to the address it is saved for. */
export async function saveKey(vault: FileVaultBackend, service: ServiceAccount, key: string): Promise<CredentialEntry> {
  await assertMaySave(vault, service);
  assertAccount(service.account);
  const { id, existing } = await slotFor(vault, service);
  return vault.commitGrant({ expectedGeneration: grantGeneration(existing), entry: { id, provider: service.name, kind: 'bearer', client_ref: 'byo', secret: { token: key },
    meta: { account: service.account, connected_at: new Date().toISOString(), service_login: { service_url: service.url } } } });
}

/** A sign-in on its way: the owner's browser is at the service, and the code comes back to the address it was started with. */
export interface OpenLogin {
  url: URL;
  /** The host the code is sent to. */
  codeGoesTo: string;
  /** Exchanges the code and saves the login. Until then nothing saved before is touched. */
  finish(code: string): Promise<CredentialEntry>;
}
/** The service's sign-in server is known and safe to reach; nothing has been registered yet. */
interface FoundServer {
  state: string;
  issuerMatches(iss: string | null): boolean;
  open(redirect: string): Promise<OpenLogin>;
}

/** The first half of a login for a page: it takes the service's answer at its own address and brings it to `finish`. */
export async function startLogin(vault: FileVaultBackend, service: ServiceAccount, redirect: string, opts: AppOptions): Promise<{ state: string; url: URL; codeGoesTo: string; finish(code: string, iss: string | null): Promise<CredentialEntry> }> {
  await assertMaySave(vault, service);
  assertAccount(service.account);
  try {
    const found = await findServer(vault, service, opts);
    const opened = await found.open(redirect);
    return {
      state: found.state, url: opened.url, codeGoesTo: opened.codeGoesTo,
      finish: async (code, iss) => {
        try {
          if (!found.issuerMatches(iss)) throw new CredentialError('state_mismatch');
          return await opened.finish(code);
        } catch (e) {
          throw explained(e, service);
        }
      },
    };
  } catch (e) {
    throw explained(e, service);
  }
}

async function signInAndSave(vault: FileVaultBackend, service: ServiceAccount, opts: LoginOptions): Promise<CredentialEntry> {
  const { state, issuerMatches, open } = await findServer(vault, service, opts);
  const pasted = (text: string) => {
    const answer = parsePastedRedirect(text, state);
    if (answer.state !== state || !issuerMatches(answer.iss)) throw new CredentialError('state_mismatch');
    return answer.code;
  };
  const listener = startLoopback({ state, issuerMatches });
  try {
    const { url, codeGoesTo, finish } = await open(opts.redirect ?? listener.redirectUri);
    return await finish(await opts.signIn(url, { code: listener.codePromise, pasted, codeGoesTo }));
  } finally {
    listener.close();
  }
}

/**
 * The owner's own app: the one given now, or the one this account's login was made with.
 * A saved secret goes only to the service and the sign-in server it was saved for.
 */
async function ownApp(vault: FileVaultBackend, service: ServiceAccount, existing: CredentialEntry | null, tokenEndpoint: string, given: AppOptions): Promise<{ client_id: string; client_secret?: string } | null> {
  const login = existing?.meta.service_login;
  const savedId = ownAppOf(existing);
  const useSaved = given.clientSecret === undefined && (given.clientId === undefined || given.clientId === savedId);
  if (savedId && useSaved && login?.service_url === service.url && login.token_endpoint === tokenEndpoint) {
    const client = await vault.getClientById(service.name, savedId, service.account);
    if (client?.account === service.account) return clientInformation(client);
  }
  return given.clientId ? { client_id: given.clientId, ...(given.clientSecret ? { client_secret: given.clientSecret } : {}) } : null;
}

/** The ID of the app the owner made for this login, or null. The ID is not a secret. */
export const ownAppOf = (entry: CredentialEntry | null): string | null => (entry?.meta.service_login?.own_app && entry.meta.client_id) || null;

async function findServer(vault: FileVaultBackend, service: ServiceAccount, opts: AppOptions): Promise<FoundServer> {
  const { id, existing } = await slotFor(vault, service);
  const fetchFn = serviceFetch(service.url);
  const info = await discoverOAuthServerInfo(service.url, { fetchFn });
  const server = info.authorizationServerMetadata;
  if (!server) throw loginRefused(service, 'it offers no OAuth sign-in', `Save a key instead: gbrain services login ${service.name} --account ${service.account} --key-stdin`);
  if (server.issuer.replace(/\/$/, '') !== String(info.authorizationServerUrl).replace(/\/$/, '')) {
    throw loginRefused(service, 'its sign-in server names itself differently from the address the service gave', 'Ask the service about its sign-in setup.');
  }
  if (!server.code_challenge_methods_supported?.includes('S256')) {
    throw loginRefused(service, "its sign-in server doesn't say that it protects the login code (PKCE)", `Save a key instead: gbrain services login ${service.name} --account ${service.account} --key-stdin`);
  }
  // Before the browser opens: these pages are the service's choice, and the browser can reach this computer's own network.
  for (const address of [server.authorization_endpoint, server.token_endpoint]) await resolveServiceAddress(address, service.url);
  const own = await ownApp(vault, service, existing, server.token_endpoint, opts);
  if (!own && !server.registration_endpoint) {
    throw loginRefused(service, "it doesn't register new apps by itself, and no app of yours is saved for it", 'Create an app at the service, then pass its ID with --client-id and its secret with --client-secret-stdin.');
  }

  const state = randomBytes(32).toString('base64url');
  // A service could send the owner to someone else's sign-in page and collect the code itself; `iss` names who really answered.
  const saysIssuer = (server as { authorization_response_iss_parameter_supported?: unknown }).authorization_response_iss_parameter_supported === true;
  const issuerMatches = (iss: string | null) => iss === null ? !saysIssuer : iss === server.issuer;

  const open = async (redirect: string): Promise<OpenLogin> => {
    let refused = false;
    const client = own ?? await registerClient(info.authorizationServerUrl, {
      metadata: server, fetchFn: async (url, init) => { const res = await fetchFn(url, init); refused = [400, 401, 403, 422].includes(res.status); return res; }, ...(opts.scope ? { scope: opts.scope } : {}),
      clientMetadata: { client_name: 'GBrain Connect', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    }).catch((e: unknown) => {
      if (!refused) throw e;
      throw ownerRefusal('service_app_refused', `${service.name} doesn't accept GBrain as an app that returns to ${new URL(redirect).origin}. Nothing was saved.`, `Ask ${service.name} which apps it accepts, or create one there and pass its ID with --client-id and its secret with --client-secret-stdin.`);
    });
    const resource = await selectResourceURL(service.url, {} as OAuthClientProvider, info.resourceMetadata);
    const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, {
      metadata: server, clientInformation: client, redirectUrl: redirect, state, ...(opts.scope ? { scope: opts.scope } : {}), ...(resource ? { resource } : {}),
    });
    return { url: authorizationUrl, codeGoesTo: new URL(server.token_endpoint).host, finish: code => exchange(redirect, client, resource, codeVerifier, code) };
  };

  const exchange = async (redirect: string, client: { client_id: string; client_secret?: string }, resource: URL | undefined, codeVerifier: string, code: string): Promise<CredentialEntry> => {
    await assertMaySave(vault, service);
    const tokens = await exchangeAuthorization(info.authorizationServerUrl, {
      metadata: server, clientInformation: client, authorizationCode: code, codeVerifier, redirectUri: redirect, fetchFn, ...(resource ? { resource } : {}),
    }).catch((e: unknown) => { throw own && appRefused(e) ? appSecretRefused(service, own.client_id, 'Nothing was saved.') : e; });
    const now = new Date().toISOString();
    const revocation = 'revocation_endpoint' in server && typeof server.revocation_endpoint === 'string' ? server.revocation_endpoint : undefined;
    const serviceLogin: ServiceLogin = {
      service_url: service.url, token_endpoint: server.token_endpoint,
      ...(server.token_endpoint_auth_methods_supported ? { token_endpoint_auth_methods: server.token_endpoint_auth_methods_supported } : {}),
      ...(revocation ? { revocation_endpoint: revocation } : {}), ...(resource ? { resource: resource.href } : {}), ...(own ? { own_app: true as const } : {}),
    };
    const granted = tokens.scope ?? opts.scope;
    await assertMaySave(vault, service);
    return await vault.commitGrant({
      expectedGeneration: grantGeneration(existing),
      client: { provider: service.name, account: service.account, client_id: client.client_id, client_secret: client.client_secret ?? '', created_at: now },
      entry: {
        id, provider: service.name, kind: 'oauth2', client_ref: 'byo', secret: tokenFields(tokens),
        meta: { account: service.account, client_id: client.client_id, connected_at: now, ...(granted ? { scopes: granted.split(' ').filter(Boolean) } : {}), service_login: serviceLogin },
      },
    });
  };

  return { state, issuerMatches, open };
}

/** Removes the login here first, then asks the service to end it. `ended` says whether the service confirmed that. */
export async function logout(vault: FileVaultBackend, name: string, account: string): Promise<{ removed: boolean; ended: boolean }> {
  const id = credentialId(name, account);
  const entry = await vault.get(id);
  if (!entry?.meta.service_login) return { removed: false, ended: false };
  const client = entry.meta.client_id ? await vault.getClientById(name, entry.meta.client_id, account) : null;
  // The generation makes this refuse if something else was saved here since it was read.
  const { removed } = await vault.disconnectAccountWithEntry(id, name, account, 'account', grantGeneration(entry));
  const saved = removed?.meta.service_login;
  const token = removed?.secret.refresh_token ?? removed?.secret.access_token;
  if (!saved?.revocation_endpoint || !saved.token_endpoint || !token || client?.account !== account) return { removed: removed !== null, ended: false };
  const body = new URLSearchParams({ token, client_id: client.client_id });
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  if (client.client_secret) {
    const method = selectClientAuthMethod(clientInformation(client), saved.token_endpoint_auth_methods ?? []);
    if (method === 'client_secret_basic') headers.set('authorization', `Basic ${btoa(`${client.client_id}:${client.client_secret}`)}`); // spelled as in the SDK's token requests, which this service accepted
    else body.set('client_secret', client.client_secret);
  }
  const answer = await serviceFetch(saved.service_url)(saved.revocation_endpoint, { method: 'POST', headers, body: body.toString() })
    .catch(() => null); // silent-read-ok: the login is already gone here; the caller tells the owner that the service did not confirm
  return { removed: true, ended: answer?.ok === true };
}
