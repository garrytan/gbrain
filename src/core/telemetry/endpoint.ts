/**
 * Where usage telemetry goes (docs/guides/telemetry.md).
 *
 * The default address is gbrain's shared Supabase project (`frugpmstpnojnhfyimgv`,
 * `supabase/gbrain-telemetry/`), using its public publishable key. For gbrain,
 * that key can reach only the two validated telemetry edge functions
 * (`gbrain-telemetry-ingest` and `gbrain-telemetry-pulse`) and has zero
 * privileges on gbrain's telemetry tables, view, or RPCs. Only a new
 * install turns `anonymous` on by itself (new-install.ts); everywhere else it
 * stays off until the user chooses `anonymous` or `community`.
 *
 * Overrides and test isolation:
 *   - `GBRAIN_TELEMETRY_URL` (with optional `GBRAIN_TELEMETRY_KEY`): points the
 *     client at an alternate base URL (used by tests and deploy verification).
 *     An explicit empty value (`GBRAIN_TELEMETRY_URL=""`) disables the endpoint
 *     without falling back to the default.
 *   - `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY=1` (set by `test/helpers/telemetry-block-preload.ts`)
 *     or `NODE_ENV=test` blocks the live production telemetry origin during test
 *     runs (both implicit default and explicit overrides targeting it) so tests
 *     never reach production unless they run outside test mode; local stand-ins
 *     on other origins still work via `GBRAIN_TELEMETRY_URL`.
 */
export interface TelemetryEndpoint { url: string; key: string; isDefault: boolean }

export const DEFAULT_TELEMETRY_URL = 'https://frugpmstpnojnhfyimgv.supabase.co';
const DEFAULT_TELEMETRY_HOST = new URL(DEFAULT_TELEMETRY_URL).hostname.toLowerCase();
// Public Supabase publishable identifier (never a secret; allowlisted in .gitleaks.toml).
const DEFAULT_TELEMETRY_PUBLISHABLE = 'sb_publishable_tR4i6cyMIrYTE3s6OyHGHw_ppx2p6WK';
export const DEFAULT_TELEMETRY_KEY = DEFAULT_TELEMETRY_PUBLISHABLE;

function isDefaultTelemetryHost(url: string): boolean {
  try {
    return new URL(url).hostname.replace(/\.+$/, '').toLowerCase() === DEFAULT_TELEMETRY_HOST;
  } catch {
    return false;
  }
}

/**
 * Canonical credential- and query-free endpoint identity (http/https scheme +
 * host + path, no userinfo, query, fragment, or trailing slash). Returns null
 * for malformed or non-HTTP(S) URLs so raw inputs are never echoed or persisted.
 */
export function canonicalEndpointKey(url: string): string | null {
  try {
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.host) return null;
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return null;
  }
}

export function telemetryEndpoint(): TelemetryEndpoint | null {
  const env = process.env;
  const blockLive = env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' || env.NODE_ENV === 'test';
  if ('GBRAIN_TELEMETRY_URL' in env && env.GBRAIN_TELEMETRY_URL !== undefined) {
    const override = env.GBRAIN_TELEMETRY_URL.trim();
    if (!override) return null;
    if (!canonicalEndpointKey(override)) return null;
    const normalized = override.replace(/\/+$/, '');
    if (blockLive && isDefaultTelemetryHost(normalized)) return null;
    return { url: normalized, key: env.GBRAIN_TELEMETRY_KEY ?? '', isDefault: false };
  }
  if (blockLive) return null;
  return { url: DEFAULT_TELEMETRY_URL, key: DEFAULT_TELEMETRY_KEY, isDefault: true };
}
