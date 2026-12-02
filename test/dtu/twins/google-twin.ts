/**
 * Local loopback HTTP Digital Twin for Google Workspace APIs
 * (OAuth2 Token, Gmail v1, Calendar v3, People v1) running on Bun.serve (127.0.0.1:0).
 *
 * Stateful wire simulator supporting:
 * - OAuth2 token lifecycle (expired initial token -> 401 -> RFC 6749 refresh -> new Bearer)
 * - Multi-page cursor pagination (nextPageToken)
 * - Programmable 429 & 403 rateLimitExceeded with Retry-After (delta-seconds + HTTP-date)
 * - Programmable 403 accessNotConfigured (google.rpc.ErrorInfo) & scope errors
 * - Incremental watermarks (Gmail historyId + 404 expiry; Calendar/People syncToken + 410 expiry)
 * - Request/response contract validation and full wire audit log for repeatable artifacts
 */

import {
  buildCalendarEventWire,
  buildGmailThreadWire,
  buildPeopleContactWire,
  validateCalendarListRequest,
  validateOAuthTokenRequest,
  validatePeopleListRequest,
  type ContractViolation,
  type SyntheticCalendarEvent,
  type SyntheticContact,
  type SyntheticGmailMessage,
} from '../contracts/google-contract.ts';

export interface WireLogEntry {
  seq: number;
  tsMs: number;
  method: string;
  path: string;
  query: string;
  status: number;
  authState: 'none' | 'valid' | 'expired' | 'invalid';
  retryAfterSent?: string;
  contractViolations: ContractViolation[];
}

export interface RateLimitRule {
  /** Substring matched against pathname (e.g. '/users/me/threads/t-rate'). */
  pathContains: string;
  /** How many times to return the rate-limit response before succeeding. */
  remainingFailures: number;
  /** HTTP status: 429 or 403 (rateLimitExceeded). */
  status: 429 | 403;
  /** Value of Retry-After header ('0', '1', HTTP-date string, or undefined to omit). */
  retryAfter?: string;
  /** Compute an RFC 7231 HTTP-date Retry-After header at response time (seconds ahead of Date.now()). */
  retryAfterHttpDateSeconds?: number;
}

export interface GoogleTwinState {
  accountEmail: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  activeTokens: Set<string>;
  expiredTokens: Set<string>;
  issuedTokenSeq: number;
  refreshRevoked: boolean;
  grantedScopes: string[];

  // Gmail
  profileHistoryId: string;
  messages: SyntheticGmailMessage[];
  messagesPageSize: number;
  /** Ordered history records: each has id and touched threadIds. */
  historyRecords: Array<{ id: string; threadIds: string[] }>;
  historyExpired: boolean;
  disabledApis: Set<'gmail' | 'calendar' | 'people'>;
  scopeMissingApis: Set<'gmail' | 'calendar' | 'people'>;
  rateLimits: RateLimitRule[];

  // Calendar
  calendarEvents: SyntheticCalendarEvent[];
  calendarDeltaEvents: SyntheticCalendarEvent[];
  calendarPageSize: number;
  calendarSyncToken: string;
  calendarNextSyncToken: string;
  calendarSyncTokenExpired: boolean;

  // People
  contacts: SyntheticContact[];
  contactsDelta: SyntheticContact[];
  contactsPageSize: number;
  peopleSyncToken: string;
  peopleNextSyncToken: string;
  peopleSyncTokenExpired: boolean;
}

export interface GoogleTwinHandle {
  origin: string;
  port: number;
  state: GoogleTwinState;
  requests: WireLogEntry[];
  violations: ContractViolation[];
  resetLogs(): void;
  stop(): void;
}

