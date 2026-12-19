import { loadConfig, type GBrainConfig } from '../core/config.ts';

/**
 * Best-effort host config read for CLI prewarm/thin-client/mount-routing and
 * status-only serve paths that must still operate when host config.json is
 * malformed or unreadable (#12590). Host DB-connect paths still call loadConfig()
 * directly so they fail closed.
 */
export function tryLoadConfig(): GBrainConfig | null {
  try {
    return loadConfig();
  } catch { // silent-read-ok: caller handles optional/unreadable host config while host connect paths stay strict
    return null;
  }
}
