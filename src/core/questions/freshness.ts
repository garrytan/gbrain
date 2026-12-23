/**
 * Read-time staleness for pinned answers. Nothing here trusts a write hook:
 * every read joins the answer's evidence pointers against the current rows,
 * so hard deletes, purges, cascades, `forget`, expiry by the clock alone,
 * supersession and visibility changes all surface on the next read with no
 * cycle run. A pointer that no longer resolves, or a sentence with no pointer
 * at all, is stale (fail closed).
 */
import type { BrainEngine } from '../engine.ts';
import type { AnswerSentence, PinRow } from './store.ts';
import { quarantinedProvenanceFilterFragment } from '../quarantine.ts';
import { privateFactFilterForReader, privatePagesFilterForCaller, privateTimelineEventFilterForCaller } from '../search/private-visibility.ts';
import { deletedPageProjectionHiddenSql, projectionEligibleSql, rederiveHiddenSql, withdrawnFactHiddenSql } from '../eligibility/sql.ts';
import { pageParagraphs } from '../paragraphs.ts';
import { dateBoundsSql, pageDateSql } from '../search/date-bounds.ts';
import { FACT_DATE_SQL, pinPeriod } from './period.ts';
import { claimKeySql, findContradictions, type CitedItem, type ConflictCitation } from './contradictions.ts';

export type StaleReason =
  | 'page_missing' | 'page_deleted' | 'page_changed' | 'source_archived' | 'contradicted'
  | 'fact_missing' | 'fact_withdrawn' | 'fact_expired' | 'fact_superseded' | 'fact_changed' | 'fact_source_quarantined'
  | 'timeline_missing' | 'timeline_changed' | 'take_missing' | 'take_inactive' | 'take_changed'
  | 'owner_edited' | 'outside_period' | 'unverifiable';

/** Reasons that remove or contradict evidence: an incremental edit can't recover from them, so refresh recomputes. */
const FULL_RECOMPUTE_REASONS: ReadonlySet<StaleReason> = new Set([
  'page_missing', 'page_deleted', 'source_archived', 'fact_missing', 'fact_withdrawn', 'fact_expired',
  'fact_superseded', 'fact_changed', 'fact_source_quarantined', 'timeline_missing', 'take_missing', 'take_inactive', 'take_changed', 'unverifiable',
  'contradicted', 'outside_period',
]);

export type EvidenceKind = 'page' | 'fact' | 'timeline' | 'take' | 'owner';

/** Content hashes computed in SQL, identically at capture and at read. */
export const FACT_HASH_SQL = (a: string) => `md5(${a}.fact || '|' || ${a}.visibility || '|' || COALESCE(${a}.entity_slug, '') || '|' || ${a}.kind)`;
export const TIMELINE_HASH_SQL = (a: string) => `md5(${a}.date::text || '|' || ${a}.summary || '|' || ${a}.detail)`;
/**
 * The owner-evidence change signal of a question page: md5 of its body, or its
 * content_hash once the body is segmented (no body column to hash; a stored
 * md5 never equals it, so the owner's claims read as edited).
 */
export const OWNER_BODY_HASH_SQL = (a: string) => `CASE WHEN ${a}.body_storage = 'segmented' THEN ${a}.content_hash ELSE md5(${a}.compiled_truth) END`;
export const TAKE_HASH_SQL = (a: string) => `md5(${a}.claim || '|' || ${a}.holder || '|' || COALESCE(${a}.weight::text, '') || '|' || COALESCE(${a}.resolved_outcome::text, ''))`;

export interface EvaluatedSentence extends AnswerSentence {
  stale: boolean;
  /** Not readable by this caller (evidence outside its source grant, or for an owner read a row its page reads hide): never returned as text. */
  hidden: boolean;
  reasons: StaleReason[];
  /** With `contradicted`: the newer evidence that states a different value (contradictions.ts). */
  conflicts?: ConflictCitation[];
}

export interface AnswerEvaluation {
  sentences: EvaluatedSentence[];
  fresh: number;
  stale: number;
  hidden: number;
  /** A stale reason an incremental edit cannot repair (deletion, withdrawal, conflicting correction). */
  needsFull: boolean;
}

