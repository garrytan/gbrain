/**
 * Content-root setup on the Rust store (engine-sql/content-setup.ts; rust/docs/store/content-setup.md). The store
 * creates its brain when it opens one, so a database is fresh exactly when this open created it (`info().created`) and
 * `initSchema` has not run on the handle since, as a SQL database is fresh until its schema exists.
 *
 * Export only BrainEngine members from this file (index.ts spreads the whole module into STORE_MEMBERS).
 */
import type { ContentSetupSource } from '../../engine-sql/content-setup.ts';
import { schemaInitialised, storeCall, type StoreMember } from './common.ts';

export const readFreshContentDatabase: StoreMember<[], boolean> = async (brain) => {
  const info = await storeCall({ member: 'readFreshContentDatabase' }, () => brain.info()) as { created?: unknown };
  return info.created === true && !schemaInitialised(brain);
};

export const readContentSetupSource: StoreMember<[sourceId: string], ContentSetupSource | null> = (brain, sourceId) =>
  storeCall({ member: 'readContentSetupSource', sourceId }, () => brain.readContentSetupSource(sourceId)) as Promise<ContentSetupSource | null>;
