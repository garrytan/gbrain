/**
 * GBRA-161: the atom adapter. One owner key per origin: `source_slug:<page>`, or `transcript:<root>/<path>` for a
 * transcript (its path relative to the corpus root it was found under, never its basename or content hash; a moved
 * file whose content pin matches keeps its key, extract-atoms.ts `resolveTranscriptKeys`). The items are the atom pages
 * extract_atoms writes for it. Unmanaged: a completed extraction publishes its atoms, their provenance edges and the
 * completion flip (`source_hash`) together with the versioned retirement of the atoms it no longer produced, in one
 * transaction. Managed (PR 1b): the same plan runs through a `managed_generation_activate` request and per-page member
 * requests (generations/managed.ts, persistence/atom-maintenance.ts); only `readInput`, `readItems` and
 * `legacyEvidence` are used there.
 *
 * An atom written before the ledger is the key's only when the extraction reproduces it, or retained producer evidence
 * shows it unedited: a page version written by the extractor, or a committed managed atom write receipt whose content
 * has the row's identity (not one an activation that never happened admitted). Any other atom naming the origin stays
 * live and is reported as protected.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { BrainEngine, LinkBatchInput } from '../../engine.ts';
import { parseMarkdownHead } from '../../markdown.ts';
import { opError } from '../../ops/contract.ts';
import {
  extractMarkdownVisibility,
  extractorOwnedAtomSql,
  heldAtomPrivacyLabels,
  isExtractorOwnedAtom,
  isPreservableExistingAtom,
  isUserDeletedTombstone,
  ownerPrivacyGuardTier,
  persistAtomGuardLowering,
  preserveAtomMarkdownMetadata,
  readTranscriptGenerationOwnership,
} from '../../persistence/atom-preservation.ts';
import { withTrustKeep, withWriteTrust } from '../../persistence/context.ts';
import { sha256 } from '../../persistence/digest.ts';
import { ATOM_RETIRED_BY_EXTRACT, retireDerivedPagesInTransaction } from '../../persistence/derived-retirement-hold.ts';
import type { Visibility } from '../../search/private-visibility.ts';
import { derivedGateInput } from '../../trust/derived-gate.ts';
import { storedPageTier } from '../../trust/page-write.ts';
import { deriveTrust, lowerDerivedPageIn } from '../../trust/taint.ts';
import type { GenerationAdapter, GenerationKey, InputState, ProposedItem } from '../contract.ts';
import { readAtomAutoRetireEligible, readAtomWriteOriginEvidence, readLiveGenerationRow } from '../../engine-sql/derived-generations.ts';
import { importPageItem, markdownItem, pageItemRow, pageVersionEvidence, preimageIdentity, preimageMarkdown, readPageRows } from './page.ts';

export const ATOM_KIND = 'atom';

/** What one extraction hands the adapter: the transcript's input (pages are read from the database) and the provenance edges. */
export interface AtomGenerationContext {
  /** A transcript's content hash and size as the extractor read it; a page origin is read under the lock instead. */
  transcriptInput?: InputState;
  /** A transcript's current file (its atoms' `source_path`). With `verifyFile` the input is read from the file itself. */
  locator?: string;
  verifyFile?: boolean;
  links?: LinkBatchInput[];
  /** Embedding calls the imports deferred until the activation commits. */
  postCommit?: Array<() => Promise<unknown>>;
  embed?: boolean;
  /** Raw derived visibility before preservation so guarded widenings file a lower_page label proposal. */
  requestedVisibility?: Visibility;
}

type Origin = { field: 'source_slug' | 'source_path'; value: string | null };

export const TRANSCRIPT_KEY_PREFIX = 'transcript:';

/** A page origin's key, or a transcript's (`transcriptKey`: its root label and root-relative path, extract-atoms.ts). */
export function atomOwnerKey(origin: { kind: 'page'; slug: string } | { kind: 'transcript'; transcriptKey: string }): string {
  return origin.kind === 'page' ? `source_slug:${origin.slug}` : `${TRANSCRIPT_KEY_PREFIX}${origin.transcriptKey}`;
}