interface EvidenceJoinRow {
  sentence_id: string;
  kind: string;
  source_id: string;
  page_id: number | null;
  page_slug?: string | null;
  page_generation: string | number | null;
  page_revision: string | null;
  content_hash: string | null;
  p_id: number | null;
  p_generation: string | number | null;
  p_revision: string | null;
  p_deleted: unknown;
  p_source_archived: boolean | null;
  p_body_hash: string | null;
  f_id: string | number | null;
  f_expired: unknown;
  f_valid_until_passed: boolean | null;
  f_superseded: string | number | null;
  f_hash: string | null;
  f_source_quarantined: boolean | null;
  f_withdrawn?: boolean | null;
  f_origin_suppressed?: boolean | null;
  t_id: number | null;
  t_hash: string | null;
  k_id: string | number | null;
  k_active: boolean | null;
  k_superseded: number | null;
  k_hash: string | null;
  f_text?: string | null;
  f_entity?: string | null;
  f_dimension?: string | null;
  f_value?: string | null;
  f_claim_key?: string | null;
  f_claim_value?: number | null;
  t_text?: string | null;
  k_text?: string | null;
  /** For a paragraph citation: whether the current body still holds that paragraph, and the page's current shell hash. */
  paragraph_present?: boolean | null;
  p_shell?: string | null;
  readable?: boolean | null;
  scope_unreadable?: boolean | null;
  /** False when the page or fact is dated outside the pin's current period. */
  in_period?: boolean | null;
}

/**
 * A page citation that names one paragraph: refresh.ts stores `<paragraph id>:<page shell hash>` in content_hash
 * (older rows hold NULL and cite the whole page). The shell is everything about the page but its body (frontmatter,
 * type, slug), so a visibility, reader or rename change still reads as a change to every citation of the page.
 */
export const PAGE_SHELL_HASH_SQL = (a: string) => `md5(COALESCE(${a}.frontmatter::text, '') || '|' || COALESCE(${a}.type, '') || '|' || ${a}.slug)`;
const PARAGRAPH_CITATION = /^(p-[0-9a-f]{12}):([0-9a-f]{32})$/;
export const isParagraphCitation = (hash: string | null | undefined): hash is string => typeof hash === 'string' && PARAGRAPH_CITATION.test(hash);
export const paragraphCitation = (paragraphId: string, shellHash: string): string => `${paragraphId}:${shellHash}`;
/** The paragraph id and page shell hash of a paragraph citation, or null. */
export function parseParagraphCitation(hash: string | null | undefined): { paragraph_id: string; shell: string } | null {
  const m = typeof hash === 'string' ? PARAGRAPH_CITATION.exec(hash) : null;
  return m ? { paragraph_id: m[1]!, shell: m[2]! } : null;
}

function pageReasons(r: EvidenceJoinRow, changed: StaleReason): StaleReason[] {
  if (r.page_id === null) return [];
  if (r.p_id === null) return ['page_missing'];
  if (r.p_deleted !== null && r.p_deleted !== undefined) return ['page_deleted'];
  if (r.p_source_archived) return ['source_archived'];
  if (String(r.p_generation) !== String(r.page_generation) || (r.page_revision ?? null) !== (r.p_revision ?? null)) return [changed];
  return [];
}

export function evidenceReasons(r: EvidenceJoinRow): StaleReason[] {
  switch (r.kind as EvidenceKind) {
    case 'page': {
      if (r.page_id === null) return ['unverifiable'];
      const reasons = pageReasons(r, 'page_changed');
      const cited = parseParagraphCitation(r.content_hash);
      if (reasons[0] !== 'page_changed' || !cited) return reasons;
      return r.paragraph_present === true && r.p_shell === cited.shell ? [] : reasons;
    }
    case 'owner': {
      if (r.page_id === null) return ['unverifiable'];
      if (r.p_id === null) return ['page_missing'];
      if (r.p_deleted !== null && r.p_deleted !== undefined) return ['page_deleted'];
      return r.p_body_hash === r.content_hash ? [] : ['owner_edited'];
    }
    case 'fact': {
      if (r.f_id === null) return ['fact_missing'];
      if ((r.f_expired !== null && r.f_expired !== undefined) || r.f_withdrawn) return ['fact_withdrawn'];
      if (r.f_superseded !== null && r.f_superseded !== undefined) return ['fact_superseded'];
      if (r.f_valid_until_passed) return ['fact_expired'];
      if (r.f_hash !== r.content_hash) return ['fact_changed'];
      if (r.f_source_quarantined) return ['fact_source_quarantined'];
      if (r.f_origin_suppressed) return ['page_deleted'];
      return [];
    }
    case 'timeline': {
      if (r.t_id === null) return ['timeline_missing'];
      if (r.t_hash !== r.content_hash) return ['timeline_changed'];
      return pageReasons(r, 'page_changed');
    }
    case 'take': {
      if (r.k_id === null) return ['take_missing'];
      if (r.k_active === false || (r.k_superseded !== null && r.k_superseded !== undefined)) return ['take_inactive'];
      if (r.k_hash !== r.content_hash) return ['take_changed'];
      return pageReasons(r, 'page_changed');
    }
    default: return ['unverifiable'];
  }
}

