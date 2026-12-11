/**
 * Deterministic per-entity Timeline and Conflict views (GST-4444, the zero-LLM part of SoMem). Both derive from rows
 * the brain already holds (page bodies split into paragraphs, facts, timeline entries) on every read: no model call,
 * nothing extra on the write path, the same answer on PGLite and Postgres, with or without a git repository.
 *
 * Every item carries an immutable citation: the page and paragraph id (paragraphs.ts), or the fact or timeline row,
 * with its event time. Remote callers read through the same gates their page and fact reads use: private and
 * reader-restricted pages, quarantined pages and non-world facts never contribute.
 *
 * - Conflict view: two or more values of one attribute of the entity, each value with the citations that state it,
 *   newest first, so one source never silently shadows another. Attributes are paragraphs.ts text claims, a fact's
 *   typed slot (`dimension:<d>`) or typed claim (`claim:<metric>|<unit>|<period>`). Only active facts count.
 * - Timeline view: the entity page's timeline entries, timeline entries on other pages that name the entity, and the
 *   entity's dated facts (superseded and ended ones marked, withdrawn ones left out), in event order.
 */
import type { BrainEngine } from './engine.ts';
import { PINNED_QUESTION_MARKER } from './questions/identity.ts';
import { canonicalClaimAttribute, entityNames, hasCompetingSubject, headingMatchesEntity, normalizeParagraph, pageParagraphs, paragraphAnchor, paragraphHeadingStacks, textClaims, QUOTE_CHARS, type Paragraph } from './paragraphs.ts';
import { claimKeySql } from './questions/contradictions.ts';
import { CONVERSATION_SLOT_SQL } from './chronicle/ontology.ts';
import { PAGE_EXTRACTION_SOURCE_LIST, contextHeadSql } from './facts/gone-page-facts.ts';
import { quarantineFilterFragment, quarantinedProvenanceFilterFragment } from './quarantine.ts';
import { privateFactFilterForReader, privatePagesFilterForCaller, privateTimelineEventFilterForCaller } from './search/private-visibility.ts';
import { ENDED_FACT_SQL } from './search/fact-relevance.ts';
import { projectionEligibleSql } from './eligibility/sql.ts';
import { sourceMentionVisibleSql } from './engine-sql/timeline.ts';

export const VIEWS_MAX_PAGES = 100;
export const VIEWS_MAX_FACTS = 500;
export const CONFLICTS_DEFAULT_LIMIT = 20;
export const CONFLICTS_MAX_LIMIT = 100;
export const TIMELINE_DEFAULT_LIMIT = 50;
export const TIMELINE_MAX_LIMIT = 200;
export const CITATIONS_PER_VALUE = 5;

export interface ViewCitation {
  source_id: string;
  page_slug: string | null;
  paragraph_id: string | null;
  /** `<page slug>#<paragraph id>` when the item is a paragraph, or a timeline row found in one. */
  anchor: string | null;
  fact_id: number | null;
  timeline_id: number | null;
  event_ts: string | null;
  quote: string;
}

export interface ConflictValue { value: string; newest_event_ts: string | null; change_cue: boolean; citations: ViewCitation[] }
export interface EntityConflict { attribute: string; kind: 'text' | 'dimension' | 'claim'; newest_value: string; values: ConflictValue[] }
export interface ViewEntity { slug: string; source_id: string; title: string | null; page: boolean }
export interface ConflictView { found: boolean; entity: ViewEntity | null; conflicts: EntityConflict[]; scanned: { pages: number; paragraphs: number; facts: number }; truncated: boolean }

export interface TimelineEvent {
  event_ts: string;
  kind: 'timeline' | 'fact';
  text: string;
  /** For a fact: superseded by a newer fact, or past its valid_until. */
  status: 'active' | 'superseded' | 'ended';
  citation: ViewCitation;
}
export interface TimelineView { found: boolean; entity: ViewEntity | null; events: TimelineEvent[]; truncated: boolean }

