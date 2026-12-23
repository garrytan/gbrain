/**
 * Managed publication of `synthesize_concepts` output (#5484).
 *
 * On a managed brain the phase publishes its concept pages through the
 * maintenance coordinator (`publishMaintenancePages`) instead of the legacy
 * `importFromContent` writer, which a managed brain refuses. The caller keeps
 * the #5525 order: publish private, bank provenance edges, then promote; a
 * concept whose banked edges already cover every member publishes once, at
 * world (GBRA-60).
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { lockedBeliefBatch } from '../belief/writers.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { preservedConceptSections, stripPreservedConceptSections } from './concept-sections.ts';
import type { Page } from '../types.ts';
import { assertInlineBody, isSegmentedPage, pageBodySegmentedError } from '../page-body/page-shape.ts';
import { serializeMarkdown, parseMarkdown } from '../markdown.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, replaceOrInsertFactsFence, stripFactsFence } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END, parseTakesFence, stripTakesFence } from '../takes-fence.ts';
import { countOutsideCode, locateOutsideCode } from '../fence-scan.ts';
import { isDbOnly, loadStorageConfig } from '../storage-config.ts';
import { publishMaintenancePages, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { withCoordinatedWrite, withWriteAttribution } from '../persistence/context.ts';
import { keepsCanonicalFile } from '../persistence/git-declared.ts';
import { maintenanceAttribution, maintenanceTransaction } from '../persistence/attribution.ts';
import { acquirePageLock } from '../page-lock.ts';
import { derivedFileTarget, writeDerivedPageThrough } from './derived-write-through.ts';
import { fileDatabaseDriftToken, replaceableFile } from '../facts/file-body-guard.ts';
import { declareDerivation, deriveTrust, lowerDerivedPageIn } from '../trust/taint.ts';
import type { WriteTrust } from '../trust/tier.ts';
import { rebuildHeldConcept, type ConceptRebuild } from '../persistence/concept-rebuild.ts';

/** #5575 I2: the narrative carries the tier of the member atoms its prompt was built from (capped at agent_written). */
const conceptDerivation = (engine: BrainEngine, sourceId: string, members: readonly string[]) =>
  deriveTrust(engine, [...new Set(members)].map(slug => ({ table: 'pages' as const, sourceId, slug })), { channel: 'derive:concepts' });

/** Error code for a concept held because republication could lose canonical material. */
export const CONCEPT_PRESERVATION_CODE = 'concept_preservation_hold';
/** Codes that mean the page moved under a concurrent writer; the next run retries. */
export const CONCEPT_DEFERRAL_CODES = new Set(['revision_conflict', 'page_identity_changed']);
/** Error code for a concept whose database row published but whose file write failed. */
export const CONCEPT_WRITE_THROUGH_FAILED_CODE = 'concept_write_through_failed';
/** Codes that hold a concept until an operator imports or repairs its page (`page_body_segmented`: its body moved to segments during synthesis). */
export const CONCEPT_HOLD_CODES = new Set(['source_changed', CONCEPT_PRESERVATION_CODE, CONCEPT_WRITE_THROUGH_FAILED_CODE, 'page_body_segmented']);

function conceptHoldError(message: string): Error { return Object.assign(new Error(message), { code: CONCEPT_PRESERVATION_CODE }); }

/** One concept page a managed run publishes: its synthesized frontmatter and narrative over the revision it was synthesized from. */
export interface ManagedConcept { slug: string; synthesized: Record<string, unknown>; narrative: string; expectedRevision: string | null; members?: readonly string[];
  /** GST-3179: a rebuild's members at the revisions its narrative read; the publication refuses if one moved. */
  rebuildMembers?: ReadonlyArray<{ slug: string; revision: string }> }

/**
 * Publish a run's concept pages through the maintenance coordinator as one batch (GBRA-60: one publication group on
 * Postgres, so a strict source commits them together). Each concept settles on its own: the revision its publication
 * produced, or the error that refused it (a revision race or a preservation hold included). A concept keeps the storage
 * shape it already has: a row with a recorded source file is republished to that file (a database-only update would
 * leave the file stale for the next sync to resurrect); new concepts and file-less rows stay database-only, which is
 * what the legacy writer produced. A declared `db_only` storage tier always wins.
 */
