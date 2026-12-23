/**
 * #5575: does a failed write's stored intent carry purged content? A write
 * refused for any reason (a permission or revision refusal arrives before the
 * purge guards run), or committed as a no-op after the purge overlay dropped
 * the purged rows, must not keep a copy of content the owner purged, so
 * `completeWrite` nulls the intent of a terminal request when this says yes.
 *
 * Checks the claims a memory or take write names (`fact`, `claim`) and the
 * facts-fence rows of page content against fact_purges, and page content's
 * content hash against page_purges. Whether the source holds any tombstone
 * rides completeWrite's terminal statement (PURGE_PRESENCE_COLUMNS), so a
 * source with none needs no parsing and no extra statement.
 */

import type { BrainEngine } from '../engine.ts';
import { inferTypeAndSubtypeFromPack, parseMarkdown, resolveParsedSubtype, type ParseOpts } from '../markdown.ts';
import { sanitizeText } from '../batch-rows.ts';
import { parseFactsFenceFor } from '../facts-fence.ts';
import { contentHash } from '../utils.ts';
import type { WriteRequest } from './model.ts';

interface GroupFact { fact: string; visibility?: string; entity_slug?: string | null; original_entity_slug?: string | null }
/** #13259: the facts one request saves on an entity's page, automatic or not; none for any other request. */
function groupFacts(intent: Record<string, unknown> | null): GroupFact[] {
  return intent?.kind === 'managed_facts_entity' && Array.isArray(intent.facts) ? intent.facts as GroupFact[] : [];
}
const factSubjects = (fact: GroupFact) => [...new Set([fact.entity_slug ?? null, fact.original_entity_slug || fact.entity_slug || null])];

/** Only content-bearing writes (content, fact, claim or a group of extracted facts) can carry purged text; every other completion skips the probe. */
export function intentCarriesContent(intent: unknown): boolean {
  const named = intent as Record<string, unknown> | null;
  return !!named && ([named.content, named.fact, named.claim].some(v => typeof v === 'string' && v) || groupFacts(named).length > 0);
}

/**
 * #13259: a group of extracted facts that ended (`done`) unpublished when some of its claims were purged: those leave the
 * stored request, which only says for whom (`left_out`), and the others stay, so any later run can still save them. Null
 * when no claim was purged, a person purged one at the visibility it was to be saved at, or no automatic extraction made
 * the group and the purge refused it or took all of it: then intentCarriesPurgedContent decides as for any write.
 * An automatic group refused for another reason, such as an edited file, is stored as `purged_content` with that reason
 * beside it (`refused_as`, asRefused): a version that doesn't know `left_out` would save the rest and count the text it
 * came from as read, without the mark that keeps that text (CORPUS_KEPT_SUFFIX).
 */
export async function keepUnpurgedFacts(tx: BrainEngine, row: Pick<WriteRequest, 'id' | 'source_id' | 'intent'>, done: Pick<WriteRequest, 'state' | 'error_code' | 'error_message' | 'error_detail'>): Promise<WriteRequest | null> {
  const intent = row.intent as Record<string, unknown> | null;
  const automatic = intent?.replaced === 'skip';
  const facts = done.state === 'committed' || done.error_code === 'purged_content' && !automatic ? [] : groupFacts(intent);
  if (!facts.length || tx.capabilities?.has('raw_sql') === false) return null;
  const purged = await tx.executeRaw<{ index: number; owner: boolean }>(`SELECT c.index, bool_or(p.visibility=c.visibility AND (p.request_id IS NOT NULL OR p.reason IS DISTINCT FROM 'retention purge')) AS owner
    FROM jsonb_to_recordset($2::text::jsonb) AS c(index int, claim text, subject text, visibility text) JOIN fact_purges p
      ON p.source_id=$1 AND p.fact_hash=gbrain_fact_fingerprint(c.claim) AND (p.subject='*' OR p.subject=c.subject) GROUP BY c.index`,
  [row.source_id, JSON.stringify(facts.flatMap((fact, index) => factSubjects(fact).map(subject => ({ index, claim: fact.fact, subject, visibility: fact.visibility ?? 'private' }))))]);
  const gone = new Set(purged.map(hit => Number(hit.index)));
  const kept = facts.filter((_, index) => !gone.has(index));
  if (!gone.size || !kept.length && !automatic || purged.some(hit => hit.owner)) return null;
  const refused_as: RefusedAs | null = intent?.withdrawn === 'skip' && done.error_code !== 'purged_content' ? { code: done.error_code, message: done.error_message, detail: done.error_detail ?? null } : null;
  const [trimmed] = await tx.executeRaw<WriteRequest>(`UPDATE persistence_requests SET intent=intent || $2::text::jsonb, error_message=COALESCE($3::text,error_message),
    error_code=CASE WHEN $3::text IS NULL THEN error_code ELSE 'purged_content' END, error_detail=CASE WHEN $3::text IS NULL THEN error_detail END WHERE id=$1::uuid RETURNING *`,
    [row.id, JSON.stringify({ ...(refused_as ? { refused_as } : {}), facts: kept, left_out: facts.filter((_, index) => gone.has(index)).map(fact => ({ entity_slug: fact.entity_slug ?? null, reason: 'purged_content' })) }), refused_as ? LEFT_OUT_MESSAGE : null]);
  return trimmed ?? null;
}

