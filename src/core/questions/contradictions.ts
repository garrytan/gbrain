/**
 * Contradicted pinned answers (GST-4444; GST-3682's 0/60): a sentence whose cited evidence is unchanged but newer
 * evidence about the same entity states a different value for the same attribute reads stale with reason
 * `contradicted`, and carries the conflicting citations (page, paragraph id, event time, quote).
 *
 * Deterministic and zero LLM, computed on read like every other stale reason (freshness.ts):
 * - the sentence's templates are its own text and the text it cites (the cited paragraph, fact, timeline row or take);
 * - their claims come from paragraphs.ts textClaims, plus a cited fact's typed slot (dimension/value) or typed claim
 *   (metric, unit, period, value);
 * - candidates are only evidence the answer could not have seen: pages in the pin's scope changed after the answer's
 *   watermark that name or link the entity, and facts newer than its fact watermark;
 * - a candidate disagrees when it has a template's attribute with a value no template states and the sentence does not
 *   mention. A newer note that restates the cited value, or adds an unrelated sentence, flags nothing.
 * Bounded: the newest MAX_CANDIDATE_PAGES pages and MAX_CANDIDATE_FACTS facts, MAX_CONFLICTS_PER_SENTENCE citations.
 */
import type { BrainEngine } from '../engine.ts';
import type { PinRow } from './store.ts';
import { PINNED_QUESTION_MARKER } from './identity.ts';
import { canonicalClaimAttribute, entityNames, headingMatchesEntity, mentionsValue, pageParagraphs, paragraphAnchor, paragraphHeadingStacks, textClaims, type TextClaim } from '../paragraphs.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { closedLinkFilterForCaller, privateFactFilterForReader, privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';

export const MAX_CANDIDATE_PAGES = 50;
export const MAX_CANDIDATE_FACTS = 100;
export const MAX_CONFLICTS_PER_SENTENCE = 3;

export interface ConflictCitation {
  kind: 'paragraph' | 'fact';
  source_id: string;
  page_slug: string | null;
  paragraph_id: string | null;
  /** `<page slug>#<paragraph id>`, or null for a fact. */
  anchor: string | null;
  fact_id: number | null;
  /** The page's effective date (else its last change) or the fact's valid_from (else its creation), ISO. */
  event_ts: string | null;
  entity: string;
  attribute: string;
  value: string;
  quote: string;
}

/** One cited item of a sentence, as freshness.ts read it. */
export interface CitedItem {
  kind: string;
  page_id: number | null;
  page_slug: string | null;
  paragraph_id: string | null;
  text: string | null;
  fact_entity: string | null;
  dimension: string | null;
  dimension_value: string | null;
  claim_key: string | null;
  claim_value: number | null;
}

export interface SentenceToCheck { id: string; text: string; cited: CitedItem[]; bodies: Map<number, string> }

interface TypedClaim { key: string; value: string }
const typedOf = (c: { dimension: string | null; dimension_value: string | null; claim_key: string | null; claim_value: number | null }): TypedClaim[] => [
  ...(c.dimension && c.dimension_value ? [{ key: `dimension:${c.dimension}`, value: c.dimension_value.trim().toLowerCase() }] : []),
  ...(c.claim_key && c.claim_value !== null && c.claim_value !== undefined ? [{ key: `claim:${c.claim_key}`, value: String(Number(c.claim_value)) }] : []),
];

export const claimKeySql = (a: string) => `CASE WHEN ${a}.claim_metric IS NULL THEN NULL ELSE ${a}.claim_metric || '|' || COALESCE(${a}.claim_unit, '') || '|' || COALESCE(${a}.claim_period, '') END`;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

/** The text a cited item contributes as a template: the paragraph it names, else the whole current page, else its own row text. */
interface TemplateChunk { text: string; headingStacks?: readonly (readonly string[])[]; pageSlug?: string | null; isFact?: boolean; factEntity?: string | null }
function templateChunks(item: CitedItem, bodies: Map<number, string>): TemplateChunk[] {
  if (item.kind === 'page' && item.page_id !== null) {
    const paragraphs = pageParagraphs(bodies.get(item.page_id) ?? '');
    const selected = item.paragraph_id ? paragraphs.filter(p => p.id === item.paragraph_id) : paragraphs;
    return selected.map(p => ({ text: p.text, headingStacks: paragraphHeadingStacks(p), pageSlug: item.page_slug }));
  }
  return item.text ? [{ text: item.text, isFact: item.kind === 'fact', factEntity: item.kind === 'fact' ? item.fact_entity : null }] : [];
}

