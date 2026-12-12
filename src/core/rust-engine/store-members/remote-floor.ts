/**
 * Not a member family (store-members/index.ts does not spread it): the remote provenance floor helper the
 * withdrawal-commit members share.
 *
 * Part 8 serves only the no-caller rendering of the floor (`storeFloorPolicy`); a labelled-only caller, an owner read, or
 * a caller whose record holds pending folder prefixes refuses with a typed refusal (fail closed). The donor's
 * `matchFloorRecord` forms for those callers belong to cut 5.1g.
 */
import { storeFloorPolicy } from './private-provenance.ts';

export function storeRemoteFloor(member: string): {
  honorAliases: boolean; restricted: boolean; ownerOnly: 'off' | 'fn' | 'closed';
} {
  const policy = storeFloorPolicy(member);
  return {
    honorAliases: policy.honorAliases,
    restricted: true,
    ownerOnly: policy.ownerOnly === 'lineage' ? 'fn' : policy.ownerOnly,
  };
}