/**
 * A page origin's input pin: its content hash bound to the page row and its knowledge revision, so an extraction of a
 * page deleted and recreated (or edited back to the same text) during the provider call cannot complete (#4148). The
 * first 16 characters stay the completion stamp (`source_hash`).
 */
export function atomPagePin(contentHash: string, identity: { pageId: number; revision: string } | undefined): string {
  return identity ? `${contentHash}:${identity.pageId}:${identity.revision}` : contentHash;
}

/** The origin metadata a key's atoms carry: a page key's slug; a transcript key's current file (null when unknown). */
function originOf(key: GenerationKey, context?: AtomGenerationContext): Origin {
  if (key.ownerKey.startsWith(TRANSCRIPT_KEY_PREFIX)) return { field: 'source_path', value: context?.locator ?? null };
  if (!key.ownerKey.startsWith('source_slug:')) throw new Error(`not an atom owner key: ${key.ownerKey}`);
  return { field: 'source_slug', value: key.ownerKey.slice('source_slug:'.length) };
}

function readTranscriptFile(path: string): InputState | null {
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  return { pin: sha256(bytes), size: bytes.length };
}

async function resolveTranscriptOwnership(
  db: BrainEngine,
  key: GenerationKey,
  origin: Origin,
  candidateSlugs: readonly string[],
): Promise<Awaited<ReturnType<typeof readTranscriptGenerationOwnership>> | undefined> {
  if (origin.field !== 'source_path') return undefined;
  return readTranscriptGenerationOwnership(db, key, undefined, candidateSlugs);
}

function extractMarkdownSourcePath(content: string): string | null {
  const sp = parseMarkdownHead(content).frontmatter.source_path;
  return typeof sp === 'string' && sp.length > 0 ? sp : null;
}

function assertAtomTargetWritable(
  slug: string,
  page: { type: string; deleted_at?: Date | string | null; frontmatter: Record<string, unknown> },
  origin: Origin,
  transcriptOwnership?: Awaited<ReturnType<typeof readTranscriptGenerationOwnership>>,
  releaseSourcePath?: string | null,
): void {
  if (isUserDeletedTombstone(page)) {
    throw opError('page_identity_changed', `atom identity conflict for ${slug}: existing page was deleted by the user; refusing to revive it`,
      `Page ${slug} was deleted by the user; atom extraction will not revive it.`);
  }
  if (page.type !== 'atom' || !isExtractorOwnedAtom(slug, page.frontmatter)) {
    throw opError('page_identity_changed', `atom identity conflict for ${slug}: existing atom is not owned by atom extraction; refusing to overwrite it`,
      `Page ${slug} is not owned by atom extraction; nothing was overwritten.`);
  }
  if (origin.field === 'source_slug') {
    if ((page.frontmatter.source_slug != null && page.frontmatter.source_slug !== origin.value) || page.frontmatter.source_path != null) {
      throw opError('page_identity_changed', `atom identity conflict for ${slug}: existing page is bound to a different source; refusing to overwrite it`,
        `Page ${slug} is bound to a different source; nothing was overwritten.`);
    }
    return;
  }
  if (page.frontmatter.source_slug != null) {
    throw opError('page_identity_changed', `atom identity conflict for ${slug}: existing page is bound to a different source; refusing to overwrite it`,
      `Page ${slug} is bound to a different source; nothing was overwritten.`);
  }
  if (transcriptOwnership?.foreignLiveItemKeys.has(slug)) {
    throw opError('page_identity_changed', `atom identity conflict for ${slug}: existing page is bound to a different source; refusing to overwrite it`,
      `Page ${slug} is bound to a different source; nothing was overwritten.`);
  }
  if (page.frontmatter.source_path != null) {
    const allowedPaths = [origin.value, ...(transcriptOwnership?.locators ?? []), releaseSourcePath ?? null].filter((v): v is string => typeof v === 'string' && v.length > 0);
    const ownedByTranscript = transcriptOwnership?.itemKeys.has(slug) === true;
    if (typeof page.frontmatter.source_path !== 'string' || (!allowedPaths.includes(page.frontmatter.source_path) && !ownedByTranscript)) {
      throw opError('page_identity_changed', `atom identity conflict for ${slug}: existing page is bound to a different source; refusing to overwrite it`,
        `Page ${slug} is bound to a different source; nothing was overwritten.`);
    }
  }
}

