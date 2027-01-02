/** Makes the source of a collector's account, or takes other settings for the one it has. For the command and for the process that holds the brain. */
import { isDeepStrictEqual } from 'node:util';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { LockUnavailableError, withRefreshingLock } from '../db-lock.ts';
import { SourceOpError } from '../sources-ops.ts';
import { COLLECTORS, type ListedCollector } from './collectors.ts';
import { BrainCollectorStore, collectorLockId } from './saving-brain.ts';
import { CollectorAccountTakenError, type CollectorSource, type CollectorSourceSpec } from './saving.ts';

export interface CollectorAdded { source: CollectorSource; created: boolean; changed: boolean }

/** Also one that a managed brain accepted and has yet to write. */
const hasPages = async (engine: BrainEngine, id: string) => (await engine.executeRaw(`SELECT 1 FROM sources WHERE id = $1 AND (EXISTS (SELECT 1 FROM pages WHERE source_id = $1)
  OR EXISTS (SELECT 1 FROM persistence_requests WHERE source_id = $1 AND (state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)))`, [id])).length > 0;

export async function addCollectorSource(engine: BrainEngine, spec: CollectorSourceSpec, collectors: Readonly<Record<string, ListedCollector>> = COLLECTORS): Promise<CollectorAdded> {
  const { account: { service, id } } = spec;
  const store = new BrainCollectorStore(engine);
  try {
    const known = (await store.sources(service)).some(source => source.account.id === id);
    const source = await store.openSource(spec);
    // A spec has only what was given this time.
    const settings = { ...source.settings, ...spec.settings };
    const changed = !isDeepStrictEqual(settings, source.settings);
    const setup = changed && Object.hasOwn(collectors, service) ? (await collectors[service]!.load()).setup : undefined;
    try { setup?.checkChange?.(source.settings, settings); } catch (refused) {
      // Before the first page every change is fine, unless a run is about to make one.
      const configured = await withRefreshingLock(engine, collectorLockId(source.account), async () => await hasPages(engine, source.id) ? null : store.configure(source, settings))
        .catch((error: unknown) => { if (error instanceof LockUnavailableError) return null; throw error; });
      if (!configured) throw refused;
      return { source: configured, created: !known, changed };
    }
    return { source: changed ? await store.configure(source, settings) : source, created: !known, changed };
  } catch (error) {
    if (error instanceof CollectorAccountTakenError) throw new OperationError('invalid_params', error.message, `One account has one source. To change what it reads, run the same command with ${error.sourceId} as the ID.`);
    if (error instanceof SourceOpError) throw new OperationError('invalid_params', error.message, 'Nothing was made. gbrain sources list shows the sources there are.');
    throw error;
  }
}