/**
 * Whether the current caller reads one evidence row as its page reads would: the fact under the fact read gate and
 * fact eligibility (hidden with a deleted or quarantined page, or awaiting re-derivation), else the cited page under
 * its readers and privacy, and its timeline row's event page.
 */
function evidenceReadableSql(): string {
  return `CASE WHEN e.kind = 'fact' THEN f.id IS NOT NULL AND ${privateFactFilterForReader('f')} AND ${projectionEligibleSql('facts', 'f', undefined)}
    ELSE p.id IS NOT NULL AND ${privatePagesFilterForCaller('p')}
      AND (e.kind <> 'timeline' OR (t.id IS NOT NULL AND ${privateTimelineEventFilterForCaller('t')}))
  END`;
}

/**
 * True when the pin's scope ($3 its source; $4 its slug-prefix LIKE pattern or NULL, $5 its scope entity) holds a page,
 * fact or timeline row the current caller cannot read: the refresh reads the whole scope, so such a row may have fed
 * any sentence.
 */
function scopeUnreadableSql(): string {
  const inScope = (col: string) => `($4::text IS NULL OR ${col} LIKE $4 OR ${col} = $5)`;
  const inputPage = (a: string) => `${a}.source_id = $3 AND ${a}.deleted_at IS NULL AND ${a}.type NOT IN ('question', 'synthesis')
    AND NOT (${a}.frontmatter ? 'pinned_question') AND ${inScope(`${a}.slug`)}`;
  return `(EXISTS (SELECT 1 FROM pages sp WHERE ${inputPage('sp')} AND (${privatePagesFilterForCaller('sp')}) IS NOT TRUE)
    OR EXISTS (SELECT 1 FROM facts sf WHERE sf.source_id = $3 AND sf.expired_at IS NULL AND ${inScope('sf.entity_slug')}
      AND (${privateFactFilterForReader('sf')}) IS NOT TRUE)
    OR EXISTS (SELECT 1 FROM timeline_entries st JOIN pages stp ON stp.id = st.page_id WHERE ${inputPage('stp')}
      AND (${privateTimelineEventFilterForCaller('st')}) IS NOT TRUE))`;
}

/**
 * Evaluate the current answer for one reader. `readableSources` null means the
 * trusted local view (every source); otherwise a sentence citing evidence in a
 * source outside the list is hidden, never returned. `ownerRead` (the brain
 * owner's remote read) also hides a sentence citing a row the owner's page
 * reads would not show it, and every sentence when the credential reads only
 * some take holders or the pin's scope holds a row it cannot read: an answer is
 * written from the whole scope, takes included, and its citations do not prove
 * which input a sentence came from.
 */
function citedItem(r: EvidenceJoinRow): CitedItem {
  return {
    kind: r.kind, page_id: r.page_id === null ? null : Number(r.page_id), page_slug: r.kind === 'fact' ? null : r.page_slug ?? null,
    paragraph_id: r.kind === 'page' ? parseParagraphCitation(r.content_hash)?.paragraph_id ?? null : null,
    text: r.kind === 'fact' ? r.f_text ?? null : r.kind === 'timeline' ? r.t_text ?? null : r.kind === 'take' ? r.k_text ?? null : null,
    fact_entity: r.kind === 'fact' ? r.f_entity ?? null : null, dimension: r.f_dimension ?? null, dimension_value: r.f_value ?? null,
    claim_key: r.f_claim_key ?? null, claim_value: r.f_claim_value === null || r.f_claim_value === undefined ? null : Number(r.f_claim_value),
  };
}

