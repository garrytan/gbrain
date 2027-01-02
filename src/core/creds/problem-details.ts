/**
 * creds/problem-details — secret-redacting RFC 9457 (application/problem+json)
 * error normalizer for /admin/api/v1/connections/* endpoints.
 *
 * Pure module: no filesystem, process.env, or mutable module-level collections.
 * Every text field and log entry is mechanically scrubbed against known request,
 * vault, connector, and OAuth secrets plus common credential shapes.
 */

import { randomUUID } from 'node:crypto';
import {
  ConnectorAccessDeniedError,
  ConnectorAuthError,
  ConnectorCredentialFormatError,
  ConnectorForbiddenError,
  ConnectorHttpError,
  ConnectorNetworkError,
  ConnectorRateLimitedError,
  ConnectorResponseTooLargeError,
  ConnectorRunLimitError,
} from '../connectors/client.ts';
import { MeetingProviderError, MeetingShapeDriftError } from '../meetings/types.ts';
import { SlackApiError, SlackShapeDriftError } from '../slack/client.ts';
import { isCredentialError, type CredentialError } from './errors.ts';
import { formatRedactedErrorTrace, redactCredentialText } from './redact.ts';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';
const PROBLEM_TYPE_BASE = 'https://gbrain.dev/problems';
const DOC_BASE = 'docs/guides/credential-vault.md';

export type ProblemSideEffects =
  | 'none'
  | 'prior_secret_retained'
  | 'partial'
  | 'mutated'
  | 'unknown';

export type ConnectionErrorCode =
  | 'ADMIN_AUTH_REQUIRED'
  | 'SESSION_EXPIRED'
  | 'CSRF_REJECTED'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_REQUEST'
  | 'INVALID_CONNECTION_ID'
  | 'OAUTH_REQUIRED'
  | 'OAUTH_NOT_SUPPORTED'
  | 'OAUTH_CLIENT_NOT_CONFIGURED'
  | 'OAUTH_CLIENT_FILE_INVALID'
  | 'OAUTH_REDIRECT_NOT_REGISTERED'
  | 'INVALID_OAUTH_STATE'
  | 'INVALID_COMPLETION_TICKET'
  | 'COMPLETION_TICKET_EXPIRED'
  | 'TICKET_BINDING_MISMATCH'
  | 'TICKET_ALREADY_USED'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_INVALID'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'IDEMPOTENCY_IN_FLIGHT'
  | 'GENERATION_CONFLICT'
  | 'CONNECTION_NOT_FOUND'
<<<<<<< HEAD
  | 'CONVERSATIONS_BUSY'
=======
  | 'LINK_REFUSED'
  | 'NO_OPEN_LINK'
>>>>>>> origin/master
  | 'KEY_VIEW_PRIVATE_ONLY'
  | 'KEY_VIEW_NOT_LOGGED'
  | 'PROBE_FAILED'
  | 'KEY_NOT_CONFIRMED'
  | 'PROBE_UNSUPPORTED'
  | 'WRITE_SCOPE_REFUSED'
  | 'WRONG_ACCOUNT_CONSENTED'
  | 'IDENTITY_UNPROVEN'
  | 'CODE_REUSED'
  | 'INVALID_CLIENT'
  | 'NO_REFRESH_TOKEN'
  | 'VAULT_LOCK_BUSY'
  | 'VAULT_TRACKED_BY_GIT'
  | 'VAULT_KEY_UNAVAILABLE'
  | 'REFRESH_LEASE_BUSY'
  | 'RATE_LIMITED'
  | 'UPSTREAM_RATE_LIMITED'
  | 'UPSTREAM_ERROR'
  | 'INTERNAL_ERROR';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ConnectionErrorCode;
  detail: string;
  upstream: string | null;
  correlation_id: string;
  retryable: boolean;
  side_effects: ProblemSideEffects;
  retry_after: number | null;
  reconcile_hint: string | null;
  fix: string | null;
  doc_anchor: string;
}

interface ProblemTemplate {
  status: number;
  title: string;
  retryable: boolean;
  defaultSideEffects: ProblemSideEffects;
  defaultRetryAfter: number | null;
  defaultReconcileHint: string | null;
  defaultNextAction: string | null;
  anchor: string;
}

