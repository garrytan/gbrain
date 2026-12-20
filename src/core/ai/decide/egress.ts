/**
 * The decide egress gate: one consent contract for every path.
 *
 * A third-party provider receives a data class (query, candidates, facts,
 * conversation) only with consent for that provider (decide.egress.typesafe.
 * <class>, written by `gbrain decide enable`; for S1 `on`, the reranker
 * selection is the consent for query and candidate text). Denied sources are
 * refused on every provider. Private content never leaves without
 * decide.egress.private=allow: page candidates are checked by ONE batched
 * query per decision on (source_id, slug) with privatePagesFilterFragment
 * (which carries the #5525 derived-origin rule); facts use their own
 * visibility (default private); conversation text is private by nature.
 * Items with missing provenance are refused. The llm: provider follows
 * today's chat egress rules (only denied sources apply).
 *
 * A slot on by the key-aware default (DecideSlotConfig.keyDefault) treats the
 * TypeSafe key as consent for its own data classes and as the private opt-in
 * for its conversation and fact items only; page candidates keep the batched
 * visibility check and denied sources are refused as always.
 */
import type { BrainEngine } from '../../engine.ts';
import { withEngineScope } from '../../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../../migrate-pending.ts';
import { remoteEntityFloorSql } from '../../access/member-facts.ts';
import { deletedPageProjectionHiddenSql, quarantinedProjectionHiddenSql, rederiveHiddenSql, withdrawnFactHiddenSql } from '../../eligibility/sql.ts';
import { privatePagesFilterFragment, remoteProvenanceFloorSql, withoutCallerAccess } from '../../search/private-visibility.ts';
import type { DecideConfig } from './config.ts';
import { SLOT_SPECS } from './slots.ts';
import type { DecideQuestion, DecideSlot, EvidenceItem } from './types.ts';

export type EgressRefusal = 'egress_private_denied' | 'egress_class_denied' | 'missing_provenance' | 'denied_source';

export interface EgressVerdict {
  /** The state itself is refused: nothing may be sent. */
  stateRefused?: EgressRefusal;
  /** Question ids withheld, with the reason. */
  refused: Record<string, EgressRefusal>;
}

function provenanceMissing(item: EvidenceItem): boolean {
  if (item.class === 'candidates') return !item.slug;
  if (item.class === 'facts') return item.fact_id === undefined;
  if (item.class === 'conversation') return !item.transcript_ref;
  return false;
}

/** Visible (non-private) page and world-fact keys among `items`, by one batched query. */
async function visibleItems(
  engine: BrainEngine,
  items: EvidenceItem[],
  opts: { checkPages: boolean; checkFacts: boolean },
): Promise<{ pages: Set<string>; facts: Set<string> }> {
  const pageSources: string[] = [];
  const pageSlugs: string[] = [];
  if (opts.checkPages) {
    const seen = new Set<string>();
    const addPage = (src: string, slug: string) => {
      const key = `${src}\u0000${slug}`;
      if (seen.has(key)) return;
      seen.add(key);
      pageSources.push(src);
      pageSlugs.push(slug);
    };
    for (const item of items) {
      if (item.class !== 'candidates' || !item.slug) continue;
      const src = item.source_id ?? 'default';
      addPage(src, item.slug);
      if (item.extra_slugs) {
        for (const extra of item.extra_slugs) {
          if (extra) addPage(src, extra);
        }
      }
    }
  }
  const factPairs = opts.checkFacts ? items.filter((i) => i.class === 'facts' && i.fact_id !== undefined && i.visibility === 'world' && !(i.synthetic === true && i.source_id === 'dataset')) : [];
  if (pageSlugs.length === 0 && factPairs.length === 0) return { pages: new Set(), facts: new Set() };
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  return withEngineScope(engine, async () => {
    const pagePredicate = withoutCallerAccess(() => privatePagesFilterFragment('p'));
    const factPredicate = withoutCallerAccess(() => `(${remoteProvenanceFloorSql('f')} AND ${remoteEntityFloorSql('f', false)})`);
    const factOriginActive = `${deletedPageProjectionHiddenSql('facts', 'f')} AND ${quarantinedProjectionHiddenSql('facts', 'f')} AND ${rederiveHiddenSql('facts', 'f')} AND (want.allow_withdrawn = '1' OR (f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now()) AND ${withdrawnFactHiddenSql('f')}))`;
    const rows = await engine.executeRaw<{ kind: 'p' | 'f'; source_id: string; key: string }>(
      `SELECT 'p'::text AS kind, p.source_id, p.slug AS key FROM pages p
         JOIN unnest($1::text[], $2::text[]) AS want(source_id, slug) ON want.source_id = p.source_id AND want.slug = p.slug
        WHERE p.deleted_at IS NULL AND ${pagePredicate}
       UNION ALL
       SELECT 'f'::text AS kind, f.source_id, f.id::text || ':' || want.allow_withdrawn AS key FROM facts f
         JOIN unnest($3::text[], $4::bigint[], $5::text[]) AS want(source_id, id, allow_withdrawn) ON want.source_id = f.source_id AND want.id = f.id
        WHERE f.visibility = 'world' AND ${factPredicate} AND ${factOriginActive}`,
      [
        pageSources,
        pageSlugs,
        factPairs.map((i) => i.source_id ?? 'default'),
        factPairs.map((i) => i.fact_id!),
        factPairs.map((i) => (i.allowWithdrawn === true ? '1' : '0')),
      ],
    );
    const pages = new Set<string>();
    const facts = new Set<string>();
    for (const r of rows) {
      if (r.kind === 'p') pages.add(`${r.source_id}\u0000${r.key}`);
      else {
        const sep = r.key.lastIndexOf(':');
        facts.add(`${r.source_id}\u0000${Number(r.key.slice(0, sep))}${r.key.slice(sep)}`);
      }
    }
    return { pages, facts };
  });
}