export async function publishManagedConcepts(engine: BrainEngine, authority: MaintenanceAuthority, concepts: readonly ManagedConcept[],
  brainDir?: string): Promise<Array<{ revision: string | null } | { error: unknown }>> {
  const prepared = await Promise.all(concepts.map(concept => prepareManagedConcept(engine, authority, concept, brainDir).catch((error: unknown) => ({ error }))));
  const pages = prepared.flatMap(page => 'error' in page ? [] : [page]);
  const published = pages.length ? await publishMaintenancePages(engine, authority, pages) : [];
  let next = 0;
  return prepared.map(page => {
    if ('error' in page) return page;
    const outcome = published[next++]!;
    return 'error' in outcome ? outcome : { revision: typeof outcome.receipt.revision === 'string' ? outcome.receipt.revision : null };
  });
}

/** Whether a managed concept publishes database-only (unfiled/non-canonical or declared db_only in gbrain.yml). */
export function conceptPublishesDatabaseOnly(slug: string, snapshot: PageSnapshot | null | undefined, brainDir?: string): boolean {
  if (!snapshot || !keepsCanonicalFile(snapshot.page)) return true;
  try {
    const storage = loadStorageConfig(brainDir);
    return storage !== null && isDbOnly(slug, storage);
  // silent-read-ok: unreadable gbrain.yml keeps the recorded canonical file; sync reports the config
  } catch {
    return false;
  }
}

async function prepareManagedConcept(engine: BrainEngine, authority: MaintenanceAuthority,
  { slug, synthesized, narrative, expectedRevision, members, rebuildMembers }: ManagedConcept, brainDir?: string) {
  const derivation = members ? await conceptDerivation(engine, authority.writer.sourceId, members) : null;
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: authority.writer.sourceId, includeDeleted: true });
  // The narrative was synthesized from the revision read before the model call
  // (or the previous publication's result); an intervening edit wins.
  if ((snapshot?.revision ?? null) !== expectedRevision) {
    throw Object.assign(new Error('The concept page changed during synthesis.'), { code: 'revision_conflict' });
  }
  const dbOnly = conceptPublishesDatabaseOnly(slug, snapshot, brainDir);
  const title = slug.split('/').pop()!.replace(/-/g, ' ');
  const markdown = snapshot && !snapshot.page.deleted_at
    ? composeConceptRepublication(snapshot.page, snapshot.tags, synthesized, narrative)
    : serializeMarkdown(synthesized, narrative, '', { type: 'concept', title, tags: [] });
  return { slug, content: markdown, expectedRevision: snapshot?.revision ?? null, file: !dbOnly,
    ...(derivation ? { derivation: declareDerivation(derivation.trust, derivation.inputs) } : {}), ...(rebuildMembers ? { rebuildMembers } : {}) };
}

/**
 * #5525: whether the concept's `synthesized_from` provenance edges reach every member atom, the condition for publishing
 * it at world. Read before publication too (GBRA-60): edges a prior run banked let a republished concept go straight to
 * world instead of committing a private intermediate.
 */
export async function conceptProvenanceCovers(engine: BrainEngine, sourceId: string, conceptSlug: string, atomSlugs: readonly string[]): Promise<boolean> {
  const members = [...new Set(atomSlugs)];
  const [{ linked }] = await engine.executeRaw<{ linked: number }>(`SELECT COUNT(DISTINCT a.slug)::int AS linked FROM links l
    JOIN pages c ON c.id=l.from_page_id JOIN pages a ON a.id=l.to_page_id
    WHERE c.source_id=$1 AND c.slug=$2 AND a.slug=ANY($3::text[]) AND l.link_source='concept-provenance' AND l.link_type='synthesized_from'`,
  [sourceId, conceptSlug, members]);
  return Number(linked) === members.length;
}