export const atomGenerationAdapter: GenerationAdapter<AtomGenerationContext> = {
  kind: ATOM_KIND,
  retiredBy: ATOM_RETIRED_BY_EXTRACT,
  modelProduced: true,
  lockKeys(key, itemKeys) {
    const origin = originOf(key);
    return [...(origin.field === 'source_slug' ? [origin.value!] : []), ...itemKeys].map(slug => ({ sourceId: key.sourceId, slug }));
  },
  async readInput(engine, key, context) {
    const origin = originOf(key, context);
    if (origin.field === 'source_path') return context?.verifyFile && context.locator ? readTranscriptFile(context.locator) : context?.transcriptInput ?? null;
    const [row] = await engine.executeRaw<{ id: number; content_hash: string | null; revision: string | null; body_bytes: number | null }>(
      `SELECT id, content_hash, knowledge_revision::text AS revision,
        CASE WHEN body_storage = 'segmented' THEN body_bytes ELSE octet_length(COALESCE(compiled_truth, '')) + octet_length(COALESCE(timeline, '')) END AS body_bytes
       FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`, [key.sourceId, origin.value]);
    return row?.content_hash ? { pin: atomPagePin(row.content_hash, row.revision ? { pageId: Number(row.id), revision: row.revision } : undefined), size: Number(row.body_bytes ?? 0) } : null;
  },
  async readItems(engine, key, itemKeys, context) {
    const origin = originOf(key, context);
    const rows = await readPageRows(engine, key.sourceId,
      `p.type='atom' AND (p.slug = ANY($2::text[]) OR (p.deleted_at IS NULL AND $3::text IS NOT NULL AND p.frontmatter->>'${origin.field}' = $3))`, [[...itemKeys], origin.value]);
    return new Map(rows.map(row => [row.slug, pageItemRow(row, origin.value !== null && row.frontmatter?.[origin.field] === origin.value
      && row.frontmatter?.imported_from == null)]));
  },
  async prepareItems(db, key, items, context, opts) {
    const origin = originOf(key, context);
    const transcriptOwnership = await resolveTranscriptOwnership(db, key, origin, items.map(item => item.key));
    const taint = items.length
      ? await deriveTrust(db, origin.field === 'source_slug' && origin.value ? [{ table: 'pages', sourceId: key.sourceId, slug: origin.value }] : [], { channel: 'derive:atoms' })
      : null;
    let changed = false;
    const out: ProposedItem[] = [];
    for (const item of items) {
      const existing = await db.readPageSnapshot(item.key, { sourceId: key.sourceId, includeDeleted: true });
      if (existing) {
        const releaseSourcePath = opts?.releaseHeld && origin.field === 'source_path' && origin.value === null ? extractMarkdownSourcePath(item.content) : null;
        assertAtomTargetWritable(item.key, existing.page, origin, transcriptOwnership, releaseSourcePath);
        const guardTier = await ownerPrivacyGuardTier(db, key.sourceId, existing.page, taint!.trust, { managed: opts?.managed === true });
        const content = preserveAtomMarkdownMetadata(item.content, existing.page.frontmatter, { guardedPrivate: guardTier !== null });
        if (content !== item.content) {
          changed = true;
          out.push({ ...markdownItem(item.key, content), ...(item.order !== undefined ? { order: item.order } : {}) });
          continue;
        }
      }
      out.push(item);
    }
    return changed ? out : items;
  },
  async autoRetireEligible(engine, key, rows) {
    return readAtomAutoRetireEligible(engine.executeRaw.bind(engine), key.sourceId, rows.map(row => row.key));
  },
  async legacyEvidence(engine, key, rows, opts) {
    const cleanSlugs = await readAtomAutoRetireEligible(engine.executeRaw.bind(engine), key.sourceId, rows.map(row => row.key));
    const cleanRows = rows.filter(row => cleanSlugs.has(row.key));
    if (!cleanRows.length) return new Set();
    const versionPredicate = opts?.includeWriteOrigin
      ? "v.frontmatter->>'extracted_by' LIKE 'extract\\_atoms%' AND v.write_origin->>'channel' = 'derive:atoms'"
      : "v.frontmatter->>'extracted_by' LIKE 'extract\\_atoms%' AND (v.write_origin->>'channel' = 'derive:atoms' OR (v.write_origin IS NULL AND NOT EXISTS (SELECT 1 FROM page_versions v2 WHERE v2.page_id = v.page_id AND v2.write_origin->>'channel' = 'derive:atoms')))";
    const versions = await pageVersionEvidence(engine, key.sourceId, cleanRows, versionPredicate);
    const afterVersions = cleanRows.filter(row => !versions.has(row.key));
    const receipts = await receiptEvidence(engine, key.sourceId, afterVersions);
    if (!opts?.includeWriteOrigin) return new Set([...versions, ...receipts]);
    const afterReceipts = afterVersions.filter(row => !receipts.has(row.key));
    const origins = await readAtomWriteOriginEvidence(engine.executeRaw.bind(engine), key.sourceId, afterReceipts.map(row => row.key));
    return new Set([...versions, ...receipts, ...origins]);
  },
  async publishItems(tx, key, items, context, opts) {
    const origin = originOf(key, context);
    const transcriptOwnership = await resolveTranscriptOwnership(tx, key, origin, items.map(item => item.key));
    const taint = await deriveTrust(tx, origin.field === 'source_slug' && origin.value ? [{ table: 'pages', sourceId: key.sourceId, slug: origin.value }] : [], { channel: 'derive:atoms' });
    await withWriteTrust(tx, taint.trust, async () => {
      for (const item of items) {
        const existing = await tx.readPageSnapshot(item.key, { sourceId: key.sourceId, includeDeleted: true });
        const releaseSourcePath = opts?.releaseHeld && origin.field === 'source_path' && origin.value === null ? extractMarkdownSourcePath(item.content) : null;
        if (existing) assertAtomTargetWritable(item.key, existing.page, origin, transcriptOwnership, releaseSourcePath);
        const priorTier = existing ? await storedPageTier(tx, key.sourceId, item.key) : null;
        const guardTier = isPreservableExistingAtom(existing)
          ? await ownerPrivacyGuardTier(tx, key.sourceId, existing!.page, taint.trust, { managed: false })
          : null;
        const rawItem = opts?.rawItems?.get(item.key);
        const rawVis = context?.requestedVisibility ?? (rawItem ? extractMarkdownVisibility(rawItem.content) : extractMarkdownVisibility(item.content));
        const heldLabels = existing ? heldAtomPrivacyLabels(rawVis, existing.page.frontmatter, guardTier) : null;
        const content = isPreservableExistingAtom(existing)
          ? preserveAtomMarkdownMetadata(item.content, existing!.page.frontmatter, { guardedPrivate: guardTier !== null })
          : item.content;
        await importPageItem(tx, key.sourceId, item.key, content, { writeGate: derivedGateInput(taint.trust),
          ...(context?.embed ? { noEmbed: false, onPostCommitEmbedding: complete => { context.postCommit?.push(complete); } } : {}) });
        await lowerDerivedPageIn(tx, taint, key.sourceId, item.key);
        if (existing && priorTier) {
          await persistAtomGuardLowering(
            tx,
            { operation: 'derived_maintenance', source_id: key.sourceId, slug: item.key },
            {
              priorTier,
              priorRevision: existing.revision,
              priorFrontmatter: existing.page.frontmatter,
              guardTier,
              heldLabels,
              proposer: 'derived_page:derive:atoms',
            },
          );
        }
      }
    });
    const written = new Set(items.map(item => item.key));
    const links = (context?.links ?? []).filter(link => written.has(link.to_slug));
    if (links.length) await tx.addLinksBatch(links, { auditSite: 'cycle.extract_atoms.provenance' }); // gbrain-allow-direct-insert: atom-provenance edges derived from the extraction itself (no markdown body to reconcile from)
  },
  async completeItems(tx, key, itemKeys, context) {
    const input = await atomGenerationAdapter.readInput(tx, key, context);
    if (!input || !itemKeys.length) return;
    await withTrustKeep(tx, ['pages'], () => tx.executeRaw(
      `WITH prev AS (
         SELECT id, knowledge_revision::text AS old_rev FROM pages
          WHERE source_id = $2 AND type = 'atom' AND slug = ANY($3::text[]) AND deleted_at IS NULL AND ${extractorOwnedAtomSql('pages')}
       ), upd AS (
         UPDATE pages p SET frontmatter = p.frontmatter || jsonb_build_object('source_hash', $1::text)
           FROM prev WHERE p.id = prev.id
         RETURNING p.id, prev.old_rev, p.knowledge_revision::text AS new_rev
       ), sync_proposals AS (
         UPDATE trust_proposals tp
            SET after_state = jsonb_set(tp.after_state, '{revision}', to_jsonb(u.new_rev)), updated_at = now()
           FROM upd u
          WHERE tp.source_id = $2 AND tp.target_table = 'pages' AND tp.target_id = u.id
            AND tp.action = 'lower_page' AND tp.status = 'pending'
            AND u.old_rev IS DISTINCT FROM u.new_rev AND tp.after_state->>'revision' = u.old_rev
         RETURNING tp.id
       )
       SELECT count(*)::int AS updated FROM upd`,
      [input.pin.slice(0, 16), key.sourceId, [...itemKeys]],
    ));
  },
  retireItems: (tx, key, itemKeys, retiredBy) => retireDerivedPagesInTransaction(tx, key.sourceId, itemKeys, retiredBy),
  restoreItem: (tx, key, itemKey, preimage) => importPageItem(tx, key.sourceId, itemKey, preimageMarkdown(preimage)),
  preimageIdentity,
};