/**
 * Conflicting citations by sentence id for the sentences given (fresh, readable model sentences). `gated`: the caller
 * is the owner's remote read, so candidates pass the same page and fact read gates its evidence does.
 */
export async function findContradictions(engine: BrainEngine, pin: Pick<PinRow, 'source_id' | 'scope_slug_prefix' | 'scope_entity' | 'watermark_at' | 'watermark_fact_id'>,
  sentences: SentenceToCheck[], opts: { gated: boolean; worldFactsOnly: boolean }): Promise<Map<string, ConflictCitation[]>> {
  const out = new Map<string, ConflictCitation[]>();
  if (sentences.length === 0 || (pin.watermark_at === null && pin.watermark_fact_id === null)) return out;
  const entitySlugs = new Set<string>();
  for (const s of sentences) {
    if (pin.scope_entity) { entitySlugs.add(pin.scope_entity); continue; }
    for (const c of s.cited) {
      if (c.kind === 'fact' && c.fact_entity) entitySlugs.add(c.fact_entity);
      else if (c.page_slug) entitySlugs.add(c.page_slug);
    }
  }
  if (entitySlugs.size === 0) return out;
  const entityRows = await engine.executeRaw<{ id: number; slug: string; title: string | null; aliases: unknown }>(
    `SELECT id, slug, title, frontmatter->'aliases' AS aliases FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL`,
    [pin.source_id, [...entitySlugs]]);
  const entities = [...entitySlugs].map(slug => {
    const row = entityRows.find(r => r.slug === slug);
    return { slug, id: row ? Number(row.id) : null, names: entityNames(slug, row?.title, row?.aliases) };
  });
  const pattern = `\\m(${[...new Set(entities.flatMap(e => e.names))].map(escapeRegex).join('|')})\\M`;
  const prefix = pin.scope_slug_prefix ? `${pin.scope_slug_prefix.replace(/[\\%_]/g, '\\$&')}%` : null;
  const pages = pin.watermark_at === null ? [] : await engine.executeRaw<{ id: number; slug: string; body: string; event_ts: unknown }>(
    `SELECT p.id, p.slug, p.compiled_truth AS body, COALESCE(p.effective_date, p.updated_at) AS event_ts FROM pages p
     WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.body_storage = 'inline' AND p.updated_at > $2
       AND p.type NOT IN ('question', 'synthesis') AND NOT (p.frontmatter ? '${PINNED_QUESTION_MARKER}') AND ${quarantineFilterFragment('p')}
       AND ($3::text IS NULL OR p.slug LIKE $3 OR p.slug = ANY($5::text[]))
       AND (p.slug = ANY($5::text[]) OR p.compiled_truth ~* $4
         OR EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND l.to_page_id = ANY($6::integer[])${opts.gated ? ` AND ${closedLinkFilterForCaller('l')}` : ''}))
       ${opts.gated ? `AND ${privatePagesFilterForCaller('p')}` : ''}
     ORDER BY p.updated_at DESC, p.id DESC LIMIT ${MAX_CANDIDATE_PAGES}`,
    [pin.source_id, pin.watermark_at, prefix, pattern, [...entitySlugs], entities.flatMap(e => (e.id === null ? [] : [e.id]))]);
  const facts = pin.watermark_fact_id === null ? [] : await engine.executeRaw<{ id: string | number; fact: string; entity_slug: string; source_markdown_slug: string | null;
    dimension: string | null; value: string | null; claim_key: string | null; claim_value: number | null; event_ts: unknown }>(
    `SELECT f.id, f.fact, f.entity_slug, f.source_markdown_slug, f.dimension, f.value, ${claimKeySql('f')} AS claim_key, f.claim_value,
       COALESCE(f.valid_from, f.created_at) AS event_ts FROM facts f
     WHERE f.source_id = $1 AND f.entity_slug = ANY($2::text[]) AND f.id > $3 AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND (f.valid_until IS NULL OR f.valid_until > now()) AND ${projectionEligibleSql('facts', 'f', undefined)}
       ${opts.gated ? `AND ${privateFactFilterForReader('f')}` : ''} ${opts.worldFactsOnly ? `AND f.visibility = 'world'` : ''}
     ORDER BY f.id DESC LIMIT ${MAX_CANDIDATE_FACTS}`,
    [pin.source_id, [...entitySlugs], pin.watermark_fact_id]);
  if (pages.length === 0 && facts.length === 0) return out;
  const candidateParagraphs = pages.flatMap(p => pageParagraphs(p.body ?? '').map(para => ({ page: p, para })));
  for (const s of sentences) {
    const cited = new Set(s.cited.filter(c => c.kind === 'page' && c.paragraph_id).map(c => `${c.page_id}|${c.paragraph_id}`));
    const citedFacts = new Set(s.cited.filter(c => c.kind === 'fact').map(c => c.text));
    const found: ConflictCitation[] = [];
    const seen = new Set<string>();
    const add = (c: ConflictCitation) => {
      const key = `${c.anchor ?? c.fact_id}|${c.attribute}|${c.value}`;
      if (seen.has(key) || found.length >= MAX_CONFLICTS_PER_SENTENCE) return;
      seen.add(key);
      found.push(c);
    };
    const templates: TemplateChunk[] = [{ text: s.text }, ...s.cited.flatMap(c => templateChunks(c, s.bodies))];
    const typed = s.cited.filter(c => c.kind === 'fact').flatMap(typedOf);
    for (const e of entities.filter(e => pin.scope_entity || s.cited.some(c => c.page_slug === e.slug || c.fact_entity === e.slug))) {
      const known = new Map<string, Set<string>>();
      for (const t of templates) {
        const headingEntity = t.isFact ? t.factEntity === e.slug : t.headingStacks ? t.headingStacks.some(h => headingMatchesEntity(h, e.names, t.pageSlug === e.slug)) : false;
        for (const claim of textClaims(t.text, e.names, { headingEntity })) {
          const attr = canonicalClaimAttribute(claim.attribute);
          known.set(attr, (known.get(attr) ?? new Set()).add(claim.value));
        }
      }
      const disagrees = (claim: TextClaim) => {
        const attr = canonicalClaimAttribute(claim.attribute);
        return known.has(attr) && !known.get(attr)!.has(claim.value) && !mentionsValue(s.text, claim.display);
      };
      for (const { page, para } of candidateParagraphs) {
        if (cited.has(`${page.id}|${para.id}`)) continue;
        const headingEntity = paragraphHeadingStacks(para).some(h => headingMatchesEntity(h, e.names, page.slug === e.slug));
        for (const claim of textClaims(para.text, e.names, { headingEntity }).filter(disagrees)) {
          add({ kind: 'paragraph', source_id: pin.source_id, page_slug: page.slug, paragraph_id: para.id, anchor: paragraphAnchor(page.slug, para.id), fact_id: null,
            event_ts: iso(page.event_ts), entity: e.slug, attribute: canonicalClaimAttribute(claim.attribute), value: claim.display, quote: claim.quote });
        }
      }
      for (const f of facts.filter(f => f.entity_slug === e.slug && !citedFacts.has(f.fact))) {
        const typedHit = typedOf({ dimension: f.dimension, dimension_value: f.value, claim_key: f.claim_key, claim_value: f.claim_value })
          .find(t => typed.some(k => k.key === t.key && k.value !== t.value) && !mentionsValue(s.text, t.value));
        const textHit = textClaims(f.fact, e.names, { headingEntity: true }).find(disagrees);
        const hit = typedHit ? { attribute: typedHit.key, value: typedHit.value } : textHit ? { attribute: canonicalClaimAttribute(textHit.attribute), value: textHit.display } : null;
        if (hit) add({ kind: 'fact', source_id: pin.source_id, page_slug: f.source_markdown_slug, paragraph_id: null, anchor: null, fact_id: Number(f.id),
          event_ts: iso(f.event_ts), entity: e.slug, attribute: hit.attribute, value: hit.value, quote: f.fact.slice(0, 240) });
      }
    }
    if (found.length) out.set(s.id, found);
  }
  return out;
}
