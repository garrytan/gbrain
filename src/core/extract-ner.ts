// src/core/extract-ner.ts
// v0.41.18.0 (A10, T7). NER link extraction reuses the by-mention gazetteer
// and applies schema-pack `link_types[].inference.regex` patterns to assign
// a typed link verb ("CEO of Acme" → 'works_at' linking the page to Acme).
//
// Codex finding #12 design (locked): do NOT split link_source='ner' as a
// new provenance — that would break every existing link_source='mentions'
// query (backlink-count filter, orphan-ratio, doctor checks). Instead:
// keep link_source='mentions' AND set link_kind='typed_ner' on the new row
// (v98 added the column). Legacy plain mentions stay link_kind=NULL
// (semantically 'plain').
//
// The links UNIQUE constraint excludes link_kind, so an existing plain
// mention row + a typed_ner row for the same (from, to, type, source, origin)
// collide — DO NOTHING. NER does NOT overwrite plain mentions; the verb
// link goes in as a different row with a different link_type.

import type { BrainEngine } from './engine.ts';
import type { LinkBatchInput } from './engine.ts';
import { buildGazetteer, findMentionedEntities, type Gazetteer } from './by-mention.ts';
import { isCrossSourceLinksEnabled } from './link-extraction.ts';
import { closedMarkAt, closedRanges } from './closed-text.ts';
import { activeSourceIds } from './mentions/policy.ts';
import { inferLinkTypeFromPack } from './schema-pack/link-inference.ts';
import { PageRegexBudget } from './schema-pack/redos-guard.ts';
import { crossesDelegatedClause, edgeTakesVerb, endsWithOtherOrgName, isCoordinatedNerMention, isDelegatedRelativeClause, isPassiveNerBefore, isPrevOrgDirectlyBeforeVerb, linkCloseLengthAfterMention, nerClauseAfterMention, nerClauseBeforeMention, nerPostMentionTakesVerb } from './link-target-roles.ts';
import { loadActivePackForLocalEngine, packSupportsNerInference } from './schema-pack/best-effort.ts';
import { OperationError } from './ops/contract.ts';
import { isSegmentedPage } from './page-body/page-shape.ts';
import { isQuarantined } from './quarantine.ts';
import { renderFragment, sqlFragment } from './engine-sql/fragment.ts';
import { entityTypePredicateSql, resolveEntityTypes } from './schema-pack/entity-types.ts';

export interface ExtractNerOpts {
  /** When true: enumerate but don't write. */
  dryRun?: boolean;
  /** Optional source-id filter on the WALK (gazetteer stays brain-wide). */
  sourceIdFilter?: string;
  /** Optional page-type filter on the WALK. */
  typeFilter?: string;
  /** Only scan pages with updated_at after this ISO date. */
  since?: string;
  /**
   * Pre-built gazetteer (T7+: combined `--by-mention --ner` walk shares
   * one gazetteer across both passes). When omitted, this fn builds its own.
   */
  gazetteer?: Gazetteer;
  /** Optional progress hook called per processed page. */
  onProgress?: (done: number, total: number, created: number) => void;
}

export interface ExtractNerResult {
  /** Pages scanned. */
  pages: number;
  /** Typed-NER links created (or would-have-created in dry-run). */
  created: number;
  /** The active schema pack had no NER inference rules, or a pack in scope did not load (entity types unknown). */
  pack_unavailable: boolean;
  /** Pages skipped because their body is stored in segments (`page_body_segmented`). Omitted when zero. */
  skipped_segmented?: number;
  /** Links the table refused, or that a failed write left out, and the first error. Running the pass again writes what is missing. Omitted when zero. */
  links_lost?: number;
  link_error?: string;
}

/** Context window scanned around each mention for verb-pattern matching. */
const CONTEXT_WINDOW_CHARS = 80;
/** How far back a mention's sentence is read for a relative clause that is still open ("Fund A, which backed X and invested in Y"). */
const SENTENCE_WINDOW_CHARS = 400;

