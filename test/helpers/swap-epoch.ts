/** Writes the shadow evidence epoch a swap run reads its adapter build from (src/shadow/evidence-epoch.ts), test-only. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adapterIdentity, epochPath, type EpochManifest } from '../../src/shadow/evidence-epoch.ts';

/** An epoch in `shadowDir` whose recorded adapter number is `adapter`; `null` writes an epoch with no adapter text. */
export function writeAdapterEpoch(shadowDir: string, adapter: number | null): void {
  const manifest: EpochManifest = {
    version: 1, epoch_id: 'e1', started_at: '2026-11-10T00:00:00.000Z',
    inputs: {
      seed_id: 's', rust_addon_sha256: null, comparator_version: 1,
      adapter_version: adapter === null ? 'unrecorded' : adapterIdentity(1, 'test', adapter),
      capability_set_hash: null, readiness_policy_hash: 'h',
    },
  };
  mkdirSync(join(shadowDir, 'evidence'), { recursive: true });
  writeFileSync(epochPath(shadowDir), JSON.stringify(manifest));
}
