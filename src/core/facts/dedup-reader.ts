/**
 * Whose view a new extracted fact is compared under. A saved fact its writer cannot recall never decides what happens to
 * the new one, and its id is never returned: the comparison uses recall's own policy (privateProvenanceFilterUnderPolicy).
 * A credential that speaks for members recalls no private fact here, so its private facts are compared with none.
 */
import type { BrainEngine, FactVisibility } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { callerIdentities, privateProvenanceFilterUnderPolicy, resolveExcludePrivatePages, worldOnlyFacts } from '../search/private-visibility.ts';

export interface DedupReader {
  /** Whether a saved fact of this visibility may decide the new one's outcome. */
  compares(visibility: FactVisibility | undefined): boolean;
  /** The condition a saved fact must meet to be compared, or null when the writer recalls every fact. */
  sql: ((alias: string) => string) | null;
  /** The candidates that meet it, in their order. */
  readable<T extends { id: number }>(engine: BrainEngine, sourceId: string, candidates: T[]): Promise<T[]>;
}

/** The reader of the current caller record: every fact for a trusted local writer, what recall returns for a remote one. */
export async function dedupReader(engine: BrainEngine, remote: boolean): Promise<DedupReader> {
  const sql = remote && await resolveExcludePrivatePages(engine, true) ? (alias: string) => privateProvenanceFilterUnderPolicy(alias, true) : null;
  const forMembers = remote && worldOnlyFacts(true) && callerIdentities().some(identity => identity.length > 0);
  return {
    compares: visibility => visibility === 'world' || !forMembers,
    sql,
    async readable(db, sourceId, candidates) {
      if (!sql || !candidates.length) return candidates;
      if (schemaVersionSeen(db) === undefined) await recordSchemaVersionIfKnown(db);
      const rows = await withEngineScope(db, () => db.executeRaw<{ id: number | string }>(
        `SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::int[]) AND ${sql('facts')}`, [sourceId, candidates.map(c => c.id)]));
      const ids = new Set(rows.map(r => Number(r.id)));
      return candidates.filter(c => ids.has(Number(c.id)));
    },
  };
}