/**
 * Pure helper: get the context window around a mention's character offset.
 * Returns the substring [offset - W, offset + name.length + W] of the body.
 * Caller passes (body, offset, name.length).
 */
export function getContextWindow(
  body: string,
  offset: number,
  nameLen: number,
  window: number = CONTEXT_WINDOW_CHARS,
): string {
  const start = Math.max(0, offset - window);
  const end = Math.min(body.length, offset + nameLen + window);
  return body.slice(start, end);
}

/**
 * Pure helper: derive the entity-type→link-verb pair from a single mention.
 * Returns null when (a) target type unknown, (b) pack has no inference for
 * that type, (c) no verb pattern matches the surrounding context.
 *
 * Exported for unit tests; the orchestrator below uses it directly.
 */
export function inferNerLinkType(
  pack: Parameters<typeof inferLinkTypeFromPack>[0],
  targetType: string | undefined,
  context: string,
): string | null {
  if (!targetType) return null;
  try {
    return inferLinkTypeFromPack(pack, targetType, context, undefined, undefined, { ner: true });
  } catch {
    return null;
  }
}

function buildOrgAliasMap(gazetteer: Gazetteer, targetTypeMap: Map<string, string>): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  for (const bucket of gazetteer.values()) {
    for (const e of bucket) {
      if (e.atOnly) continue;
      const key = `${e.source_id}::${e.slug}`;
      const t = targetTypeMap.get(key);
      if (t !== 'company' && t !== 'fund' && !e.slug.startsWith('companies/') && !e.slug.startsWith('funds/')) continue;
      let list = byKey.get(key);
      if (!list) { list = []; byKey.set(key, list); }
      for (const candidate of [e.title, e.matchText, e.tokens.join(' ')]) {
        if (candidate && !list.includes(candidate)) list.push(candidate);
      }
    }
  }
  return byKey;
}

type NerPack = Parameters<typeof inferLinkTypeFromPack>[0];
type NerRule = NerPack['link_types'][number];

/** The pack's regex rules that may type an edge from this page to this target, page-type-bound rules first. */
function admittedNerRules(pack: NerPack, sourceType: string, targetSlug: string, targetType: string | undefined): NerRule[] {
  if (!targetType) return [];
  return [
    ...pack.link_types.filter(lt => lt.inference?.page_type),
    ...pack.link_types.filter(lt => !lt.inference?.page_type),
  ].filter(lt => {
    const rule = lt.inference;
    if (!rule?.regex) return false;
    if (rule.target_type) {
      if (rule.target_type !== targetType || (rule.page_type && rule.page_type !== sourceType)) return false;
    } else if (rule.page_type) {
      if (rule.ner_only ? rule.page_type !== targetType : rule.page_type !== sourceType) return false;
    }
    return edgeTakesVerb(sourceType, lt.name, targetSlug, targetType);
  });
}

/**
 * The verb written before a mention: the rule whose last match in `clause` (the text since the previous mention) ends
 * latest, unless that match is passive or belongs to another subject. `sentence` is the mention's whole sentence prefix,
 * which `clause` ends: a relative clause opened before the previous mention can still own the verb.
 */
function inferScopedNerVerb(
  rules: readonly NerRule[],
  budget: PageRegexBudget,
  sourceType: string,
  sourceSlug: string,
  clause: string,
  sentence: string,
  otherOrgNames?: readonly string[],
  prevOrgDirect = false,
): string | null {
  if (!clause.trim()) return null;
  const sentenceLead = sentence.slice(0, Math.max(0, sentence.length - clause.length));
  let best: { verb: string; end: number } | null = null;
  for (const lt of rules) {
    const pattern = lt.inference!.regex!;
    // One bounded run over the whole clause finds the last match, so `^` and `\b` keep their real positions.
    const match = budget.runBounded(lt.name, `(?:${pattern})(?![\\s\\S]*(?:${pattern}))`, clause);
    if (!match || match.index === undefined) continue;
    const start = match.index;
    const end = start + match[0].length;
    if (isPassiveNerBefore(lt.name, clause.slice(start))) continue;
    const beforeVerb = clause.slice(0, start);
    if (isDelegatedRelativeClause(sourceType, sentenceLead + beforeVerb, sourceSlug, match[0], lt.name)) continue;
    if (crossesDelegatedClause(clause.slice(end))) continue;
    if (prevOrgDirect && isPrevOrgDirectlyBeforeVerb(beforeVerb)) continue;
    if (endsWithOtherOrgName(sourceType, sentenceLead + beforeVerb, otherOrgNames)) continue;
    if (!best || end > best.end) best = { verb: lt.name, end };
  }
  return best?.verb ?? null;
}