/**
 * Rows whose committed managed atom write receipt holds content at the row's identity: the extractor wrote it and it is
 * unedited since. A receipt an activation admitted that never happened is no evidence (its atom is an orphan candidate).
 */
async function receiptEvidence(engine: BrainEngine, sourceId: string, rows: readonly { key: string; identityHash: string }[]): Promise<Set<string>> {
  if (!rows.length) return new Set();
  const receipts = await engine.executeRaw<{ slug: string; content: string }>(
    `SELECT r.slug, r.intent->>'content' AS content FROM persistence_requests r
      WHERE r.source_id=$1 AND r.slug=ANY($2::text[]) AND r.state='committed' AND r.intent->>'kind'='managed_atom_page' AND r.intent ? 'content'
        AND (r.intent->>'activationId' IS NULL OR EXISTS (SELECT 1 FROM derived_generation_activations a WHERE a.id=r.intent->>'activationId' AND a.state='activated'))`,
    [sourceId, rows.map(row => row.key)]);
  const wanted = new Map(rows.map(row => [row.key, row.identityHash]));
  return new Set(receipts.filter(receipt => markdownItem(receipt.slug, receipt.content).identityHash === wanted.get(receipt.slug)).map(receipt => receipt.slug));
}

/** True when at least one candidate slug is a live unedited recorded or provenance-verified inline atom of `key`. */
export async function hasRetirableAtomCandidate(engine: BrainEngine, key: GenerationKey, slugs: readonly string[]): Promise<boolean> {
  if (!slugs.length) return false;
  const [live, rows, eligible] = await Promise.all([
    readLiveGenerationRow(engine.executeRaw.bind(engine), key),
    atomGenerationAdapter.readItems(engine, key, slugs),
    readAtomAutoRetireEligible(engine.executeRaw.bind(engine), key.sourceId, slugs),
  ]);
  const recorded = new Map(live?.items.map(item => [item.item_key, item.identity_hash]) ?? []);
  if (slugs.some(slug => {
    const row = rows.get(slug);
    return Boolean(row?.live && row.owned && !row.segmented && eligible.has(slug) && recorded.get(slug) === row.identityHash);
  })) return true;
  const unrecorded = slugs.map(slug => rows.get(slug)).filter((row): row is NonNullable<typeof row> =>
    Boolean(row?.live && row.owned && !row.segmented && eligible.has(row.key) && !recorded.has(row.key)));
  if (!unrecorded.length) return false;
  const evidence = await atomGenerationAdapter.legacyEvidence(engine, key, unrecorded, { includeWriteOrigin: true });
  return unrecorded.some(row => evidence.has(row.key));
}

export async function readAtomInput(engine: BrainEngine, key: GenerationKey): Promise<InputState | null> {
  return atomGenerationAdapter.readInput(engine, key, undefined);
}
