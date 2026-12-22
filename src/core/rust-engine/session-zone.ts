/** Rust timeline dates use UTC; reject explicit session zones before opening a store. */
import type { EngineConfig } from '../types.ts';
import { capabilityMissing } from '../engine-capability-errors.ts';

export function requireUtcSession(config: EngineConfig): void {
  const settings = config as EngineConfig & Record<string, unknown>;
  const zones = ['timezone', 'timeZone', 'TimeZone'].map(key => settings[key]);
  if (config.database_url) {
    const url = new URL(config.database_url);
    for (const [key, value] of url.searchParams) {
      if (key.toLowerCase() === 'timezone') zones.push(value);
      if (key === 'options') {
        for (const match of value.matchAll(/(?:^|\s)(?:-c\s*|--)?timezone\s*=\s*([^\s]+)/gi)) zones.push(match[1]);
      }
    }
  }
  if (zones.some(zone => zone !== undefined && (typeof zone !== 'string' || !/^(?:UTC|Etc\/UTC|GMT|Etc\/GMT|Z|[+-]?0(?::00)?)$/i.test(zone)))) {
    throw capabilityMissing('raw_sql', 'connect.session_timezone');
  }
}