export function createDefaultGoogleTwinState(nowMs = Date.now()): GoogleTwinState {
  const day = 86_400_000;
  return {
    accountEmail: 'alice-example@acme-example.test',
    clientId: '123456789012-twinclient0001.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-twin-synthetic-secret-0001',
    refreshToken: '1//twin-refresh-token-0001',
    activeTokens: new Set(['ya29.twin-active-0']),
    expiredTokens: new Set(['ya29.twin-initial-expired']),
    issuedTokenSeq: 0,
    refreshRevoked: false,
    grantedScopes: [
      'openid',
      'email',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/contacts.readonly',
    ],

    profileHistoryId: '1000',
    messagesPageSize: 2, // Force multi-page nextPageToken pagination across 5 messages
    messages: [
      {
        id: 'm-001',
        threadId: 't-001',
        internalDateMs: nowMs - 4 * day,
        subject: 'Q4 Roadmap Kickoff',
        from: 'Bob Example <bob-example@acme-example.test>',
        to: 'alice-example@acme-example.test',
        bodyText: 'Hi Alice, sharing the Q4 roadmap milestones for Acme Example.',
        bodyHtml: '<p>Hi Alice, sharing the <b>Q4 roadmap</b> milestones for Acme Example.</p>',
      },
      {
        id: 'm-002',
        threadId: 't-002',
        internalDateMs: nowMs - 3 * day,
        subject: 'Architecture Review Invite',
        from: 'Carol Example <carol-example@acme-example.test>',
        to: 'alice-example@acme-example.test',
        bodyText: 'Please join the architecture review session on Thursday.',
        calendarMethod: 'REQUEST',
      },
      {
        id: 'm-003',
        threadId: 't-003',
        internalDateMs: nowMs - 2 * day,
        subject: 'Automated Build Digest',
        from: 'CI Bot <ci-bot@acme-example.test>',
        to: 'alice-example@acme-example.test',
        bodyText: 'Nightly build status: green across 4 shards.',
        autoSubmitted: 'auto-generated',
      },
      {
        id: 'm-004',
        threadId: 't-004',
        internalDateMs: nowMs - 1 * day,
        subject: 'Vendor Quote Follow-up',
        from: 'Dana Example <dana-example@acme-example.test>',
        to: 'alice-example@acme-example.test',
        bodyText: 'Following up on the revised pricing quote for next quarter.',
      },
      {
        id: 'm-005',
        threadId: 't-005',
        internalDateMs: nowMs - 6 * 3_600_000,
        subject: 'Empty Payload Edge Case',
        from: 'Bob Example <bob-example@acme-example.test>',
        to: 'alice-example@acme-example.test',
        bodyText: '',
        malformedEmptyBody: true,
      },
    ],
    historyRecords: [],
    historyExpired: false,
    disabledApis: new Set(),
    scopeMissingApis: new Set(),
    rateLimits: [],

    calendarPageSize: 2,
    calendarSyncToken: 'cal-sync-v1',
    calendarNextSyncToken: 'cal-sync-v2',
    calendarSyncTokenExpired: false,
    calendarEvents: [
      {
        id: 'ev-001',
        summary: 'Acme Weekly Sync',
        startIso: new Date(nowMs - 2 * day).toISOString(),
        endIso: new Date(nowMs - 2 * day + 3_600_000).toISOString(),
        organizerEmail: 'alice-example@acme-example.test',
        attendees: [
          { email: 'alice-example@acme-example.test', displayName: 'Alice Example', responseStatus: 'accepted' },
          { email: 'bob-example@acme-example.test', displayName: 'Bob Example', responseStatus: 'accepted' },
        ],
        visibility: 'default',
        updatedIso: new Date(nowMs - 2 * day).toISOString(),
      },
      {
        id: 'ev-002',
        summary: 'Private Doctor Appointment',
        startIso: new Date(nowMs - 1 * day).toISOString(),
        endIso: new Date(nowMs - 1 * day + 3_600_000).toISOString(),
        organizerEmail: 'alice-example@acme-example.test',
        attendees: [{ email: 'alice-example@acme-example.test', responseStatus: 'accepted' }],
        visibility: 'private',
        updatedIso: new Date(nowMs - 1 * day).toISOString(),
      },
      {
        id: 'ev-003',
        summary: 'Design Deep Dive',
        startIso: new Date(nowMs + 1 * day).toISOString(),
        endIso: new Date(nowMs + 1 * day + 3_600_000).toISOString(),
        organizerEmail: 'carol-example@acme-example.test',
        attendees: [
          { email: 'alice-example@acme-example.test', responseStatus: 'accepted' },
          { email: 'carol-example@acme-example.test', responseStatus: 'accepted' },
        ],
        visibility: 'public',
        updatedIso: new Date(nowMs - 3_600_000).toISOString(),
      },
    ],
    calendarDeltaEvents: [],

    contactsPageSize: 2,
    peopleSyncToken: 'people-sync-v1',
    peopleNextSyncToken: 'people-sync-v2',
    peopleSyncTokenExpired: false,
    contacts: [
      {
        resourceName: 'people/c0001',
        etag: 'etag-c1',
        displayName: 'Bob Example',
        email: 'bob-example@acme-example.test',
        organization: 'Acme Example Inc',
        title: 'Engineering Lead',
      },
      {
        resourceName: 'people/c0002',
        etag: 'etag-c2',
        displayName: 'Carol Example',
        email: 'carol-example@acme-example.test',
        organization: 'Acme Example Inc',
        title: 'Staff Architect',
      },
      {
        resourceName: 'people/c0003',
        etag: 'etag-c3',
        displayName: 'Dana Example',
        email: 'dana-example@acme-example.test',
        organization: 'Beta Example LLC',
        title: 'Partner',
      },
    ],
    contactsDelta: [],
  };
}

