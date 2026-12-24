/**
 * Whose view a new extracted fact is compared under. A saved fact its writer cannot recall never decides what happens to
 * the new one, and its id is never returned: the comparison uses recall's own policy (privateProvenanceFilterUnderPolicy).
 * Only what a caller states through extract_facts is compared this way. Facts taken from a page or a transcript stay in
 * that text and answer nobody, so they are compared with every fact, as are those of the local command line and of the
 * owner's own connection. Someone else recalls no private fact here, so their private facts are compared with none; so are those of a connection bound to nobody once the brain
 * has a member beside its owner. Until then such a connection is the owner's, and its private facts are compared.
 */
import type { BrainEngine, FactVisibility } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { ownerMemberId } from '../access/owner.ts';
import { callerIdentities, callerIsOwner, currentCallerAccess, privateProvenanceFilterUnderPolicy, resolveExcludePrivatePages } from '../search/private-visibility.ts';

export interface DedupReader {
  /** Whether a saved fact of this visibility may decide the new one's outcome. */
  compares(visibility: FactVisibility | undefined): boolean;
  /** The condition a saved fact must meet to be compared, or null when the writer recalls every fact. */
  sql: ((alias: string) => string) | null;
  /** The candidates that meet it, in their order. */
  readable<T extends { id: number }>(engine: BrainEngine, sourceId: string, candidates: T[]): Promise<T[]>;
}

/** The reader of the current caller record. `forOthers`: the write is for an audience or an attested person the record doesn't carry. */
export async function dedupReader(engine: BrainEngine, remote: boolean, source: string | null | undefined, forOthers = false): Promise<DedupReader> {
  if (!remote || source !== 'mcp:extract_facts' || callerIsOwner()) return { compares: () => true, sql: null, readable: async (_db, _sourceId, candidates) => candidates };
  const access = currentCallerAccess();
  const others = forOthers || !!access.audience?.length || !!access.actor || callerIdentities().some(identity => identity.length > 0) || await hasOtherMembers(engine);
  const sql = forOthers && access.hidePrivate || await resolveExcludePrivatePages(engine, true) ? (alias: string) => privateProvenanceFilterUnderPolicy(alias, true) : null;
  return {
    compares: visibility => visibility === 'world' || !others,
    sql,
    async readable(db, sourceId, candidates) {
      if (!sql || !candidates.length) return candidates;
      if (schemaVersionSeen(db) === undefined) await recordSchemaVersionIfKnown(db);
      const rows = await withEngineScope(db, () => db.executeRaw<{ id: number | string }>(
        `SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND ${sql('facts')}`, [sourceId, candidates.map(c => c.id)]));
      const ids = new Set(rows.map(r => Number(r.id)));
      return candidates.filter(c => ids.has(Number(c.id)));
    },
  };
}

/** Whether the brain has, or had, a member beside its owner. */
async function hasOtherMembers(engine: BrainEngine): Promise<boolean> {
  const [members, owner] = await Promise.all([engine.readAccessMembers({ includeRemoved: true }), ownerMemberId(engine)]);
  return members.some(member => member.id !== owner);
}
