/**
 * Not a member family (store-members/index.ts does not spread it): the remote provenance floor helper the
 * memory-mutation-reads and withdrawal-commit members share.
 */
import { currentCallerAccess, privacyAliasSql, remoteProvenanceFloorSql, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import { refuseMember } from './common.ts';
import { selfChecked } from '../access-self-check.ts';
import { floorRecordRendered, normalizeConceptInputs, ownerOnlyFormIn, type StoreOwnerOnlyForm, type StorePrivacyPolicy } from './private-provenance.ts';

/**
 * The remote provenance floor as the store reads it: the rendering with no caller record (which reads pending folder
 * coverage live), or the rendering of a fresh record carrying only the caller's `restricted` and `owner` flags and its
 * schema version (remotePolicy). The floor never reads the caller's identity, and the store keeps no folder rule or
 * pending coverage, so those forms differ only in text the store answers the same way, except `restricted: false`,
 * which drops the origin test, and the owner-only test's form (closed, the schema-320 fn form, or none for an owner),
 * both sent as settings. A labelled-only caller and a caller whose record holds pending folder prefixes render the floor
 * for a record of those grants ({@link floorRecordRendered}); the store is sent the labelled-only terms and the prefixes, and
 * judges the fact and its provenance page by them. Any other rendering refuses.
 */
export function storeRemoteFloor(member: string): StoreRemoteFloor {
  return selfChecked(member, { mode: 'remote_floor' }, () => storeRemoteFloorRendered(member));
}

/** The remote floor the store is sent (honorAliases, restricted, the owner-only form, and the labelled-only terms or folder coverage of a record). */
export type StoreRemoteFloor = {
  honorAliases: boolean; restricted: boolean; ownerOnly: StoreOwnerOnlyForm;
} & Pick<StorePrivacyPolicy, 'labelledOnly' | 'folderCoverage' | 'callerRecord'>;

function storeRemoteFloorRendered(member: string): StoreRemoteFloor {
  const got = normalizeConceptInputs(remoteProvenanceFloorSql('facts'));
  const floor = (text: string, restricted: boolean) =>
    ({ honorAliases: text.includes(privacyAliasSql('pp')), restricted, ownerOnly: ownerOnlyFormIn(text, 'facts', 'facts') });
  const unscoped = withoutCallerAccess(() => remoteProvenanceFloorSql('facts'));
  if (got === normalizeConceptInputs(unscoped)) return floor(unscoped, true);
  const { restricted, owner, remotePolicy } = currentCallerAccess();
  const fresh = withoutCallerAccess(() => withCallerAccess({ restricted, owner, remotePolicy }, () => remoteProvenanceFloorSql('facts')));
  if (got === normalizeConceptInputs(fresh)) return floor(fresh, restricted);
  const record = floorRecordRendered(got);
  if (!record) refuseMember(member, 'a remote provenance floor the store does not model (a labelled-only audience, a relaxed privacy setting or other grants)');
  return { ...floor(record.sql, restricted), ...record.flags };
}