export async function checkEgress(
  engine: BrainEngine | null,
  cfg: DecideConfig,
  provider: string,
  state: Record<string, EvidenceItem>,
  questions: readonly DecideQuestion[],
  opts: { consent?: 'decide' | 'reranker'; slot?: DecideSlot } = {},
): Promise<EgressVerdict> {
  const thirdParty = provider.startsWith('typesafe:');
  const keyDefaultClasses: readonly string[] = opts.slot && cfg.slots[opts.slot]?.keyDefault ? SLOT_SPECS[opts.slot].egressClasses : [];
  const denied = new Set(cfg.denySources);
  const all = [...Object.values(state), ...questions.flatMap((q) => Object.values(q.inputs ?? {}))];
  const needsPageCheck = thirdParty && opts.consent !== 'reranker' && cfg.egressPrivate === 'deny' && all.some((i) => i.class === 'candidates');
  const needsFactCheck = thirdParty && cfg.egressPrivate === 'deny' && !keyDefaultClasses.includes('facts')
    && all.some((i) => i.class === 'facts' && i.visibility === 'world' && i.fact_id !== undefined && !(i.synthetic === true && i.source_id === 'dataset'));
  let visible = new Set<string>();
  let visibleFactSet = new Set<string>();
  let pageCheckFailed = false;
  let factCheckFailed = false;
  if (needsPageCheck || needsFactCheck) {
    try {
      if (!engine) {
        pageCheckFailed = needsPageCheck;
        factCheckFailed = needsFactCheck;
      } else {
        const res = await visibleItems(engine, all, { checkPages: needsPageCheck, checkFacts: needsFactCheck });
        visible = res.pages;
        visibleFactSet = res.facts;
      }
    } catch {
      pageCheckFailed = needsPageCheck;
      factCheckFailed = needsFactCheck;
    }
  }
  const judge = (item: EvidenceItem): EgressRefusal | undefined => {
    if (item.source_id && denied.has(item.source_id)) return 'denied_source';
    if (!thirdParty) return undefined;
    if (provenanceMissing(item)) return 'missing_provenance';
    // S1 `on`: the reranker selection is the consent for query and candidate text (as with Voyage).
    if (opts.consent === 'reranker' && (item.class === 'query' || item.class === 'candidates')) return undefined;
    if (!cfg.consent[item.class] && !keyDefaultClasses.includes(item.class)) return 'egress_class_denied';
    if (cfg.egressPrivate === 'allow') return undefined;
    if (keyDefaultClasses.includes(item.class) && (item.class === 'conversation' || item.class === 'facts')) return undefined;
    if (item.class === 'conversation') return 'egress_private_denied';
    if (item.class === 'facts') {
      if (item.visibility !== 'world') return 'egress_private_denied';
      if (item.synthetic === true && item.source_id === 'dataset') return undefined;
      if (factCheckFailed) return 'egress_private_denied';
      return visibleFactSet.has(`${item.source_id ?? 'default'}\u0000${item.fact_id}:${item.allowWithdrawn === true ? '1' : '0'}`) ? undefined : 'egress_private_denied';
    }
    if (item.class === 'candidates') {
      if (pageCheckFailed) return 'egress_private_denied';
      const src = item.source_id ?? 'default';
      if (!visible.has(`${src}\u0000${item.slug}`)) return 'egress_private_denied';
      if (item.extra_slugs) {
        for (const extra of item.extra_slugs) {
          if (!extra || !visible.has(`${src}\u0000${extra}`)) return 'egress_private_denied';
        }
      }
      return undefined;
    }
    return undefined;
  };
  for (const item of Object.values(state)) {
    const reason = judge(item);
    if (reason) return { stateRefused: reason, refused: Object.fromEntries(questions.map((q) => [q.id, reason])) };
  }
  const refused: Record<string, EgressRefusal> = {};
  for (const q of questions) {
    for (const item of Object.values(q.inputs ?? {})) {
      const reason = judge(item);
      if (reason) { refused[q.id] = reason; break; }
    }
  }
  return { refused };
}