export async function evaluateAnswer(
  engine: BrainEngine,
  pin: Pick<PinRow, 'id' | 'answer' | 'answer_revision' | 'source_id' | 'scope_slug_prefix' | 'scope_entity' | 'watermark_at' | 'watermark_fact_id'> & Partial<Pick<PinRow, 'since' | 'until'>>,
  opts: { readableSources: string[] | null; ownerRead?: { takesHolders: string[] | undefined }; worldFactsOnly: boolean },
): Promise<AnswerEvaluation> {
  const params: unknown[] = opts.ownerRead ? [pin.id, pin.answer_revision, pin.source_id, pin.scope_slug_prefix ? `${pin.scope_slug_prefix.replace(/[\\%_]/g, '\\$&')}%` : null, pin.scope_entity ?? '']
    : [pin.id, pin.answer_revision];
  const { bounds } = pinPeriod(pin);
  const rows = pin.answer.length === 0 ? [] : await engine.executeRaw<EvidenceJoinRow>(
    `SELECT e.sentence_id, e.kind, e.source_id, e.page_id, e.page_slug, e.page_generation, e.page_revision, e.content_hash,
       p.id AS p_id, p.generation AS p_generation, p.knowledge_revision::text AS p_revision, p.deleted_at AS p_deleted,
       s.archived AS p_source_archived, ${OWNER_BODY_HASH_SQL('p')} AS p_body_hash, ${PAGE_SHELL_HASH_SQL('p')} AS p_shell,
       f.id AS f_id, f.expired_at AS f_expired, (f.valid_until IS NOT NULL AND f.valid_until <= now()) AS f_valid_until_passed,
       f.superseded_by AS f_superseded, ${FACT_HASH_SQL('f')} AS f_hash,
       (f.id IS NOT NULL AND NOT ${quarantinedProvenanceFilterFragment('f')}) AS f_source_quarantined,
       (f.id IS NOT NULL AND NOT ${withdrawnFactHiddenSql('f')}) AS f_withdrawn,
       (f.id IS NOT NULL AND NOT (${deletedPageProjectionHiddenSql('facts', 'f')} AND ${rederiveHiddenSql('facts', 'f')})) AS f_origin_suppressed,
       t.id AS t_id, ${TIMELINE_HASH_SQL('t')} AS t_hash,
       k.id AS k_id, k.active AS k_active, k.superseded_by AS k_superseded, ${TAKE_HASH_SQL('k')} AS k_hash,
       f.fact AS f_text, f.entity_slug AS f_entity, f.dimension AS f_dimension, f.value AS f_value, ${claimKeySql('f')} AS f_claim_key, f.claim_value AS f_claim_value,
       t.summary AS t_text, k.claim AS k_text,
       CASE WHEN e.kind = 'fact' THEN ${dateBoundsSql(FACT_DATE_SQL('f'), bounds, params)} WHEN e.kind = 'owner' THEN TRUE ELSE ${dateBoundsSql(pageDateSql('p'), bounds, params)} END AS in_period
       ${opts.ownerRead ? `, ${evidenceReadableSql()} AS readable, ${scopeUnreadableSql()} AS scope_unreadable` : ''}
     FROM question_evidence e
     LEFT JOIN pages p ON p.id = e.page_id
     LEFT JOIN sources s ON s.id = p.source_id
     LEFT JOIN facts f ON e.kind = 'fact' AND f.id = e.item_id AND f.source_id = e.source_id
     LEFT JOIN timeline_entries t ON e.kind = 'timeline' AND t.id = e.item_id
     LEFT JOIN takes k ON e.kind = 'take' AND k.id = e.item_id
     WHERE e.question_id = $1 AND e.answer_revision = $2`,
    params);
  const narrowed = opts.ownerRead !== undefined
    && (opts.ownerRead.takesHolders !== undefined || rows.length === 0 || rows.some(r => r.scope_unreadable !== false));
  const bySentence = new Map<string, EvidenceJoinRow[]>();
  for (const r of rows) bySentence.set(r.sentence_id, [...(bySentence.get(r.sentence_id) ?? []), r]);
  const pageIds = [...new Set(rows.filter(r => r.kind === 'page' && r.page_id !== null && r.p_id !== null).map(r => Number(r.page_id)))];
  const bodies = new Map((pageIds.length === 0 ? [] : await engine.executeRaw<{ id: number; body: string }>(
    `SELECT id, compiled_truth AS body FROM pages WHERE id = ANY($1::integer[]) AND body_storage = 'inline'`, [pageIds])).map(r => [Number(r.id), r.body ?? '']));
  const paragraphIds = new Map<number, Set<string>>();
  for (const r of rows) {
    const cited = r.kind === 'page' ? parseParagraphCitation(r.content_hash) : null;
    if (!cited || r.page_id === null || !bodies.has(Number(r.page_id))) continue;
    if (!paragraphIds.has(Number(r.page_id))) paragraphIds.set(Number(r.page_id), new Set(pageParagraphs(bodies.get(Number(r.page_id))!).map(p => p.id)));
    r.paragraph_present = paragraphIds.get(Number(r.page_id))!.has(cited.paragraph_id);
  }
  const evaluated = pin.answer.map((s): EvaluatedSentence => {
    const evidence = bySentence.get(s.id) ?? [];
    const reasons = evidence.length === 0 ? ['unverifiable' as const] : [...new Set(evidence.flatMap(r => { const found = evidenceReasons(r); return found.length === 0 && r.in_period === false ? ['outside_period' as const] : found; }))];
    const hidden = narrowed || (opts.readableSources !== null && evidence.some(e => !opts.readableSources!.includes(e.source_id)))
      || (opts.ownerRead !== undefined && evidence.some(e => e.readable !== true));
    return { ...s, stale: reasons.length > 0, hidden, reasons };
  });
  const checkable = evaluated.filter(s => !s.stale && !s.hidden && s.origin === 'model');
  const conflicts = checkable.length === 0 || (opts.readableSources !== null && !opts.readableSources.includes(pin.source_id)) ? new Map<string, ConflictCitation[]>()
    : await findContradictions(engine, pin, checkable.map(s => ({ id: s.id, text: s.text, bodies, cited: (bySentence.get(s.id) ?? []).map(citedItem) })), { gated: opts.ownerRead !== undefined, worldFactsOnly: opts.worldFactsOnly });
  const sentences = evaluated.map((s): EvaluatedSentence => {
    const found = conflicts.get(s.id);
    return found ? { ...s, stale: true, reasons: [...s.reasons, 'contradicted'], conflicts: found } : s;
  });
  return {
    sentences,
    fresh: sentences.filter(s => !s.stale && !s.hidden).length,
    stale: sentences.filter(s => s.stale && !s.hidden).length,
    hidden: sentences.filter(s => s.hidden).length,
    needsFull: sentences.some(s => s.reasons.some(r => FULL_RECOMPUTE_REASONS.has(r))),
  };
}

