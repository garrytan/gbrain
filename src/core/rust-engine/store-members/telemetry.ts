import type { SearchTelemetryBucket,SearchTelemetryRow } from '../../engine-sql/telemetry.ts';
import { storeCall,type StoreMember } from './common.ts';
export const recordSearchTelemetry: StoreMember<[bucket: SearchTelemetryBucket], void> = async (brain, bucket) => {
  await storeCall({ member: 'recordSearchTelemetry' }, () => brain.recordSearchTelemetry(bucket));
};

export const readSearchStats: StoreMember<[cutoffDate: string], SearchTelemetryRow[]> = (brain, cutoffDate) =>
  storeCall({ member: 'readSearchStats' }, () => brain.readSearchStats(cutoffDate ?? null));