const PROBLEM_CATALOG: Readonly<Record<ConnectionErrorCode, ProblemTemplate>> = {
  ADMIN_AUTH_REQUIRED: {
    status: 401,
    title: 'Admin authentication required',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Sign in with the owner admin session and retry.',
    anchor: 'admin-auth',
  },
  SESSION_EXPIRED: {
    status: 401,
    title: 'Admin session expired',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Re-authenticate the owner admin session and retry.',
    anchor: 'admin-auth',
  },
  CSRF_REJECTED: {
    status: 403,
    title: 'Cross-origin or invalid CSRF request rejected',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Reload the admin view to obtain a fresh CSRF token and submit from the same origin.',
    anchor: 'csrf-protection',
  },
  UNSUPPORTED_MEDIA_TYPE: {
    status: 415,
    title: 'Unsupported Content-Type',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Send the request with Content-Type: application/json.',
    anchor: 'connections-api',
  },
  PAYLOAD_TOO_LARGE: {
    status: 413,
    title: 'Request body too large',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Send a smaller JSON payload within the 64 KiB limit.',
    anchor: 'connections-api',
  },
  INVALID_JSON: {
    status: 400,
    title: 'Malformed JSON body',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Send a valid JSON object body.',
    anchor: 'connections-api',
  },
  INVALID_REQUEST: {
    status: 400,
    title: 'Invalid request parameters',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Check the request fields against the v1 connections schema and retry.',
    anchor: 'connections-api',
  },
  INVALID_CONNECTION_ID: {
    status: 400,
    title: 'Invalid connection identifier',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Use canonical <provider>:<account> format (for example exa:default or google:alice@example.com).',
    anchor: 'connection-ids',
  },
  OAUTH_REQUIRED: {
    status: 400,
    title: 'Provider requires OAuth connect flow',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Start OAuth authorization via POST /admin/api/v1/connections/:id/oauth/start.',
    anchor: 'oauth-flow',
  },
  OAUTH_NOT_SUPPORTED: {
    status: 400,
    title: 'Provider does not support OAuth connect flow',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Store a secret via POST /admin/api/v1/connections/:id/secret instead.',
    anchor: 'secret-entry',
  },
  OAUTH_CLIENT_NOT_CONFIGURED: {
    status: 400,
    title: 'OAuth client credentials are not configured',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Send the account\'s Google client file to POST /admin/api/v1/connections/:id/client, then start OAuth again.',
    anchor: 'oauth-client-setup',
  },
  OAUTH_CLIENT_FILE_INVALID: {
    status: 422,
    title: 'Not a usable OAuth client file',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was saved, and an existing connection keeps working.',
    defaultNextAction: 'In the Google Cloud console, create an OAuth client of type "Web application", download its JSON file and send that.',
    anchor: 'oauth-client-setup',
  },
  OAUTH_REDIRECT_NOT_REGISTERED: {
    status: 422,
    title: 'The OAuth client does not allow this return address',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was saved, and an existing connection keeps working.',
    defaultNextAction: 'In the Google Cloud console, add the address to the client\'s "Authorized redirect URIs", download the JSON file again and send that.',
    anchor: 'oauth-client-setup',
  },
  INVALID_OAUTH_STATE: {
    status: 400,
    title: 'Invalid, expired, or replayed OAuth state',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'No credential was modified. Start a fresh OAuth connect attempt.',
    defaultNextAction: 'Call POST /admin/api/v1/connections/:id/oauth/start to begin a new flow.',
    anchor: 'oauth-flow',
  },
  INVALID_COMPLETION_TICKET: {
    status: 400,
    title: 'Invalid OAuth completion ticket',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'No credential was modified.',
    defaultNextAction: 'Start a fresh OAuth flow and exchange the newly issued completion_ticket.',
    anchor: 'oauth-flow',
  },
  COMPLETION_TICKET_EXPIRED: {
    status: 400,
    title: 'OAuth completion ticket expired',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Completion tickets expire after 60 seconds and no credential was written.',
    defaultNextAction: 'Restart OAuth via POST /admin/api/v1/connections/:id/oauth/start.',
    anchor: 'oauth-flow',
  },
  TICKET_BINDING_MISMATCH: {
    status: 403,
    title: 'OAuth completion ticket does not match this session or connection',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'No credential was modified.',
    defaultNextAction: 'Complete the OAuth flow from the same admin session and connection ID that started it.',
    anchor: 'oauth-flow',
  },
  TICKET_ALREADY_USED: {
    status: 409,
    title: 'OAuth completion ticket has already been consumed',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Fetch GET /admin/api/v1/connections to inspect current connection state, or replay with the original Idempotency-Key.',
    defaultNextAction: 'Start a new OAuth flow if you still need to reconnect.',
    anchor: 'oauth-flow',
  },
  IDEMPOTENCY_KEY_REQUIRED: {
    status: 400,
    title: 'Idempotency-Key header is required',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Include a unique Idempotency-Key header (1-128 printable ASCII characters) and retry.',
    anchor: 'idempotency',
  },
  IDEMPOTENCY_KEY_INVALID: {
    status: 400,
    title: 'Invalid Idempotency-Key header',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Provide an Idempotency-Key header matching 1-128 printable ASCII characters without whitespace.',
    anchor: 'idempotency',
  },
  IDEMPOTENCY_KEY_CONFLICT: {
    status: 409,
    title: 'Idempotency-Key reused with a different request payload',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'The prior request for this Idempotency-Key had different parameters.',
    defaultNextAction: 'Generate a fresh Idempotency-Key for the new request payload.',
    anchor: 'idempotency',
  },
  IDEMPOTENCY_IN_FLIGHT: {
    status: 409,
    title: 'A request with this Idempotency-Key is already in progress',
    retryable: true,
    defaultSideEffects: 'unknown',
    defaultRetryAfter: 1,
    defaultReconcileHint: 'Wait briefly and retry with the exact same Idempotency-Key to read the settled result.',
    defaultNextAction: 'Retry after 1 second with the same Idempotency-Key.',
    anchor: 'idempotency',
  },
  GENERATION_CONFLICT: {
    status: 409,
    title: 'Credential generation conflict',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Another writer updated or revoked this credential since you last read it.',
    defaultNextAction: 'Fetch GET /admin/api/v1/connections to read the latest grant_generation and retry.',
    anchor: 'concurrency-cas',
  },
  CONVERSATIONS_BUSY: {
    status: 409,
    title: 'Another run of this service is going on',
    retryable: true,
    defaultSideEffects: 'none',
    defaultRetryAfter: 10,
    defaultReconcileHint: null,
    defaultNextAction: 'Wait until the run is done (GET /admin/api/v1/conversations shows it), or stop it.',
    anchor: 'connections-api',
  },
  CONNECTION_NOT_FOUND: {
    status: 404,
    title: 'Connection not found',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Check GET /admin/api/v1/connections for configured connections.',
    anchor: 'connections-api',
  },
  LINK_REFUSED: {
    status: 409,
    title: 'This app can\'t be linked now',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Read GET /admin/api/v1/message-connections for the app\'s state.',
    defaultNextAction: null,
    anchor: 'troubleshooting',
  },
  NO_OPEN_LINK: {
    status: 404,
    title: 'No link is being made',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Start one with POST …/pairing.',
    anchor: 'troubleshooting',
  },
  KEY_VIEW_PRIVATE_ONLY: {
    status: 403,
    title: 'Keys are not shown at this address',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'Open the page over your private network, or start the server with GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY=1.',
    anchor: 'connections-api',
  },
  KEY_VIEW_NOT_LOGGED: {
    status: 503,
    title: 'Key not shown',
    retryable: true,
    defaultSideEffects: 'none',
    defaultRetryAfter: 5,
    defaultReconcileHint: null,
    defaultNextAction: 'Check that the database works with gbrain doctor, then try again.',
    anchor: 'connections-api',
  },
  PROBE_FAILED: {
    status: 422,
    title: 'Credential verification probe failed',
    retryable: false,
    defaultSideEffects: 'prior_secret_retained',
    defaultRetryAfter: null,
    defaultReconcileHint: 'The previously saved credential (if any) was kept intact.',
    defaultNextAction: 'Check the credential and retry, or submit with save_mode: "save_unverified" to store without probing.',
    anchor: 'secret-entry',
  },
  KEY_NOT_CONFIRMED: {
    status: 422,
    title: 'The provider did not confirm this key',
    retryable: false,
    defaultSideEffects: 'prior_secret_retained',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was saved. A key saved before stays as it was.',
    defaultNextAction: 'Use a key without limits, or save this one without use_first.',
    anchor: 'secret-entry',
  },
  PROBE_UNSUPPORTED: {
    status: 422,
    title: 'Live verification probe is not available for this provider',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was written to the credential store.',
    defaultNextAction: 'Retry with save_mode: "save_unverified" to store this secret explicitly as saved_unverified.',
    anchor: 'secret-entry',
  },
  WRITE_SCOPE_REFUSED: {
    status: 403,
    title: 'Write-capable OAuth scope refused',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Only read-only ingest scopes are accepted; nothing was stored.',
    defaultNextAction: 'Re-authorize using read-only scopes only.',
    anchor: 'oauth-scopes',
  },
  WRONG_ACCOUNT_CONSENTED: {
    status: 409,
    title: 'Consented account did not match requested connection account',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was written to the vault.',
    defaultNextAction: 'Restart OAuth and select the requested account on the provider chooser.',
    anchor: 'oauth-flow',
  },
  IDENTITY_UNPROVEN: {
    status: 422,
    title: 'Provider did not prove account identity for the OAuth grant',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was written to the vault.',
    defaultNextAction: 'Ensure openid and email scopes are granted and retry OAuth.',
    anchor: 'oauth-flow',
  },
  CODE_REUSED: {
    status: 400,
    title: 'OAuth authorization code was already used or expired',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was written to the vault.',
    defaultNextAction: 'Start a fresh OAuth flow via POST /admin/api/v1/connections/:id/oauth/start.',
    anchor: 'oauth-flow',
  },
  INVALID_CLIENT: {
    status: 422,
    title: 'Provider rejected the configured OAuth client credentials',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'The stored OAuth client secret may be rotated or deleted.',
    defaultNextAction: 'Update the provider OAuth client record and retry.',
    anchor: 'oauth-client-setup',
  },
  NO_REFRESH_TOKEN: {
    status: 422,
    title: 'Provider did not issue a refresh token',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was written to the vault.',
    defaultNextAction: 'Revoke existing app permissions at the provider and reconnect with prompt=consent.',
    anchor: 'oauth-flow',
  },
  VAULT_LOCK_BUSY: {
    status: 503,
    title: 'Credential store lock busy',
    retryable: true,
    defaultSideEffects: 'none',
    defaultRetryAfter: 2,
    defaultReconcileHint: 'Another CLI or admin mutation held the credential lock past the wait timeout.',
    defaultNextAction: 'Retry after Retry-After seconds.',
    anchor: 'concurrency-cas',
  },
  VAULT_KEY_UNAVAILABLE: {
    status: 503,
    title: 'The saved keys can\'t be opened',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: null,
    defaultNextAction: 'On the computer that runs GBrain, run gbrain custody doctor. It names the key that is missing.',
    anchor: 'vault_key_unavailable',
  },
  VAULT_TRACKED_BY_GIT: {
    status: 409,
    title: 'Git would commit the credential file',
    retryable: false,
    defaultSideEffects: 'none',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Nothing was written.',
    defaultNextAction: 'On the brain host, run git rm --cached on that file, cover it with a .gitignore, commit, then save again. If it was ever pushed, replace every key in it.',
    anchor: 'vault_tracked_by_git',
  },
  REFRESH_LEASE_BUSY: {
    status: 503,
    title: 'OAuth refresh lease busy',
    retryable: true,
    defaultSideEffects: 'none',
    defaultRetryAfter: 2,
    defaultReconcileHint: 'Another process is refreshing this grant.',
    defaultNextAction: 'Retry after Retry-After seconds.',
    anchor: 'concurrency-cas',
  },
  RATE_LIMITED: {
    status: 429,
    title: 'Admin connections rate limit exceeded',
    retryable: true,
    defaultSideEffects: 'none',
    defaultRetryAfter: 60,
    defaultReconcileHint: null,
    defaultNextAction: 'Wait for Retry-After seconds before retrying.',
    anchor: 'rate-limits',
  },
  UPSTREAM_RATE_LIMITED: {
    status: 429,
    title: 'Upstream provider rate-limited verification',
    retryable: true,
    defaultSideEffects: 'prior_secret_retained',
    defaultRetryAfter: 30,
    defaultReconcileHint: 'The existing credential (if any) was left unchanged.',
    defaultNextAction: 'Retry after Retry-After seconds, or use save_mode: "save_unverified".',
    anchor: 'rate-limits',
  },
  UPSTREAM_ERROR: {
    status: 502,
    title: 'Upstream provider request failed',
    retryable: true,
    defaultSideEffects: 'none',
    defaultRetryAfter: 5,
    defaultReconcileHint: 'Check provider status and retry.',
    defaultNextAction: 'Retry shortly or inspect provider connectivity.',
    anchor: 'troubleshooting',
  },
  INTERNAL_ERROR: {
    status: 500,
    title: 'Unexpected credential service error',
    retryable: false,
    defaultSideEffects: 'unknown',
    defaultRetryAfter: null,
    defaultReconcileHint: 'Read GET /admin/api/v1/connections before retrying to verify current state.',
    defaultNextAction: 'Check redacted server logs using the correlation_id.',
    anchor: 'troubleshooting',
  },
};

