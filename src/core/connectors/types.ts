/**
 * types.ts — the chat-connectors contract surface.
 *
 * A connector fetches a user's OWN conversation history from a hosted AI
 * assistant (ChatGPT, Claude, Perplexity) using the user's own session credential, then
 * spools it in the provider's NATIVE EXPORT shape so the existing
 * `src/core/transcripts/` adapters ingest it with zero pipeline changes. This
 * is the LIVE front-end to the export-file lane the `conversation-archive`
 * skill already documents.
 *
 * Provider modules are leaves on this seam (mirror of the `TranscriptAdapter`
 * seam in `../transcripts/types.ts`): one file per provider, a dated
 * `HostSpecTarget`, and a `spoolFormat` naming which transcript adapter parses
 * its output. Adding a provider is one leaf file.
 *
 * Trust: credentials are session cookies / bearer tokens — password-equivalent.
 * They live at `~/.gbrain/connectors/<provider>.json` @0600, or in the encrypted
 * vault once encryption is on, never in
 * the DB, `sources.config`, the config planes, or any op payload. See
 * `credentials.ts`.
 */

import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import type { TranscriptFormat } from '../transcripts/types.ts';
import type { ConnectorClient } from './client.ts';

/** Providers with a live connector. */
export type ConnectorProviderName = 'chatgpt' | 'claude' | 'perplexity';

/** API-token providers that back a source kind (`meetings`, `slack`), captured with `gbrain connectors auth <p> --token -`. */
export type TokenProviderName = 'fireflies' | 'slack';
export const TOKEN_PROVIDER_NAMES: readonly TokenProviderName[] = ['fireflies', 'slack'];
export function isTokenProviderName(name: string): name is TokenProviderName { return (TOKEN_PROVIDER_NAMES as readonly string[]).includes(name); }

/** A token that a local helper app issues (the GBrain Helper's loopback token for `imessage`): saved by setup, never through `connectors auth`. */
export type HelperTokenProviderName = 'imessage';

/** Every provider with a slot in the credential store. */
export type CredentialProviderName = ConnectorProviderName | TokenProviderName | HelperTokenProviderName;

/**
 * Auth strategy axis. `browser-session` (paste-in cookie) is the PRIMARY lane
 * for both providers — it is the only one proven to reach conversation history.
 * `oauth-pkce` is best-effort/forward-compat, offered only behind `--try-oauth`
 * (ChatGPT tokens are likely codex-scoped). `export-file` is the always-works
 * fallback handled by the conversation-archive skill, not by a live provider.
 */
export type AuthStrategyKind = 'oauth-pkce' | 'browser-session' | 'export-file';

/**
 * A persisted credential. The raw `Cookie` header is stored verbatim (never
 * parsed into individual cookies — they churn); it is the DURABLE credential
 * from which a short-lived `accessToken` is re-minted on 401.
 */
export interface ConnectorCredential {
  provider: CredentialProviderName;
  /** Which of several sign-ins to this service it is. Absent: the only or first one, `default`. */
  account?: string;
  strategy: 'oauth-pkce' | 'browser-session' | 'api-token';
  /** Bearer token (session accessToken or oauth access_token). Short-lived. */
  accessToken?: string;
  /** OAuth refresh token (oauth-pkce lane only). */
  refreshToken?: string;
  /** Raw `Cookie` header value (browser-session lane; the refresh credential). */
  cookie?: string;
  /** Epoch ms. Absent = unknown; the probe decides validity. */
  expiresAt?: number;
  /** Claude org uuid / ChatGPT account id (multi-account is a v2 field); the API-token account's user id. */
  accountId?: string;
  /** API-token lane: the account the probe reached when the token was saved (an email or workspace name), for status. */
  accountLabel?: string;
  /** API-token lane: whether the key is an app's or a person's own. Absent: not known. */
  accountKind?: 'bot' | 'user';
  /** ISO 8601 write time. Compared against auth_error_at by the dispatch gate. */
  savedAt: string;
  /** Whether this saved credential passed a live probe or was stored unverified. */
  verificationStatus?: 'verified' | 'unverified';
  /** ISO 8601 timestamp of the last successful live probe. */
  lastVerifiedAt?: string;
  /** ISO 8601 timestamp of the last observed use. */
  lastUsedAt?: string;
  /** Monotonic generation bumped on every CAS write. */
  grantGeneration?: number;
  /** Optional operator label. */
  label?: string;
}

/** Where a resolved credential came from — surfaced by `connectors status`. */
export interface ResolvedCredential {
  cred: ConnectorCredential;
  source: 'env' | 'file' | 'vault';
}

