/**
 * #5575: does a failed write's stored intent carry purged content? A write
 * refused for any reason (a permission or revision refusal arrives before the
 * purge guards run), or committed as a no-op after the purge overlay dropped
 * the purged rows, must not keep a copy of content the owner purged, so
 * `completeWrite` nulls the intent of a terminal request when this says yes.
 *
 * Checks the claims a memory or take write names (`fact`, `claim`) and the
 * facts-fence rows of page content against fact_purges, and page content's
 * content hash and outside item (`gbrain_page_is_purged`) against page_purges. Whether the source holds any tombstone
 * rides completeWrite's terminal statement (PURGE_PRESENCE_COLUMNS), so a
 * source with none needs no parsing and no extra statement.
 */

import type { BrainEngine } from '../engine.ts';
import { inferTypeAndSubtypeFromPack, parseMarkdown, resolveParsedSubtype, type ParseOpts } from '../markdown.ts';
import { sanitizeText } from '../batch-rows.ts';
import { parseFactsFenceFor } from '../facts-fence.ts';
import { contentHash } from '../utils.ts';
import { pageMessages } from '../facts/page-items.ts';
import type { WriteRequest } from './model.ts';
import { noteUnsavedMessages } from './purged-messages.ts';

/** Only content-bearing writes (content, fact or claim) can carry purged text; every other completion skips the probe. */
export function intentCarriesContent(intent: unknown): boolean {
  const named = intent as Record<string, unknown> | null;
  return !!named && [named.content, named.fact, named.claim].some(v => typeof v === 'string' && v);
}

/** Selected by completeWrite's terminal statement (#6007: no extra round trip): does the source hold any fact or page tombstone? */
export const PURGE_PRESENCE_COLUMNS = `EXISTS (SELECT 1 FROM fact_purges WHERE source_id=done.source_id) AS purge_has_facts,
    EXISTS (SELECT 1 FROM page_purges WHERE source_id=done.source_id) AS purge_has_pages`;

export async function intentCarriesPurgedContent(tx: BrainEngine, row: Pick<WriteRequest, 'source_id' | 'slug' | 'intent'>,
  has: { facts: boolean; pages: boolean; /** false: only this exact content, not the item it shows. */ items?: false; activePack?: ParseOpts['activePack'] }): Promise<boolean> {
  const intent = row.intent as Record<string, unknown> | null;
  if (!intent || !intentCarriesContent(intent)) return false;
  if (!has.facts && !has.pages) return false;
  const content = typeof intent.content === 'string' ? intent.content : null;
  // Tombstones are subject-scoped like the guards: a memory write's claim is about its entity, a fence row about its page.
  const subject = typeof intent.entity_slug === 'string' ? intent.entity_slug : typeof intent.entity === 'string' ? intent.entity : row.slug;
  const claims = [intent.fact, intent.claim].filter((c): c is string => typeof c === 'string' && !!c.trim()).map(claim => ({ claim, subject }));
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
    const [hit] = await tx.executeRaw<{ purged: boolean }>('SELECT gbrain_page_is_purged($1, $2, $3::text[], $4::text::jsonb) AS purged',
      [row.source_id, row.slug, [...hashes], JSON.stringify(has.items === false ? {} : parsed.frontmatter)]);
    if (hit?.purged) return true;
  }
  return false;
}

/** Is this connector page one the owner purged? Counts the messages that keeps out (`unsavedMessagesText` reports them). */
export async function connectorPagePurged(engine: BrainEngine, sourceId: string, slug: string, content: string, activePack?: ParseOpts['activePack']): Promise<boolean> {
  const purged = (only: { items?: false }) => intentCarriesPurgedContent(engine, { source_id: sourceId, slug, intent: { content } }, { facts: false, pages: true, activePack, ...only });
  if (!await purged({})) return false;
  const { frontmatter } = parseMarkdown(content, `${slug}.md`);
  if (pageMessages(frontmatter) === null) return true;
  await noteUnsavedMessages(engine, [sourceId], { slug, frontmatter }, { same: await purged({ items: false }) });
  return true;
}

/** `connectorPagePurged`, said for each page and asked before any file is written or committed for it. */
export async function skipPurgedConnectorPage(engine: BrainEngine, page: { tag: string; sourceId: string; slug: string; markdown: string }): Promise<boolean> {
  if (!await connectorPagePurged(engine, page.sourceId, page.slug, page.markdown)) return false;
  process.stderr.write(`[${page.tag}] ${page.sourceId}: skipped an item: you purged it, or an item of the same name with an earlier gbrain version; the rest of the sync continues. To let it back in: gbrain pages purges list --source ${page.sourceId}, then gbrain pages unpurge <slug> --source ${page.sourceId}\n`);
  return true;
}
