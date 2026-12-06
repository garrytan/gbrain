/**
 * Contract validators & synthetic real-shape payload builders for Google REST APIs
 * (OAuth2 Token, Gmail v1, Calendar v3, People v1).
 *
 * Unlike hand-written inline fetch stubs, the digital twin validates BOTH incoming
 * client wire requests AND outgoing twin responses against real documented Google
 * wire invariants (RFC 6749 form encoding on /oauth2/token, bare media types on
 * Gmail MessagePart.mimeType with method= on headers[], mutual exclusion of
 * Calendar syncToken vs timeMin/timeMax, mandatory personFields on People API).
 */

export interface ContractViolation {
  endpoint: string;
  direction: 'request' | 'response';
  rule: string;
  detail: string;
}

export interface SyntheticGmailMessage {
  id: string;
  threadId: string;
  internalDateMs: number;
  subject: string;
  from: string;
  to: string;
  bodyText: string;
  bodyHtml?: string;
  labelIds?: string[];
  autoSubmitted?: string;
  calendarMethod?: 'REQUEST' | 'REPLY' | 'CANCEL';
  malformedEmptyBody?: boolean;
}

export interface SyntheticCalendarEvent {
  id: string;
  summary: string;
  startIso: string;
  endIso: string;
  organizerEmail: string;
  attendees: Array<{ email: string; displayName?: string; responseStatus?: string }>;
  visibility?: 'default' | 'public' | 'private' | 'confidential';
  status?: 'confirmed' | 'cancelled';
  updatedIso: string;
}

export interface SyntheticContact {
  resourceName: string;
  etag: string;
  displayName: string;
  email: string;
  organization?: string;
  title?: string;
  deleted?: boolean;
}

