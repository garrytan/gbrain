/**
 * Where opt-in telemetry goes (docs/guides/telemetry.md).
 *
 * The default address is gbrain's shared Supabase project (`frugpmstpnojnhfyimgv`,
 * `supabase/gbrain-telemetry/`), using its public publishable key. That key can
 * only call the two validated edge functions (`gbrain-telemetry-ingest` and
 * `gbrain-telemetry-pulse`) and has zero privileges on any table, view, or RPC.
 * Usage telemetry stays off until the user explicitly chooses `anonymous` or
 * `community`.
 *
 * Overrides and test isolation:
 *   - `GBRAIN_TELEMETRY_URL` (with optional `GBRAIN_TELEMETRY_KEY`): points the
 *     client at an alternate base URL (used by tests and deploy verification).
 *     An explicit empty value (`GBRAIN_TELEMETRY_URL=""`) disables the endpoint
 *     without falling back to the default.
 *   - `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY=1` (set by `test/helpers/telemetry-block-preload.ts`)
 *     or `NODE_ENV=test` blocks the default live endpoint during test runs so
 *     tests never reach production unless they set `GBRAIN_TELEMETRY_URL` to a
 *     local stand-in.
 */
export interface TelemetryEndpoint { url: string; key: string }

export const DEFAULT_TELEMETRY_URL = 'https://frugpmstpnojnhfyimgv.supabase.co';
// Public Supabase publishable identifier (never a secret; allowlisted in .gitleaks.toml).
const DEFAULT_TELEMETRY_PUBLISHABLE = 'sb_publishable_tR4i6cyMIrYTE3s6OyHGHw_ppx2p6WK';
export const DEFAULT_TELEMETRY_KEY = DEFAULT_TELEMETRY_PUBLISHABLE;

export function telemetryEndpoint(): TelemetryEndpoint | null {
  const env = process.env;
  if ('GBRAIN_TELEMETRY_URL' in env && env.GBRAIN_TELEMETRY_URL !== undefined) {
    const override = env.GBRAIN_TELEMETRY_URL.trim();
    if (!override) return null;
    return { url: override.replace(/\/+$/, ''), key: env.GBRAIN_TELEMETRY_KEY ?? '' };
  }
  if (env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' || env.NODE_ENV === 'test') return null;
  return { url: DEFAULT_TELEMETRY_URL, key: DEFAULT_TELEMETRY_KEY };
}