export interface ViewReadOpts {
  /** Sources to read, home first; null reads every source (trusted local callers only). */
  sourceIds: string[] | null;
  /** Remote read: world-visibility facts only. */
  worldOnlyFacts: boolean;
  /** Apply the caller's page and fact read gates (private pages hidden). */
  excludePrivate: boolean;
  /** Extra page filter run in code (a slug-fenced caller); true keeps the page. */
  pageAllowed?: (slug: string) => boolean;
  /** Optional SQL LIKE patterns mirroring the caller's slug fence so SQL LIMIT/counts exclude out-of-fence rows. */
  allowedSlugLike?: string[] | null;
  /**
   * Remote read: a timeline row whose `source` names a page the caller cannot read drops before every limit (`part` is the
   * page-policy part, engine-sql/timeline.ts sourceMentionVisibleSql), and `withoutHiddenBullets` takes the dated bullets
   * citing such a page (with their indented lines) out of a page body before it is read as paragraphs. One option, so
   * a reader cannot get the row filter without the body filter. Absent for the trusted local caller.
   */
  sourceMentions?: { part: 'read' | 'access'; withoutHiddenBullets: (sourceId: string, body: string) => Promise<string> };
}

interface EntityRow { id: number | null; slug: string; source_id: string; title: string | null; names: string[] }

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());
const pageGate = (a: string, o: ViewReadOpts) => (o.excludePrivate ? `AND ${privatePagesFilterForCaller(a)}` : '');
const factGate = (a: string, o: ViewReadOpts) => `${o.worldOnlyFacts ? `AND ${a}.visibility = 'world'` : ''} ${o.excludePrivate ? `AND ${privateFactFilterForReader(a)}` : ''}`;
const mentionGate = (o: ViewReadOpts, te: string, p: string) => (o.sourceMentions ? `AND ${sourceMentionVisibleSql(o.sourceMentions.part, te, p)}` : '');
const visibleBody = (o: ViewReadOpts, sourceId: string, body: string | null): Promise<string> =>
  (o.sourceMentions && body ? o.sourceMentions.withoutHiddenBullets(sourceId, body) : Promise.resolve(body ?? ''));
const factAllowed = (f: { source_markdown_slug: string | null }, o: ViewReadOpts) => !o.pageAllowed || !f.source_markdown_slug || o.pageAllowed(f.source_markdown_slug);
const readablePage = (a: string) => `${a}.deleted_at IS NULL AND ${a}.type NOT IN ('question', 'synthesis') AND NOT (${a}.frontmatter ? '${PINNED_QUESTION_MARKER}') AND ${quarantineFilterFragment(a)}`;

const PAGE_EXTRACTION_SOURCES_SQL = PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ');
const timelineSupersededFactSql = (o: ViewReadOpts, fenceParam: string) => `(${ENDED_FACT_SQL})
  AND NOT EXISTS (SELECT 1 FROM facts k WHERE k.id = f.superseded_by AND gbrain_fact_fingerprint(k.fact) = gbrain_fact_fingerprint(f.fact))
  AND (f.source_markdown_slug IS NULL OR (f.dimension IS NOT NULL AND NOT ${CONVERSATION_SLOT_SQL})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND ${readablePage('hp')} ${pageGate('hp', o)} AND hp.created_at <= f.expired_at))
  AND (f.source_markdown_slug IS NOT NULL OR f.source NOT IN (${PAGE_EXTRACTION_SOURCES_SQL})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = ${contextHeadSql('f')} AND ${readablePage('hp')} ${pageGate('hp', o)} AND (${fenceParam} IS NULL OR hp.slug LIKE ANY(${fenceParam})) AND hp.created_at <= f.expired_at))`;