export function b64url(text: string): string {
  return Buffer.from(text, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Validate incoming OAuth2 token refresh request per RFC 6749 §6. */
export function validateOAuthTokenRequest(
  headers: Headers,
  rawBody: string,
): { violations: ContractViolation[]; params: URLSearchParams } {
  const violations: ContractViolation[] = [];
  const ct = (headers.get('content-type') ?? '').toLowerCase();
  if (!ct.includes('application/x-www-form-urlencoded')) {
    violations.push({
      endpoint: '/oauth2/token',
      direction: 'request',
      rule: 'rfc6749_form_content_type',
      detail: `Expected application/x-www-form-urlencoded, got "${ct || '(missing)'}"`,
    });
  }
  const params = new URLSearchParams(rawBody);
  const grantType = params.get('grant_type');
  if (grantType !== 'refresh_token' && grantType !== 'authorization_code') {
    violations.push({
      endpoint: '/oauth2/token',
      direction: 'request',
      rule: 'rfc6749_grant_type',
      detail: `Invalid or missing grant_type: "${grantType ?? ''}"`,
    });
  }
  for (const field of ['client_id', 'client_secret']) {
    if (!params.get(field)?.trim()) {
      violations.push({
        endpoint: '/oauth2/token',
        direction: 'request',
        rule: `rfc6749_missing_${field}`,
        detail: `Missing required form field ${field}`,
      });
    }
  }
  if (grantType === 'refresh_token' && !params.get('refresh_token')?.trim()) {
    violations.push({
      endpoint: '/oauth2/token',
      direction: 'request',
      rule: 'rfc6749_missing_refresh_token',
      detail: 'Missing required form field refresh_token',
    });
  }
  return { violations, params };
}

/** Validate incoming Calendar events.list query per Google Calendar API v3 contract. */
export function validateCalendarListRequest(url: URL): ContractViolation[] {
  const violations: ContractViolation[] = [];
  const hasSyncToken = url.searchParams.has('syncToken');
  const hasWindow = url.searchParams.has('timeMin') || url.searchParams.has('timeMax');
  if (hasSyncToken && hasWindow) {
    violations.push({
      endpoint: url.pathname,
      direction: 'request',
      rule: 'calendar_synctoken_window_mutex',
      detail: 'Google Calendar API v3 forbids combining syncToken with timeMin/timeMax',
    });
  }
  return violations;
}

/** Validate incoming People connections.list query per Google People API v1 contract. */
export function validatePeopleListRequest(url: URL): ContractViolation[] {
  const violations: ContractViolation[] = [];
  if (!url.searchParams.get('personFields')?.trim()) {
    violations.push({
      endpoint: url.pathname,
      direction: 'request',
      rule: 'people_missing_personFields',
      detail: 'Google People API v1 requires non-empty personFields query parameter',
    });
  }
  return violations;
}

/** Build a real-shape Gmail thread wire response and enforce wire invariants on it. */
export function buildGmailThreadWire(
  threadId: string,
  messages: SyntheticGmailMessage[],
): { wire: Record<string, unknown>; violations: ContractViolation[] } {
  const violations: ContractViolation[] = [];
  const wireMessages = messages.map((m) => {
    const headers: Array<{ name: string; value: string }> = [
      { name: 'Subject', value: m.subject },
      { name: 'From', value: m.from },
      { name: 'To', value: m.to },
      { name: 'Date', value: new Date(m.internalDateMs).toUTCString() },
    ];
    if (m.autoSubmitted) {
      headers.push({ name: 'Auto-Submitted', value: m.autoSubmitted });
    }

    let payload: Record<string, unknown>;
    if (m.malformedEmptyBody) {
      payload = { mimeType: 'text/plain', headers };
    } else if (m.calendarMethod) {
      // Real Gmail API shape: bare media type on part.mimeType; method= on part.headers[].
      payload = {
        mimeType: 'multipart/mixed',
        headers,
        parts: [
          { mimeType: 'text/plain', body: { size: m.bodyText.length, data: b64url(m.bodyText) } },
          {
            partId: '1',
            mimeType: 'text/calendar',
            filename: 'invite.ics',
            headers: [
              { name: 'Content-Type', value: `text/calendar; charset="UTF-8"; method=${m.calendarMethod}` },
              { name: 'Content-Transfer-Encoding', value: 'base64' },
            ],
            body: { size: 32, data: b64url('BEGIN:VCALENDAR\r\nEND:VCALENDAR') },
          },
        ],
      };
    } else if (m.bodyHtml) {
      payload = {
        mimeType: 'multipart/alternative',
        headers,
        parts: [
          { mimeType: 'text/plain', body: { size: m.bodyText.length, data: b64url(m.bodyText) } },
          { mimeType: 'text/html', body: { size: m.bodyHtml.length, data: b64url(m.bodyHtml) } },
        ],
      };
    } else {
      payload = {
        mimeType: 'text/plain',
        headers,
        body: { size: m.bodyText.length, data: b64url(m.bodyText) },
      };
    }

    return {
      id: m.id,
      threadId: m.threadId,
      internalDate: String(m.internalDateMs),
      labelIds: m.labelIds ?? ['INBOX'],
      snippet: m.malformedEmptyBody ? undefined : m.bodyText.slice(0, 120),
      payload,
    };
  });

  const wire = { id: threadId, historyId: '1000', messages: wireMessages };
  validateGmailThreadResponse(wire, violations);
  return { wire, violations };
}

/** Validate Gmail thread response against real Google wire invariants (prevents fixture drift). */
export function validateGmailThreadResponse(
  wire: Record<string, unknown>,
  violations: ContractViolation[],
): void {
  const msgs = wire.messages;
  if (!Array.isArray(msgs)) {
    violations.push({
      endpoint: '/gmail/v1/users/me/threads/:id',
      direction: 'response',
      rule: 'gmail_messages_array',
      detail: 'Thread response must contain messages array',
    });
    return;
  }
  const checkPart = (part: Record<string, unknown>) => {
    const mt = part.mimeType;
    if (typeof mt === 'string' && mt.includes(';')) {
      violations.push({
        endpoint: '/gmail/v1/users/me/threads/:id',
        direction: 'response',
        rule: 'gmail_bare_mimetype',
        detail: `Gmail API returns bare mimeType without parameters; got "${mt}"`,
      });
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        if (child && typeof child === 'object') checkPart(child as Record<string, unknown>);
      }
    }
  };
  for (const m of msgs) {
    const msg = m as Record<string, unknown>;
    if (typeof msg.internalDate !== 'string' || !/^\d+$/.test(msg.internalDate)) {
      violations.push({
        endpoint: '/gmail/v1/users/me/threads/:id',
        direction: 'response',
        rule: 'gmail_internalDate_ms_string',
        detail: `Gmail internalDate must be epoch-ms numeric string; got ${JSON.stringify(msg.internalDate)}`,
      });
    }
    if (msg.payload && typeof msg.payload === 'object') {
      checkPart(msg.payload as Record<string, unknown>);
    }
  }
}

export function buildCalendarEventWire(ev: SyntheticCalendarEvent): Record<string, unknown> {
  return {
    id: ev.id,
    status: ev.status ?? 'confirmed',
    summary: ev.summary,
    updated: ev.updatedIso,
    visibility: ev.visibility ?? 'default',
    organizer: { email: ev.organizerEmail },
    start: { dateTime: ev.startIso },
    end: { dateTime: ev.endIso },
    attendees: ev.attendees,
  };
}

export function buildPeopleContactWire(c: SyntheticContact): Record<string, unknown> {
  return {
    resourceName: c.resourceName,
    etag: c.etag,
    metadata: {
      deleted: c.deleted ?? false,
      sources: [{ type: 'CONTACT', id: c.resourceName.replace(/^people\//, ''), updateTime: '2026-11-15T10:00:00Z' }],
    },
    names: [{ displayName: c.displayName, metadata: { primary: true } }],
    emailAddresses: [{ value: c.email, metadata: { primary: true } }],
    ...(c.organization
      ? { organizations: [{ name: c.organization, ...(c.title ? { title: c.title } : {}), metadata: { primary: true } }] }
      : {}),
  };
}
