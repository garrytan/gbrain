/**
 * The duplicate-decision members every sync's dedupe step reads and writes (identity-decisions.ts syncIdentityDecisions,
 * company-auto-link.ts autoLinkCompanies): listEntityKeyRows, listIdentityDecisions and applyIdentityDecisions, SQL in
 * engine-sql/entity-keys.ts and engine-sql/identity-decisions.ts. The native store keeps them in gbrain-store
 * `identity_reviews` (evidence and the company sweep's plan included); these adapters expose them. The bodies are
 * copied unchanged from rust-engine/main store-members/entity-identities.ts (its "No evidence is kept" predates the
 * store keeping evidence; the read passes the store's evidence through).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves: index.ts
 * spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import { storeCall, type StoreMember } from './common.ts';
import type { EntityKeyRow, EntityKeyRowsOpts } from '../../engine-sql/entity-keys.ts';
import type { ApplyIdentityDecisionsInput, ApplyIdentityDecisionsResult, IdentityDecisionsRead } from '../../engine-sql/identity-decisions.ts';

/**
 * Duplicate finder read: live, unretired pages of the types in unarchived sources, the named keys only, keyset-paged,
 * narrowed to `members` and to pages with a `tokens` value. A row's `generation` is an equality token the store derives
 * from the page's knowledge revision (rust/docs/store/entity_identities.md): it changes when the page does, but does not grow.
 */
export const listEntityKeyRows: StoreMember<[opts: EntityKeyRowsOpts], EntityKeyRow[]> = (brain, opts) =>
  storeCall({ member: 'listEntityKeyRows' }, () => brain.listEntityKeyRows({
    types: [...opts.types], keys: [...opts.keys], after: opts.after ? { source_id: opts.after.source_id, slug: opts.after.slug } : null,
    limit: opts.limit,
    members: opts.members ? opts.members.map(m => ({ source_id: m.source_id, slug: m.slug })) : null,
    tokens: opts.tokens ? { values: [...opts.tokens.values], fields: [...opts.tokens.fields] } : null,
    collapsed: opts.collapsed === true,
  }));

/** The owner's identity decisions by id, the members still pending, and the revision an apply can pin. No evidence is kept. */
export const listIdentityDecisions: StoreMember<[], IdentityDecisionsRead> = async (brain) => {
  const read = await storeCall({ member: 'listIdentityDecisions' }, () => brain.listIdentityDecisions()) as IdentityDecisionsRead;
  return { ...read, decisions: read.decisions.map(d => ({ ...d, evidence: d.evidence ?? null })) };
};

/** Writes and removes decisions and reconciles the 'dedupe:auto' and 'dedupe:confirm' identity rows in one store write. */
export const applyIdentityDecisions: StoreMember<[input: ApplyIdentityDecisionsInput], ApplyIdentityDecisionsResult> = (brain, input) =>
  storeCall({ member: 'applyIdentityDecisions' }, () => brain.applyIdentityDecisions({
    upsert: (input.upsert ?? []).map(d => ({
      decision_id: d.decision_id, verdict: d.verdict, members: d.members, group_id: d.group_id ?? null, entity_id: d.entity_id ?? null,
      canonical: d.canonical ? { source_id: d.canonical.source_id, slug: d.canonical.slug } : null, decided_by: d.decided_by,
      decided_at: d.decided_at ?? null, origin: d.origin, home_source_id: d.home_source_id ?? null, git_blob: d.git_blob ?? null,
      evidence: d.evidence?.length ? [...d.evidence] : null, git_export: d.git_export ?? null,
    })),
    remove: [...(input.remove ?? [])],
    expect_revision: input.expectRevision ?? null,
    auto: input.auto ? {
      link: input.auto.link.map(g => ({
        entity_id: g.entity_id, canonical_page_id: g.canonical_page_id,
        members: g.members.map(m => ({ source_id: m.source_id, page_id: m.page_id, generation: m.generation })),
      })),
      unlink: [...input.auto.unlink],
    } : null,
  }));