async function resolveEntity(engine: BrainEngine, slug: string, o: ViewReadOpts): Promise<EntityRow | null> {
  if (o.pageAllowed && !o.pageAllowed(slug)) return null;
  const [page] = await engine.executeRaw<{ id: number; slug: string; source_id: string; title: string | null; aliases: unknown }>(
    `SELECT p.id, p.slug, p.source_id, p.title, p.frontmatter->'aliases' AS aliases FROM pages p
     WHERE p.slug = $1 AND ($2::text[] IS NULL OR p.source_id = ANY($2::text[])) AND ${readablePage('p')} ${pageGate('p', o)}
     ORDER BY COALESCE(array_position($2::text[], p.source_id), 0), p.source_id LIMIT 1`, [slug, o.sourceIds]);
  if (page) return { id: Number(page.id), slug, source_id: page.source_id, title: page.title, names: entityNames(slug, page.title, page.aliases) };
  const facts = await engine.executeRaw<{ source_id: string; source_markdown_slug: string | null }>(
    `SELECT f.source_id, f.source_markdown_slug FROM facts f WHERE f.entity_slug = $1 AND ($2::text[] IS NULL OR f.source_id = ANY($2::text[])) AND f.expired_at IS NULL
       AND ${quarantinedProvenanceFilterFragment('f')} AND ${projectionEligibleSql('facts', 'f', undefined)} ${factGate('f', o)}
     ORDER BY COALESCE(array_position($2::text[], f.source_id), 0), f.source_id, f.id LIMIT ${VIEWS_MAX_FACTS}`, [slug, o.sourceIds]);
  const fact = facts.find(f => factAllowed(f, o));
  return fact ? { id: null, slug, source_id: fact.source_id, title: null, names: entityNames(slug) } : null;
}

const viewEntity = (e: EntityRow): ViewEntity => ({ slug: e.slug, source_id: e.source_id, title: e.title, page: e.id !== null });

/** The entity page and the newest pages that name it or link to it, readable by the caller. */
async function entityPages(engine: BrainEngine, e: EntityRow, o: ViewReadOpts): Promise<Array<{ id: number; slug: string; body: string; event_ts: unknown }>> {
  const pattern = `\\m(${e.names.map(escapeRegex).join('|')})\\M`;
  const rows = await engine.executeRaw<{ id: number; slug: string; body: string; event_ts: unknown; linked: boolean; linked_outside_text: boolean }>(
    `SELECT p.id, p.slug, p.compiled_truth AS body, COALESCE(p.effective_date, p.updated_at) AS event_ts,
       ($4::integer IS NOT NULL AND EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND l.to_page_id = $4::integer)) AS linked,
       ($4::integer IS NOT NULL AND EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND l.to_page_id = $4::integer AND l.origin_field IS NOT NULL)) AS linked_outside_text FROM pages p
     WHERE p.source_id = $1 AND p.body_storage = 'inline' AND ${readablePage('p')} ${pageGate('p', o)}
       AND ($5::text[] IS NULL OR p.slug LIKE ANY($5::text[]))
       AND (p.slug = $2 OR p.compiled_truth ~* $3
         OR ($4::integer IS NOT NULL AND EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND l.to_page_id = $4::integer)))
     ORDER BY (p.slug = $2) DESC, COALESCE(p.effective_date, p.updated_at) DESC, p.id DESC LIMIT ${VIEWS_MAX_PAGES}`,
    [e.source_id, e.slug, pattern, e.id, o.allowedSlugLike ?? null]);
  const allowed = rows.filter(r => !o.pageAllowed || o.pageAllowed(r.slug));
  if (!o.sourceMentions) return allowed;
  // The reader's page text: hidden citation bullets out. A page that named the entity, or linked to it, only inside one of
  // them is no page the reader can learn of (not in the scan counts either), unless it is the entity page or its link
  // comes from outside the text (a frontmatter field or a links fence).
  const bodies = await Promise.all(allowed.map(r => visibleBody(o, e.source_id, r.body)));
  const cut = allowed.map((r, i) => !r.linked_outside_text && r.slug !== e.slug && bodies[i] !== (r.body ?? ''));
  const named = new Set<number>();
  if (cut.some(Boolean)) {
    const hits = await engine.executeRaw<{ i: number }>(`SELECT b.i::integer AS i FROM unnest($1::text[]) WITH ORDINALITY AS b(text, i) WHERE b.text ~* $2`, [bodies, pattern]);
    for (const h of hits) named.add(Number(h.i) - 1);
  }
  return allowed.flatMap((r, i) => (cut[i] && !named.has(i) ? [] : [{ ...r, body: bodies[i]! }]));
}

