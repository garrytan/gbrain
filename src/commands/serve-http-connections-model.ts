/**
 * Pure data model, parsers, env-shadow detection, and redacted record builders
 * for /admin/api/v1/connections/*.
 */
import { createHash } from 'node:crypto';
import { providerKeySource } from '../core/ai/provider-env.ts';
import type { ProviderKeyReport } from '../core/ai/saved-key-report.ts';
import { firstSavedKeys, savedKeyId, SAVED_KEY_PROVIDERS, SERVICE_KEY_PROVIDERS } from '../core/ai/saved-provider-keys.ts';
import type { GitHubSourceKey } from '../core/github-saved-key.ts';
import type { BrainEngine } from '../core/engine.ts';
import { connectorEnvVarNames, SIGN_IN_PROVIDERS } from '../core/connectors/credentials.ts';
import {
  isTokenProviderName,
  type ConnectorCredential,
  type CredentialProviderName,
} from '../core/connectors/types.ts';
import { CHAT_LOGIN_PROVIDER, OAUTH_MANAGED_PROVIDERS } from '../core/creds/redact.ts';
import {
  ConnectionProblemError,
  buildProblemDetails,
} from '../core/creds/problem-details.ts';
import { GOOGLE_PROVIDER, type FetchImpl } from '../core/creds/providers/google.ts';
import {
  PROVIDER_SLUG_RE,
  computeCredentialReadiness,
} from '../core/creds/redact.ts';
import {
  credentialId,
  redactEntry,
  type CredentialEntry,
  type CredentialVault,
  type ProviderClientRecord,
} from '../core/creds/vault.ts';
import type { StoreTarget } from '../core/custody/bundle.ts';

export const CONNECTIONS_API_VERSION = 'v1' as const;
export const CONNECTIONS_CONTRACT_SCHEMA_VERSION = '1.0.0' as const;

export type ConnectionStore = 'vault' | 'connector';
export type ConnectionKind = 'oauth2' | 'bearer' | 'api_key' | 'browser_session';
export type ConnectionSource = 'vault_file' | 'connector_file' | 'env' | 'token_env' | 'hosted_db' | 'none';
export type ConnectionStatus = 'ready' | 'saved_unverified' | 'expired' | 'error' | 'revoked';

export interface ConnectionRecord {
  credential_id: string;
  provider: string;
  account: string;
  kind: ConnectionKind;
  store: ConnectionStore;
  source: ConnectionSource;
  env_shadowed: boolean;
  env_var_name: string | null;
  /** Always null: no part of a key leaves the machine. */
  fingerprint_last4: null;
  scopes: string[];
  status: ConnectionStatus;
  connected_at: string | null;
  last_refresh_ok_at: string | null;
  last_used_at: string | null;
  last_verified_at: string | null;
  expires_at: string | null;
  grant_generation: number;
  label: string | null;
  account_label: string | null;
  /** What the owner saved with a key or a website login; null for sign-ins GBrain keeps itself. */
  url: string | null;
  username: string | null;
  title: string | null;
  saved_as: string | null;
  refreshable: boolean;
  mutating: boolean;
  offline_capable: boolean;
  provider_revocation_supported: boolean;
}

export type KeyTested = 'saved' | 'environment';

/** One provider the page can offer: which key is in use, and for the AI providers what may spend with it. */
export interface ProviderRow extends ProviderKeyReport {
  input: ConnectionKind;
  /** False when GBrain stores this provider's key but nothing reads it yet. */
  saved_key_used: boolean;
  can_test: boolean;
  /** True only when everything saved for this provider is encrypted, and whatever is saved from now on will be. */
  saved_key_encrypted: boolean;
  /** Sources that name their own environment variable, so they ignore the key shown here. */
  sources_using_other_keys: Array<{ source_id: string; env_var_name: string }> | null;
  /** GitHub only: the token each source reads with, and the private repositories the owner allowed for the saved key. null: could not be checked. */
  github_sources?: Array<{ source_id: string; key: GitHubSourceKey; private_repositories: string[] }> | null;
}

export interface ParsedConnectionId {
  credentialId: string;
  provider: string;
  account: string;
  store: ConnectionStore;
}

export interface SecretProbeOutcome {
  ok: boolean;
  detail?: string;
  accountId?: string;
  accountLabel?: string | null;
  retryable?: boolean;
  rateLimited?: boolean;
  /** The provider answered, but neither yes nor no. */
  notConfirmed?: boolean;
  retryAfter?: number;
}