/**
 * Evidence written in the pin's scope after its watermark (new pages or
 * edits by the global page-generation clock, new fact rows). Informational:
 * it schedules a refresh but never marks a cited sentence stale.
 */
export async function newEvidenceSinceWatermark(engine: BrainEngine, pin: PinRow): Promise<boolean> {
  if (pin.answer_revision === 0 || pin.watermark_generation === null) return false;
  const params: unknown[] = [pin.source_id, pin.watermark_generation];
  let prefix = '';
  if (pin.scope_slug_prefix) { params.push(`${pin.scope_slug_prefix.replace(/[\\%_]/g, '\\$&')}%`); prefix = `AND p.slug LIKE $${params.length}`; }
  const [pageHit] = await engine.executeRaw<{ hit: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.generation > $2 AND p.deleted_at IS NULL
       AND p.type NOT IN ('question', 'synthesis') AND NOT (p.frontmatter ? 'pinned_question') ${prefix}) AS hit`, params);
  if (pageHit?.hit) return true;
  if (pin.watermark_fact_id === null) return false;
  const [factHit] = await engine.executeRaw<{ hit: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $1 AND f.id > $2 AND f.expired_at IS NULL
       ${pin.scope_entity ? 'AND f.entity_slug = $3' : ''}) AS hit`,
    pin.scope_entity ? [pin.source_id, pin.watermark_fact_id, pin.scope_entity] : [pin.source_id, pin.watermark_fact_id]);
  return factHit?.hit === true;
}