export function startGoogleTwin(initialState?: GoogleTwinState): GoogleTwinHandle {
  const state = initialState ?? createDefaultGoogleTwinState();
  const requests: WireLogEntry[] = [];
  const violations: ContractViolation[] = [];
  let seq = 0;

  const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        date: new Date().toUTCString(),
        ...headers,
      },
    });

  const record = (
    req: Request,
    url: URL,
    status: number,
    authState: WireLogEntry['authState'],
    reqViolations: ContractViolation[],
    retryAfterSent?: string,
  ) => {
    seq++;
    if (reqViolations.length > 0) violations.push(...reqViolations);
    requests.push({
      seq,
      tsMs: Date.now(),
      method: req.method,
      path: url.pathname,
      query: url.search,
      status,
      authState,
      ...(retryAfterSent !== undefined ? { retryAfterSent } : {}),
      contractViolations: reqViolations,
    });
  };

  const checkAuth = (req: Request): WireLogEntry['authState'] => {
    const h = req.headers.get('authorization');
    if (!h || !h.startsWith('Bearer ')) return 'none';
    const tok = h.slice('Bearer '.length).trim();
    if (state.activeTokens.has(tok)) return 'valid';
    if (state.expiredTokens.has(tok)) return 'expired';
    return 'invalid';
  };

  const matchRateLimit = (pathname: string): RateLimitRule | null => {
    for (const rule of state.rateLimits) {
      if (rule.remainingFailures > 0 && pathname.includes(rule.pathContains)) {
        rule.remainingFailures--;
        return rule;
      }
    }
    return null;
  };

  const apiFromPath = (pathname: string): 'gmail' | 'calendar' | 'people' | null => {
    if (pathname.startsWith('/gmail/')) return 'gmail';
    if (pathname.startsWith('/calendar/')) return 'calendar';
    if (pathname.startsWith('/v1/')) return 'people';
    return null;
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const reqViolations: ContractViolation[] = [];

      // 1. OAuth2 Token endpoint (POST /oauth2/token)
      if (url.pathname === '/oauth2/token' && req.method === 'POST') {
        const rawBody = await req.text();
        const { violations: v, params } = validateOAuthTokenRequest(req.headers, rawBody);
        reqViolations.push(...v);
        if (v.length > 0) {
          record(req, url, 400, 'none', reqViolations);
          return jsonRes({ error: 'invalid_request', error_description: v.map((x) => x.detail).join('; ') }, 400);
        }
        if (params.get('client_id') !== state.clientId || params.get('client_secret') !== state.clientSecret) {
          record(req, url, 401, 'invalid', reqViolations);
          return jsonRes({ error: 'invalid_client', error_description: 'Unauthorized client' }, 401);
        }
        if (state.refreshRevoked || params.get('refresh_token') !== state.refreshToken) {
          record(req, url, 400, 'invalid', reqViolations);
          return jsonRes({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
        }
        state.issuedTokenSeq++;
        const nextToken = `ya29.twin-refreshed-${state.issuedTokenSeq}`;
        state.activeTokens.add(nextToken);
        record(req, url, 200, 'valid', reqViolations);
        return jsonRes({
          access_token: nextToken,
          expires_in: 3600,
          token_type: 'Bearer',
          scope: state.grantedScopes.join(' '),
        });
      }

      // 2. Bearer auth check on all REST APIs
      const authState = checkAuth(req);
      if (authState !== 'valid') {
        record(req, url, 401, authState, reqViolations);
        return jsonRes(
          { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Invalid Credentials' } },
          401,
        );
      }

      // 3. API-level disabled / scope-missing faults
      const api = apiFromPath(url.pathname);
      if (api && state.disabledApis.has(api)) {
        const svcMap = {
          gmail: { api: 'gmail.googleapis.com', title: 'Gmail API' },
          calendar: { api: 'calendar-json.googleapis.com', title: 'Google Calendar API' },
          people: { api: 'people.googleapis.com', title: 'People API' },
        }[api];
        const project = state.clientId.match(/^(\d+)-/)?.[1] ?? '123456789012';
        record(req, url, 403, authState, reqViolations);
        return jsonRes(
          {
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: `${svcMap.title} has not been used in project ${project} before or it is disabled.`,
              errors: [{ reason: 'accessNotConfigured' }],
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'SERVICE_DISABLED',
                  metadata: {
                    service: svcMap.api,
                    serviceTitle: svcMap.title,
                    consumer: `projects/${project}`,
                    activationUrl: `https://console.developers.google.com/apis/api/${svcMap.api}/overview?project=${project}`,
                  },
                },
              ],
            },
          },
          403,
        );
      }
      if (api && state.scopeMissingApis.has(api)) {
        record(req, url, 403, authState, reqViolations);
        return jsonRes(
          {
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'Request had insufficient authentication scopes.',
              errors: [{ reason: 'insufficientPermissions' }],
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
                },
              ],
            },
          },
          403,
        );
      }

      // 4. Rate-limit injection (429 / 403 rateLimitExceeded with Retry-After)
      const rl = matchRateLimit(url.pathname);
      if (rl) {
        const headers: Record<string, string> = {};
        const effectiveRetryAfter = rl.retryAfterHttpDateSeconds !== undefined
          ? new Date(Date.now() + rl.retryAfterHttpDateSeconds * 1000).toUTCString()
          : rl.retryAfter;
        if (effectiveRetryAfter !== undefined) headers['retry-after'] = effectiveRetryAfter;
        record(req, url, rl.status, authState, reqViolations, effectiveRetryAfter);
        return jsonRes(
          rl.status === 429
            ? { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate Limit Exceeded' } }
            : {
                error: {
                  code: 403,
                  status: 'PERMISSION_DENIED',
                  message: 'User-rate limit exceeded.',
                  errors: [{ reason: 'userRateLimitExceeded' }],
                },
              },
          rl.status,
          headers,
        );
      }

      // 5. Gmail routes
      if (url.pathname === '/gmail/v1/users/me/profile') {
        record(req, url, 200, authState, reqViolations);
        return jsonRes({ emailAddress: state.accountEmail, historyId: state.profileHistoryId });
      }
      if (url.pathname === '/gmail/v1/users/me/labels') {
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          labels: [
            { id: 'INBOX', name: 'INBOX', type: 'system' },
            { id: 'SENT', name: 'SENT', type: 'system' },
            { id: 'Label_1', name: 'Acme-Alerts', type: 'user' },
          ],
        });
      }
      if (url.pathname === '/gmail/v1/users/me/settings/sendAs') {
        record(req, url, 200, authState, reqViolations);
        return jsonRes({ sendAs: [{ sendAsEmail: state.accountEmail, isPrimary: true }] });
      }
      if (url.pathname === '/gmail/v1/users/me/messages') {
        const q = url.searchParams.get('q') ?? '';
        const after = /after:(\d+)/.exec(q);
        const before = /before:(\d+)/.exec(q);
        let msgs = [...state.messages];
        if (after) msgs = msgs.filter((m) => Math.floor(m.internalDateMs / 1000) >= Number(after[1]));
        if (before) msgs = msgs.filter((m) => Math.floor(m.internalDateMs / 1000) < Number(before[1]));
        msgs.sort((a, b) => b.internalDateMs - a.internalDateMs);
        const token = url.searchParams.get('pageToken');
        const offset = token ? Number(token.replace(/^p_/, '')) : 0;
        const page = msgs.slice(offset, offset + state.messagesPageSize);
        const nextOffset = offset + state.messagesPageSize;
        const nextPageToken = nextOffset < msgs.length ? `p_${nextOffset}` : undefined;
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          messages: page.map((m) => ({ id: m.id, threadId: m.threadId })),
          ...(nextPageToken ? { nextPageToken } : {}),
        });
      }
      if (url.pathname === '/gmail/v1/users/me/history') {
        const startHistoryId = url.searchParams.get('startHistoryId') ?? '';
        if (state.historyExpired) {
          record(req, url, 404, authState, reqViolations);
          return jsonRes({ error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } }, 404);
        }
        const relevant = state.historyRecords.filter((r) => Number(r.id) > Number(startHistoryId));
        const token = url.searchParams.get('pageToken');
        const offset = token ? Number(token.replace(/^hp_/, '')) : 0;
        const page = relevant.slice(offset, offset + 2);
        const nextOffset = offset + 2;
        const nextPageToken = nextOffset < relevant.length ? `hp_${nextOffset}` : undefined;
        const history = page.map((r) => ({
          id: r.id,
          messagesAdded: r.threadIds.map((tid) => ({ message: { id: `m-${tid}`, threadId: tid } })),
        }));
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          ...(history.length > 0 ? { history } : {}),
          historyId: state.profileHistoryId,
          ...(nextPageToken ? { nextPageToken } : {}),
        });
      }
      const threadMatch = url.pathname.match(/^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/);
      if (threadMatch) {
        const tid = decodeURIComponent(threadMatch[1]!);
        const threadMsgs = state.messages.filter((m) => m.threadId === tid);
        if (threadMsgs.length === 0) {
          record(req, url, 404, authState, reqViolations);
          return jsonRes({ error: { code: 404, status: 'NOT_FOUND', message: `Thread ${tid} not found` } }, 404);
        }
        const { wire, violations: rv } = buildGmailThreadWire(tid, threadMsgs);
        reqViolations.push(...rv);
        record(req, url, 200, authState, reqViolations);
        return jsonRes(wire);
      }

      // 6. Calendar routes
      if (url.pathname === '/calendar/v3/users/me/calendarList') {
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          items: [{ id: state.accountEmail, summary: 'Primary', primary: true, accessRole: 'owner' }],
        });
      }
      if (url.pathname === '/calendar/v3/calendars/primary') {
        record(req, url, 200, authState, reqViolations);
        return jsonRes({ id: state.accountEmail, summary: 'Primary' });
      }
      const calEventsMatch = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
      if (calEventsMatch) {
        reqViolations.push(...validateCalendarListRequest(url));
        if (reqViolations.length > 0) {
          record(req, url, 400, authState, reqViolations);
          return jsonRes({ error: { code: 400, message: reqViolations.map((x) => x.detail).join('; ') } }, 400);
        }
        const syncToken = url.searchParams.get('syncToken');
        if (syncToken) {
          if (state.calendarSyncTokenExpired) {
            record(req, url, 410, authState, reqViolations);
            return jsonRes(
              {
                error: {
                  code: 410,
                  status: 'FAILED_PRECONDITION',
                  message: 'Sync token is no longer valid, a full sync is required.',
                  details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'EXPIRED_SYNC_TOKEN' }],
                },
              },
              410,
            );
          }
          record(req, url, 200, authState, reqViolations);
          return jsonRes({
            items: state.calendarDeltaEvents.map(buildCalendarEventWire),
            nextSyncToken: state.calendarNextSyncToken,
          });
        }
        const token = url.searchParams.get('pageToken');
        const offset = token ? Number(token.replace(/^cp_/, '')) : 0;
        const page = state.calendarEvents.slice(offset, offset + state.calendarPageSize);
        const nextOffset = offset + state.calendarPageSize;
        const nextPageToken = nextOffset < state.calendarEvents.length ? `cp_${nextOffset}` : undefined;
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          items: page.map(buildCalendarEventWire),
          ...(nextPageToken ? { nextPageToken } : { nextSyncToken: state.calendarSyncToken }),
        });
      }

      // 7. People routes
      if (url.pathname === '/v1/people/me/connections') {
        reqViolations.push(...validatePeopleListRequest(url));
        if (reqViolations.length > 0) {
          record(req, url, 400, authState, reqViolations);
          return jsonRes({ error: { code: 400, message: reqViolations.map((x) => x.detail).join('; ') } }, 400);
        }
        const syncToken = url.searchParams.get('syncToken');
        if (syncToken) {
          if (state.peopleSyncTokenExpired) {
            record(req, url, 410, authState, reqViolations);
            return jsonRes({ error: { code: 410, status: 'FAILED_PRECONDITION', message: 'Sync token expired' } }, 410);
          }
          record(req, url, 200, authState, reqViolations);
          return jsonRes({
            connections: state.contactsDelta.map(buildPeopleContactWire),
            nextSyncToken: state.peopleNextSyncToken,
          });
        }
        const token = url.searchParams.get('pageToken');
        const offset = token ? Number(token.replace(/^pp_/, '')) : 0;
        const page = state.contacts.slice(offset, offset + state.contactsPageSize);
        const nextOffset = offset + state.contactsPageSize;
        const nextPageToken = nextOffset < state.contacts.length ? `pp_${nextOffset}` : undefined;
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          connections: page.map(buildPeopleContactWire),
          ...(nextPageToken ? { nextPageToken } : { nextSyncToken: state.peopleSyncToken }),
        });
      }
      if (url.pathname === '/v1/contactGroups') {
        record(req, url, 200, authState, reqViolations);
        return jsonRes({
          contactGroups: [{ resourceName: 'contactGroups/myContacts', name: 'myContacts', groupType: 'SYSTEM_CONTACT_GROUP' }],
        });
      }

      record(req, url, 404, authState, reqViolations);
      return jsonRes({ error: { code: 404, message: `Twin route not found: ${req.method} ${url.pathname}` } }, 404);
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port!}`,
    port: server.port!,
    state,
    requests,
    violations,
    resetLogs() {
      requests.length = 0;
      violations.length = 0;
    },
    stop() {
      server.stop(true);
    },
  };
}
