/**
 * Not a member family (store-members/index.ts does not spread it): the remote provenance floor helper the
 * memory-mutation-reads members share.
 */
import { ownerOnlyFactSql } from '../../access/owner-only.ts';
import { currentCallerAccess, privacyAliasSql, remoteProvenanceFloorSql, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import { refuseMember } from './common.ts';
import { normalizeConceptInputs } from './private-provenance.ts';

/** The owner-only test the floor ends with, as the store reads it (privacy.rs OwnerOnlyForm). */
export type RemoteFloorOwnerOnly = 'fn' | 'closed' | 'off';

/**
 * The form of the fact owner-only test in a rendered floor: the v320 function call (or its v328 form with the login's
 * read mode, always the exact lineage in the store), the closed test, or none (an owner). One schema version renders
 * one form, so the first match decides.
 */
function ownerOnlyFormIn(sql: string): RemoteFloorOwnerOnly {
  if (sql.includes(ownerOnlyFactSql('facts', 'fn')) || sql.includes(ownerOnlyFactSql('facts', 'mode'))) return 'fn';
  return sql.includes(ownerOnlyFactSql('facts', 'closed')) ? 'closed' : 'off';
}

/**
 * The remote provenance floor as the store reads it: the rendering with no caller record, or the rendering of a fresh
 * record carrying only the caller's `restricted` and `owner` flags and its schema version (remotePolicy). The floor
 * never reads the caller's identity, so those forms differ only in text the store answers the same way, except
 * `restricted: false`, which drops the origin test, and the owner-only test's form (closed, the schema-320 fn form, or
 * none for an owner), both sent as settings. Any other rendering refuses by name: a labelled-only caller (its floor adds
 * the labelled-only conjunct) or a caller record whose folder coverage changes the text. The store models neither yet.
 */
export function storeRemoteFloor(member: string): { honorAliases: boolean; restricted: boolean; ownerOnly: RemoteFloorOwnerOnly } {
  const got = normalizeConceptInputs(remoteProvenanceFloorSql('facts'));
  const floor = (text: string, restricted: boolean) =>
    ({ honorAliases: text.includes(privacyAliasSql('pp')), restricted, ownerOnly: ownerOnlyFormIn(text) });
  const unscoped = withoutCallerAccess(() => remoteProvenanceFloorSql('facts'));
  if (got === normalizeConceptInputs(unscoped)) return floor(unscoped, true);
  const { restricted, owner, remotePolicy } = currentCallerAccess();
  const fresh = withoutCallerAccess(() => withCallerAccess({ restricted, owner, remotePolicy }, () => remoteProvenanceFloorSql('facts')));
  if (got === normalizeConceptInputs(fresh)) return floor(fresh, restricted);
  refuseMember(member, 'a remote provenance floor the store does not model (a labelled-only caller or a caller record with pending folder prefixes)');
}