export interface ConnectionsServiceDeps {
  vault?: CredentialVault;
  gbrainHome?: string;
  engine?: BrainEngine;
  issuerUrl: URL;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchImpl;
  probeSecret?: (input: {
    provider: string;
    account: string;
    kind: ConnectionKind;
    secret: string;
  }) => Promise<SecretProbeOutcome>;
  probeConnection?: (input: {
    credentialId: string;
    provider: string;
    account: string;
    store: ConnectionStore;
    secret: string;
    kind: ConnectionKind;
  }) => Promise<SecretProbeOutcome>;
  now?: () => number;
  log?: (entry: string) => void;
  /** Replaces the storage that backups of private key files go to. */
  backupTarget?: () => Promise<StoreTarget | null>;
  /** Replaces the command that talks to 1Password in tests. */
  runOnePassword?: import('./serve-http-onepassword.ts').OnePasswordRun;
  /** Replaces the owner's Aside browser, and how long a payment is watched, in tests. */
  connectPaymentBrowser?: import('../core/payments/aside.ts').ConnectBrowser;
  paymentWatchMs?: number;
  /** Replaces the chat services' websites in tests. */
  conversations?: import('../core/connectors/sync.ts').ConnectorSyncDeps;
  oauthStateTtlMs?: number;
  completionTicketTtlMs?: number;
  idempotencyTtlMs?: number;
}

export const CONNECTOR_STORE_PROVIDERS = SIGN_IN_PROVIDERS;

const CONNECTOR_STORE_SET = new Set<string>(CONNECTOR_STORE_PROVIDERS);
const ACCOUNT_RE = /^[a-z0-9._@+-]{1,128}$/;

export const PROVIDER_MANUAL_REVOKE_URLS: Readonly<Record<string, string>> = {
  google: 'https://myaccount.google.com/permissions',
  slack: 'https://api.slack.com/apps',
  x: 'https://console.x.com',
  fireflies: 'https://app.fireflies.ai/integrations/custom/fireflies',
  github: 'https://github.com/settings/tokens',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
};

export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const MAX_PENDING_FLOWS = 256;
export const MAX_PENDING_TICKETS = 256;
export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60_000;
export const DEFAULT_COMPLETION_TICKET_TTL_MS = 60_000;

