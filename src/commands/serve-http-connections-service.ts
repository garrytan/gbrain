/**
 * Outbound connection vault & connector service for /admin/api/v1/connections/*.
 *
 * Reuses GBrain's existing credential stores (FileVaultBackend +
 * ~/.gbrain/connectors/<provider>.json) with zero second vault and zero schema
 * migrations. Every mutation runs under cross-process non-blocking async file
 * locking and enforces secret redaction across responses, errors, and logs.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { settleSavedKeyModels } from '../core/ai/gateway.ts';
import { checkProviderKey } from '../core/ai/provider-key-check.ts';
import { keyInConfigFile } from '../core/ai/provider-env.ts';
import { otherKeyInUseNotice, providerKeyReport, savedKeyWarning } from '../core/ai/saved-key-report.ts';
import { ALL_SAVED_KEY_PROVIDERS, isProviderKeyId, savedKeyId, SAVED_KEY_PROVIDERS } from '../core/ai/saved-provider-keys.ts';
import { DEFAULT_GITHUB_TOKEN_ENV, type RepoAccess } from '../core/github-saved-key.ts';
import { setGitHubSource, sourcesOnce, withGitHubSources } from './serve-http-connections-github.ts';
import type { BrainEngine } from '../core/engine.ts';
import { ConnectorClient, probeFailure, type ConnectorFetch } from '../core/connectors/client.ts';
import { withRequestConfigSnapshot } from '../core/config-snapshot.ts';
import {
  commitConnectorCredentialAsync,
  savedOnlyEncrypted,
  connectorSignInWorked,
  connectorEnvVarNames,
  deleteCredentialAsync,
  listConnectorAccounts,
  loadCredential,
  readableCopies,
  savedSignIn,
  takeOverSignIn,
} from '../core/connectors/credentials.ts';
import { getConnectorProvider } from '../core/connectors/registry.ts';
import {
  isTokenProviderName,
  type ConnectorCredential,
  type CredentialProviderName,
} from '../core/connectors/types.ts';
import { ONEPASSWORD_PROVIDER } from '../core/creds/onepassword.ts';
import {
  ConnectionProblemError,
  buildProblemDetails,
  formatSafeConnectionLog,
  normalizeConnectionError,
} from '../core/creds/problem-details.ts';
import {
  GOOGLE_BASE_SCOPES,
  GOOGLE_PROVIDER,
  GOOGLE_SERVICE_SCOPES,
  GoogleTokenProvider,
  assertIngestOnly,
  buildAuthUrl,
  effectiveScopes,
  exchangeCode,
  fetchSendAsAliases,
  generatePkce,
  proveGrantIdentity,
  type FetchImpl,
} from '../core/creds/providers/google.ts';
import {
  CHAT_LOGIN_PROVIDER,
  OAUTH_MANAGED_PROVIDERS,
  validateSecretValue,
} from '../core/creds/redact.ts';
import {
  FileVaultBackend,
  grantGeneration,
  isGrantVault,
  type CredentialEntry,
  type CredentialKind,
  type CredentialVault,
  type ProviderClientRecord,
} from '../core/creds/vault.ts';
import { ACCOUNT_NEEDS_NEWER_GBRAIN } from '../core/meetings/source-config.ts';
import { meetingProvider } from '../core/meetings/providers/index.ts';
import { slackApi } from '../core/slack/client.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { loadAllSources, parseSourceConfig } from '../core/sources-load.ts';
import { safeHexEqual } from '../core/timing-safe.ts';
import { assertNever } from '../core/types.ts';
import { VERSION } from '../version.ts';
import {
  CONNECTIONS_API_VERSION,
  CONNECTIONS_CONTRACT_SCHEMA_VERSION,
  CONNECTOR_STORE_PROVIDERS,
  DEFAULT_COMPLETION_TICKET_TTL_MS,
  DEFAULT_OAUTH_STATE_TTL_MS,
  GOOGLE_REVOKE_URL,
  MAX_PENDING_FLOWS,
  MAX_PENDING_TICKETS,
  PROVIDER_MANUAL_REVOKE_URLS,
  buildConnectorConnectionRecord,
  buildVaultConnectionRecord,
  collectConnectorSecrets,
  collectVaultEntrySecrets,
  connectorKindFromStrategy,
  detectEnvShadow,
  hashSessionId,
  isApiTokenConnectorProvider,
  isConnectorStoreProvider,
  parseConnectionId,
  parseExpectedGeneration,
  parseOptionalHttpUrl,
  parseOptionalSameOriginReturnUrl,
  type ConnectionKind,
  type ConnectionRecord,
  type ConnectionSource,
  type ConnectionStatus,
  type ConnectionStore,
  type ConnectionsServiceDeps,
  type KeyTested,
  type ParsedConnectionId,
  type PendingCompletionTicket,
  type PendingOAuthFlow,
  type ProviderRow,
  type SecretProbeOutcome,
} from './serve-http-connections-model.ts';
import { parseOwnerDetails } from './serve-http-owner-details.ts';
import { UploadedClients, oauthRedirectUri } from './serve-http-connections-client-file.ts';
import { testGoogleServices, type TestedGoogleService } from './serve-http-connections-google-test.ts';

export {
  CONNECTIONS_API_VERSION,
  CONNECTIONS_CONTRACT_SCHEMA_VERSION,
  hashSessionId,
  isConnectorStoreProvider,
  parseConnectionId,
  type ConnectionKind,
  type ConnectionRecord,
  type ConnectionSource,
  type ConnectionStatus,
  type ConnectionStore,
  type ConnectionsServiceDeps,
  type ParsedConnectionId,
  type SecretProbeOutcome,
};

const PROVIDER_NAMES: ReadonlyArray<readonly [string, string]> = [
  ...ALL_SAVED_KEY_PROVIDERS.map((p) => [p.provider, p.name] as const),
  ['google', 'Google'], ['slack', 'Slack'], ['fireflies', 'Fireflies'], ['chatgpt', 'ChatGPT'], ['claude', 'Claude'], ['perplexity', 'Perplexity'], ['imessage', 'iMessage'],
];

/** The names under which a connector's sign-ins are saved. */
const signInsOf = (provider: CredentialProviderName, gbrainHome?: string): string[] => listConnectorAccounts(provider, gbrainHome).map(saved => saved.account);

/** The source setting that names a source's own token variable. */
const OWN_KEY_FIELDS: Readonly<Record<string, { key: string; provider?: true }>> = {
  slack: { key: 's_token_env' }, fireflies: { key: 'm_token_env', provider: true }, imessage: { key: 'i_token_env' }, google: { key: 'g_token_env' }, github: { key: 'gh_token_env' },
};

export class ConnectionsService {
  readonly vault: CredentialVault;
  private readonly gbrainHome?: string;
  private readonly engine?: BrainEngine;
  private readonly issuerUrl: URL;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: FetchImpl;
  private readonly probeSecretHook?: ConnectionsServiceDeps['probeSecret'];
  private readonly probeConnectionHook?: ConnectionsServiceDeps['probeConnection'];
  private readonly now: () => number;
  private readonly log: (entry: string) => void;
  private readonly hmacSecret: Buffer;
  private readonly oauthStateTtlMs: number;
  private readonly completionTicketTtlMs: number;
  private readonly pendingFlows = new Map<string, PendingOAuthFlow>();
  private readonly pendingTickets = new Map<string, PendingCompletionTicket>();
  readonly clientFiles: UploadedClients;

  constructor(deps: ConnectionsServiceDeps) {
    this.gbrainHome = deps.gbrainHome;
    this.vault = deps.vault ?? new FileVaultBackend(
      deps.gbrainHome ? `${deps.gbrainHome}/.gbrain/credentials.json` : undefined,
    );
    this.engine = deps.engine;
    this.issuerUrl = deps.issuerUrl;
    this.env = deps.env ?? process.env;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.probeSecretHook = deps.probeSecret;
    this.probeConnectionHook = deps.probeConnection;
    this.now = deps.now ?? (() => Date.now());
    this.clientFiles = new UploadedClients(this.issuerUrl, this.now);
    this.log = deps.log ?? ((line) => { console.error(line); });
    this.hmacSecret = randomBytes(32);
    this.oauthStateTtlMs = deps.oauthStateTtlMs ?? DEFAULT_OAUTH_STATE_TTL_MS;
    this.completionTicketTtlMs = deps.completionTicketTtlMs ?? DEFAULT_COMPLETION_TICKET_TTL_MS;
  }

