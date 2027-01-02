/** Makes the source of a collector's account, or takes other settings for the one it has. For the command and for the process that holds the brain. */
import { isDeepStrictEqual } from 'node:util';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { CollectorAccountTakenError, type CollectorSource, type CollectorSourceSpec, type CollectorStore } from './saving.ts';

export interface CollectorAdded { source: CollectorSource; created: boolean; changed: boolean }

export async function addCollectorSource(engine: BrainEngine, spec: CollectorSourceSpec): Promise<CollectorAdded> {
  const [{ BrainCollectorStore }, { SourceOpError }] = await Promise.all([import('./saving-brain.ts'), import('../sources-ops.ts')]);
  return addToStore(new BrainCollectorStore(engine), spec).catch(error => {
    if (error instanceof SourceOpError) throw new OperationError('invalid_params', error.message, 'Nothing was made. gbrain sources list shows the sources there are.');
    throw error;
  });
}

/** The same on any engine. */
export async function addToStore(store: CollectorStore, spec: CollectorSourceSpec): Promise<CollectorAdded> {
  const { account: { service, id } } = spec;
  try {
    const known = (await store.sources(service)).some(source => source.account.id === id);
    const source = await store.openSource(spec);
    // A spec has only what was given this time.
    const settings = { ...source.settings, ...spec.settings };
    const changed = !isDeepStrictEqual(settings, source.settings);
    return { source: changed ? await store.configure(source, settings) : source, created: !known, changed };
  } catch (error) {
    if (error instanceof CollectorAccountTakenError) throw new OperationError('invalid_params', error.message, `One account has one source. To change what it reads, run the same command with ${error.sourceId} as the ID.`);
    throw error;
  }
}