/**
 * The verb written after a mention, read only when none is written before it: the earliest rule match in `window`
 * (the rest of the sentence, up to the next mention) that link-target-roles admits. `sentenceTail` is the rest of
 * the sentence past the next mention, so a verb's own object is seen.
 */
function inferPostMentionNerVerb(
  rules: readonly NerRule[],
  budget: PageRegexBudget,
  sourceType: string,
  sourceSlug: string,
  window: string,
  sentenceTail: string,
): string | null {
  if (!window.trim()) return null;
  let best: { verb: string; start: number } | null = null;
  for (const lt of rules) {
    const match = budget.runBounded(lt.name, lt.inference!.regex!, window);
    if (!match || match.index === undefined) continue;
    if (!nerPostMentionTakesVerb(lt.name, window.slice(0, match.index), sentenceTail.slice(match.index), match[0].length, sourceSlug, sourceType)) continue;
    if (!best || match.index < best.start) best = { verb: lt.name, start: match.index };
  }
  return best?.verb ?? null;
}

/**
 * extractNerLinks: walk pages, find body mentions, apply schema-pack
 * inference regex per (target_type, surrounding context) to assign a typed
 * link verb. Returns count of created links.
 *
 * Best-effort wrt the schema pack: if no active pack OR no link_types
 * declared OR no inference.regex on any link_type, the function returns
 * pack_unavailable=true and 0 created. Caller (CLI / handler) surfaces a
 * one-line hint instead of an error.
 */