export class ConnectionProblemError extends Error {
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails, cause?: unknown) {
    super(problem.detail, cause !== undefined ? { cause } : undefined);
    this.name = 'ConnectionProblemError';
    this.problem = problem;
  }
}

export function isConnectionProblemError(err: unknown): err is ConnectionProblemError {
  return err instanceof ConnectionProblemError;
}

function problemTypeUri(code: ConnectionErrorCode): string {
  return `${PROBLEM_TYPE_BASE}/${code.toLowerCase().replace(/_/g, '-')}`;
}

export interface BuildProblemInput {
  code: ConnectionErrorCode;
  detail: string;
  upstream?: string | null;
  correlationId?: string;
  status?: number;
  title?: string;
  retryable?: boolean;
  sideEffects?: ProblemSideEffects;
  retryAfter?: number | null;
  reconcileHint?: string | null;
  fix?: string | null;
  docAnchor?: string;
  secrets?: readonly string[];
}

export function buildProblemDetails(input: BuildProblemInput): ProblemDetails {
  const tpl = PROBLEM_CATALOG[input.code];
  const secrets = input.secrets ?? [];
  const scrub = (v: string | null): string | null => (v === null ? null : redactCredentialText(v, secrets));
  const detailRaw = input.detail.trim() || tpl.title;
  return {
    type: problemTypeUri(input.code),
    title: redactCredentialText(input.title ?? tpl.title, secrets),
    status: input.status ?? tpl.status,
    code: input.code,
    detail: redactCredentialText(detailRaw, secrets),
    upstream: input.upstream !== undefined ? scrub(input.upstream) : null,
    correlation_id: input.correlationId ?? randomUUID(),
    retryable: input.retryable ?? tpl.retryable,
    side_effects: input.sideEffects ?? tpl.defaultSideEffects,
    retry_after: input.retryAfter !== undefined ? input.retryAfter : tpl.defaultRetryAfter,
    reconcile_hint: input.reconcileHint !== undefined ? scrub(input.reconcileHint) : tpl.defaultReconcileHint,
    fix: input.fix !== undefined ? scrub(input.fix) : tpl.defaultNextAction,
    doc_anchor: input.docAnchor ?? `${DOC_BASE}#${tpl.anchor}`,
  };
}

