/**
 * Saved facts about the entity a search names. Facts saved with `remember`
 * live in the facts table, not in page chunks, so a search whose words differ
 * from the fact's ("discount code for ONSO" against "Ondresso Systems is being
 * folded into Dovalto Energy") never found them by word overlap, and agents
 * answered from older documents instead of the newer saved correction.
 *
 * When the query names an entity (search/alias-fanout.ts), its newest active
 * facts (also those saved under an identity sibling or its bare name) are
 * returned first. One hop: an entity a returned fact names ("folded into
 * Dovalto Energy", "uses Dovalto Energy's discount code") contributes its own
 * newest facts, tagged `linked_from`, so a redirection reaches the value it
 * points to. Same source scope, active-fact, visibility and read-eligibility
 * rules as recall (quarantined-page and needs_rederive facts hidden, the
 * caller's trust floor applied),
 * and recall's collapse (#7043): copies of one claim read as one fact, before
 * the caps, so they never crowd out a distinct one.
 */

import type { BrainEngine } from '../engine.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { appliesRemoteReadPolicy, privateFactFilterForReader, worldOnlyFacts } from './private-visibility.ts';
import { grantedPrivateFactSql } from '../access/member-facts.ts';
import { factEntitySlugs } from '../mentions/siblings.ts';
import { resolveQueryEntities, type ResolvedEntity } from './alias-fanout.ts';
import { collapseFactReads } from '../facts/capture-dedup.ts';
import type { FactAttribution } from '../engine.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import type { TrustTier } from '../trust/tier.ts';
import { applySlotEnds } from './slot-ends.ts';
import { cutoffFactLifecycleSql } from './fact-relevance.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { matchesNegativeFilter, type ParsedQueryOperators } from './query-operators.ts';

export const ENTITY_FACTS_CAP = 5;
export const LINKED_FACTS_CAP = 3;
const LINKED_ENTITIES_CAP = 2;

export interface EntityFact { id: number; fact: string; entity_slug: string | null; kind: string; valid_from: string | null; source: string; linked_from?: string;
  /** #7043: every entity of the copies this row stands for, and how many rows it stands for. */
  entity_slugs?: string[]; collapsed_count?: number }

/** Rows read per cap so copies of one claim collapse before the cap (#7043). */
export const SAVED_FACTS_COLLAPSE_WINDOW = 50;
/** The columns the collapse reads besides a saved fact's own; `stripCollapseColumns` drops them from the response. */
export const SAVED_FACT_COLLAPSE_COLUMNS = 'f.source_id, f.visibility, f.created_at, f.attributed_to, gbrain_fact_fingerprint(f.fact) AS fact_fingerprint';
export type CollapseColumns = { source_id: string; visibility: string; created_at: Date | string; attributed_to: FactAttribution | null; fact_fingerprint: string };

/** A saved fact as the response carries it, without the collapse columns and member ids. A fact with no date of its own says when it was saved. */
export function stripCollapseColumns<T extends CollapseColumns & { valid_from: string | null; collapsed_ids?: number[] }>({ source_id: _s, visibility: _v, created_at, attributed_to: _a, fact_fingerprint: _f, collapsed_ids: _i, ...rest }: T): Omit<T, keyof CollapseColumns | 'collapsed_ids'> & { saved_at?: string } {
  return rest.valid_from === null ? { ...rest, saved_at: new Date(created_at).toISOString() } : rest;
}

