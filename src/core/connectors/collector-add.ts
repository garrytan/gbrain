/** Makes the source of a collector's account, or takes other settings for the one it has. For the command and for the process that holds the brain. */
import { isDeepStrictEqual } from 'node:util';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { COLLECTORS, type Collectors } from './collectors.ts';
import { CollectorAccountTakenError, type CollectorSettings, type CollectorSource, type CollectorSourceSpec, type CollectorStore } from './saving.ts';

export interface CollectorAdded { source: CollectorSource; created: boolean; changed: boolean }

/** Gives the source these settings while it has no page and no run is about to make one. Otherwise nothing is changed, and it answers null. */
type ConfigureEmpty = (source: CollectorSource, settings: CollectorSettings) => Promise<CollectorSource | null>;

/** Also one that a managed brain accepted and has yet to write. */
const hasPages = async (engine: BrainEngine, id: string) => (await engine.executeRaw(`SELECT 1 FROM sources WHERE id = $1 AND (EXISTS (SELECT 1 FROM pages WHERE source_id = $1)
  OR EXISTS (SELECT 1 FROM persistence_requests WHERE source_id = $1 AND (state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)))`, [id])).length > 0;

export async function addCollectorSource(engine: BrainEngine, spec: CollectorSourceSpec, collectors: Collectors = COLLECTORS): Promise<CollectorAdded> {
  const [{ BrainCollectorStore, collectorLockId }, { SourceOpError }, { LockUnavailableError, withRefreshingLock }] = await Promise.all([import('./saving-brain.ts'), import('../sources-ops.ts'), import('../db-lock.ts')]);
  const store = new BrainCollectorStore(engine);
  const configureEmpty: ConfigureEmpty = (source, settings) => withRefreshingLock(engine, collectorLockId(source.account), async () => await hasPages(engine, source.id) ? null : store.configure(source, settings))
    .catch((error: unknown) => { if (error instanceof LockUnavailableError) return null; throw error; });
  return addToStore(store, spec, configureEmpty, collectors).catch(error => {
    if (error instanceof SourceOpError) throw new OperationError('invalid_params', error.message, 'Nothing was made. gbrain sources list shows the sources there are.');
    throw error;
  });
}

/** The same on any engine. */
export async function addToStore(store: CollectorStore, spec: CollectorSourceSpec, configureEmpty: ConfigureEmpty, collectors: Collectors = COLLECTORS): Promise<CollectorAdded> {
  const { account: { service, id } } = spec;
  try {
    const known = (await store.sources(service)).some(source => source.account.id === id);
    const source = await store.openSource(spec);
    // A spec has only what was given this time.
    const settings = { ...source.settings, ...spec.settings };
    const changed = !isDeepStrictEqual(settings, source.settings);
    const setup = changed && Object.hasOwn(collectors, service) ? (await collectors[service]!.load()).setup : undefined;
    try { setup?.checkChange?.(source.settings, settings); } catch (refused) {
      // Before the first page every change is fine.
      const configured = await configureEmpty(source, settings);
      if (!configured) throw refused;
      return { source: configured, created: !known, changed };
    }
    return { source: changed ? await store.configure(source, settings) : source, created: !known, changed };
  } catch (error) {
    if (error instanceof CollectorAccountTakenError) throw new OperationError('invalid_params', error.message, `One account has one source. To change what it reads, run the same command with ${error.sourceId} as the ID.`);
    throw error;
  }
}
