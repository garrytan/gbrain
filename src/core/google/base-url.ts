/**
 * Loopback-only BASE_URL override seam for Google API digital twins.
 *
 * When GBRAIN_GOOGLE_API_BASE_URL is unset (production default), every helper
 * returns the real Google HTTPS endpoint verbatim. When set, it MUST parse as
 * a strict bare HTTP IP-literal loopback origin (127.0.0.1 or [::1]; localhost
 * is rejected so /etc/hosts cannot redirect it) with no userinfo/credentials,
 * path, query, or fragment so an untrusted environment variable can never
 * redirect OAuth tokens off-machine.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1']);

export function resolveGoogleTwinOrigin(): string | null {
  const raw = process.env.GBRAIN_GOOGLE_API_BASE_URL?.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('GBRAIN_GOOGLE_API_BASE_URL is not a valid URL');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('GBRAIN_GOOGLE_API_BASE_URL must not include credentials or userinfo');
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `GBRAIN_GOOGLE_API_BASE_URL must be an http:// IP-literal loopback origin (127.0.0.1/[::1]), got: ${parsed.origin}`,
    );
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(
      `GBRAIN_GOOGLE_API_BASE_URL must be a bare origin with no path, query, or fragment, got: ${parsed.origin}`,
    );
  }
  return parsed.origin;
}

export function gmailBaseUrl(): string {
  const origin = resolveGoogleTwinOrigin();
  return origin ? `${origin}/gmail/v1` : 'https://gmail.googleapis.com/gmail/v1';
}

export function calendarBaseUrl(): string {
  const origin = resolveGoogleTwinOrigin();
  return origin ? `${origin}/calendar/v3` : 'https://www.googleapis.com/calendar/v3';
}

export function peopleBaseUrl(): string {
  const origin = resolveGoogleTwinOrigin();
  return origin ? `${origin}/v1` : 'https://people.googleapis.com/v1';
}

export function googleTokenUrl(): string {
  const origin = resolveGoogleTwinOrigin();
  return origin ? `${origin}/oauth2/token` : 'https://oauth2.googleapis.com/token';
}

export function googleUserinfoUrl(): string {
  const origin = resolveGoogleTwinOrigin();
  return origin ? `${origin}/oauth2/userinfo` : 'https://openidconnect.googleapis.com/v1/userinfo';
}

export function googleTokeninfoUrl(): string {
  const origin = resolveGoogleTwinOrigin();
  return origin ? `${origin}/oauth2/tokeninfo` : 'https://oauth2.googleapis.com/tokeninfo';
}

export function gmailSendAsUrl(): string {
  return `${gmailBaseUrl()}/users/me/settings/sendAs`;
}