/**
 * A published concept's provenance edges (#4589; GBRA-161 PR 5, C-4): banks `links` and retires the concept-provenance
 * edges to atoms that left the member group, in one transaction (coordinated on a managed brain) and only while the concept
 * is still at `expectedRevision`, the revision its publication produced (null: read here, right after an unmanaged
 * publication released its page lock). Edges retire only here, when a concept generation replaced the previous one; a
 * concept that moved since changes no edge (`moved`) and the next run reconciles it.
 */
export async function replaceConceptProvenanceLinks(engine: BrainEngine, sourceId: string, conceptSlug: string, links: LinkBatchInput[],
  opts: { expectedRevision: string | null; managed: boolean }): Promise<{ inserted: number; retired: number } | 'moved'> {
  const members = [...new Set(links.filter(link => link.from_slug === conceptSlug).map(link => link.to_slug))];
  const expectedRevision = opts.expectedRevision ?? (await engine.readPageSnapshot(conceptSlug, { sourceId }))?.revision ?? null;
  const publicationId = randomUUID();
  const report = { appended: 0 };
  const readStale = (tx: BrainEngine, currentId: number) => tx.executeRaw<{ from_slug: string; to_slug: string; link_type: string; from_source_id: string; to_source_id: string }>(
    `SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, f.source_id AS from_source_id, t.source_id AS to_source_id
       FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
      WHERE l.link_source = 'concept-provenance'
        AND (l.from_page_id = $2 OR l.to_page_id = $2)
        AND NOT (l.from_page_id = $2 AND t.source_id = $1 AND t.slug = ANY($3::text[]))
        AND NOT (l.to_page_id = $2 AND f.source_id = $1 AND f.slug = ANY($3::text[]))`, [sourceId, currentId, members]);
  const extraSlugs = new Set<string>();
  const runOnce = async (tx: BrainEngine): Promise<{ inserted: number; retired: number } | 'moved' | { retry: string[] }> => {
    const current = await tx.readPageSnapshot(conceptSlug, { sourceId });
    if (!current || current.revision !== expectedRevision) return 'moved' as const;
    if (extraSlugs.size === 0) {
      for (const edge of await tx.getBacklinks(conceptSlug, { sourceId })) {
        if (edge.link_source === 'concept-provenance' && (edge.from_source_id ?? sourceId) === sourceId && edge.from_slug) {
          extraSlugs.add(edge.from_slug);
        }
      }
    }
    const batchSlugs = [...new Set([
      conceptSlug,
      ...links.filter(link => (link.from_source_id ?? sourceId) === sourceId).map(link => link.from_slug),
      ...extraSlugs,
    ])].sort();
    const batchSet = new Set(batchSlugs);
    return lockedBeliefBatch(tx, { sourceId, slugs: batchSlugs, publicationId, op: 'cycle.synthesize_concepts.provenance', remote: false, report }, async () => {
      const [locked] = await tx.executeRaw<{ id: number; revision: string }>(
        'SELECT id, knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE', [sourceId, conceptSlug]);
      if (!locked || locked.revision !== expectedRevision) return 'moved' as const;
      const stale = await readStale(tx, Number(locked.id));
      const missingSlugs = stale.filter(edge => edge.from_source_id === sourceId && !batchSet.has(edge.from_slug)).map(edge => edge.from_slug);
      if (missingSlugs.length > 0) return { retry: missingSlugs } as const;
      let retired = 0;
      for (const edge of stale) {
        retired += await tx.removeLink(edge.from_slug, edge.to_slug, edge.link_type, 'concept-provenance', { fromSourceId: edge.from_source_id, toSourceId: edge.to_source_id });
      }
      const inserted = links.length ? await tx.addLinksBatch(links, { auditSite: 'cycle.synthesize_concepts.provenance' }) : 0; // gbrain-allow-direct-insert: concept-provenance edges derived from the synthesis itself, under the concept's revision fence
      return { inserted, retired };
    });
  };
  const attribution = opts.managed ? await maintenanceAttribution(engine) : undefined;
  let result: { inserted: number; retired: number } | 'moved' = 'moved';
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = !opts.managed
      ? await engine.transaction(runOnce)
      : await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => runOnce(tx), attribution!));
    if (typeof outcome === 'object' && 'retry' in outcome) {
      for (const slug of outcome.retry) extraSlugs.add(slug);
      continue;
    }
    result = outcome;
    break;
  }
  if (report.appended > 0) await markBeliefCommits(engine, [publicationId]).catch(() => undefined);
  return result;
}

