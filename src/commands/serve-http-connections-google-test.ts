/**
 * The live test of a connected Google account: one small read for each
 * service its login covers. The reads ask for an id or a count, and nothing
 * they return is kept, logged or passed on.
 */
import { ConnectionProblemError, buildProblemDetails } from '../core/creds/problem-details.ts';
import { CredentialError } from '../core/creds/errors.ts';
import { GOOGLE_PROVIDER, fetchTokenScopes, fetchUserinfoEmail } from '../core/creds/providers/google.ts';
import type { GoogleAccessProvider } from '../core/google/access.ts';
import { calendarBaseUrl, driveBaseUrl, gmailBaseUrl, peopleBaseUrl } from '../core/google/base-url.ts';
import { GoogleApiClient, GoogleApiDisabledError, GoogleForbiddenError, type ApiHint, type FetchImpl } from '../core/google/google-clients.ts';

export type TestedGoogleService = 'gmail' | 'calendar' | 'drive' | 'contacts';

const READS: Record<TestedGoogleService, { title: string; scope: string; hint: ApiHint; url: () => string }> = {
  gmail: { title: 'Gmail', scope: 'gmail.readonly', hint: 'gmail', url: () => `${gmailBaseUrl()}/users/me/profile?fields=historyId` },
  calendar: { title: 'Calendar', scope: 'calendar.readonly', hint: 'calendar-json', url: () => `${calendarBaseUrl()}/calendars/primary?fields=id` },
  drive: { title: 'Drive', scope: 'drive.readonly', hint: 'drive', url: () => `${driveBaseUrl()}/files?pageSize=1&fields=files(id)` },
  contacts: { title: 'Contacts', scope: 'contacts.readonly', hint: 'people', url: () => `${peopleBaseUrl()}/people/me/connections?pageSize=1&personFields=metadata&fields=totalItems` },
};
const TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;

type Failure = { service: TestedGoogleService; why: string; code: 'PROBE_FAILED' | 'UPSTREAM_RATE_LIMITED' | 'UPSTREAM_ERROR' };

function failureOf(service: TestedGoogleService, error: unknown, status: number | undefined): Failure {
  const { title } = READS[service];
  if (error instanceof GoogleApiDisabledError) return { service, code: 'PROBE_FAILED', why: `${title}: the ${error.apiTitle} is switched off in the Google project (${error.enableUrl})` };
  if (status === 401) return { service, code: 'PROBE_FAILED', why: `${title}: Google no longer accepts this login` };
  if (error instanceof GoogleForbiddenError || (error instanceof CredentialError && error.code === 'scope_missing')) {
    return { service, code: 'PROBE_FAILED', why: `${title}: Google refused it for this account or its organization` };
  }
  if (error instanceof CredentialError && error.code === 'rate_limited') return { service, code: 'UPSTREAM_RATE_LIMITED', why: `${title}: too many requests to Google right now` };
  return { service, code: 'UPSTREAM_ERROR', why: `${title}: no usable answer from Google` };
}

/** The services that answered. Throws when one the login covers did not, naming each. */
export async function testGoogleServices(
  tokens: GoogleAccessProvider,
  opts: { scopes?: string[]; clientId?: string; fetchImpl: FetchImpl; correlationId: string; secrets: string[] },
): Promise<TestedGoogleService[]> {
  const issued = async (token: Promise<string>) => { const value = await token; opts.secrets.push(value); return value; };
  // Fails here, before any read, when Google no longer renews the login.
  const token = await issued(tokens.getAccessToken());
  let renewed: Promise<string> | undefined;
  const shared: GoogleAccessProvider = {
    getAccessToken: () => renewed ?? Promise.resolve(token),
    forceRefresh: () => renewed ??= issued(tokens.forceRefresh()),
  };
  const scopes = opts.scopes ?? await fetchTokenScopes(token, opts.fetchImpl);
  const covered = (Object.keys(READS) as TestedGoogleService[]).filter(s => scopes.includes(`https://www.googleapis.com/auth/${READS[s].scope}`));
  if (covered.length === 0) {
    await fetchUserinfoEmail(token, opts.fetchImpl);
    return [];
  }
  const outcomes = await Promise.all(covered.map(async (service): Promise<Failure | null> => {
    let status: number | undefined;
    const client = new GoogleApiClient(shared, async (url, init) => { const res = await opts.fetchImpl(url, init); status = res.status; return res; }, () => {}, opts.clientId);
    try {
      await client.fetchJSON(READS[service].url(), READS[service].hint, { signal: AbortSignal.timeout(TIMEOUT_MS), retries: 1, rateLimitRetries: 0, transientRetries: 0, maxResponseBytes: MAX_ANSWER_BYTES });
      return null;
    } catch (error) {
      // The login itself could not be renewed: every read would say the same, in fewer words.
      if (renewed) await renewed;
      return failureOf(service, error, status);
    }
  }));
  const failures = outcomes.filter(f => f !== null);
  const ok = covered.filter(s => !failures.some(f => f.service === s));
  if (failures.length === 0) return ok;
  const code = failures.find(f => f.code === 'PROBE_FAILED')?.code ?? failures[0]!.code;
  throw new ConnectionProblemError(buildProblemDetails({
    code,
    detail: `${failures.map(f => f.why).join('. ')}. ${ok.length ? `Answered: ${ok.map(s => READS[s].title).join(', ')}.` : 'No other service answered.'}`,
    upstream: GOOGLE_PROVIDER,
    correlationId: opts.correlationId,
    sideEffects: 'none',
    secrets: opts.secrets,
  }));
}
