/**
 * The synthesize family's page reads (src/core/engine-sql/dream-cycle.ts), run on gbrain-store
 * (rust/crates/gbrain-store/src/dream_reads.rs; rust/docs/store/dream.md maps each statement): `listDreamAtomPages`,
 * the atoms synthesize-concepts groups, and `listSynthesisPageBodies`, the bodies synthesize-generations reads.
 * `listSynthesisPageBodies` orders by slug in byte order, as the store does everywhere; Postgres's locale
 * `ORDER BY slug` differs from it for some valid slugs, which this keeps as the statement master runs.
 *
 * Export only BrainEngine members from this file (index.ts spreads the module into STORE_MEMBERS).
 */
import type * as DreamCycleSql from '../../engine-sql/dream-cycle.ts';
import { privatePagesFilterFragment, withoutCallerAccess } from '../../search/private-visibility.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { pagePolicyFlags, refuseUnmodelledLineage, type StorePrivacyPolicy } from './private-provenance.ts';

/** The no-caller page policy of `privatePagesFilterFragment`, which decides whether an atom page is private; a caller's record refuses. */
function atomPolicy(): StorePrivacyPolicy {
  const text = privatePagesFilterFragment('p');
  if (text !== withoutCallerAccess(() => privatePagesFilterFragment('p'))) {
    return refuseMember('listDreamAtomPages', 'a read under a caller record: the dream cycle judges atom privacy with no caller');
  }
  return pagePolicyFlags('listDreamAtomPages', text);
}

/** The atom policy judges folder rules and owner-only lineage, which a seeded copy or a closed mark cannot: those refuse by name. */
export const listDreamAtomPages: StoreMember<[sourceId: string], DreamCycleSql.DreamAtomPage[]> = async (brain, sourceId) => {
  const policy = atomPolicy();
  await refuseUnmodelledLineage(brain, 'listDreamAtomPages', policy);
  return storeCall({ member: 'listDreamAtomPages' }, () => brain.listDreamAtomPages(sourceId, policy));
};

export const listSynthesisPageBodies: StoreMember<
  [sourceId: string, slugs: string[]],
  Array<{ slug: string; title: string | null; body: string | null }>
> = (brain, sourceId, slugs) =>
  storeCall({ member: 'listSynthesisPageBodies' }, () => brain.listSynthesisPageBodies(sourceId, [...slugs]));