export async function entityConflicts(engine: BrainEngine, slug: string, o: ViewReadOpts & { limit?: number }): Promise<ConflictView> {
  const e = await resolveEntity(engine, slug, o);
  if (!e) return { found: false, entity: null, conflicts: [], scanned: { pages: 0, paragraphs: 0, facts: 0 }, truncated: false };
  const pages = await entityPages(engine, e, o);
  const facts = await engine.executeRaw<{ id: string | number; fact: string; source_markdown_slug: string | null; dimension: string | null; value: string | null;
    claim_key: string | null; claim_value: number | null; event_ts: unknown }>(
    `SELECT f.id, f.fact, f.source_markdown_slug, f.dimension, f.value, ${claimKeySql('f')} AS claim_key, f.claim_value, COALESCE(f.valid_from, f.created_at) AS event_ts
     FROM facts f WHERE f.source_id = $1 AND f.entity_slug = $2 AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND (f.valid_until IS NULL OR f.valid_until > now()) AND ${quarantinedProvenanceFilterFragment('f')} AND ${projectionEligibleSql('facts', 'f', undefined)} ${factGate('f', o)}
     ORDER BY f.id DESC LIMIT ${VIEWS_MAX_FACTS}`, [e.source_id, e.slug]);
  const groups = new Map<string, { kind: EntityConflict['kind']; values: Map<string, ConflictValue> }>();
  const add = (kind: EntityConflict['kind'], attribute: string, key: string, display: string, changeCue: boolean, citation: ViewCitation) => {
    const group = groups.get(attribute) ?? { kind, values: new Map<string, ConflictValue>() };
    groups.set(attribute, group);
    const v = group.values.get(key) ?? { value: display, newest_event_ts: null, change_cue: false, citations: [] };
    group.values.set(key, v);
    v.change_cue ||= changeCue;
    if (citation.event_ts && (!v.newest_event_ts || citation.event_ts > v.newest_event_ts)) v.newest_event_ts = citation.event_ts;
    if (!v.citations.some(c => c.anchor === citation.anchor && c.fact_id === citation.fact_id)) v.citations.push(citation);
  };
  let paragraphs = 0;
  for (const p of pages) {
    const ownPage = p.slug === e.slug;
    for (const para of pageParagraphs(p.body ?? '')) {
      paragraphs++;
      const headingEntity = paragraphHeadingStacks(para).some(h => headingMatchesEntity(h, e.names, ownPage));
      for (const c of textClaims(para.text, e.names, { headingEntity })) {
        add('text', canonicalClaimAttribute(c.attribute), c.value, c.display, c.change_cue, { source_id: e.source_id, page_slug: p.slug, paragraph_id: para.id, anchor: paragraphAnchor(p.slug, para.id),
          fact_id: null, timeline_id: null, event_ts: iso(p.event_ts), quote: c.quote });
      }
    }
  }
  const visibleFacts = facts.filter(f => factAllowed(f, o));
  for (const f of visibleFacts) {
    const cite = (quote: string): ViewCitation => ({ source_id: e.source_id, page_slug: f.source_markdown_slug, paragraph_id: null, anchor: null, fact_id: Number(f.id),
      timeline_id: null, event_ts: iso(f.event_ts), quote: quote.slice(0, QUOTE_CHARS) });
    if (f.dimension && f.value) add('dimension', `dimension:${f.dimension}`, f.value.trim().toLowerCase(), f.value.trim(), false, cite(f.fact));
    if (f.claim_key && f.claim_value !== null) add('claim', `claim:${f.claim_key}`, String(Number(f.claim_value)), String(Number(f.claim_value)), false, cite(f.fact));
    for (const c of textClaims(f.fact, e.names, { headingEntity: true })) add('text', canonicalClaimAttribute(c.attribute), c.value, c.display, c.change_cue, cite(c.quote));
  }
  const conflicts: EntityConflict[] = [...groups.entries()]
    .filter(([, g]) => g.values.size >= 2)
    .map(([attribute, g]) => {
      const values = [...g.values.values()]
        .map(v => ({ ...v, citations: v.citations.sort((a, b) => (b.event_ts ?? '').localeCompare(a.event_ts ?? '')).slice(0, CITATIONS_PER_VALUE) }))
        .sort((a, b) => (b.newest_event_ts ?? '').localeCompare(a.newest_event_ts ?? '') || a.value.localeCompare(b.value));
      return { attribute, kind: g.kind, newest_value: values[0]!.value, values };
    })
    .sort((a, b) => (b.values[0]!.newest_event_ts ?? '').localeCompare(a.values[0]!.newest_event_ts ?? '') || a.attribute.localeCompare(b.attribute));
  const limit = Math.min(Math.max(1, Math.trunc(o.limit ?? CONFLICTS_DEFAULT_LIMIT)), CONFLICTS_MAX_LIMIT);
  return { found: true, entity: viewEntity(e), conflicts: conflicts.slice(0, limit), scanned: { pages: pages.length, paragraphs, facts: visibleFacts.length },
    truncated: conflicts.length > limit || pages.length >= VIEWS_MAX_PAGES || facts.length >= VIEWS_MAX_FACTS };
}