/** A conversation as seen in a provider's LIST endpoint (newest-first). */
export interface ConversationStub {
  id: string;
  title?: string;
  /** ISO 8601 UTC last-update time — the axis the watermark compares against. */
  updatedAt: string;
  createdAt?: string;
  /** What a detail fetch needs besides the id: the organization that listed it (claude), or the name in its link (perplexity). */
  orgId?: string;
  /** What else the provider calls it: an older export may name it by any of these ids. */
  otherIds?: readonly string[];
}

/** Verdict from a provider `probe()` — did the credential reach history? */
export type ProbeResult =
  | { ok: true }
  | {
      ok: false;
      kind: 'unauthorized' | 'forbidden_fingerprint' | 'rate_limited' | 'invalid_credential' | 'network' | 'drift';
      detail: string;
    };

/**
 * A chat-history provider. Mirrors `TranscriptAdapter` — one leaf module per
 * provider, registered in `registry.ts`.
 */
export interface ChatHistoryProvider {
  name: ConnectorProviderName;
  /** Which transcript adapter parses the spool this provider emits. */
  spoolFormat: TranscriptFormat;
  /** Ordered; first workable wins. First entry is the default lane. */
  strategies: AuthStrategyKind[];
  /** Dated, provisional — these are host formats gbrain does not control. */
  specTarget: HostSpecTarget;
  /** What its owner has to know before they connect it. */
  notice?: string;
  /** How its conversations come in when it refuses the sync. Without one: the official export. */
  whenBlocked?: string;
  /** OAuth config, present iff `strategies` includes 'oauth-pkce'. */
  oauth?: OAuthPkceConfig;
  /** Compile-time base origin; overridable in tests via `baseUrlOverride`. */
  baseUrl: string;
  /**
   * True when a detail fetch must name the organization that listed the
   * conversation (stubs carry `orgId`). A retained failure without a recorded
   * org is then never retried by id; it waits for a `--full` sync (#6387).
   */
  routesByOrg?: boolean;
  /**
   * Build the auth headers for a request from a resolved credential. Default
   * shape is `{ cookie, authorization: Bearer <accessToken> }` (either/both).
   * The orchestrator wires this into the client's `headers()`.
   */
  authHeaders(cred: ConnectorCredential): Promise<Record<string, string>>;
  /**
   * Re-mint a short-lived accessToken from the durable cookie (chatgpt:
   * `GET /api/auth/session`) through `client`, so the request keeps the
   * client's origin guard, redirect refusal, pacing and request budget
   * (#7515). Mutates `cred` in place and returns true on success, false when
   * the session holds no token; a refusal throws the client's terminal error.
   * Absent when the provider has no re-mint path (claude: the cookie IS the
   * auth, so a 401 is terminal → auth_required).
   */
  refreshAccessToken?(cred: ConnectorCredential, client: ConnectorClient, signal?: AbortSignal): Promise<boolean>;
  /** Cheap liveness check — does this credential reach conversation history? */
  probe(client: ConnectorClient, signal?: AbortSignal): Promise<ProbeResult>;
  /**
   * Yield conversation stubs newest-first. The caller stops paging at its
   * since-bound; the generator honors a per-pass page cap and aborts (never
   * silently truncates) on shape drift.
   */
  listConversations(
    client: ConnectorClient,
    opts?: { signal?: AbortSignal; stopBefore?: string },
  ): AsyncGenerator<ConversationStub>;
  /**
   * Fetch one conversation, normalized to the provider's NATIVE EXPORT object
   * shape — the exact shape the `spoolFormat` adapter already parses. Throws a
   * drift error when the payload lacks its required shape (missing `mapping`
   * for chatgpt, missing `chat_messages` for claude). `orgId` (from the
   * stub or the failed ledger) routes the fetch on `routesByOrg` providers.
   */
  fetchConversation(
    client: ConnectorClient,
    id: string,
    opts?: { signal?: AbortSignal; orgId?: string },
  ): Promise<Record<string, unknown>>;
  /**
   * Whether a fetched conversation leaves out what a gbrain read returned, so text from an attached library can't be
   * looked for in it. On a brain with a library such a conversation is a failed fetch, not an import.
   */
  hidesToolResults?(conversation: Record<string, unknown>): boolean;
  /** Paste-in credential-capture instructions for the browser-session lane. */
  sessionInstructions(account?: string): string;
}

/** OAuth 2.0 Authorization-Code + PKCE config (chatgpt only, forward-compat). */
export interface OAuthPkceConfig {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  scopes: string[];
  /** Loopback redirect port (ChatGPT/Codex convention: 1455). */
  redirectPort: number;
}