  private signToken(kind: 'state' | 'ticket', nonce: string): string {
    const sig = createHmac('sha256', this.hmacSecret).update(kind).update('\0').update(nonce).digest('hex');
    return `${nonce}.${sig}`;
  }

  private verifySignedToken(kind: 'state' | 'ticket', token: string): string | null {
    const dot = token.indexOf('.');
    if (dot <= 0 || dot === token.length - 1 || token.indexOf('.', dot + 1) !== -1) return null;
    const nonce = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!/^[a-f0-9]{48}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(sig)) return null;
    const expected = createHmac('sha256', this.hmacSecret).update(kind).update('\0').update(nonce).digest('hex');
    return safeHexEqual(sig, expected) ? nonce : null;
  }

  private sweepExpiredState(nowMs: number): void {
    for (const [k, v] of this.pendingFlows) {
      if (v.expiresAt <= nowMs) this.pendingFlows.delete(k);
    }
    while (this.pendingFlows.size >= MAX_PENDING_FLOWS) {
      const oldest = this.pendingFlows.keys().next().value;
      if (oldest === undefined) break;
      this.pendingFlows.delete(oldest);
    }
    for (const [k, v] of this.pendingTickets) {
      if (v.expiresAt <= nowMs) this.pendingTickets.delete(k);
    }
    while (this.pendingTickets.size >= MAX_PENDING_TICKETS) {
      const oldest = this.pendingTickets.keys().next().value;
      if (oldest === undefined) break;
      this.pendingTickets.delete(oldest);
    }
  }

  /** The check a key must pass to go first. */
  private async runProviderKeyProbe(provider: string, secret: string): Promise<SecretProbeOutcome> {
    const check = await checkProviderKey(provider, secret, this.fetchImpl);
    if (check.ok) return check;
    return { ok: false, detail: check.detail, notConfirmed: check.why === 'unclear', rateLimited: check.why === 'busy', retryable: check.why === 'busy' || check.why === 'unreachable', retryAfter: check.retryAfter };
  }

  private async runBuiltInSecretProbe(
    provider: string,
    kind: ConnectionKind,
    secret: string,
    existingCred?: { cookie?: string; accessToken?: string },
  ): Promise<SecretProbeOutcome | null> {
    if (isTokenProviderName(provider)) {
      const common = {
        token: secret,
        userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`,
        maxRequests: 3,
        deadlineAt: Date.now() + 20_000,
        fetchImpl: this.fetchImpl as unknown as ConnectorFetch,
      };
      switch (provider) {
        case 'fireflies': {
          const account = await meetingProvider(provider, common).probe();
          return { ok: true, accountId: account.userId, accountLabel: account.email ?? account.name };
        }
        case 'slack': {
          const account = await slackApi({ ...common, minDelayMs: 0 }).authTest();
          return { ok: true, accountId: account.teamId, accountLabel: account.team ?? account.teamId };
        }
        default: return assertNever(provider);
      }
    }
    const chatProv = getConnectorProvider(provider);
    if (chatProv) {
      const cred: ConnectorCredential = {
        provider: chatProv.name,
        strategy: 'browser-session',
        cookie: existingCred ? existingCred.cookie : (kind === 'browser_session' ? secret : undefined),
        accessToken: existingCred ? existingCred.accessToken : (kind !== 'browser_session' ? secret : undefined),
        savedAt: new Date(this.now()).toISOString(),
      };
      const client = new ConnectorClient({
        baseUrl: chatProv.baseUrl,
        fetchImpl: this.fetchImpl as unknown as ConnectorFetch,
        headers: () => chatProv.authHeaders(cred),
        refresh: chatProv.refreshAccessToken ? (c) => chatProv.refreshAccessToken!(cred, c) : undefined,
        requestTimeoutMs: 15_000,
        maxResponseBytes: 1_048_576,
        maxRequests: 3,
        deadlineAt: Date.now() + 20_000,
      });
      if (cred.cookie && chatProv.refreshAccessToken) {
        try {
          const minted = await chatProv.refreshAccessToken(cred, client);
          if (!minted) return { ok: false, detail: 'Session endpoint returned no access token.' };
        } catch (err) {
          const failed = probeFailure(err);
          return { ok: false, detail: failed.detail, rateLimited: failed.kind === 'rate_limited', retryable: failed.kind === 'network' || failed.kind === 'rate_limited' };
        }
      }
      const probed = await chatProv.probe(client);
      if (probed.ok) return { ok: true };
      return {
        ok: false,
        detail: probed.detail,
        rateLimited: probed.kind === 'rate_limited',
        retryable: probed.kind === 'network' || probed.kind === 'rate_limited',
      };
    }
    return null;
  }

  private async resolveGoogleClient(account: string, requestedClientId?: string): Promise<ProviderClientRecord | null> {
    if (isGrantVault(this.vault)) {
      if (requestedClientId) {
        const found = await this.vault.getClientById(GOOGLE_PROVIDER, requestedClientId, account);
        if (found?.account && found.account.toLowerCase() !== account.toLowerCase()) return null;
        return found;
      }
      const all = await this.vault.listClients(GOOGLE_PROVIDER);
      const acctMatch = all.find((c) => c.account === account.toLowerCase());
      if (acctMatch) return acctMatch;
      return all.findLast((c) => !c.account) ?? null;
    }
    return this.vault.getClient(GOOGLE_PROVIDER);
  }

  private async retainedSourcesForProvider(
    provider: string,
    credId: string,
    account: string,
  ): Promise<{ sources: string[]; degraded: boolean }> {
    if (!this.engine) return { sources: [], degraded: false };
    try {
      const sources = await loadAllSources(this.engine);
      const matched = sources
        .filter((s) => {
          if (s.archived) return false;
          const cfg = parseSourceConfig(s.config);
          const kind = typeof cfg.kind === 'string' ? cfg.kind : '';
          const cfgProvider = typeof cfg.provider === 'string' ? cfg.provider : '';
          const cfgCredId = typeof cfg.credential_id === 'string' ? cfg.credential_id : '';
          if (cfgCredId === credId) return true;
          if (provider === GOOGLE_PROVIDER) return kind === provider && String(cfg.g_account).toLowerCase() === account.toLowerCase();
          if (cfgProvider === provider || kind === provider) return true;
          return provider === 'fireflies' && kind === 'meetings';
        })
        .map((s) => s.id)
        .sort();
      return { sources: matched, degraded: false };
    } catch (err) {
      rethrowCapabilityRefusal(err);
      return { sources: [], degraded: true };
    }
  }

  async listConnections(filter?: { provider?: string; store?: ConnectionStore }): Promise<ConnectionRecord[]> {
    const nowMs = this.now();
    const out: ConnectionRecord[] = [];
    if (!filter?.store || filter.store === 'vault') {
      const metas = await this.vault.list(filter?.provider ? { provider: filter.provider } : undefined);
      for (const meta of metas) {
        if (meta.provider === ONEPASSWORD_PROVIDER || meta.provider === CHAT_LOGIN_PROVIDER) continue; // these have routes of their own
        const entry = await this.vault.get(meta.id);
        if (!entry || entry.secret.sign_in) continue;
        const shadow = detectEnvShadow(entry.provider, this.env);
        out.push(buildVaultConnectionRecord(entry, shadow, nowMs, Boolean(meta.refreshable)));
      }
    }
    if (!filter?.store || filter.store === 'connector') {
      for (const prov of CONNECTOR_STORE_PROVIDERS) {
        if (filter?.provider && filter.provider !== prov) continue;
        for (const account of new Set(['default', ...signInsOf(prov, this.gbrainHome)])) {
          const cred = loadCredential(prov, this.gbrainHome, account);
          const shadow = detectEnvShadow(prov, this.env, account);
          if (cred || shadow.shadowed) out.push(buildConnectorConnectionRecord(prov, cred, shadow, nowMs, account));
        }
      }
    }
    return out.sort((a, b) => a.credential_id.localeCompare(b.credential_id));
  }

  /** Every provider the page can offer, with the key each one uses now. The brain is asked for its settings once and for its sources once, not for each provider: with a busy database the page waited for every one of them. */
  async listProviders(filter?: { provider?: string; store?: ConnectionStore }): Promise<ProviderRow[]> {
    const read = () => Promise.all(PROVIDER_NAMES
      .filter(([provider]) => (!filter?.provider || filter.provider === provider) && (!filter?.store || (filter.store === 'connector') === isConnectorStoreProvider(provider)))
      .map(([provider]) => this.providerRow(provider)));
    const rows = await (this.engine ? withRequestConfigSnapshot(this.engine, read) : read());
    return rows.filter((row): row is ProviderRow => row !== null);
  }

  private async providerRow(provider: string): Promise<ProviderRow | null> {
    const name = PROVIDER_NAMES.find(([p]) => p === provider)?.[1];
    if (!name) return null;
    const ai = await providerKeyReport(provider, this.env, this.engine);
    if (ai) {
      const row: ProviderRow = { ...ai, input: 'api_key', saved_key_used: true, can_test: false, saved_key_encrypted: await this.encryptedFor(provider) && !keyInConfigFile(provider), sources_using_other_keys: await this.sourcesWithOwnKey(provider) };
      return provider === 'github' ? withGitHubSources(row, this.engine, this.env) : row;
    }
    const shadow = detectEnvShadow(provider, this.env);
    const connector = isConnectorStoreProvider(provider);
    const used = connector || provider === GOOGLE_PROVIDER;
    const saved = connector ? signInsOf(provider, this.gbrainHome).length > 0 : (await this.vault.list({ provider })).length > 0;
    return {
      provider,
      display_name: name,
      input: connector ? connectorKindFromStrategy(null, provider) : provider === GOOGLE_PROVIDER ? 'oauth2' : 'api_key',
      saved_key_used: used,
      can_test: used && provider !== 'imessage',
      saved_key_encrypted: await this.encryptedFor(provider),
      key_in_use: shadow.shadowed ? 'environment' : saved && used ? 'saved' : 'none',
      env_var_name: shadow.envVarName,
      saved_key: !saved ? 'none' : used ? 'on' : 'off',
      saved_key_note: !saved ? null
        : !used ? `Saved, but GBrain doesn't use saved ${name} keys yet.`
          : shadow.shadowed ? `Saved, but ${shadow.envVarName} is in use.` : null,
      saved_key_can_go_first: false, saved_key_first: false, fallback_key: 'none', fallback_env_var_name: null,
      used_for: [], background_jobs: [], sources: null, spending_limits: [],
      sources_using_other_keys: await this.sourcesWithOwnKey(provider),
    };
  }

  /** Whether the saved secrets of a provider are encrypted, now and from now on. A readable file of a sign-in counts until it is gone. */
  async encryptedFor(provider: string): Promise<boolean> {
    return this.vault instanceof FileVaultBackend && await this.vault.encrypted() && !(isConnectorStoreProvider(provider) && readableCopies(provider, this.gbrainHome).length > 0);
  }

  private async sourcesWithOwnKey(provider: string): Promise<ProviderRow['sources_using_other_keys']> {
    const field = OWN_KEY_FIELDS[provider];
    if (!this.engine || !field) return [];
    try {
      return (await sourcesOnce(this.engine)).flatMap((s) => {
        const cfg = parseSourceConfig(s.config);
        const name = cfg[field.key];
        return !s.archived && typeof name === 'string' && name.trim() && name !== ACCOUNT_NEEDS_NEWER_GBRAIN && !(provider === 'github' && name === DEFAULT_GITHUB_TOKEN_ENV) && (!field.provider || (cfg.m_provider ?? provider) === provider) ? [{ source_id: s.id, env_var_name: name.trim() }] : [];
      });
    } catch (err) { // silent-read-ok: null is the answer for "could not check", never an empty list
      rethrowCapabilityRefusal(err);
      return null;
    }
  }

  /** The running server already reads the new vault; this re-resolves the default models a new key makes available. */
  private async settleModels(): Promise<void> {
    if (this.engine) await settleSavedKeyModels(this.engine).catch((err) => this.log(formatSafeConnectionLog('models_resolve_failed', '-', err, [])));
  }

  /** Lets GBrain call a provider with its saved key, or stops that and keeps the key. */
  async setKeyUse(rawId: string, body: Record<string, unknown>, correlationId: string): Promise<{
    api_version: typeof CONNECTIONS_API_VERSION;
    credential_id: string;
    grant_generation: number;
    provider_row: ProviderRow | null;
    notice: string | null;
    needs_confirmation?: true;
    repositories?: RepoAccess[];
    confirm?: string;
  }> {
    const parsed = parseConnectionId(rawId, correlationId);
    if (!isProviderKeyId(parsed.credentialId) || !(this.vault instanceof FileVaultBackend) || typeof body.enabled !== 'boolean') {
      throw new ConnectionProblemError(buildProblemDetails({
        code: 'INVALID_REQUEST',
        detail: `This switch needs { "enabled": true } or { "enabled": false } and one of: ${ALL_SAVED_KEY_PROVIDERS.map((p) => `${p.provider}:default`).join(', ')}.`,
        correlationId,
      }));
    }
    const expected = body.enabled ? parseExpectedGeneration(body, correlationId) : undefined;
    const { entry, shown } = body.source_id === undefined
      ? { entry: await this.vault.setProviderKeyUse(parsed.credentialId, body.enabled, expected), shown: null }
      : await setGitHubSource(this.vault, this.engine, this.fetchImpl, { ...parsed, sourceId: body.source_id, enabled: body.enabled, confirm: body.confirm, expected, correlationId });
    if (!entry) {
      throw new ConnectionProblemError(buildProblemDetails({ code: 'CONNECTION_NOT_FOUND', detail: `No saved key for ${parsed.credentialId}.`, upstream: parsed.provider, correlationId }));
    }
    await this.settleModels();
    return {
      api_version: CONNECTIONS_API_VERSION,
      credential_id: parsed.credentialId,
      grant_generation: entry.meta.grant_generation ?? 0,
      provider_row: await this.providerRow(parsed.provider),
      notice: otherKeyInUseNotice(parsed.provider, this.env, !!entry.meta.use_first_at),
      ...(shown ? { needs_confirmation: true as const, repositories: shown.repositories, confirm: shown.confirm } : {}),
    };
  }

  async saveSecret(
    rawId: string,
    body: Record<string, unknown>,
    correlationId: string,
    secretsOut: string[],
  ): Promise<{
    api_version: typeof CONNECTIONS_API_VERSION;
    connection: ConnectionRecord;
    verified: boolean;
    save_mode: 'verify_first' | 'save_unverified';
    prior_secret_replaced: boolean;
    provider_row: ProviderRow | null;
    notice: string | null;
  }> {
    const parsed = parseConnectionId(rawId, correlationId);
    if (Object.prototype.hasOwnProperty.call(OAUTH_MANAGED_PROVIDERS, parsed.provider)) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'OAUTH_REQUIRED',
          detail: `Provider "${parsed.provider}" uses OAuth authorization and cannot be configured with a static secret.`,
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }

    const rawSecret = body.secret;
    if (typeof rawSecret === 'string' && rawSecret.length > 0) secretsOut.push(rawSecret);
    if (typeof rawSecret !== 'string') {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: 'secret must be a non-empty string.',
          correlationId,
          secrets: secretsOut,
        }),
      );
    }
    const validatedSecret = validateSecretValue(rawSecret, 'env', 'secret');
    secretsOut.push(validatedSecret);

    const saveModeRaw = body.save_mode ?? 'verify_first';
    if (saveModeRaw !== 'verify_first' && saveModeRaw !== 'save_unverified') {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: 'save_mode must be "verify_first" or "save_unverified".',
          correlationId,
          secrets: secretsOut,
        }),
      );
    }
    const saveMode: 'verify_first' | 'save_unverified' = saveModeRaw;
    const expectedGen = parseExpectedGeneration(body, correlationId);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'enabled must be true or false.', correlationId, secrets: secretsOut }),
      );
    }
    if (body.use_first !== undefined && typeof body.use_first !== 'boolean') {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'use_first must be true or false.', correlationId, secrets: secretsOut }),
      );
    }
    const useFirst = body.use_first === true;
    if (useFirst && (!SAVED_KEY_PROVIDERS.some((p) => savedKeyId(p.provider) === parsed.credentialId) || !(this.vault instanceof FileVaultBackend) || body.enabled === false)) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: body.enabled === false
            ? 'use_first can\'t be combined with "enabled": false.'
            : `use_first needs one of: ${SAVED_KEY_PROVIDERS.map((p) => savedKeyId(p.provider)).join(', ')}.`,
          correlationId,
          secrets: secretsOut,
        }),
      );
    }
    const label = typeof body.label === 'string' && body.label.trim().length > 0 ? body.label.trim().slice(0, 128) : undefined;
    const scopes = Array.isArray(body.scopes) && body.scopes.every((s) => typeof s === 'string')
      ? body.scopes.map((s) => s.trim()).filter(Boolean)
      : undefined;
    if (body.expires_at !== undefined && body.expires_at !== null && !(typeof body.expires_at === 'string' && Number.isFinite(Date.parse(body.expires_at)))) {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'expires_at must be an ISO 8601 date.', correlationId, secrets: secretsOut }),
      );
    }
    const expiresAt = typeof body.expires_at === 'string' ? body.expires_at : undefined;

    const shadow = detectEnvShadow(parsed.provider, this.env, parsed.account);
    if (shadow.secretValue) secretsOut.push(shadow.secretValue);

    const defaultKind: ConnectionKind = parsed.store === 'connector'
      ? connectorKindFromStrategy(null, parsed.provider as CredentialProviderName)
      : 'api_key';
    const requestedKind = body.kind ?? defaultKind;
    if (requestedKind !== 'api_key' && requestedKind !== 'bearer' && requestedKind !== 'browser_session') {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: 'kind must be "api_key", "bearer", or "browser_session".',
          correlationId,
          secrets: secretsOut,
        }),
      );
    }
    if (requestedKind === 'browser_session' && isApiTokenConnectorProvider(parsed.provider)) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: `Provider "${parsed.provider}" requires an API token ("api_key" or "bearer"), not "browser_session".`,
          correlationId,
          secrets: secretsOut,
        }),
      );
    }
    const kind: ConnectionKind = requestedKind;
    if (parsed.store === 'connector' && savedOnlyEncrypted(parsed.provider as CredentialProviderName) && !await this.encryptedFor(parsed.provider)) {
      throw new ConnectionProblemError(buildProblemDetails({
        code: 'INVALID_REQUEST',
        detail: `GBrain keeps the sign-in of ${PROVIDER_NAMES.find(([p]) => p === parsed.provider)?.[1]} only encrypted, and encryption isn't on yet. Nothing was saved. Turn it on first, then connect again.`,
        correlationId, secrets: secretsOut,
      }));
    }

    // Inspect prior credential so we can retain it on probe failure, check CAS early, and redact it from any error.
    let priorExists = false;
    let currentGen: number | null = null;
    if (parsed.store === 'connector') {
      const existing = loadCredential(parsed.provider as CredentialProviderName, this.gbrainHome, parsed.account);
      collectConnectorSecrets(existing, secretsOut);
      priorExists = existing !== null;
      currentGen = existing ? (existing.grantGeneration ?? 0) : null;
    } else {
      const existing = await this.vault.get(parsed.credentialId);
      collectVaultEntrySecrets(existing, secretsOut);
      priorExists = existing !== null;
      currentGen = grantGeneration(existing);
    }

    if (expectedGen !== undefined && currentGen !== expectedGen) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'GENERATION_CONFLICT',
          detail: priorExists
            ? `Connection ${parsed.credentialId} generation mismatch (expected ${String(expectedGen)}, current ${String(currentGen)}); nothing was changed and the prior secret was untouched.`
            : `Connection ${parsed.credentialId} generation mismatch (expected ${String(expectedGen)}, current ${String(currentGen)}); nothing was changed.`,
          upstream: parsed.provider,
          correlationId,
          sideEffects: 'none',
          secrets: secretsOut,
        }),
      );
    }

    let verified = false;
    let probedAccountId: string | undefined;
    let probedAccountLabel: string | undefined;
    if (saveMode === 'verify_first' || useFirst) {
      try {
        const probeOutcome = this.probeSecretHook
          ? await this.probeSecretHook({
              provider: parsed.provider,
              account: parsed.account,
              kind,
              secret: validatedSecret,
            })
          : useFirst
            ? await this.runProviderKeyProbe(parsed.provider, validatedSecret)
            : await this.runBuiltInSecretProbe(parsed.provider, kind, validatedSecret);
        if (probeOutcome === null) {
          throw new ConnectionProblemError(
            buildProblemDetails({
              code: 'PROBE_UNSUPPORTED',
              detail: `Provider "${parsed.provider}" has no live verification probe.`,
              upstream: parsed.provider,
              correlationId,
              sideEffects: priorExists ? 'prior_secret_retained' : 'none',
              secrets: secretsOut,
            }),
          );
        }
        if (!probeOutcome.ok) {
          throw new ConnectionProblemError(
            buildProblemDetails({
              code: probeOutcome.rateLimited ? 'UPSTREAM_RATE_LIMITED' : probeOutcome.notConfirmed ? 'KEY_NOT_CONFIRMED' : 'PROBE_FAILED',
              detail: probeOutcome.detail ?? `Verification probe rejected the credential for ${parsed.credentialId}.`,
              ...(useFirst && !probeOutcome.notConfirmed ? { fix: probeOutcome.retryable ? 'Try again in a moment.' : 'Check the key and try again.' } : {}),
              upstream: parsed.provider,
              correlationId,
              retryable: probeOutcome.retryable ?? Boolean(probeOutcome.rateLimited),
              retryAfter: probeOutcome.retryAfter ?? (probeOutcome.rateLimited ? 30 : null),
              sideEffects: priorExists ? 'prior_secret_retained' : 'none',
              secrets: secretsOut,
            }),
          );
        }
        verified = true;
        probedAccountId = probeOutcome.accountId;
        probedAccountLabel = probeOutcome.accountLabel ?? undefined;
      } catch (err) {
        this.log(formatSafeConnectionLog('secret_probe_failed', correlationId, err, secretsOut, new Date(this.now()).toISOString()));
        const problem = normalizeConnectionError(err, {
          correlationId,
          upstream: parsed.provider,
          sideEffects: priorExists ? 'prior_secret_retained' : 'none',
          secrets: secretsOut,
        });
        throw new ConnectionProblemError(problem, err);
      }
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    if (parsed.store === 'connector') {
      const prov = parsed.provider as CredentialProviderName;
      const cred: ConnectorCredential = {
        provider: prov, account: parsed.account,
        strategy: kind === 'browser_session' ? 'browser-session' : 'api-token',
        ...(kind === 'browser_session' ? { cookie: validatedSecret } : { accessToken: validatedSecret }),
        ...(probedAccountId ? { accountId: probedAccountId } : {}),
        ...(probedAccountLabel ? { accountLabel: probedAccountLabel } : {}),
        ...(label ? { label } : {}),
        ...(expiresAt ? { expiresAt: Date.parse(expiresAt) } : {}),
        savedAt: nowIso,
        verificationStatus: verified ? 'verified' : 'unverified',
        ...(verified ? { lastVerifiedAt: nowIso } : {}),
      };
      const saved = await commitConnectorCredentialAsync(cred, {
        gbrainHome: this.gbrainHome, ownKeyToo: true,
        ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
      });
      return {
        api_version: CONNECTIONS_API_VERSION,
        connection: buildConnectorConnectionRecord(prov, saved, shadow, nowMs, parsed.account),
        verified,
        save_mode: saveMode,
        prior_secret_replaced: priorExists,
        ...(await this.savedAnswer(parsed.provider, shadow.envVarName)),
      };
    }

    // Saving a key lets GBrain use it, except that a key its owner switched off stays off until they say otherwise.
    const vaultKind: CredentialKind = kind === 'bearer' ? 'bearer' : 'api_key';
    const entry: CredentialEntry = {
      id: parsed.credentialId,
      provider: parsed.provider,
      kind: vaultKind,
      client_ref: 'byo',
      secret: {
        token: validatedSecret,
        ...(expiresAt ? { expiry: expiresAt } : {}),
      },
      meta: {
        account: parsed.account,
        connected_at: nowIso,
        ...(isProviderKeyId(parsed.credentialId) && body.enabled !== false ? { use_allowed_at: nowIso } : {}),
        ...(isProviderKeyId(parsed.credentialId) && body.enabled === false ? { use_declined_at: nowIso } : {}),
        ...(useFirst ? { use_first_at: nowIso } : {}),
        ...(scopes ? { scopes } : {}),
        ...(label ? { label } : {}),
        ...parseOwnerDetails(body, correlationId),
        ...(typeof body.mutating === 'boolean' ? { mutating: body.mutating } : {}),
        ...(typeof body.offline_capable === 'boolean' ? { offline_capable: body.offline_capable } : {}),
        verification_status: verified ? 'verified' : 'unverified',
        ...(verified ? { last_verified_at: nowIso } : {}),
      },
    };
    let savedEntry: CredentialEntry;
    if (this.vault instanceof FileVaultBackend) {
      savedEntry = await this.vault.upsertGrant({
        entry,
        keepSwitchedOff: body.enabled === undefined && !useFirst,
        ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
      });
    } else if (isGrantVault(this.vault)) {
      savedEntry = await this.vault.commitGrant({
        entry,
        expectedGeneration: expectedGen !== undefined ? expectedGen : currentGen,
      });
    } else {
      await this.vault.put(entry);
      savedEntry = entry;
    }

    return {
      api_version: CONNECTIONS_API_VERSION,
      connection: buildVaultConnectionRecord(savedEntry, shadow, nowMs),
      verified,
      save_mode: saveMode,
      prior_secret_replaced: priorExists,
      ...(await this.savedAnswer(parsed.provider, shadow.envVarName)),
    };
  }

  /** What the page shows right after a save: `notice` says when another key is still the one in use. */
  private async savedAnswer(provider: string, envVarName: string | null): Promise<{ provider_row: ProviderRow | null; notice: string | null }> {
    await this.settleModels();
    const row = await this.providerRow(provider);
    const aiKey = SAVED_KEY_PROVIDERS.some((p) => p.provider === provider); // savedKeyWarning already knows which key wins
    return { provider_row: row, notice: savedKeyWarning(provider, this.env) ?? (envVarName && !aiKey ? `Saved, but ${envVarName} is in use.` : row?.saved_key_note ?? null) };
  }

  async startOAuth(
    rawId: string,
    sessionIdHash: string,
    body: Record<string, unknown>,
    correlationId: string,
  ): Promise<{
    api_version: typeof CONNECTIONS_API_VERSION;
    credential_id: string;
    provider: string;
    authorization_url: string;
    state: string;
    redirect_uri: string;
    expected_generation: number | null;
    expires_at: string;
  }> {
    const parsed = parseConnectionId(rawId, correlationId);
    if (parsed.provider !== GOOGLE_PROVIDER) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'OAUTH_NOT_SUPPORTED',
          detail: `Provider "${parsed.provider}" does not support the v1 OAuth start flow.`,
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }

    const defaultScopes = [...GOOGLE_BASE_SCOPES, GOOGLE_SERVICE_SCOPES.gmail, GOOGLE_SERVICE_SCOPES.calendar, GOOGLE_SERVICE_SCOPES.contacts];
    const requestedScopes = Array.isArray(body.scopes) && body.scopes.every((s) => typeof s === 'string')
      ? [...new Set(body.scopes.map((s) => s.trim()).filter(Boolean))]
      : defaultScopes;
    if (requestedScopes.length === 0) {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'scopes must be a non-empty array of scope strings.', correlationId }),
      );
    }
    assertIngestOnly(requestedScopes, 'oauth/start');

    const expectedGenArg = parseExpectedGeneration(body, correlationId);
    const existing = await this.vault.get(parsed.credentialId);
    const currentGen = grantGeneration(existing);
    if (expectedGenArg !== undefined && currentGen !== expectedGenArg) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'GENERATION_CONFLICT',
          detail: `Connection ${parsed.credentialId} generation mismatch (expected ${String(expectedGenArg)}, current ${String(currentGen)}).`,
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }

    const requestedClientId = typeof body.client_id === 'string' && body.client_id.trim() ? body.client_id.trim() : undefined;
    const redirectUri = oauthRedirectUri(body, parsed.provider, this.issuerUrl, correlationId);
    const uploaded = this.clientFiles.forSignIn(parsed.credentialId, redirectUri, requestedClientId, correlationId);
    const client = uploaded ?? await this.resolveGoogleClient(parsed.account, requestedClientId);
    if (!client) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'OAUTH_CLIENT_NOT_CONFIGURED',
          detail: `No OAuth client record is configured in the vault for provider "${parsed.provider}".`,
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }

    const returnUrl = parseOptionalSameOriginReturnUrl(body.return_url, this.issuerUrl, correlationId);

    const nowMs = this.now();
    this.sweepExpiredState(nowMs);
    const pkce = generatePkce();
    const nonce = randomBytes(24).toString('hex');
    const state = this.signToken('state', nonce);
    const expiresAt = nowMs + this.oauthStateTtlMs;

    this.pendingFlows.set(nonce, {
      nonce,
      credentialId: parsed.credentialId,
      provider: parsed.provider,
      account: parsed.account,
      sessionIdHash,
      pkceVerifier: pkce.verifier,
      clientId: client.client_id,
      ...(uploaded ? { newClient: uploaded } : {}),
      redirectUri,
      returnUrl,
      scopes: requestedScopes,
      expectedGeneration: expectedGenArg !== undefined ? expectedGenArg : currentGen,
      createdAt: nowMs,
      expiresAt,
      consumed: false,
    });

    const authorizationUrl = buildAuthUrl({
      clientId: client.client_id,
      redirectUri,
      scopes: requestedScopes,
      state,
      codeChallenge: pkce.challenge,
      loginHint: parsed.account,
    });

    return {
      api_version: CONNECTIONS_API_VERSION,
      credential_id: parsed.credentialId,
      provider: parsed.provider,
      authorization_url: authorizationUrl,
      state,
      redirect_uri: redirectUri,
      expected_generation: expectedGenArg !== undefined ? expectedGenArg : currentGen,
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  redeemOAuthCallback(
    provider: string,
    query: { state?: string; code?: string; error?: string },
    correlationId: string,
  ): {
    api_version: typeof CONNECTIONS_API_VERSION;
    credential_id: string;
    provider: string;
    completion_ticket: string;
    expires_at: string;
    return_url: string | null;
  } {
    const nowMs = this.now();
    this.sweepExpiredState(nowMs);

    const stateRaw = typeof query.state === 'string' ? query.state.trim() : '';
    const nonce = this.verifySignedToken('state', stateRaw);
    const flow = nonce ? this.pendingFlows.get(nonce) : undefined;
    if (!flow || flow.provider !== provider.toLowerCase() || flow.consumed || flow.expiresAt <= nowMs) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_OAUTH_STATE',
          detail: 'OAuth state is invalid, expired, or already used.',
          upstream: provider,
          correlationId,
        }),
      );
    }

    flow.consumed = true;
    this.pendingFlows.delete(flow.nonce);

    if (query.error) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_OAUTH_STATE',
          detail: `Provider returned OAuth error: ${String(query.error).slice(0, 64)}.`,
          upstream: provider,
          correlationId,
        }),
      );
    }

    const code = typeof query.code === 'string' ? query.code.trim() : '';
    if (!code) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_OAUTH_STATE',
          detail: 'OAuth callback is missing authorization code.',
          upstream: provider,
          correlationId,
        }),
      );
    }

    const ticketId = randomBytes(24).toString('hex');
    const completionTicket = this.signToken('ticket', ticketId);
    const expiresAt = nowMs + this.completionTicketTtlMs;
    this.pendingTickets.set(ticketId, {
      ticketId,
      flow,
      code,
      createdAt: nowMs,
      expiresAt,
      status: 'pending',
    });

    return {
      api_version: CONNECTIONS_API_VERSION,
      credential_id: flow.credentialId,
      provider: flow.provider,
      completion_ticket: completionTicket,
      expires_at: new Date(expiresAt).toISOString(),
      return_url: flow.returnUrl,
    };
  }

  async completeOAuth(
    rawId: string,
    sessionIdHash: string,
    body: Record<string, unknown>,
    correlationId: string,
    secretsOut: string[],
  ): Promise<{
    api_version: typeof CONNECTIONS_API_VERSION;
    connection: ConnectionRecord;
    grant_generation: number;
  }> {
    const parsed = parseConnectionId(rawId, correlationId);
    const ticketRaw = typeof body.completion_ticket === 'string' ? body.completion_ticket.trim() : '';
    if (!ticketRaw) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_COMPLETION_TICKET',
          detail: 'completion_ticket is required.',
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }
    const nowMs = this.now();
    const ticketId = this.verifySignedToken('ticket', ticketRaw);
    const ticket = ticketId ? this.pendingTickets.get(ticketId) : undefined;
    if (!ticket) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'INVALID_COMPLETION_TICKET',
          detail: 'OAuth completion ticket is unknown or invalid.',
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }
    if (ticket.expiresAt <= nowMs) {
      this.pendingTickets.delete(ticket.ticketId);
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'COMPLETION_TICKET_EXPIRED',
          detail: 'OAuth completion ticket has expired.',
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }
    if (ticket.flow.sessionIdHash !== sessionIdHash || ticket.flow.credentialId !== parsed.credentialId) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'TICKET_BINDING_MISMATCH',
          detail: 'OAuth completion ticket is bound to a different admin session or connection.',
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }
    if (ticket.status !== 'pending') {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'TICKET_ALREADY_USED',
          detail: 'OAuth completion ticket has already been consumed or is currently in flight.',
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }

    // Reserve synchronously before any await so concurrent callers cannot double-redeem the auth code.
    ticket.status = 'inflight';
    let client: ProviderClientRecord | null = null;
    let expectedGen: number | null = null;
    try {
      const expectedGenOverride = parseExpectedGeneration(body, correlationId);
      expectedGen = expectedGenOverride !== undefined ? expectedGenOverride : ticket.flow.expectedGeneration;
      const existing = await this.vault.get(parsed.credentialId);
      collectVaultEntrySecrets(existing, secretsOut);
      const currentGen = grantGeneration(existing);
      if (currentGen !== expectedGen) {
        throw new ConnectionProblemError(
          buildProblemDetails({
            code: 'GENERATION_CONFLICT',
            detail: `Connection ${parsed.credentialId} generation mismatch (expected ${String(expectedGen)}, current ${String(currentGen)}).`,
            upstream: parsed.provider,
            correlationId,
            secrets: secretsOut,
          }),
        );
      }

      client = ticket.flow.newClient ?? await this.resolveGoogleClient(parsed.account, ticket.flow.clientId);
      if (!client) {
        throw new ConnectionProblemError(
          buildProblemDetails({
            code: 'OAUTH_CLIENT_NOT_CONFIGURED',
            detail: 'Configured OAuth client record is no longer present in the vault.',
            upstream: parsed.provider,
            correlationId,
            secrets: secretsOut,
          }),
        );
      }
      secretsOut.push(client.client_secret, ticket.code, ticket.flow.pkceVerifier);
    } catch (preErr) {
      ticket.status = 'pending';
      throw preErr;
    }

    ticket.status = 'consumed';

    try {
      const tokens = await exchangeCode(
        {
          clientId: client.client_id,
          clientSecret: client.client_secret,
          code: ticket.code,
          redirectUri: ticket.flow.redirectUri,
          codeVerifier: ticket.flow.pkceVerifier,
        },
        this.fetchImpl,
      );
      if (tokens.access_token) secretsOut.push(tokens.access_token);
      if (tokens.refresh_token) secretsOut.push(tokens.refresh_token);
      if (tokens.id_token) secretsOut.push(tokens.id_token);

      const email = await proveGrantIdentity(tokens, client.client_id, this.fetchImpl);
      if (email.toLowerCase() !== parsed.account) {
        throw new ConnectionProblemError(
          buildProblemDetails({
            code: 'WRONG_ACCOUNT_CONSENTED',
            detail: `Consented account "${email}" does not match requested connection account "${parsed.account}".`,
            upstream: parsed.provider,
            correlationId,
            secrets: secretsOut,
          }),
        );
      }

      const grantedScopes = await effectiveScopes(tokens, this.fetchImpl, ticket.flow.scopes, true);
      assertIngestOnly(grantedScopes, 'oauth/complete');
      const aliases = await fetchSendAsAliases(tokens.access_token, this.fetchImpl);

      const nowIso = new Date(this.now()).toISOString();
      const entry: CredentialEntry = {
        id: parsed.credentialId,
        provider: parsed.provider,
        kind: 'oauth2',
        client_ref: 'byo',
        secret: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          expiry: new Date(this.now() + tokens.expires_in * 1000).toISOString(),
        },
        meta: {
          account: parsed.account,
          scopes: grantedScopes,
          client_id: client.client_id,
          ...(client.mode ? { client_mode: client.mode } : {}),
          connected_at: nowIso,
          last_refresh_ok_at: nowIso,
          last_verified_at: nowIso,
          verification_status: 'verified',
          access_token_read_only: true,
          ...(aliases.length > 0 ? { sendas_aliases: aliases } : {}),
        },
      };

      const newClient = ticket.flow.newClient;
      let committed: CredentialEntry;
      if (isGrantVault(this.vault)) {
        committed = await this.vault.commitGrant({ entry, ...(newClient ? { client: newClient } : {}), expectedGeneration: expectedGen });
      } else {
        if (newClient) await this.vault.putClient(newClient);
        await this.vault.put(entry);
        committed = entry;
      }
      if (newClient) this.clientFiles.drop(parsed.credentialId, newClient);

      const shadow = detectEnvShadow(parsed.provider, this.env, parsed.account);
      return {
        api_version: CONNECTIONS_API_VERSION,
        connection: buildVaultConnectionRecord(committed, shadow, this.now(), true),
        grant_generation: committed.meta.grant_generation ?? 1,
      };
    } catch (err) {
      this.log(formatSafeConnectionLog('oauth_complete_failed', correlationId, err, secretsOut, new Date(this.now()).toISOString()));
      const problem = normalizeConnectionError(err, {
        correlationId,
        upstream: parsed.provider,
        sideEffects: 'none',
        secrets: secretsOut,
      });
      throw new ConnectionProblemError(problem, err);
    }
  }

  async testConnection(
    rawId: string,
    correlationId: string,
    secretsOut: string[],
  ): Promise<{
    api_version: typeof CONNECTIONS_API_VERSION;
    ok: true;
    verified: true;
    /** Which key the provider accepted: the saved one whenever there is one, even while another is in use. */
    key_tested: KeyTested;
    checked_at: string;
    source: ConnectionSource;
    env_shadowed: boolean;
    env_var_name: string | null;
    /** Google only: the services that really answered, of those the login covers. */
    services_ok?: TestedGoogleService[];
    connection: ConnectionRecord;
  }> {
    const parsed = parseConnectionId(rawId, correlationId);
    const shadow = detectEnvShadow(parsed.provider, this.env, parsed.account);
    if (shadow.secretValue) secretsOut.push(shadow.secretValue);

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (parsed.store === 'connector') {
      const prov = parsed.provider as CredentialProviderName;
      await takeOverSignIn(prov, this.gbrainHome);
      const cred = savedSignIn(prov, parsed.account, this.gbrainHome)?.cred ?? null;
      collectConnectorSecrets(cred, secretsOut);
      if (!cred && !shadow.shadowed) {
        throw new ConnectionProblemError(
          buildProblemDetails({
            code: 'CONNECTION_NOT_FOUND',
            detail: `No credential configured for ${parsed.credentialId}.`,
            upstream: parsed.provider,
            correlationId,
          }),
        );
      }
      const kind = connectorKindFromStrategy(cred, prov);
      const envNames = connectorEnvVarNames(prov);
      const probeCred = !cred && shadow.shadowed
        ? {
            cookie: shadow.envVarName === envNames.cookieEnv ? (shadow.secretValue ?? undefined) : undefined,
            accessToken: shadow.envVarName === envNames.tokenEnv ? (shadow.secretValue ?? undefined) : undefined,
          }
        : { cookie: cred?.cookie, accessToken: cred?.accessToken };
      const activeSecret = (kind === 'browser_session' ? (cred?.cookie ?? cred?.accessToken) : (cred?.accessToken ?? cred?.cookie)) ?? shadow.secretValue ?? '';
      try {
        const probeOutcome = this.probeConnectionHook
          ? await this.probeConnectionHook({
              credentialId: parsed.credentialId,
              provider: parsed.provider,
              account: parsed.account,
              store: 'connector',
              secret: activeSecret,
              kind,
            })
          : await this.runBuiltInSecretProbe(parsed.provider, kind, activeSecret, probeCred);
        if (probeOutcome === null) {
          throw new ConnectionProblemError(
            buildProblemDetails({
              code: 'PROBE_UNSUPPORTED',
              detail: `No live verification probe is available for ${parsed.provider}.`,
              upstream: parsed.provider,
              correlationId,
              sideEffects: 'none',
              secrets: secretsOut,
            }),
          );
        }
        if (!probeOutcome.ok) {
          throw new ConnectionProblemError(
            buildProblemDetails({
              code: probeOutcome.rateLimited ? 'UPSTREAM_RATE_LIMITED' : 'PROBE_FAILED',
              detail: probeOutcome.detail ?? `Connection test failed for ${parsed.credentialId}.`,
              upstream: parsed.provider,
              correlationId,
              retryable: probeOutcome.retryable ?? Boolean(probeOutcome.rateLimited),
              retryAfter: probeOutcome.retryAfter ?? (probeOutcome.rateLimited ? 30 : null),
              sideEffects: 'none',
              secrets: secretsOut,
            }),
          );
        }
      } catch (err) {
        this.log(formatSafeConnectionLog('test_failed', correlationId, err, secretsOut, nowIso));
        throw new ConnectionProblemError(
          normalizeConnectionError(err, { correlationId, upstream: parsed.provider, sideEffects: 'none', secrets: secretsOut }),
          err,
        );
      }

      let updatedCred = cred;
      if (cred) {
        await connectorSignInWorked(prov, parsed.account, this.gbrainHome);
        const candidate: ConnectorCredential = { ...cred, verificationStatus: 'verified', lastVerifiedAt: nowIso };
        try {
          updatedCred = await commitConnectorCredentialAsync(candidate, {
            gbrainHome: this.gbrainHome,
            expectedGeneration: cred.grantGeneration ?? 0,
            preserveGeneration: true,
          });
        } catch {
          updatedCred = loadCredential(prov, this.gbrainHome, parsed.account) ?? cred;
        }
      }
      const record = buildConnectorConnectionRecord(prov, updatedCred, shadow, nowMs, parsed.account);
      return {
        api_version: CONNECTIONS_API_VERSION,
        ok: true,
        verified: true,
        key_tested: cred ? 'saved' : 'environment',
        checked_at: nowIso,
        source: record.source,
        env_shadowed: shadow.shadowed,
        env_var_name: shadow.envVarName,
        connection: record,
      };
    }

    const entry = await this.vault.get(parsed.credentialId);
    collectVaultEntrySecrets(entry, secretsOut);
    if (!entry) {
      throw new ConnectionProblemError(
        buildProblemDetails({
          code: 'CONNECTION_NOT_FOUND',
          detail: `No credential configured for ${parsed.credentialId}.`,
          upstream: parsed.provider,
          correlationId,
        }),
      );
    }

    let servicesOk: TestedGoogleService[] | undefined;
    try {
      if (this.probeConnectionHook) {
        const activeSecret = entry.secret.token ?? entry.secret.access_token ?? '';
        const outcome = await this.probeConnectionHook({
          credentialId: parsed.credentialId,
          provider: parsed.provider,
          account: parsed.account,
          store: 'vault',
          secret: activeSecret,
          kind: entry.kind,
        });
        if (!outcome.ok) {
          throw new ConnectionProblemError(
            buildProblemDetails({
              code: outcome.rateLimited ? 'UPSTREAM_RATE_LIMITED' : 'PROBE_FAILED',
              detail: outcome.detail ?? `Connection test failed for ${parsed.credentialId}.`,
              upstream: parsed.provider,
              correlationId,
              retryable: outcome.retryable ?? Boolean(outcome.rateLimited),
              retryAfter: outcome.retryAfter ?? (outcome.rateLimited ? 30 : null),
              sideEffects: 'none',
              secrets: secretsOut,
            }),
          );
        }
      } else if (entry.provider === GOOGLE_PROVIDER && entry.kind === 'oauth2') {
        const providerClient = await this.resolveGoogleClient(parsed.account, entry.meta.client_id);
        if (providerClient) secretsOut.push(providerClient.client_secret);
        const tokenProvider = new GoogleTokenProvider(this.vault, parsed.credentialId, this.fetchImpl);
        servicesOk = await testGoogleServices(tokenProvider, { scopes: entry.meta.scopes, clientId: entry.meta.client_id, fetchImpl: this.fetchImpl, correlationId, secrets: secretsOut });
      } else {
        throw new ConnectionProblemError(
          buildProblemDetails({
            code: 'PROBE_UNSUPPORTED',
            detail: `No live verification probe is available for ${parsed.provider}.`,
            upstream: parsed.provider,
            correlationId,
            sideEffects: 'none',
            secrets: secretsOut,
          }),
        );
      }
    } catch (err) {
      this.log(formatSafeConnectionLog('test_failed', correlationId, err, secretsOut, nowIso));
      throw new ConnectionProblemError(
        normalizeConnectionError(err, { correlationId, upstream: parsed.provider, sideEffects: 'none', secrets: secretsOut }),
        err,
      );
    }

    const probedVaultOAuth = !this.probeConnectionHook && entry.provider === GOOGLE_PROVIDER && entry.kind === 'oauth2';
    const effectiveShadow = probedVaultOAuth ? { shadowed: false, envVarName: null, secretValue: null } : shadow;
    const preProbeGen = grantGeneration(entry);
    if (isGrantVault(this.vault) && preProbeGen !== null) {
      await this.vault
        .casUpdateTokens(parsed.credentialId, preProbeGen, {
          secret: {},
          meta: { verification_status: 'verified', last_verified_at: nowIso },
        })
        .catch(() => { /* best-effort verification timestamp update; ignores CAS conflict if rotated during probe */ });
    }
    const refreshed = (await this.vault.get(parsed.credentialId)) ?? entry;
    const record = buildVaultConnectionRecord(refreshed, effectiveShadow, nowMs);
    return {
      api_version: CONNECTIONS_API_VERSION,
      ok: true,
      verified: true,
      key_tested: 'saved',
      checked_at: nowIso,
      source: record.source,
      env_shadowed: effectiveShadow.shadowed,
      env_var_name: effectiveShadow.envVarName,
      ...(servicesOk ? { services_ok: servicesOk } : {}),
      connection: record,
    };
  }

  async revokeConnection(
    rawId: string,
    body: Record<string, unknown>,
    correlationId: string,
    secretsOut: string[],
  ): Promise<{
    api_version: typeof CONNECTIONS_API_VERSION;
    credential_id: string;
    outcome: 'revoked' | 'already_absent' | 'file_deleted_env_still_active';
    local_removed: boolean;
    file_deleted: boolean;
    env_still_active: boolean;
    env_var_name: string | null;
    provider_revocation: {
      supported: boolean;
      attempted: boolean;
      outcome: 'revoked' | 'failed' | 'skipped' | 'not_supported';
      manual_url: string | null;
      note: string;
    };
    retained_sources: string[];
    retained_sources_degraded: boolean;
    warning: string | null;
    connection: ConnectionRecord;
    provider_row: ProviderRow | null;
    notice: string | null;
  }> {
    const parsed = parseConnectionId(rawId, correlationId);
    const expectedGen = parseExpectedGeneration(body, correlationId);
    const revokeAtProvider = body.revoke_at_provider !== false;
    const shadow = detectEnvShadow(parsed.provider, this.env, parsed.account);
    if (shadow.secretValue) secretsOut.push(shadow.secretValue);

    const nowMs = this.now();
    let wentFirst = false;
    let fileDeleted = false;
    let providerRevocation: {
      supported: boolean;
      attempted: boolean;
      outcome: 'revoked' | 'failed' | 'skipped' | 'not_supported';
      manual_url: string | null;
      note: string;
    } = {
      supported: false,
      attempted: false,
      outcome: 'not_supported',
      manual_url: Object.hasOwn(PROVIDER_MANUAL_REVOKE_URLS, parsed.provider) ? (PROVIDER_MANUAL_REVOKE_URLS[parsed.provider] ?? null) : null,
      note: 'Removed from local credential store only; revoke the credential directly in the provider dashboard if needed.',
    };

    if (parsed.store === 'connector') {
      const prov = parsed.provider as CredentialProviderName;
      const existing = loadCredential(prov, this.gbrainHome, parsed.account);
      collectConnectorSecrets(existing, secretsOut);
      fileDeleted = await deleteCredentialAsync(prov, {
        gbrainHome: this.gbrainHome, account: parsed.account, ownKeyToo: true,
        ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
      });
    } else {
      let removedEntry: CredentialEntry | null = null;
      try {
        if (this.vault instanceof FileVaultBackend) {
          if (body.purge_client === true && parsed.provider === GOOGLE_PROVIDER) {
            const disc = await this.vault.disconnectAccountWithEntry(parsed.credentialId, parsed.provider, parsed.account, true, expectedGen);
            fileDeleted = disc.disconnected;
            removedEntry = disc.removed;
          } else {
            const del = await this.vault.deleteCasWithEntry(parsed.credentialId, expectedGen);
            fileDeleted = del.deleted;
            removedEntry = del.removed;
          }
        } else {
          const existing = await this.vault.get(parsed.credentialId);
          collectVaultEntrySecrets(existing, secretsOut);
          const currentGen = grantGeneration(existing);
          if (expectedGen !== undefined && currentGen !== expectedGen) {
            throw new ConnectionProblemError(
              buildProblemDetails({
                code: 'GENERATION_CONFLICT',
                detail: `Connection ${parsed.credentialId} generation mismatch (expected ${String(expectedGen)}, current ${String(currentGen)}).`,
                upstream: parsed.provider,
                correlationId,
                secrets: secretsOut,
              }),
            );
          }
          fileDeleted = await this.vault.delete(parsed.credentialId);
          removedEntry = fileDeleted ? existing : null;
        }
      } catch (deleteErr) {
        this.log(formatSafeConnectionLog('revoke_delete_failed', correlationId, deleteErr, secretsOut, new Date(nowMs).toISOString()));
        throw new ConnectionProblemError(
          normalizeConnectionError(deleteErr, {
            correlationId,
            upstream: parsed.provider,
            sideEffects: 'none',
            secrets: secretsOut,
          }),
          deleteErr,
        );
      }

      collectVaultEntrySecrets(removedEntry, secretsOut);
      wentFirst = !!removedEntry?.meta.use_first_at && !!removedEntry.meta.use_allowed_at;
      if (body.purge_client === true) this.clientFiles.drop(parsed.credentialId);
      if (parsed.provider === GOOGLE_PROVIDER && removedEntry?.kind === 'oauth2') {
        const tokenToRevoke = removedEntry.secret.refresh_token ?? removedEntry.secret.access_token;
        if (revokeAtProvider && tokenToRevoke) {
          try {
            const res = await this.fetchImpl(GOOGLE_REVOKE_URL, {
              method: 'POST',
              redirect: 'manual',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ token: tokenToRevoke }).toString(),
              signal: AbortSignal.timeout(10_000),
            });
            providerRevocation = {
              supported: true,
              attempted: true,
              outcome: res.ok ? 'revoked' : 'failed',
              manual_url: PROVIDER_MANUAL_REVOKE_URLS.google!,
              note: res.ok
                ? 'Local vault credential removed and Google OAuth grant revoked at provider.'
                : 'Local vault credential removed, but provider-side revocation did not confirm; revoke manually at Google account permissions if needed.',
            };
          } catch (err) {
            this.log(formatSafeConnectionLog('provider_revoke_failed', correlationId, err, secretsOut, new Date(nowMs).toISOString()));
            providerRevocation = {
              supported: true,
              attempted: true,
              outcome: 'failed',
              manual_url: PROVIDER_MANUAL_REVOKE_URLS.google!,
              note: 'Local vault credential removed, but provider-side revocation failed due to upstream error; revoke manually at Google account permissions.',
            };
          }
        } else {
          providerRevocation = {
            supported: true,
            attempted: false,
            outcome: 'skipped',
            manual_url: PROVIDER_MANUAL_REVOKE_URLS.google!,
            note: 'Local vault credential removed only (revoke_at_provider=false); provider grant was not revoked.',
          };
        }
      }
    }

    const retainedCheck = await this.retainedSourcesForProvider(parsed.provider, parsed.credentialId, parsed.account);
    const retainedSources = retainedCheck.sources;
    const envStillActive = shadow.shadowed;
    const outcome = envStillActive
      ? 'file_deleted_env_still_active'
      : fileDeleted
        ? 'revoked'
        : 'already_absent';
    const warning = envStillActive
      ? (fileDeleted
          ? `Local stored credential was removed, but environment variable ${shadow.envVarName} is still set and remains active until unset.`
          : `No local stored credential file existed, but environment variable ${shadow.envVarName} is still set and remains active until unset.`)
      : retainedSources.length > 0
        ? `Configured source(s) still reference this provider: ${retainedSources.join(', ')}.`
        : retainedCheck.degraded
          ? 'Local credential removal completed, but configured sources could not be inspected for retained references.'
          : null;

    const connection: ConnectionRecord = parsed.store === 'connector'
      ? buildConnectorConnectionRecord(parsed.provider as CredentialProviderName, null, shadow, nowMs, parsed.account)
      : {
          credential_id: parsed.credentialId,
          provider: parsed.provider,
          account: parsed.account,
          kind: parsed.provider === GOOGLE_PROVIDER ? 'oauth2' : 'api_key',
          store: 'vault',
          source: envStillActive ? 'env' : 'none',
          env_shadowed: envStillActive,
          env_var_name: shadow.envVarName,
          fingerprint_last4: null,
          scopes: [],
          status: envStillActive ? 'ready' : 'revoked',
          connected_at: null,
          last_refresh_ok_at: null,
          last_used_at: null,
          last_verified_at: null,
          expires_at: null,
          grant_generation: 0,
          label: null,
          account_label: parsed.account,
          url: null, username: null, title: null, saved_as: null,
          refreshable: false,
          mutating: false,
          offline_capable: false,
          provider_revocation_supported: parsed.provider === GOOGLE_PROVIDER,
        };

    return {
      api_version: CONNECTIONS_API_VERSION,
      credential_id: parsed.credentialId,
      outcome,
      local_removed: fileDeleted,
      file_deleted: fileDeleted,
      env_still_active: envStillActive,
      env_var_name: shadow.envVarName,
      provider_revocation: providerRevocation,
      retained_sources: retainedSources,
      retained_sources_degraded: retainedCheck.degraded,
      warning,
      connection,
      provider_row: await this.providerRow(parsed.provider),
      notice: otherKeyInUseNotice(parsed.provider, this.env, wentFirst) ?? (envStillActive ? `GBrain still uses ${shadow.envVarName}.` : null),
    };
  }
}