/**
 * The synthesized narrative is the only part of a concept page this phase
 * owns. Republishing an existing concept keeps everything else the page
 * already carries: its `## Facts` / `## Takes` fences (the system of record
 * for those rows; dropping them would expire every fact and delete every take
 * on publication), its timeline, its tags, and any frontmatter keys the
 * synthesis does not set.
 */
export function composeConceptRepublication(page: Pick<Page, 'type' | 'title' | 'compiled_truth' | 'timeline' | 'frontmatter'>,
  tags: string[], synthesized: Record<string, unknown>, narrative: string): string {
  const compiled = preserveCanonicalFences(page, narrative);
  const { type: _type, title: _title, tags: _tags, ...kept } = (page.frontmatter ?? {}) as Record<string, unknown>;
  return serializeMarkdown({ ...kept, ...synthesized }, compiled, (page.timeline ?? '').trim(),
    { type: page.type ?? 'concept', title: page.title, tags });
}

/**
 * Carry a page's existing `## Facts` / `## Takes` fences into a replacement
 * body written by a model or a synthesis phase, which owns only the prose. Any
 * fence in the replacement is dropped and the original blocks are inserted
 * verbatim, so publication neither expires fence facts nor deletes takes.
 * Curated `## Facets` / `## Merged` sections (#6161: the record of a concept
 * merge) are carried the same way. Throws a hold
 * (`concept_preservation_hold`) when the original fences are ambiguous or the
 * result would not carry exactly the original rows and sections. A segmented
 * page refuses with `page_body_segmented`: its fences live in segments.
 */
