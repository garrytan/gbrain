import { SEARCH_MODE_CONFIG_KEYS } from './mode.ts';

/**
 * The stored keys that override the mode bundle: what `search modes --reset` clears and doctor counts. Only bundle knobs
 * qualify. No mode has a value for any other `search.*` setting, so clearing one would lose what the user typed (#13404).
 */
export function searchModeOverrides(storedKeys: readonly string[]): string[] {
  return storedKeys.filter((k) => SEARCH_MODE_CONFIG_KEYS.includes(k));
}