export function redactProblemDetails(problem: ProblemDetails, secrets: readonly string[]): ProblemDetails {
  const scrub = (v: string | null): string | null => (v === null ? null : redactCredentialText(v, secrets));
  return {
    ...problem,
    title: redactCredentialText(problem.title, secrets),
    detail: redactCredentialText(problem.detail, secrets),
    upstream: scrub(problem.upstream),
    reconcile_hint: scrub(problem.reconcile_hint),
    fix: scrub(problem.fix),
  };
}

function mapCredentialErrorCode(err: CredentialError): ConnectionErrorCode {
  switch (err.code) {
    case 'vault_lock_busy': return 'VAULT_LOCK_BUSY';
    case 'vault_tracked_by_git': return 'VAULT_TRACKED_BY_GIT';
    case 'vault_key_unavailable': return 'VAULT_KEY_UNAVAILABLE';
    case 'refresh_lease_busy': return 'REFRESH_LEASE_BUSY';
    case 'vault_generation_changed': return 'GENERATION_CONFLICT';
    case 'write_scope_refused': return 'WRITE_SCOPE_REFUSED';
    case 'wrong_account_consented': return 'WRONG_ACCOUNT_CONSENTED';
    case 'identity_unproven': return 'IDENTITY_UNPROVEN';
    case 'code_reused': return 'CODE_REUSED';
    case 'invalid_client': return 'INVALID_CLIENT';
    case 'no_refresh_token': return 'NO_REFRESH_TOKEN';
    case 'not_connected': return 'CONNECTION_NOT_FOUND';
    case 'rate_limited': return 'UPSTREAM_RATE_LIMITED';
    case 'creds_secret_empty':
    case 'creds_input_invalid':
      return 'INVALID_REQUEST';
    case 'state_mismatch':
      return 'INVALID_OAUTH_STATE';
    case 'invalid_grant_revoked':
    case 'invalid_grant_testing_expiry':
    case 'invalid_grant_clock_skew':
    case 'client_user_mismatch':
    case 'client_record_mismatch':
    case 'access_denied_test_user':
    case 'redirect_uri_mismatch':
    case 'admin_policy_enforced':
    case 'scope_missing':
    case 'api_not_enabled':
      return 'PROBE_FAILED';
    default:
      return 'UPSTREAM_ERROR';
  }
}

