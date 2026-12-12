import type { ConnectorSyncOpts } from './sync.ts';

export function buildConnectorSyncJobPayload(
  opts: Pick<ConnectorSyncOpts, 'provider' | 'sourceId' | 'brainId' | 'full' | 'embed' | 'limit' | 'windowDays' | 'maxRequests' | 'deadlineSec'> & { explicit?: boolean },
) {
  const { provider, sourceId = 'default', brainId, full = false, embed = false, explicit = false, limit, windowDays, maxRequests, deadlineSec } = opts;
  return {
    provider, sourceId, full, embed, explicit,
    ...(brainId ? { brainId } : {}),
    ...(limit !== undefined && { limit }),
    ...(windowDays !== undefined && { windowDays }),
    ...(maxRequests !== undefined && { maxRequests }),
    ...(deadlineSec !== undefined && { deadlineSec }),
  };
}