export function preserveCanonicalFences(page: Pick<Page, 'compiled_truth' | 'timeline' | 'body_storage'>, replacement: string): string {
  assertInlineBody(page, 'preserveCanonicalFences');
  const hold = conceptPreservationHold(page);
  if (hold) throw conceptHoldError(hold);
  const body = page.compiled_truth ?? '';
  let compiled = stripPreservedConceptSections(stripTakesFence(stripFactsFence(replacement))).trim();
  const sections = preservedConceptSections(body);
  if (sections.length) compiled = [compiled, ...sections].join('\n\n');
  const facts = fenceBlock(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  if (facts) compiled = replaceOrInsertFactsFence(compiled, facts).trimEnd();
  const takes = fenceBlock(body, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
  if (takes) compiled = `${compiled}\n\n## Takes\n\n${takes}`;
  const out = parseMarkdown(serializeMarkdown({}, compiled, (page.timeline ?? '').trim(), { type: 'note', title: 'x', tags: [] }), 'page');
  if (JSON.stringify(canonicalRows(out.compiled_truth)) !== JSON.stringify(canonicalRows(body))
    || JSON.stringify(preservedConceptSections(out.compiled_truth)) !== JSON.stringify(sections)
    || (out.timeline ?? '').trim() !== (page.timeline ?? '').trim()) {
    throw conceptHoldError('CONCEPT_REPUBLICATION_LOSSY: composed page would not preserve the existing fences, curated sections or timeline');
  }
  return compiled;
}

function canonicalRows(body: string): { facts: unknown[]; takes: unknown[] } {
  return { facts: parseFactsFence(body).facts, takes: parseTakesFence(body).takes };
}

/**
 * Why an existing concept page cannot be republished losslessly, or null.
 * Each fence must occur at most once, be balanced, parse without warnings and
 * sit above the timeline sentinel; anything else holds the concept untouched.
 */
export function conceptPreservationHold(page: Pick<Page, 'compiled_truth' | 'timeline'>): string | null {
  const body = page.compiled_truth ?? '';
  const timeline = page.timeline ?? '';
  for (const [name, begin, end] of [['FACTS', FACTS_FENCE_BEGIN, FACTS_FENCE_END], ['TAKES', TAKES_FENCE_BEGIN, TAKES_FENCE_END]] as const) {
    if (countOutsideCode(timeline, begin) || countOutsideCode(timeline, end)) return `CONCEPT_${name}_FENCE_BELOW_SENTINEL: a ${name.toLowerCase()} fence marker sits in the timeline`;
    const begins = countOutsideCode(body, begin), ends = countOutsideCode(body, end);
    if (begins > 1 || ends > 1) return `CONCEPT_${name}_FENCE_DUPLICATE: more than one ${name.toLowerCase()} fence`;
    if (begins !== ends) return `CONCEPT_${name}_FENCE_UNBALANCED: ${name.toLowerCase()} fence begin/end markers do not pair`;
  }
  const warnings = [...parseFactsFence(body).warnings, ...parseTakesFence(body).warnings];
  return warnings.length ? `CONCEPT_FENCE_UNPARSEABLE: ${warnings[0]}` : null;
}

/**
 * The hold publication would raise for an existing concept page, as the
 * `<code>: <message>` the phase records, or null when it can be republished:
 * a segmented body (`page_body_segmented`) or fences it cannot carry
 * losslessly (`concept_preservation_hold`). Checked before any model spend.
 */
export function conceptPublicationHold(page: Pick<Page, 'compiled_truth' | 'timeline' | 'body_storage' | 'slug' | 'source_id'>): string | null {
  if (isSegmentedPage(page)) return `page_body_segmented: ${pageBodySegmentedError(page, 'synthesize_concepts').message}`;
  const hold = conceptPreservationHold(page);
  return hold ? `${CONCEPT_PRESERVATION_CODE}: ${hold}` : null;
}

function fenceBlock(body: string, begin: string, end: string): string | null {
  const { beginIdx: start, endIdx: stop } = locateOutsideCode(body, begin, end);
  return start === -1 || stop === -1 ? null : body.slice(start, stop + end.length);
}

/**
 * A page body without its `## Facts` / `## Takes` sections (each fence block
 * and its heading): the part of an atom or concept this phase reads as
 * narrative. The member hash, the synthesis prompt and the concurrent-change
 * check all use it, so a fact or take added to a page is not a narrative
 * change.
 */
export function stripFenceSections(body: string): string {
  return stripTakesFence(stripFactsFence(body ?? ''))
    .split('\n').filter((line) => !/^##\s+(?:facts|takes)\s*$/i.test(line.trim())).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

/** Names synthesis as the writer of the concept it just imported, so a later rebuild can tell its text from anyone else's (concept-rebuild.ts `text`). */
async function recordConceptWriter(tx: BrainEngine, trust: WriteTrust, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw('UPDATE pages SET write_origin = $3::text::jsonb WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug, JSON.stringify(trust.origin ?? { channel: 'derive:concepts' })]);
}

/**
 * Publish one concept page on an unmanaged brain (D-N3). Under the page lock
 * the fence writers take, the page is re-read: when its narrative changed
 * since `baseline` (the narrative the synthesis started from) or another
 * writer took it over, nothing is written and the concept is deferred
 * (`revision_conflict`) to the next run. #6982: when the page's canonical
 * file exists and holds anything the database lacks (`replaceableFile`: it
 * equals neither the page nor one of its recent versions, which covers a hand
 * edit sync has not imported and an unindexed file at a new concept's path),
 * nothing is written and the concept is deferred (`revision_conflict`, its
 * message naming the page with `file_database_drift` and the fix).
 * Otherwise the new narrative is composed with the page's latest `## Facts`
 * / `## Takes` fences, timeline, tags and frontmatter from the database, so
 * a take or fact appended during synthesis survives. The page's file is
 * rewritten when it already has one (a stale file would otherwise be synced
 * back over the new narrative) or when `cycle.synthesize_concepts.write_through`
 * is on (#5041). `importPage` writes the composed markdown to the database;
 * the file write is then bound to the bytes compared under the lock, so an
 * edit made while the import ran is kept and the concept deferred, and a
 * failed file write holds the concept (`concept_write_through_failed`).
 * Returns the narrative now on the page (the next call's baseline).
 */
export async function publishClassicConcept(engine: BrainEngine, slug: string, sourceId: string,
  synthesized: Record<string, unknown>, narrative: string, baseline: string,
  opts: { writeThrough: boolean; importPage: (markdown: string, tx?: BrainEngine) => Promise<unknown>; members?: readonly string[]; rebuild?: ConceptRebuild }): Promise<string> {
  const lock = await acquirePageLock(slug, { timeoutMs: 5_000 });
  if (!lock) throw Object.assign(new Error('The concept page is locked by another writer.'), { code: 'revision_conflict' });
  try {
    const { rebuild } = opts;
    const snapshot = await engine.readPageSnapshot(slug, { sourceId, ...(rebuild ? { includeDeleted: true } : {}) });
    // #9653: a rebuild is composed from nothing in the tombstone; rebuildHeldConcept confirms the hold under the lock.
    const page = rebuild ? null : snapshot?.page ?? null;
    if (rebuild ? snapshot?.page.deleted_at == null : stripFenceSections(page?.compiled_truth ?? '') !== stripFenceSections(baseline)
      || (page && !String(page.frontmatter?.synthesized_by ?? '').startsWith('synthesize_concepts'))) {
      throw Object.assign(new Error('The concept narrative changed during synthesis.'), { code: 'revision_conflict' });
    }
    const title = slug.split('/').pop()!.replace(/-/g, ' ');
    const resolved = await derivedFileTarget(engine, slug, sourceId);
    const file = resolved.ok ? await replaceableFile(engine, sourceId, slug, resolved.target.filePath) : null;
    if (file && !file.ok) {
      throw Object.assign(new Error(fileDatabaseDriftToken(slug, sourceId, 'before', 'the concept was not published')), { code: 'revision_conflict' });
    }
    const markdown = page
      ? composeConceptRepublication(page, snapshot!.tags, synthesized, narrative)
      : serializeMarkdown(synthesized, narrative, '', { type: 'concept', title, tags: [] });
    // The import stamps the page by its own channel; the derivation lowers it to the members' taint and records the edges,
    // for a rebuild in its transaction, so a member purged after it commits finds the fresh page (GST-3179).
    const derivation = opts.members ? await conceptDerivation(engine, sourceId, opts.members) : null;
    if (rebuild) {
      const attribution = derivation ? { ...await maintenanceAttribution(engine), trust: derivation.trust } : null;
      await rebuildHeldConcept(engine, sourceId, slug, rebuild, async tx => {
        await opts.importPage(markdown, tx);
        if (derivation && attribution) await withWriteAttribution(tx, attribution, () => lowerDerivedPageIn(tx, derivation, sourceId, slug));
        if (derivation) await recordConceptWriter(tx, derivation.trust, sourceId, slug);
      });
    } else {
      await opts.importPage(markdown);
      if (derivation) {
        await maintenanceTransaction(engine, async tx => {
          await lowerDerivedPageIn(tx, derivation, sourceId, slug);
          await recordConceptWriter(tx, derivation.trust, sourceId, slug);
        }, derivation.trust);
      }
    }
    if (file && (file.expectedFileBytes !== null || opts.writeThrough)) {
      const written = await writeDerivedPageThrough(engine, slug, sourceId, { expectedFileBytes: file.expectedFileBytes });
      if (written.skipped === 'file_changed') {
        throw Object.assign(new Error('The concept file changed while the page was published; the edit was kept.'), { code: 'revision_conflict' });
      }
      if (written.error) {
        throw Object.assign(new Error(`The concept file was not written: ${written.error}`), { code: CONCEPT_WRITE_THROUGH_FAILED_CODE });
      }
    }
    return narrative;
  } finally {
    await lock.release();
  }
}
