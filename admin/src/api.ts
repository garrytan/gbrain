const BASE = '';

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly outcome?: 'failed' | 'unknown') { super(message); }
}

export function mutationOutcomeUnknown(cause: unknown): boolean {
  if (!(cause instanceof ApiError)) return true;
  if (cause.outcome) return cause.outcome === 'unknown';
  return cause.status >= 500 || cause.status === 408;
}

// v0.26.3 trust model (D11 + D12): the admin UI does NOT cache the
// bootstrap token in browser JS state. On 401, redirect to login —
// no auto-reauth via saved token, no localStorage/sessionStorage read.
// The HttpOnly cookie set by /admin/login is the only session credential.
let beforeLogin: string | null = null;
function goToLogin(): void {
  if (/^#(credentials|keys)\?/.test(window.location.hash)) beforeLogin = window.location.hash;
  window.location.hash = '#login';
}
/** The link to a form that was opened while signed out, once. */
export function pageBeforeLogin(): string | null {
  const back = beforeLogin;
  beforeLogin = null;
  return back;
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (res.status === 401) goToLogin();
    const retry = res.status === 429 ? ` Wait ${res.headers.get('retry-after') || '60'} seconds before retrying.` : '';
    const message = typeof body?.message === 'string' ? body.message : typeof body?.detail === 'string' ? body.detail : typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`;
    const next = body?.next_action ?? body?.fix;
    const remedy = typeof next === 'string' ? ` ${next}` : '';
    const outcome = body?.outcome === 'unknown' || body?.outcome === 'failed' ? body.outcome : undefined;
    throw new ApiError(message + remedy + retry, res.status, outcome);
  }
  return res.json();
}

// v0.36.1.0 (T15 / E6) — SVG fetch (text/plain payload, NOT JSON).
async function apiFetchText(path: string) {
  const res = await fetch(`${BASE}${path}`, { credentials: 'same-origin' });
  if (res.status === 401) {
    goToLogin();
    throw new Error('Unauthorized');
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** A change of what is saved. The sign-in outlives a restart of the server and the page's token doesn't, so a page left open gets a new one here. */
const savedPost = async (path: string, body: Record<string, unknown>, csrf: string) => {
  const post = (token: string) => apiFetch(`/admin/api/v1/${path}`, { method: 'POST', headers: { 'X-GBrain-CSRF': token }, body: JSON.stringify(body) });
  try { return await post(csrf); } catch (cause) {
    if (!(cause instanceof ApiError && cause.status === 403)) throw cause;
    const { csrf_token: now } = await api.savedKeys() as { csrf_token: string };
    if (now === csrf) throw cause;
    return post(now);
  }
};
const savedKeyPost = (id: string, action: 'secret' | 'details' | 'use' | 'revoke' | 'show', body: Record<string, unknown>, csrf: string) => savedPost(`connections/${encodeURIComponent(id)}/${action}`, body, csrf);

export const api = {
  oauthRequest: (id: string) => apiFetch(`/admin/api/oauth-requests/${encodeURIComponent(id)}`),
  decideOAuthRequest: (id: string, decision: 'approve' | 'deny', csrf: string, sourceId?: string) =>
    apiFetch(`/admin/api/oauth-requests/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify(sourceId === undefined ? { decision, csrf } : { decision, csrf, source_id: sourceId }) }),
  login: (token: string) => apiFetch('/admin/login', { method: 'POST', body: JSON.stringify({ token }) }),
  signOut: () => apiFetch('/admin/api/sign-out', { method: 'POST' }),
  signOutEverywhere: () => apiFetch('/admin/api/sign-out-everywhere', { method: 'POST' }),
  stats: (options?: RequestInit) => apiFetch('/admin/api/stats', options),
  health: (options?: RequestInit) => apiFetch('/admin/api/health-indicators', options),
  agents: () => apiFetch('/admin/api/agents'),
  agentsSpend: () => apiFetch('/admin/api/agents/spend'),
  sources: () => apiFetch('/admin/api/sources'),
  grantCatalog: (options?: RequestInit) => apiFetch('/admin/api/grant-catalog', options),
  clientGrant: (clientId: string) => apiFetch(`/admin/api/grants/${encodeURIComponent(clientId)}`),
  clientDetails: (clientId: string) => apiFetch(`/admin/api/clients/${encodeURIComponent(clientId)}`),
  clientSetup: (clientId: string, harness: string, flow?: string) => {
    const query = new URLSearchParams({ harness });
    if (flow) query.set('flow', flow);
    return apiFetch(`/admin/api/clients/${encodeURIComponent(clientId)}/setup?${query}`);
  },
  clientLifecycle: (clientId: string, body: Record<string, unknown>) => apiFetch(`/admin/api/clients/${encodeURIComponent(clientId)}/lifecycle`, { method: 'POST', body: JSON.stringify(body) }),
  registerClient: (body: Record<string, unknown>) => apiFetch('/admin/api/register-client', { method: 'POST', body: JSON.stringify(body) }),
  recoverClient: (clientId: string, harness?: string, flow?: string) => apiFetch('/admin/api/recover-client', { method: 'POST', body: JSON.stringify({ clientId, harness, flow }) }),
  updateClientGrant: (clientId: string, body: Record<string, unknown>) => apiFetch('/admin/api/rescope-client', { method: 'POST', body: JSON.stringify({ ...body, clientId }) }),
  requests: (page = 1, qs = '', options?: RequestInit) => apiFetch(`/admin/api/requests?page=${page}${qs}`, options),
  apiKeys: () => apiFetch('/admin/api/api-keys'),
  createApiKey(keyName: string, scopes: string[]) {
    return apiFetch('/admin/api/api-keys', { method: 'POST', body: JSON.stringify({ name: keyName, scopes }) });
  },
  revokeApiKey(id: string) {
    return apiFetch('/admin/api/api-keys/revoke', { method: 'POST', body: JSON.stringify({ id }) });
  },
  updateClientTtl: (clientId: string, tokenTtl: number | null) => apiFetch('/admin/api/update-client-ttl', { method: 'POST', body: JSON.stringify({ clientId, tokenTtl }) }),
  rescopeClient: (clientId: string, sourceId: string, federatedRead: string[]) =>
    apiFetch('/admin/api/rescope-client', {
      method: 'POST',
      body: JSON.stringify({ clientId, sourceId, federatedRead }),
    }),
  revokeClient: (clientId: string) => apiFetch('/admin/api/revoke-client', { method: 'POST', body: JSON.stringify({ clientId }) }),
  // v0.36.1.0 (T15 / E6) — calibration endpoints.
  calibrationProfile: (holder?: string, options?: RequestInit) =>
    apiFetch(`/admin/api/calibration/profile${holder ? `?holder=${encodeURIComponent(holder)}` : ''}`, options),
  calibrationChart: (type: string, holder?: string) =>
    apiFetchText(`/admin/api/calibration/charts/${encodeURIComponent(type)}${holder ? `?holder=${encodeURIComponent(holder)}` : ''}`),
  // v0.41 D2 — live minion-jobs dashboard snapshot.
  jobsWatch: () => apiFetch('/admin/api/jobs/watch'),
  savedKeys: () => apiFetch('/admin/api/v1/connections?store=vault'),
  saveKey: (id: string, body: Record<string, unknown>, csrf: string) => savedKeyPost(id, 'secret', body, csrf),
  editSavedKey: (id: string, body: Record<string, unknown>, csrf: string) => savedKeyPost(id, 'details', body, csrf),
  useSavedKey: (id: string, enabled: boolean, generation: number, csrf: string) => savedKeyPost(id, 'use', { enabled, expected_generation: generation }, csrf),
  removeSavedKey: (id: string, generation: number, csrf: string) => savedKeyPost(id, 'revoke', { expected_generation: generation }, csrf),
  showSavedKey: (id: string, csrf: string) => savedKeyPost(id, 'show', {}, csrf),
  keyFiles: () => apiFetch('/admin/api/v1/key-files'),
  saveKeyFile: (body: Record<string, unknown>, csrf: string) => savedPost('key-files', body, csrf),
  showKeyFile: (id: string, version: string | null, csrf: string) => savedPost(`key-files/${encodeURIComponent(id)}/show`, { expected_version: version }, csrf),
  removeKeyFile: (id: string, version: string | null, csrf: string) => savedPost(`key-files/${encodeURIComponent(id)}/remove`, { expected_version: version }, csrf),
  newRecoveryKey: (csrf: string) => savedPost('encryption/new-recovery-key', {}, csrf),
  confirmRecoveryKey: (body: Record<string, unknown>, csrf: string) => savedPost('encryption/confirm', body, csrf),
  payments: () => apiFetch('/admin/api/v1/payments'),
  changePayments: (what: 'card' | 'card/remove' | 'switch' | 'browser', body: Record<string, unknown>, csrf: string) => savedPost(`payments/${what}`, body, csrf),
  encryptSaved: (csrf: string) => savedPost('encryption/encrypt', {}, csrf),
};
