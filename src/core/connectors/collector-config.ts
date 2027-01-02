/** `sources.config` of a source that a collector fills (`kind: 'collector'`): which service and which account. */
import type { CollectorSettings, CollectorSource } from './saving.ts';

export const COLLECTOR_KIND = 'collector';

/** What tells one collector's source from another. Other settings or another label leave the position alone. */
export interface CollectorSourceConfig { service: string; accountId: string }

export function parseCollectorSourceConfig(raw: Record<string, unknown>): CollectorSourceConfig {
  const { service, account_id: accountId } = raw;
  if (typeof service !== 'string' || !service || typeof accountId !== 'string' || !accountId) throw new Error('This source names no service or no account, so no collector can read it.');
  return { service, accountId };
}

export interface AddSourceCollectorOpts { account: CollectorSource['account']; ownerOnly: boolean; settings: CollectorSettings }

export const collectorSourceConfig = ({ account, ownerOnly, settings }: AddSourceCollectorOpts, federated?: boolean | null): Record<string, unknown> => ({
  kind: COLLECTOR_KIND, service: account.service, account_id: account.id, ...(account.label ? { account_label: account.label } : {}),
  ...(ownerOnly ? { owner_only: true } : {}), federated: federated ?? true, settings,
});
