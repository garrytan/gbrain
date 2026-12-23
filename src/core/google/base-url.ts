/**
 * Single seam for Google OAuth / Workspace API endpoint resolution.
 *
 * When GBRAIN_GOOGLE_API_BASE_URL is unset (production default), every helper
 * returns the real Google HTTPS endpoint verbatim. When set, it MUST be a
 * strict bare HTTP IP-literal loopback origin (127.0.0.1 or [::1]; localhost
 * is rejected so /etc/hosts cannot redirect it) with no userinfo/credentials,
 * path, query, or fragment so an untrusted environment variable can never
 * redirect OAuth tokens off-machine.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1']);
const BARE_IP_LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/i;

export function resolveGoogleTwinOrigin(): string | null {
  const raw = process.env.GBRAIN_GOOGLE_API_BASE_URL?.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('GBRAIN_GOOGLE_API_BASE_URL must be a valid http:// IP-literal loopback origin (127.0.0.1/[::1])');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('GBRAIN_GOOGLE_API_BASE_URL must not contain userinfo/credentials');
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `GBRAIN_GOOGLE_API_BASE_URL must be an http:// IP-literal loopback origin (127.0.0.1/[::1]), got: ${parsed.origin}`,
    );
  }
  if (
    !BARE_IP_LOOPBACK_ORIGIN_RE.test(raw) ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('GBRAIN_GOOGLE_API_BASE_URL must be a bare origin with no path, query, or fragment');
  }
  return parsed.origin;
}

export function gmailBaseUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/gmail/v1` : 'https://gmail.googleapis.com/gmail/v1';
}

export function calendarBaseUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/calendar/v3` : 'https://www.googleapis.com/calendar/v3';
}

export function driveBaseUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/drive/v3` : 'https://www.googleapis.com/drive/v3';
}

export function peopleBaseUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/v1` : 'https://people.googleapis.com/v1';
}

export function googleTokenUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/oauth2/token` : 'https://oauth2.googleapis.com/token';
}

export function googleUserinfoUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/oauth2/userinfo` : 'https://openidconnect.googleapis.com/v1/userinfo';
}

export function googleTokeninfoUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin ? `${twin}/oauth2/tokeninfo` : 'https://oauth2.googleapis.com/tokeninfo';
}

export function gmailSendAsUrl(): string {
  const twin = resolveGoogleTwinOrigin();
  return twin
    ? `${twin}/gmail/v1/users/me/settings/sendAs`
    : 'https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs';
}
