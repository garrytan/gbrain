/**
 * Engine-free, flag-free leaf writer for the week-one discovery feature snapshot.
 * Kept separate from week1-discovery.ts so src/commands/features.ts never
 * transitively imports CLI output-flag literals into CLI_FLAG_REGISTRY['features'].
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { effectiveEnvDatabaseUrl, gbrainPath } from '../config.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';

export const WEEK1_GUIDE_IDS: ReadonlySet<string> = new Set([
  'zero-links',
  'zero-timeline',
  'no-sync',
  'no-integrations',
  'low-coverage',
]);

export interface Week1FeatureSnapshot {
  version: 1;
  at: number;
  ids: string[];
}

export const safeWeek1Id = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '_');

export function week1Dir(): string {
  return gbrainPath('notices', 'week1-discovery');
}

export function featureSnapshotPath(brainId: string): string {
  return join(week1Dir(), `features-${safeWeek1Id(brainId)}.json`);
}

export function atomicWriteJson(filePath: string, value: unknown): boolean {
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, filePath);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

/** Persist non-content unused-feature IDs whenever gbrain features runs. Fail-open. */
export function recordWeek1FeatureSnapshot(
  recommendations: ReadonlyArray<{ id: string }>,
  opts: { brainId?: string; now?: number } = {},
): void {
  try {
    if (effectiveEnvDatabaseUrl()) return;
    let brainId = opts.brainId;
    if (!brainId) {
      try {
        brainId = resolveBrainId(getCliOptions().brain);
      } catch { // silent-read-ok: unresolvable CLI brain option defaults to host brain
        brainId = HOST_BRAIN_ID;
      }
    }
    const ids = [...new Set(recommendations.map(r => r.id).filter(id => WEEK1_GUIDE_IDS.has(id)))];
    const snap: Week1FeatureSnapshot = { version: 1, at: opts.now ?? Date.now(), ids };
    atomicWriteJson(featureSnapshotPath(brainId), snap);
  } catch { // silent-read-ok: local feature snapshot is best-effort and never blocks gbrain features
  }
}
