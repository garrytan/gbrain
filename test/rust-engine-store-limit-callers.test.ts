/** Caller contracts for intentionally false Rust-store answers where no stored record exists. */
import { expect, test } from 'bun:test';
import { embeddingPlaneDisagreementCheck } from '../src/commands/doctor/checks/embedding-plane.ts';
import { getCompanyBrainProfile } from '../src/core/company-brain/profile.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withSyncDispatchRead } from '../src/core/sync-dispatch-read.ts';
import { hasStoredVectors } from '../src/core/rust-engine/store-members/embedding-catalog.ts';
import { readSyncDispatchRow } from '../src/core/rust-engine/store-members/cli-reads-import.ts';

const capabilityRefusal = (member: string) => Object.assign(new Error(`${member} needs unavailable storage`), { code: 'engine_capability_missing' });

test('embedding doctor requires the Rust query_cache adapter to answer false, not refuse', async () => {
  const calls: string[] = [];
  const brain = {
    hasStoredVectors: async ({ name }: { name: string }) => { calls.push(name); return false; },
  };
  const engine = {
    getConfig: async () => null,
    listEmbeddingStores: async () => ['query_cache'] as const,
    hasStoredVectors: (store: Parameters<BrainEngine['hasStoredVectors']>[0]) => hasStoredVectors(brain as never, store),
  } as unknown as BrainEngine;
  await expect(embeddingPlaneDisagreementCheck(engine, { engine: 'rust', embedding_disabled: true })).resolves.toMatchObject({
    status: 'ok', details: { vector_tables: [] },
  });
  expect(calls).toEqual(['query_cache']);
});

test('embedding doctor changes from healthy to unknown when query_cache refuses', async () => {
  const engine = {
    getConfig: async () => null,
    listEmbeddingStores: async () => ['query_cache'] as const,
    hasStoredVectors: async () => { throw capabilityRefusal('hasStoredVectors'); },
  } as unknown as BrainEngine;
  await expect(embeddingPlaneDisagreementCheck(engine, { engine: 'rust', embedding_disabled: true })).resolves.toMatchObject({
    status: 'warn', details: { health: 'unknown' },
  });
});

test('company profile requires the Rust routing row to keep its unstored receipt false', async () => {
  const source = { archived: false, config: {}, incarnation: 'incarnation', local_path: null };
  const brain = {
    readSourceState: async () => source,
    hasCompanyBrainReceipt: async () => false,
    isSourceClaimed: async () => false,
    writerReleaseRows: async () => ({ enabled: true, mode_epoch: '1' }),
  };
  let fallbackReads = 0;
  const engine = {
    readSyncDispatchRow: (sourceId: string) => readSyncDispatchRow(brain as never, sourceId),
    readSourceIncarnation: async () => { fallbackReads++; return source; },
    // A live fallback can see a receipt later. The routing row must therefore keep the store's known absence as false.
    hasCompanyBrainReceipt: async () => { fallbackReads++; return true; },
  } as unknown as BrainEngine;
  await expect(withSyncDispatchRead(engine, () => getCompanyBrainProfile(engine, 'default'))).resolves.toBeNull();
  expect(fallbackReads).toBe(0);
});

test('company profile propagates an unstored company receipt capability refusal', async () => {
  const engine = {
    readSourceIncarnation: async () => ({ config: {}, incarnation: 'incarnation' }),
    hasCompanyBrainReceipt: async () => { throw capabilityRefusal('hasCompanyBrainReceipt'); },
  } as unknown as BrainEngine;
  await expect(getCompanyBrainProfile(engine, 'default')).rejects.toMatchObject({ code: 'engine_capability_missing' });
});