interface RefusedAs { code: string | null; message: string | null; detail: WriteRequest['error_detail'] | null }
const LEFT_OUT_MESSAGE = 'purged_content: a purged claim was left out of this group; the write was also refused for another reason, and its other facts are kept.';
/** #13259: a stored request with the reason it was refused for, which keepUnpurgedFacts set aside. */
export function asRefused(row: WriteRequest): WriteRequest {
  const { refused_as, ...intent } = (row.intent ?? {}) as Record<string, unknown> & { refused_as?: RefusedAs };
  return refused_as ? { ...row, intent, error_code: refused_as.code, error_message: refused_as.message, error_detail: refused_as.detail } : row;
}

/** Selected by completeWrite's terminal statement (#6007: no extra round trip): does the source hold any fact or page tombstone? */
export const PURGE_PRESENCE_COLUMNS = `EXISTS (SELECT 1 FROM fact_purges WHERE source_id=done.source_id) AS purge_has_facts,
    EXISTS (SELECT 1 FROM page_purges WHERE source_id=done.source_id) AS purge_has_pages`;

export async function intentCarriesPurgedContent(tx: BrainEngine, row: Pick<WriteRequest, 'source_id' | 'slug' | 'intent'>,
  has: { facts: boolean; pages: boolean; activePack?: ParseOpts['activePack'] }): Promise<boolean> {
  const intent = row.intent as Record<string, unknown> | null;
  if (!intent || !intentCarriesContent(intent)) return false;
  if (!has.facts && !has.pages) return false;
  const content = typeof intent.content === 'string' ? intent.content : null;
  // Tombstones are subject-scoped like the guards: a memory write's claim is about its entity, a fence row about its page.
  const subject = typeof intent.entity_slug === 'string' ? intent.entity_slug : typeof intent.entity === 'string' ? intent.entity : row.slug;
  const claims = [intent.fact, intent.claim].filter((c): c is string => typeof c === 'string' && !!c.trim()).map(claim => ({ claim, subject: subject as string | null }));
  for (const fact of groupFacts(intent)) claims.push(...factSubjects(fact).map(s => ({ claim: fact.fact, subject: s })));
  let parsed: ReturnType<typeof parseMarkdown> | null = null;
  try { parsed = content ? parseMarkdown(content, `${row.slug}.md`, has.activePack ? { activePack: has.activePack } : undefined) : null; } catch { parsed = null; }
  if (parsed) for (const body of [parsed.compiled_truth, parsed.timeline ?? '']) claims.push(...parseFactsFenceFor(body, { slug: row.slug }).facts.map(f => ({ claim: f.claim, subject: row.slug })));
  if (has.facts && claims.length && tx.capabilities?.has('raw_sql') === false) {
    // An engine without raw SQL (Rust) probes each claim through the typed ledger read: a tombstone of either
    // visibility, as the statement below matches any visibility. Its completeWriteRow reports no page tombstones.
    for (const { claim, subject: s } of claims.slice(0, 1000)) {
      for (const visibility of ['world', 'private']) if (await tx.isFactPurged(row.source_id, visibility, claim, s)) return true;
    }
  } else if (has.facts && claims.length) {
    const hit = await tx.executeRaw(`SELECT 1 FROM fact_purges p JOIN jsonb_to_recordset($2::text::jsonb) AS c(claim text, subject text)
      ON p.fact_hash=gbrain_fact_fingerprint(c.claim) AND (p.subject='*' OR p.subject=c.subject) WHERE p.source_id=$1 LIMIT 1`,
    [row.source_id, JSON.stringify(claims.slice(0, 1000))]);
    if (hit.length) return true;
  }
  if (has.pages && parsed) {
    const hashes = new Set<string>([contentHash(parsed)]);
    const sanitized = {
      ...parsed,
      title: sanitizeText(parsed.title),
      compiled_truth: sanitizeText(parsed.compiled_truth),
      timeline: sanitizeText(parsed.timeline),
      frontmatter: { ...parsed.frontmatter },
      tags: [...parsed.tags].sort(),
    };
    hashes.add(contentHash(sanitized));
    resolveParsedSubtype(sanitized, null);
    hashes.add(contentHash(sanitized));
    if (has.activePack && !Object.prototype.hasOwnProperty.call(parsed.frontmatter, 'subtype')) {
      const slugInferred = inferTypeAndSubtypeFromPack(row.slug, has.activePack, parsed.frontmatter);
      if (slugInferred.type === parsed.type && slugInferred.subtype && slugInferred.subtype !== sanitized.frontmatter.subtype) {
        hashes.add(contentHash({ ...sanitized, frontmatter: { ...parsed.frontmatter, subtype: slugInferred.subtype } }));
      }
    }
    const hit = await tx.executeRaw('SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash = ANY($2::text[]) LIMIT 1', [row.source_id, [...hashes]]);
    if (hit.length) return true;
  }
  return false;
}