async function newestFacts(engine: BrainEngine, sourceId: string, slugs: string[], opts: { remote: boolean; excludePrivate: boolean; minTrust?: TrustTier; operators?: ParsedQueryOperators; beforeDate?: string; beforeDateInclusive?: boolean }, limit: number): Promise<Array<EntityFact & CollapseColumns>> {
  const applyRemote = appliesRemoteReadPolicy(opts.remote);
  const visibility = applyRemote ? `${worldOnlyFacts(opts.remote) ? `AND (f.visibility = 'world' OR ${grantedPrivateFactSql('f')})` : ''} AND ${privateFactFilterForReader('f')}` : '';
  const params: unknown[] = [sourceId, slugs, [...AUDIT_ROW_SOURCES]];
  let activeSql = 'AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
  let cutoffSql = '';
  let orderRefSql = 'now()';
  if (opts.beforeDate) {
    params.push(opts.beforeDate);
    const p = `$${params.length}::text::timestamptz`;
    activeSql = '';
    cutoffSql = `AND ${cutoffFactLifecycleSql(p, { inclusive: opts.beforeDateInclusive, includeValidUntil: true })}`;
    orderRefSql = `LEAST(now(), ${p})`;
  }
  // #13172: the entity's facts are ordered first and the read policy is checked from the newest on, until the window is
  // full. In one WHERE Postgres checked it on every fact of the entity (readableFactsInOrder explains the LIMIT and the CASE).
  const rows = await engine.executeRaw<EntityFact & CollapseColumns>(
    `SELECT f.id, f.fact, f.entity_slug, f.kind, f.valid_from::text AS valid_from, f.source, ${SAVED_FACT_COLLAPSE_COLUMNS}
       FROM (
         SELECT f.*, CASE WHEN f.valid_from IS NULL OR f.valid_from > ${orderRefSql} THEN f.created_at ELSE f.valid_from END AS listed_at
           FROM facts f
          WHERE f.source_id = $1 AND f.entity_slug = ANY($2::text[]) ${activeSql}
            AND f.source != ALL($3::text[])
          ORDER BY listed_at DESC, f.id DESC LIMIT 9223372036854775807
       ) f
      WHERE CASE WHEN TRUE ${cutoffSql} ${visibility}
        AND ${projectionEligibleSql('facts', 'f', { floor: opts.minTrust })} THEN TRUE ELSE FALSE END
      ORDER BY f.listed_at DESC, f.id DESC
      LIMIT ${SAVED_FACTS_COLLAPSE_WINDOW}`,
    params, { jitOff: true });
  // GST-3170: a slot value a later one ended at read time is no longer current (slot-ends.ts).
  const rawCurrent = await applySlotEnds(engine, { sourceId, worldOnly: worldOnlyFacts(opts.remote), excludePrivate: applyRemote || opts.excludePrivate, minTrust: opts.minTrust },
    rows.map(r => ({ ...r, id: Number(r.id) })), { activeOnly: true, entities: [{ source_id: sourceId, slugs }], beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive });
  const current = opts.operators?.hasExclusions ? rawCurrent.filter(r => !matchesNegativeFilter(r.fact, opts.operators!)) : rawCurrent;
  return (await collapseFactReads(engine, current, { excludePrivate: opts.excludePrivate, ...(opts.beforeDate ? { beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive } : {}) })).slice(0, limit);
}

/** The named entity's newest facts, then those of entities its facts name, with the collapse columns. Fail-soft: errors return []. */
export async function entitySavedFacts(engine: BrainEngine, entity: ResolvedEntity, opts: { remote: boolean; excludePrivate: boolean; minTrust?: TrustTier; operators?: ParsedQueryOperators; beforeDate?: string; beforeDateInclusive?: boolean }): Promise<Array<EntityFact & CollapseColumns>> {
  if (!opts.beforeDate && lacksRawSql(engine)) return [];
  try {
    const sourceId = entity.pages[0]!.source_id;
    const slugOpts = { excludePrivate: opts.excludePrivate, ...(opts.beforeDate ? { beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive } : {}) };
    const own = new Set<string>();
    for (const p of entity.pages) for (const s of await factEntitySlugs(engine, sourceId, p.slug, slugOpts)) own.add(s);
    const facts = await newestFacts(engine, sourceId, [...own], opts, ENTITY_FACTS_CAP);
    const out: Array<EntityFact & CollapseColumns> = [...facts];
    const seenEntities = new Set(own);
    let linked = 0;
    for (const f of facts) {
      if (linked >= LINKED_ENTITIES_CAP) break;
      for (const other of await resolveQueryEntities(engine, f.fact, { sourceId, ...slugOpts })) {
        if (linked >= LINKED_ENTITIES_CAP || other.pages.some(p => seenEntities.has(p.slug))) continue;
        const slugs = new Set<string>();
        for (const p of other.pages) for (const s of await factEntitySlugs(engine, sourceId, p.slug, slugOpts)) slugs.add(s);
        if ([...slugs].some(s => seenEntities.has(s))) continue;
        for (const s of slugs) seenEntities.add(s);
        linked++;
        for (const g of await newestFacts(engine, sourceId, [...slugs], opts, LINKED_FACTS_CAP)) {
          if (!out.some(x => x.id === g.id)) out.push({ ...g, linked_from: f.entity_slug ?? entity.pages[0]!.slug });
        }
      }
    }
    return out;
  } catch (err) {
    if (opts.beforeDate) rethrowCapabilityRefusal(err);
    return [];
  }
}