export interface PendingOAuthFlow {
  nonce: string;
  credentialId: string;
  provider: string;
  account: string;
  sessionIdHash: string;
  pkceVerifier: string;
  clientId: string;
  /** From an uploaded file: written to the vault only together with the finished sign-in. */
  newClient?: ProviderClientRecord;
  redirectUri: string;
  returnUrl: string | null;
  scopes: string[];
  expectedGeneration: number | null;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

export interface PendingCompletionTicket {
  ticketId: string;
  flow: PendingOAuthFlow;
  code: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'inflight' | 'consumed';
}

export interface EnvShadow {
  shadowed: boolean;
  envVarName: string | null;
  secretValue: string | null;
}

export function isConnectorStoreProvider(provider: string): provider is CredentialProviderName {
  return CONNECTOR_STORE_SET.has(provider);
}

export function isApiTokenConnectorProvider(provider: string): boolean {
  return isTokenProviderName(provider) || provider === 'imessage';
}

export function parseConnectionId(rawId: string, correlationId?: string): ParsedConnectionId {
  const trimmed = rawId.trim();
  const sep = trimmed.indexOf(':');
  if (sep <= 0 || sep === trimmed.length - 1 || trimmed.indexOf(':', sep + 1) !== -1) {
    throw new ConnectionProblemError(
      buildProblemDetails({
        code: 'INVALID_CONNECTION_ID',
        detail: 'Connection id must use canonical <provider>:<account> format.',
        correlationId,
      }),
    );
  }
  const provider = trimmed.slice(0, sep).toLowerCase();
  const account = trimmed.slice(sep + 1).toLowerCase();
  if (!PROVIDER_SLUG_RE.test(provider) || !ACCOUNT_RE.test(account) || account.includes('..')) {
    throw new ConnectionProblemError(
      buildProblemDetails({
        code: 'INVALID_CONNECTION_ID',
        detail: 'Connection id contains disallowed provider or account characters.',
        correlationId,
      }),
    );
  }
  if (provider === CHAT_LOGIN_PROVIDER) {
    throw new ConnectionProblemError(buildProblemDetails({ code: 'CONNECTION_NOT_FOUND', detail: 'A chat app’s sign-in is linked and unlinked with the chat apps, not here.', correlationId }));
  }
  const store: ConnectionStore = isConnectorStoreProvider(provider) ? 'connector' : 'vault';
  return {
    credentialId: credentialId(provider, account),
    provider,
    account,
    store,
  };
}

export function detectEnvShadow(
  provider: string,
  env: Record<string, string | undefined>,
  account = 'default',
): EnvShadow {
  if (Object.hasOwn(OAUTH_MANAGED_PROVIDERS, provider)) {
    return { shadowed: false, envVarName: null, secretValue: null };
  }
  if (isConnectorStoreProvider(provider)) {
    if (account !== 'default') return { shadowed: false, envVarName: null, secretValue: null };
    const names = connectorEnvVarNames(provider);
    if (!isApiTokenConnectorProvider(provider)) {
      const cookieVal = env[names.cookieEnv]?.trim();
      if (cookieVal) return { shadowed: true, envVarName: names.cookieEnv, secretValue: cookieVal };
    }
    const tokenVal = env[names.tokenEnv]?.trim();
    if (tokenVal) return { shadowed: true, envVarName: names.tokenEnv, secretValue: tokenVal };
    return { shadowed: false, envVarName: null, secretValue: null };
  }
  const aiKey = SAVED_KEY_PROVIDERS.find((p) => p.provider === provider);
  if (aiKey) {
    const inUse = providerKeySource(null, env, aiKey.env, {}, {});
    return inUse.kind === 'env' ? { shadowed: true, envVarName: inUse.variable, secretValue: env[inUse.variable] ?? null } : { shadowed: false, envVarName: null, secretValue: null };
  }
  const service = SERVICE_KEY_PROVIDERS.find((p) => p.provider === provider);
  if (service) {
    const val = env[service.env]?.trim();
    return { shadowed: Boolean(val), envVarName: val ? service.env : null, secretValue: val || null };
  }
  const upper = provider.toUpperCase().replace(/-/g, '_');
  const candidates = [
    `GBRAIN_CRED_${upper}_TOKEN`,
    `GBRAIN_CRED_${upper}_API_KEY`,
  ];
  for (const name of candidates) {
    const val = env[name]?.trim();
    if (val) return { shadowed: true, envVarName: name, secretValue: val };
  }
  return { shadowed: false, envVarName: null, secretValue: null };
}

export function collectVaultEntrySecrets(entry: CredentialEntry | null, out: string[]): void {
  if (!entry) return;
  if (entry.secret.token) out.push(entry.secret.token);
  if (entry.secret.access_token) out.push(entry.secret.access_token);
  if (entry.secret.refresh_token) out.push(entry.secret.refresh_token);
  collectConnectorSecrets(entry.secret.sign_in ?? null, out);
}

export function collectConnectorSecrets(cred: ConnectorCredential | null, out: string[]): void {
  if (!cred) return;
  if (cred.accessToken) out.push(cred.accessToken);
  if (cred.refreshToken) out.push(cred.refreshToken);
  if (cred.cookie) out.push(cred.cookie);
}

export function connectorKindFromStrategy(cred: ConnectorCredential | null, provider: CredentialProviderName): ConnectionKind {
  if (cred?.strategy === 'oauth-pkce') return 'oauth2';
  if (cred?.strategy === 'api-token') return 'api_key';
  if (cred?.strategy === 'browser-session') return 'browser_session';
  return isTokenProviderName(provider) || provider === 'imessage' ? 'api_key' : 'browser_session';
}

function computeVaultStatus(entry: CredentialEntry, nowMs: number): ConnectionStatus {
  if (entry.meta.verification_status === 'unverified') return 'saved_unverified';
  const readiness = computeCredentialReadiness(redactEntry(entry), nowMs);
  return readiness === 'expired' ? 'expired' : 'ready';
}

function computeConnectorStatus(cred: ConnectorCredential | null, shadow: EnvShadow, nowMs: number): ConnectionStatus {
  if (shadow.shadowed) return 'ready';
  if (!cred) return 'revoked';
  if (cred.verificationStatus === 'unverified') return 'saved_unverified';
  if (cred.expiresAt !== undefined && cred.expiresAt <= nowMs && !cred.cookie && !cred.refreshToken) {
    return 'expired';
  }
  return 'ready';
}

export function buildVaultConnectionRecord(
  entry: CredentialEntry,
  otherKey: EnvShadow,
  nowMs: number,
  refreshableOverride?: boolean,
): ConnectionRecord {
  const goesFirst = SAVED_KEY_PROVIDERS.some((p) => savedKeyId(p.provider) === entry.id && firstSavedKeys()[p.env]);
  const shadow: EnvShadow = goesFirst ? { shadowed: false, envVarName: null, secretValue: null } : otherKey;
  const meta = redactEntry(entry);
  return {
    credential_id: entry.id,
    provider: entry.provider,
    account: entry.meta.account ?? entry.id.slice(entry.id.indexOf(':') + 1),
    kind: entry.kind,
    store: 'vault',
    source: shadow.shadowed ? 'env' : 'vault_file',
    env_shadowed: shadow.shadowed,
    env_var_name: shadow.envVarName,
    fingerprint_last4: null,
    scopes: meta.scopes ? [...meta.scopes] : [],
    status: shadow.shadowed ? 'ready' : computeVaultStatus(entry, nowMs),
    connected_at: meta.connected_at ?? null,
    last_refresh_ok_at: meta.last_refresh_ok_at ?? null,
    last_used_at: meta.last_used_at ?? null,
    last_verified_at: meta.last_verified_at ?? null,
    expires_at: meta.expiry ?? null,
    grant_generation: meta.grant_generation ?? 0,
    label: meta.label ?? null,
    account_label: meta.account ?? null,
    url: entry.meta.url ?? null,
    username: entry.meta.username ?? null,
    title: entry.meta.title ?? null,
    saved_as: entry.meta.saved_as ?? null,
    refreshable: refreshableOverride ?? Boolean(meta.refreshable),
    mutating: meta.mutating ?? false,
    offline_capable: meta.offline_capable ?? false,
    provider_revocation_supported: entry.provider === GOOGLE_PROVIDER && entry.kind === 'oauth2',
  };
}

export function buildConnectorConnectionRecord(
  provider: CredentialProviderName,
  cred: ConnectorCredential | null,
  shadow: EnvShadow,
  nowMs: number,
  account = 'default',
): ConnectionRecord {
  return {
    credential_id: credentialId(provider, account),
    provider,
    account,
    kind: connectorKindFromStrategy(cred, provider),
    store: 'connector',
    source: shadow.shadowed ? 'env' : cred ? 'connector_file' : 'none',
    env_shadowed: shadow.shadowed,
    env_var_name: shadow.envVarName,
    fingerprint_last4: null,
    scopes: [],
    status: computeConnectorStatus(cred, shadow, nowMs),
    connected_at: cred?.savedAt ?? null,
    last_refresh_ok_at: null,
    last_used_at: cred?.lastUsedAt ?? null,
    last_verified_at: cred?.lastVerifiedAt ?? null,
    expires_at: cred?.expiresAt ? new Date(cred.expiresAt).toISOString() : null,
    grant_generation: cred?.grantGeneration ?? 0,
    label: cred?.label ?? null,
    account_label: cred?.accountLabel ?? cred?.accountId ?? null,
    url: null,
    username: null,
    title: null,
    saved_as: null,
    refreshable: Boolean(cred?.refreshToken || (cred?.strategy === 'browser-session' && cred.cookie)),
    mutating: false,
    offline_capable: false,
    provider_revocation_supported: false,
  };
}

export function parseExpectedGeneration(body: Record<string, unknown>, correlationId: string): number | null | undefined {
  const hasSnake = Object.prototype.hasOwnProperty.call(body, 'expected_generation');
  const hasCamel = Object.prototype.hasOwnProperty.call(body, 'expectedGeneration');
  if (!hasSnake && !hasCamel) return undefined;
  const raw = hasSnake ? body.expected_generation : body.expectedGeneration;
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  throw new ConnectionProblemError(
    buildProblemDetails({
      code: 'INVALID_REQUEST',
      detail: 'expectedGeneration must be a non-negative integer or null.',
      correlationId,
    }),
  );
}

export function parseOptionalHttpUrl(raw: unknown, field: string, correlationId: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ConnectionProblemError(
      buildProblemDetails({ code: 'INVALID_REQUEST', detail: `${field} must be a valid http(s) URL.`, correlationId }),
    );
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
    if (parsed.username || parsed.password) throw new Error('no userinfo');
    return parsed.toString();
  } catch {
    throw new ConnectionProblemError(
      buildProblemDetails({ code: 'INVALID_REQUEST', detail: `${field} must be a valid http(s) URL without credentials.`, correlationId }),
    );
  }
}

export function parseOptionalSameOriginReturnUrl(
  raw: unknown,
  issuerUrl: URL,
  correlationId: string,
): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ConnectionProblemError(
      buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'return_url must be a same-origin URL or relative path.', correlationId }),
    );
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || /[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'return_url must be a safe same-origin path.', correlationId }),
      );
    }
    let resolved: URL;
    try {
      resolved = new URL(trimmed, issuerUrl.origin);
    } catch {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'return_url must be a valid same-origin path.', correlationId }),
      );
    }
    if (resolved.origin !== issuerUrl.origin || resolved.username || resolved.password) {
      throw new ConnectionProblemError(
        buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'return_url must match the server origin without credentials.', correlationId }),
      );
    }
    return resolved.toString();
  }
  const absolute = parseOptionalHttpUrl(trimmed, 'return_url', correlationId)!;
  const parsed = new URL(absolute);
  if (parsed.origin !== issuerUrl.origin) {
    throw new ConnectionProblemError(
      buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'return_url must match the server origin.', correlationId }),
    );
  }
  return parsed.toString();
}

export function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex');
}
