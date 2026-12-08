/**
 * Source archive (BrainEngine archiveSource, restoreArchivedSource, listArchivedSourceRows, listExpiredArchivedSources,
 * listUnverifiedArchivedSourceIds, listSourceOAuthClients; engine-sql/source-archive.ts), over
 * `rust/crates/gbrain-store/src/sources/archive.rs` and the client read of `jobs/oauth_clients.rs`. The source delete
 * and its impact preview are cli-sources.ts.
 *
 * Times come back as ISO text. A source the store keeps without a name reads with its id as the name, as the migration
 * read does (rust/docs/store/sources.md).
 */
import type { BrainEngine } from '../../engine.ts';
import type { ArchivedSourceListRow, ArchivedSourceRow } from '../../engine-sql/source-archive.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const archiveSource: Member<'archiveSource'> = async (brain, sourceId, ttlHours) => {
  const row = await storeCall<(Omit<ArchivedSourceRow, 'name'> & { name: string | null }) | null>({ member: 'archiveSource', sourceId }, () => brain.archiveSource(sourceId, Math.trunc(ttlHours)));
  return row === null ? null : { ...withDates(row, ['archived_at', 'archive_expires_at']), name: row.name ?? row.id };
};

export const listArchivedSourceRows: Member<'listArchivedSourceRows'> = async (brain) => {
  const rows = await storeCall<Array<Omit<ArchivedSourceListRow, 'name'> & { name: string | null }>>({ member: 'listArchivedSourceRows' }, () => brain.listArchivedSourceRows());
  return rows.map((r) => ({ ...withDates(r, ['archived_at', 'archive_expires_at']), name: r.name ?? r.id }));
};