export async function entityTimeline(engine: BrainEngine, slug: string, o: ViewReadOpts & { limit?: number; after?: string; before?: string }): Promise<TimelineView> {
  const e = await resolveEntity(engine, slug, o);
  if (!e) return { found: false, entity: null, events: [], truncated: false };
  const limit = Math.min(Math.max(1, Math.trunc(o.limit ?? TIMELINE_DEFAULT_LIMIT)), TIMELINE_MAX_LIMIT);
  const headingRowLimit = Math.max(limit + 1, VIEWS_MAX_FACTS);
  const pattern = `\\m(${e.names.map(escapeRegex).join('|')})\\M`;
  const headingPattern = `(^|\\n)[ \\t]{0,3}#{1,6}[ \\t]+[^\\n]*${pattern}`;
  const timelineFilter = `${projectionEligibleSql('timeline_entries', 't', undefined)} ${o.excludePrivate ? `AND ${privateTimelineEventFilterForCaller('t')}` : ''} AND ($4::date IS NULL OR t.date >= $4::date) AND ($5::date IS NULL OR t.date <= $5::date) ${mentionGate(o, 't', 'p')}`;
  const slugFenceSql = 'AND ($7::text[] IS NULL OR p.slug LIKE ANY($7::text[]))';
  const sqlFence = o.allowedSlugLike ?? null;
  const directRowLimit = o.pageAllowed && !sqlFence ? headingRowLimit : limit + 1;
  const timeline = await engine.executeRaw<{ id: number; date: unknown; summary: string; detail: string | null; slug: string; page_id: number; direct: boolean; hp_capped: boolean }>(
    `WITH heading_pages AS MATERIALIZED (
       SELECT p.id FROM pages p
       WHERE p.source_id = $1 AND p.slug <> $2 AND p.body_storage = 'inline'
         AND ${readablePage('p')} ${pageGate('p', o)} ${slugFenceSql}
         AND EXISTS (SELECT 1 FROM timeline_entries t WHERE t.page_id = p.id AND ${timelineFilter})
         AND (p.compiled_truth ~* $6 OR COALESCE(p.timeline, '') ~* $6)
       ORDER BY p.updated_at DESC, p.id DESC LIMIT ${VIEWS_MAX_PAGES + 1}
     ),
     direct_rows AS (
       SELECT t.id, t.date, t.summary, t.detail, p.slug, p.id AS page_id, true AS direct, false AS hp_capped
       FROM timeline_entries t JOIN pages p ON p.id = t.page_id
       WHERE p.source_id = $1 AND ${readablePage('p')} ${pageGate('p', o)} ${slugFenceSql} AND ${timelineFilter}
         AND (p.slug = $2 OR t.summary ~* $3 OR t.detail ~* $3)
       ORDER BY t.date DESC, t.id DESC LIMIT ${directRowLimit}
     ),
     heading_rows AS (
       SELECT t.id, t.date, t.summary, t.detail, p.slug, p.id AS page_id, false AS direct,
         ((SELECT count(*) FROM heading_pages) > ${VIEWS_MAX_PAGES}) AS hp_capped
       FROM timeline_entries t JOIN pages p ON p.id = t.page_id
       WHERE t.page_id IN (SELECT id FROM heading_pages LIMIT ${VIEWS_MAX_PAGES}) AND ${timelineFilter}
       ORDER BY t.date DESC, t.id DESC LIMIT ${headingRowLimit}
     )
     SELECT * FROM direct_rows UNION ALL SELECT * FROM heading_rows`,
    [e.source_id, e.slug, pattern, o.after ?? null, o.before ?? null, headingPattern, sqlFence]);
  const factRowLimit = o.pageAllowed && !sqlFence ? VIEWS_MAX_FACTS : limit + 1;
  const facts = await engine.executeRaw<{ id: string | number; fact: string; source_markdown_slug: string | null; origin_slug: string | null; event_ts: unknown; superseded: boolean; ended: boolean }>(
    `SELECT f.id, f.fact, f.source_markdown_slug,
       CASE WHEN f.source_markdown_slug IS NULL AND f.source IN (${PAGE_EXTRACTION_SOURCES_SQL}) THEN ${contextHeadSql('f')} ELSE f.source_markdown_slug END AS origin_slug,
       f.valid_from AS event_ts, f.superseded_by IS NOT NULL AS superseded, (f.valid_until IS NOT NULL AND f.valid_until <= now()) AS ended
     FROM facts f WHERE f.source_id = $1 AND f.entity_slug = $2 AND (f.expired_at IS NULL OR (${timelineSupersededFactSql(o, '$5::text[]')})) AND f.valid_from IS NOT NULL
       AND ($5::text[] IS NULL OR f.source_markdown_slug IS NULL OR f.source_markdown_slug LIKE ANY($5::text[]))
       AND ${quarantinedProvenanceFilterFragment('f')} AND ${projectionEligibleSql('facts', 'f', undefined)} ${factGate('f', o)}
       AND ($3::date IS NULL OR f.valid_from >= $3::date) AND ($4::date IS NULL OR f.valid_from < ($4::date + 1))
     ORDER BY f.valid_from DESC, f.id DESC LIMIT ${factRowLimit}`, [e.source_id, e.slug, o.after ?? null, o.before ?? null, sqlFence]);
  const visibleFacts = facts.filter(f => factAllowed({ source_markdown_slug: f.origin_slug }, o));
  const allowedTimeline = timeline.filter(t => !o.pageAllowed || o.pageAllowed(t.slug));
  const directCount = allowedTimeline.filter(t => t.direct).length;
  const headingCount = allowedTimeline.length - directCount;
  const headingPagesCapped = (!o.pageAllowed || sqlFence !== null) && allowedTimeline.some(t => t.hp_capped);
  const deduped = new Map<number, typeof allowedTimeline[number]>();
  for (const t of allowedTimeline) {
    const id = Number(t.id);
    const prev = deduped.get(id);
    deduped.set(id, prev ? { ...prev, direct: prev.direct || t.direct } : t);
  }
  const visible = [...deduped.values()];
  const pageIds = [...new Set(visible.map(t => Number(t.page_id)))];
  const pageRows = pageIds.length === 0 ? [] : await engine.executeRaw<{ id: number; body: string; tl: string | null }>(
    `SELECT id, compiled_truth AS body, timeline AS tl FROM pages WHERE id = ANY($1::integer[]) AND body_storage = 'inline'`, [pageIds]);
  const paragraphsByPage = new Map(await Promise.all(pageRows.map(async (p): Promise<[number, Paragraph[]]> => {
    const byId = new Map<string, Paragraph>();
    const body = await visibleBody(o, e.source_id, p.body);
    const tl = await visibleBody(o, e.source_id, p.tl);
    for (const para of [...pageParagraphs(body), ...pageParagraphs(tl)]) {
      const prev = byId.get(para.id);
      if (!prev) { byId.set(para.id, para); continue; }
      prev.allHeadings ??= [prev.headings];
      prev.allHeadings.push(...paragraphHeadingStacks(para).map(h => [...h]));
    }
    return [Number(p.id), [...byId.values()]];
  })));
  const events: TimelineEvent[] = [
    ...visible.flatMap((t): TimelineEvent[] => {
      const summary = normalizeParagraph(t.summary);
      const matches = (paragraphsByPage.get(Number(t.page_id)) ?? []).filter(p => p.text.includes(summary));
      const eventDate = iso(t.date)?.slice(0, 10);
      const dated = eventDate ? matches.filter(p => p.text.includes(eventDate)) : [];
      const candidates = dated.length > 0 ? dated : matches;
      let para = candidates[0];
      if (!t.direct) {
        if (hasCompetingSubject(t.summary, e.names)) return [];
        const entityMatches = candidates.filter(p => paragraphHeadingStacks(p).every(h => headingMatchesEntity(h, e.names, false)));
        if (entityMatches.length === 0 || entityMatches.length !== candidates.length) return [];
        para = entityMatches[0];
      }
      return [{ event_ts: iso(t.date)!, kind: 'timeline', text: t.summary.slice(0, QUOTE_CHARS), status: 'active', citation: { source_id: e.source_id, page_slug: t.slug,
        paragraph_id: para?.id ?? null, anchor: para ? paragraphAnchor(t.slug, para.id) : null, fact_id: null, timeline_id: Number(t.id), event_ts: iso(t.date), quote: t.summary.slice(0, QUOTE_CHARS) } }];
    }),
    ...visibleFacts.map((f): TimelineEvent => ({ event_ts: iso(f.event_ts)!, kind: 'fact', text: f.fact.slice(0, QUOTE_CHARS), status: f.superseded ? 'superseded' : f.ended ? 'ended' : 'active',
      citation: { source_id: e.source_id, page_slug: f.source_markdown_slug, paragraph_id: null, anchor: null, fact_id: Number(f.id), timeline_id: null, event_ts: iso(f.event_ts), quote: f.fact.slice(0, QUOTE_CHARS) } })),
  ];
  const order = (a: TimelineEvent, b: TimelineEvent) => a.event_ts.localeCompare(b.event_ts) || a.kind.localeCompare(b.kind)
    || (a.citation.timeline_id ?? a.citation.fact_id ?? 0) - (b.citation.timeline_id ?? b.citation.fact_id ?? 0);
  const newest = events.sort((a, b) => order(b, a)).slice(0, limit);
  return { found: true, entity: viewEntity(e), events: newest.sort(order),
    truncated: events.length > limit || directCount > limit || visibleFacts.length > limit || headingCount >= headingRowLimit || headingPagesCapped };
}