export async function extractNerLinks(
  engine: BrainEngine,
  opts: ExtractNerOpts = {},
): Promise<ExtractNerResult> {
  const dryRun = opts.dryRun ?? false;

  // Pack best-effort: no pack, or no link_type with an inference.regex → NER
  // has no patterns to match and we'd waste a full walk. `!pack` first so TS
  // narrows pack to non-null for the rest of the function; packSupportsNerInference
  // (shared with the onboard recommender) covers the no-link-types / no-regex cases.
  //
  // Resolves via loadActivePackForLocalEngine, the SAME path the onboard
  // recommender uses, so the two cannot resolve different packs and then
  // disagree about whether this job can help. The previous
  // `loadActivePackBestEffort({ engine } as never)` shape ran this local job
  // under REMOTE trust gating (that helper defaults `remote: ctx.remote ?? true`)
  // and could not see a DB-side pack flip.
  const pack = await loadActivePackForLocalEngine(engine);
  if (!pack || !packSupportsNerInference(pack)) {
    return { pages: 0, created: 0, pack_unavailable: true };
  }

  const gazetteer = opts.gazetteer ?? await buildGazetteer(engine);
  if (gazetteer.size === 0) {
    return { pages: 0, created: 0, pack_unavailable: false };
  }
  const allowCrossSource = await isCrossSourceLinksEnabled(engine);

  // Pre-fetch target entity types so inferLinkType has the type signal
  // without an N+1 getPage round-trip. Pulls the slug→type map from
  // listAllPageRefs + a single listPages projection.
  const targetTypeMap = await buildTargetTypeMap(engine);
  if (!targetTypeMap) return { pages: 0, created: 0, pack_unavailable: true };
  const orgAliasesByKey = buildOrgAliasMap(gazetteer, targetTypeMap);

  const active = await activeSourceIds(engine);
  const allRefs = (await engine.listAllPageRefs())
    .filter(r => active.has(r.source_id) && (!opts.sourceIdFilter || r.source_id === opts.sourceIdFilter));

  let processed = 0;
  let created = 0;
  let skippedSegmented = 0;
  const batch: LinkBatchInput[] = [];
  const BATCH_SIZE = 500;
  const sinceMs = opts.since ? new Date(opts.since).getTime() : null;

  let lost = 0;
  let linkError: string | undefined;
  /** A batch is one statement, so one refused row undoes the others: it is written again in halves until that row stands alone. */
  async function write(rows: LinkBatchInput[]): Promise<void> {
    try {
      created += await engine.addLinksBatch(rows); // gbrain-allow-direct-insert: extract-ner — typed NER link write
    } catch (error) {
      const code = String((error as { code?: unknown } | null)?.code ?? '');
      if (rows.length > 1 && /^2[23]/.test(code)) {
        const half = Math.ceil(rows.length / 2);
        await write(rows.slice(0, half));
        await write(rows.slice(half));
      } else if (code !== '23503') { // a page purged while the pass ran is owed no link
        lost += rows.length;
        linkError ??= error instanceof Error ? error.message : String(error);
      }
    }
  }

  async function flush() {
    if (batch.length === 0) return;
    if (!dryRun) {
      await write(batch);
    } else {
      created += batch.length;
    }
    batch.length = 0;
  }

  for (const { slug, source_id } of allRefs) {
    let page: Awaited<ReturnType<BrainEngine['getPage']>>;
    try {
      page = await engine.getPage(slug, { sourceId: source_id });
    } catch (error) {
      if (error instanceof OperationError && error.canonicalCode === 'page_body_segmented') {
        skippedSegmented++;
        continue;
      }
      throw error;
    }
    if (!page || isQuarantined(page.frontmatter)) continue;
    if (opts.typeFilter && page.type !== opts.typeFilter) continue;
    if (sinceMs !== null) {
      const updatedMs = new Date(page.updated_at).getTime();
      if (Number.isFinite(updatedMs) && updatedMs <= sinceMs) continue;
    }
    if (isSegmentedPage(page)) {
      skippedSegmented++;
      continue;
    }
    let body: string;
    try {
      body = page.compiled_truth + '\n\n' + (page.timeline ?? '');
    } catch (error) {
      if (error instanceof OperationError && error.canonicalCode === 'page_body_segmented') {
        skippedSegmented++;
        continue;
      }
      throw error;
    }
    processed++;
    opts.onProgress?.(processed, allRefs.length, created);
    if (!body.trim()) continue;

    const mentions = findMentionedEntities(body, gazetteer, {
      fromSlug: slug,
      fromSourceId: source_id,
      allowCrossSource,
    });
    if (mentions.length === 0) continue;

    const ordered = [...mentions].sort((a, b) => a.offset - b.offset);
    const closed = closedRanges(body);
    const budget = new PageRegexBudget();
    const seenOrgNames: string[] = [];
    let prevEnd = 0;
    let prevGroupWasOrg = false;
    // The verb written before the previous mention group: "invested in A, B and C" carries it to B and C.
    let prevGroupVerb: string | null = null;
    for (let idx = 0; idx < ordered.length; ) {
      const groupOffset = ordered[idx]!.offset;
      let groupEnd = idx + 1;
      while (groupEnd < ordered.length && ordered[groupEnd]!.offset === groupOffset) groupEnd++;
      const clause = nerClauseBeforeMention(body, groupOffset, prevEnd, CONTEXT_WINDOW_CHARS);
      const sentence = nerClauseBeforeMention(body, groupOffset, 0, SENTENCE_WINDOW_CHARS);
      const abutsPrev = prevEnd > 0 && groupOffset - clause.length === prevEnd;
      const prevOrgDirect = prevGroupWasOrg && abutsPrev;
      const nextOffset = groupEnd < ordered.length ? ordered[groupEnd]!.offset : body.length;
      let nextPrevEnd = prevEnd;
      let groupHasOrg = false;
      let groupVerb: string | null = null;
      const groupOrgNames: string[] = [];
      for (let g = idx; g < groupEnd; g++) {
        const m = ordered[g]!;
        const key = `${m.source_id}::${m.slug}`;
        const targetType = targetTypeMap.get(key);
        const rawEnd = m.offset + (m.matchLength ?? m.name.length);
        const spanEnd = rawEnd + linkCloseLengthAfterMention(body, m.offset, rawEnd);
        nextPrevEnd = Math.max(nextPrevEnd, spanEnd);
        const rules = admittedNerRules(pack.manifest, page.type, m.slug, targetType);
        const sentenceTail = nerClauseAfterMention(body, spanEnd, CONTEXT_WINDOW_CHARS);
        let verb = inferScopedNerVerb(rules, budget, page.type, slug, clause, sentence, seenOrgNames, prevOrgDirect);
        if (!verb && prevGroupVerb && abutsPrev && rules.some(lt => lt.name === prevGroupVerb) && isCoordinatedNerMention(clause, sentenceTail)) verb = prevGroupVerb;
        if (verb) groupVerb ??= verb;
        else verb = inferPostMentionNerVerb(rules, budget, page.type, slug, sentenceTail.slice(0, Math.max(0, nextOffset - spanEnd)), sentenceTail);
        if (targetType === 'company' || targetType === 'fund' || (!targetType && (m.slug.startsWith('companies/') || m.slug.startsWith('funds/')))) {
          groupHasOrg = true;
          groupOrgNames.push(m.name);
          if (m.matchedText && m.matchedText !== m.name) groupOrgNames.push(m.matchedText);
          for (const alias of orgAliasesByKey.get(key) ?? []) {
            if (!groupOrgNames.includes(alias)) groupOrgNames.push(alias);
          }
        }
        if (!verb) continue;

        batch.push({
          from_slug: slug,
          to_slug: m.slug,
          link_type: verb,
          link_source: 'mentions',
          link_kind: 'typed_ner',
          context: m.name,
          from_source_id: source_id,
          to_source_id: m.source_id,
          origin_field: closedMarkAt(closed, m.offset), // its verb is read beside the mention
        });
        if (batch.length >= BATCH_SIZE) await flush();
      }
      prevEnd = nextPrevEnd;
      prevGroupWasOrg = groupHasOrg;
      prevGroupVerb = groupVerb;
      seenOrgNames.push(...groupOrgNames);
      idx = groupEnd;
    }
  }

  await flush();
  return {
    pages: processed,
    created,
    pack_unavailable: false,
    ...(skippedSegmented > 0 ? { skipped_segmented: skippedSegmented } : {}),
    ...(lost > 0 ? { links_lost: lost, link_error: linkError } : {}),
  };
}

/**
 * Helper: build a Map<sourceId::slug → type> for the entity-typed pages, by
 * the active pack(s) per source (#4772, the get_health predicate bound in
 * SQL). One round-trip; targets cached at extraction-start so
 * inferNerLinkType doesn't pay an N+1 cost per mention. Null when a pack in
 * scope did not load (entity types unknown); an engine error throws.
 */
async function buildTargetTypeMap(engine: BrainEngine): Promise<Map<string, string> | null> {
  const entityTypes = await resolveEntityTypes(engine, null);
  if (entityTypes.status === 'pack_unavailable') return null;
  const sql = renderFragment(sqlFragment`SELECT p.slug, p.source_id, p.type FROM pages p
    WHERE ${entityTypePredicateSql('p', entityTypes.filter)} AND p.deleted_at IS NULL`);
  const rows = await engine.executeRaw<{ slug: string; source_id: string; type: string }>(sql.text, sql.params);
  return new Map(rows.map((row) => [`${row.source_id}::${row.slug}`, row.type]));
}
