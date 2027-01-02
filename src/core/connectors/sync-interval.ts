/** How often autopilot syncs a source. */
import { syncIntervalMinutes } from '../meetings/source-config.ts';
import { MEETINGS_DEFAULT_SYNC_INTERVAL_MIN } from '../meetings/types.ts';
import { SLACK_DEFAULT_SYNC_INTERVAL_MIN } from '../slack/types.ts';
import { IMESSAGE_DEFAULT_SYNC_INTERVAL_MIN } from '../imessage/types.ts';
import { APPLE_CONTACTS_DEFAULT_SYNC_INTERVAL_MIN } from '../apple-contacts/types.ts';
import { PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN } from '../published-works/types.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { assertNever } from '../types.ts';
import { COLLECTORS } from './collectors.ts';

/**
 * D1: how often autopilot syncs a connector source. GitHub and Google keep the base interval; a meetings or slack
 * source syncs every `sync_interval_min` minutes (default 60 for meetings, 30 for slack; floor 5).
 */
export function connectorSyncIntervalMs(config: unknown, baseIntervalMs: number): number {
  const parsed = parseSourceConfig(config) as Record<string, unknown> & { kind?: unknown };
  const kind = parsed.kind;
  if (!isConnectorSourceKind(kind)) return baseIntervalMs;
  switch (kind) {
    case 'google':
    case 'github': return baseIntervalMs;
    case 'meetings': return syncIntervalMinutes(parsed, MEETINGS_DEFAULT_SYNC_INTERVAL_MIN)! * 60_000;
    case 'slack': return syncIntervalMinutes(parsed, SLACK_DEFAULT_SYNC_INTERVAL_MIN)! * 60_000;
    case 'imessage': return syncIntervalMinutes(parsed, IMESSAGE_DEFAULT_SYNC_INTERVAL_MIN)! * 60_000;
    case 'apple-contacts': return syncIntervalMinutes(parsed, APPLE_CONTACTS_DEFAULT_SYNC_INTERVAL_MIN)! * 60_000;
    case 'published-works': return syncIntervalMinutes(parsed, PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN)! * 60_000;
    case 'collector': return (COLLECTORS[String(parsed.service)]?.everyMinutes ?? 0) * 60_000 || baseIntervalMs;
    default: return assertNever(kind);
  }
}