export interface NormalizeErrorOptions {
  correlationId?: string;
  upstream?: string | null;
  sideEffects?: ProblemSideEffects;
  secrets?: readonly string[];
}

export function normalizeConnectionError(err: unknown, opts: NormalizeErrorOptions = {}): ProblemDetails {
  const correlationId = opts.correlationId ?? randomUUID();
  const secrets = opts.secrets ?? [];

  if (isConnectionProblemError(err)) {
    return redactProblemDetails(
      { ...err.problem, correlation_id: err.problem.correlation_id || correlationId },
      secrets,
    );
  }

  if (isCredentialError(err)) {
    const code = mapCredentialErrorCode(err);
    return buildProblemDetails({
      code,
      detail: err.problem,
      upstream: opts.upstream ?? 'vault',
      correlationId,
      sideEffects: opts.sideEffects,
      fix: err.fix,
      secrets,
    });
  }

  if (err instanceof ConnectorRateLimitedError) {
    return buildProblemDetails({
      code: 'UPSTREAM_RATE_LIMITED',
      detail: err.message,
      upstream: opts.upstream ?? null,
      correlationId,
      sideEffects: opts.sideEffects ?? 'prior_secret_retained',
      retryAfter: 30,
      secrets,
    });
  }

  if (err instanceof ConnectorCredentialFormatError) {
    return buildProblemDetails({
      code: 'INVALID_REQUEST',
      detail: err.message,
      upstream: opts.upstream ?? null,
      correlationId,
      sideEffects: opts.sideEffects ?? 'prior_secret_retained',
      secrets,
    });
  }

  if (
    err instanceof ConnectorAuthError
    || err instanceof ConnectorAccessDeniedError
    || err instanceof ConnectorForbiddenError
  ) {
    return buildProblemDetails({
      code: 'PROBE_FAILED',
      detail: err.message,
      upstream: opts.upstream ?? null,
      correlationId,
      sideEffects: opts.sideEffects ?? 'prior_secret_retained',
      secrets,
    });
  }

  if (err instanceof ConnectorHttpError) {
    const code: ConnectionErrorCode = err.status === 429
      ? 'UPSTREAM_RATE_LIMITED'
      : err.status === 401 || err.status === 403
        ? 'PROBE_FAILED'
        : 'UPSTREAM_ERROR';
    return buildProblemDetails({
      code,
      detail: err.message,
      upstream: opts.upstream ?? null,
      correlationId,
      sideEffects: opts.sideEffects ?? 'prior_secret_retained',
      retryAfter: code === 'UPSTREAM_RATE_LIMITED' ? 30 : null,
      secrets,
    });
  }

  if (
    err instanceof ConnectorNetworkError
    || err instanceof ConnectorResponseTooLargeError
    || err instanceof ConnectorRunLimitError
    || err instanceof SlackApiError
    || err instanceof SlackShapeDriftError
    || err instanceof MeetingProviderError
    || err instanceof MeetingShapeDriftError
  ) {
    return buildProblemDetails({
      code: 'UPSTREAM_ERROR',
      detail: err.message,
      upstream: opts.upstream ?? null,
      correlationId,
      sideEffects: opts.sideEffects ?? 'prior_secret_retained',
      secrets,
    });
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const scrubbed = redactCredentialText(rawMsg, secrets);
  const firstLine = scrubbed.split('\n')[0]?.slice(0, 240) ?? 'Unexpected error';
  return buildProblemDetails({
    code: 'INTERNAL_ERROR',
    detail: firstLine,
    upstream: opts.upstream ?? null,
    correlationId,
    sideEffects: opts.sideEffects ?? 'unknown',
    secrets,
  });
}

/**
 * Format a safe single-block diagnostic log entry with all secrets scrubbed
 * across error messages, causes, and stack traces. Never emitted in HTTP bodies.
 */
export function formatSafeConnectionLog(
  event: string,
  correlationId: string,
  err: unknown,
  secrets: readonly string[],
  at: string = new Date().toISOString(),
): string {
  return formatRedactedErrorTrace(err, { command: `connections_v1:${event}:${correlationId}`, at }, secrets);
}
