/**
 * The engine graduation inventory's catalog reads on the Rust engine (engine-sql/graduation-catalog.ts holds the SQL
 * engines' statements). The store has no SQL relations, so each read answers from the store's own facts
 * (rust/docs/store/keyspaces.md): its keyspace list, the schema version it was opened with, and a named refusal for
 * the foreign keys, because each family checks its references in code and the store keeps no list of them.
 *
 * Export only BrainEngine members from this file.
 */
import type { CatalogKeyspace, CatalogRelations } from '../../engine-sql/graduation-catalog.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

interface StoreKeyspaceCatalog { format_version: number; keyspaces: CatalogKeyspace[] }

export const listCatalogRelations: StoreMember<[], CatalogRelations> = async (brain) => {
  const catalog = await storeCall({ member: 'listCatalogRelations' }, () => brain.keyspaces()) as StoreKeyspaceCatalog;
  return { store: 'keyspaces', formatVersion: catalog.format_version, keyspaces: catalog.keyspaces };
};
