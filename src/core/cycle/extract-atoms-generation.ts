/**
 * GBRA-161: how extract_atoms maps its items onto atom generations (generations/adapters/atoms.ts): each item's key and
 * adapter context, the unmanaged one-transaction publication, and the transcript keys (root label plus root-relative
 * path, with the rename map) and slugs. Peeled out of extract-atoms.ts (module-size ratchet).
 */
import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import { isAvailable } from '../ai/gateway.ts';
import { ATOM_KIND, atomGenerationAdapter, atomOwnerKey, atomPagePin, readAtomInput, TRANSCRIPT_KEY_PREFIX, type AtomGenerationContext } from '../generations/adapters/atoms.ts';
import { atomOriginPin, publishManagedAtomGeneration, type AtomOrigin, type ManagedAtomSession } from '../persistence/atom-maintenance.ts';
import { isExtractorOwnedAtom, isUserDeletedTombstone, readTranscriptGenerationOwnership } from '../persistence/atom-preservation.ts';
import type { Visibility } from '../search/private-visibility.ts';
import { OperationError } from '../ops/contract.ts';
import { ATOM_RETIRED_BY_EXTRACT, type DerivedRetiredBy } from '../persistence/derived-retirement-hold.ts';
import { ATOM_NOT_USER_CURATED_SQL } from '../engine-sql/derived-generations.ts';
import { markdownItem, pageIdentityHashesIgnoringVisibility } from '../generations/adapters/page.ts';
import type { GenerationKey, InputState } from '../generations/contract.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { publishGeneration } from '../generations/publish.ts';
import { originGone } from '../generations/proofs.ts';
import { throwIfAborted } from '../abort-check.ts';
import type { ExtractAtomsItem } from './extract-atoms-input.ts';
import { renamedOriginSlugs, withdrawnQuoteAtomCandidates, type WithdrawnQuoteAtomCandidate } from './extract-atoms-page-state.ts';
import { relativeEscapesRoot } from '../path-confine.ts';

/**
 * GBRA-161: one unmanaged item's atoms, their provenance edges (#3961, #4733), the completion flip (source_hash, #4148)
 * and the versioned retirement of the atoms this extraction no longer produced (C-14) publish as one generation in one
 * transaction (#5575 I2/B3: gated and stamped at the origin's taint inside the adapter). #6503: a cut item publishes
 * additively, stays provisional (`pending:<hash>`) and retires nothing. A held result changes nothing and is logged.
 */
export async function publishUnmanagedAtoms(engine: BrainEngine, sourceId: string, item: ExtractAtomsItem, atoms: ReadonlyArray<{ slug: string; content: string }>,
  links: LinkBatchInput[], opts: { partial: boolean; runId: string; originLabel: string; embed?: boolean; requestedVisibility?: Visibility; writeOriginEvidenceKeys?: readonly string[]; retireExpect?: Readonly<Record<string, string>>; minFloorBase?: number }) {
  const { key, context, locator } = atomGenerationOrigin(sourceId, item);
  context.links = links;
  context.embed = opts.embed !== false && isAvailable('embedding'); // #9820: a batch pickup spends nothing new; the embedding backfill embeds its atoms
  if (opts.requestedVisibility) context.requestedVisibility = opts.requestedVisibility;
  const outcome = await publishGeneration(engine, atomGenerationAdapter, { key, items: atoms.map(atom => markdownItem(atom.slug, atom.content)),
    input: { pin: atomInputPin(item), size: Buffer.byteLength(item.content) }, partial: opts.partial, context, runId: opts.runId, locator,
    writeOriginEvidenceKeys: opts.writeOriginEvidenceKeys, retireExpect: opts.retireExpect, minFloorBase: opts.minFloorBase });
  for (const complete of context.postCommit ?? []) {
    await complete().catch(error => console.error(`[extract_atoms] ${opts.originLabel}: post-commit embedding failed (the embedding backfill retries it): ${error instanceof Error ? error.message : String(error)}`));
  }
  if (outcome.state === 'held') console.error(heldLine(opts.originLabel, key, outcome.reason));
  return outcome;
}

/**
 * GST-4020: retire, through each old key's generation, the atoms a page's earlier extraction left under a slug a rename
 * moved it from (renamedOriginSlugs: only a generation this same page produced, by the page id its pin carries). The page
 * is gone from that slug, so the old key's input is gone (`originGone`); a page since created there is held and left
 * live. It runs before the page's own publication, so a stop between the two leaves nothing old live. Returns the
 * retired slugs. GST-4061: each retirement expects the generation it was read at, so a generation another writer
 * published since refuses (generation_fenced) and the page stays offered; on a managed source (`managed`) the old
 * generation's managed atoms retire through the managed writer, as an approved retirement bound to their identities.
 */
export async function retireRenamedOriginAtoms(engine: BrainEngine, sourceId: string, item: { slug: string; identity?: { pageId: number } },
  opts: { runId: string; originLabel: string; signal?: AbortSignal; managed?: { session: ManagedAtomSession; origin: AtomOrigin; replacement?: { activationId?: string; generationKey?: GenerationKey; origin: AtomOrigin } } }): Promise<string[]> {
  const retired: string[] = [];
  if (!item.identity) return retired;
  for (const from of await renamedOriginSlugs(engine, sourceId, item.slug, item.identity.pageId, opts.managed !== undefined)) {
    throwIfAborted(opts.signal, 'extract_atoms');
    const key: GenerationKey = { kind: ATOM_KIND, sourceId, ownerKey: atomOwnerKey({ kind: 'page', slug: from.slug }) };
    if (opts.managed) {
      const slugs = (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='atom' AND deleted_at IS NULL
        AND frontmatter->>'source_slug'=$2 AND frontmatter->>'managed_extraction'='true' ORDER BY slug`, [sourceId, from.slug])).map(row => row.slug);
      retired.push(...await retireApprovedAtoms(engine, key, slugs, { retiredBy: ATOM_RETIRED_BY_EXTRACT, runId: opts.runId, expectedGeneration: from.generation,
        managed: { session: opts.managed.session, origin: { ...opts.managed.origin, locator: from.slug }, replacement: opts.managed.replacement } }));
      continue;
    }
    const outcome = await publishGeneration(engine, atomGenerationAdapter, { key, items: [], proof: originGone(), runId: opts.runId,
      expectedGeneration: from.generation, context: { postCommit: [] } });
    if (outcome.state === 'held') console.error(heldLine(opts.originLabel, key, outcome.reason));
    else retired.push(...outcome.retired);
  }
  return retired;
}

/**
 * GST-4061: what an empty complete rescan of a page retires before its completion (GBRA-161 D4: an empty answer retires
 * nothing on its own): atoms still named after a slug the page was renamed from, once the page is private (they carry
 * the visibility it had then), and the page's own atoms whose verified quote a world withdrawal since its last scan took
 * out of the input (withdrawnQuoteAtoms). Returns the retired slugs.
 */
/**
 * #10922: private renamed pages retire old world atoms BEFORE publishing the new generation so a publish failure or
 * hold never leaves private content visible under the old world slug (GST-4061). Non-private renamed pages publish
 * first and bind old-slug retirement to the new slug's activation/live generation so a held, failed, or deleted
 * replacement never leaves zero live atoms while accepted-pending batches still queue cleanup in order.
 */
export async function publishManagedAtomsWithRename(engine: BrainEngine, sourceId: string, item: ExtractAtomsItem,
  managedAtoms: ReadonlyArray<{ slug: string; content: string; links: LinkBatchInput[]; requestedVisibility?: string }>,
  opts: { session: ManagedAtomSession; origin: AtomOrigin; visibility: string; truncated: boolean; runId: string; originLabel: string; signal?: AbortSignal; promptContent?: string; omitRows?: ReadonlySet<number>; writeOriginEvidenceKeys?: readonly string[]; retireExpect?: Readonly<Record<string, string>>; minFloorBase?: number }) {
  const genOrigin = atomGenerationOrigin(sourceId, item);
  const retireOld = (replacement?: { activationId?: string; generationKey?: GenerationKey; origin: AtomOrigin }) =>
    item.kind === 'page' && !opts.truncated
      ? retireRenamedOriginAtoms(engine, sourceId, item, { runId: opts.runId, originLabel: opts.originLabel, signal: opts.signal,
          managed: { session: opts.session, origin: opts.origin, replacement } })
      : Promise.resolve([]);
  if (opts.visibility === 'private') await retireOld();
  let generation = await publishManagedAtomGeneration(engine, opts.session, opts.origin, [...managedAtoms],
    { ...genOrigin, content: item.content, runId: opts.runId, writeOriginEvidenceKeys: opts.writeOriginEvidenceKeys, retireExpect: opts.retireExpect, minFloorBase: opts.minFloorBase });
  if (generation.state === 'held') {
    if (item.kind === 'page' && !opts.truncated && opts.promptContent !== undefined) {
      const heldRet = await retireWithdrawnQuoteAtoms(engine, sourceId, item, opts.promptContent, { runId: opts.runId, originLabel: opts.originLabel, omitRows: opts.omitRows, managed: { session: opts.session, origin: opts.origin } });
      if (heldRet.retired.length && !heldRet.deferred) {
        const retryFloor = Math.max(opts.minFloorBase ?? 0, generation.heldOwned ?? 0) || undefined;
        generation = await publishManagedAtomGeneration(engine, opts.session, opts.origin, [...managedAtoms],
          { ...genOrigin, content: item.content, runId: opts.runId, minFloorBase: retryFloor });
      }
    }
    if (generation.state === 'held') {
      console.error(heldLine(opts.originLabel, genOrigin.key, generation.reason));
      return null;
    }
  }
  if (generation.mismatched?.length) return { receipts: generation.receipts, mismatched: generation.mismatched };
  if (opts.visibility !== 'private') {
    const replacement = generation.state === 'admitted' && generation.activationId
      ? { activationId: generation.activationId, origin: opts.origin }
      : { generationKey: genOrigin.key, origin: opts.origin };
    try {
      await retireOld(replacement);
    } catch (error) {
      if (error instanceof OperationError && error.code === 'revision_conflict') {
        console.error(`[extract_atoms] ${opts.originLabel}: kept renamed-origin atoms live because replacement was not ready (${error.message})`);
      } else {
        throw error;
      }
    }
  }
  return { receipts: generation.receipts, mismatched: [] as string[] };
}

export interface EmptyRescanRetirement {
  retired: string[];
  deferred: boolean;
  protected: string[];
}

/** Captures withdrawn-quote candidates once so ordinary non-empty publication can adopt/retire them in one fenced transaction. */
export async function withdrawnPublishHints(
  engine: BrainEngine, sourceId: string, item: Extract<ExtractAtomsItem, { kind: 'page' }>, promptContent: string, omitRows?: ReadonlySet<number>,
): Promise<{ writeOriginEvidenceKeys: string[]; retireExpect: Record<string, string> }> {
  const candidates = await withdrawnQuoteAtomCandidates(engine, sourceId, item, promptContent, omitRows);
  return {
    writeOriginEvidenceKeys: candidates.map(c => c.slug),
    retireExpect: Object.fromEntries(candidates.map(c => [c.slug, c.identityHash])),
  };
}

/** True when a live extractor-owned atom has user/owner edits, curation marks (tier/pin/tags/takes/facts/timeline), cleared derive:atoms origin, or live-generation hash drift. */
export async function isUserEditedExistingAtom(
  engine: BrainEngine, sourceId: string, sourcePageSlug: string, slug: string, snap: PageSnapshot,
): Promise<boolean> {
  const [meta] = await engine.executeRaw<{ channel: string | null; not_user_curated: boolean; had_extractor_version: boolean; live_hash: string | null }>(
    `SELECT p.write_origin->>'channel' AS channel,
            (${ATOM_NOT_USER_CURATED_SQL}) AS not_user_curated,
            EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = p.id AND v.write_origin->>'channel' = 'derive:atoms') AS had_extractor_version,
            (SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
              WHERE g.source_id = p.source_id AND g.kind = 'atom' AND g.owner_key = $3 AND g.state = 'live'
                AND i.item_key = p.slug AND i.action IN ('published', 'kept', 'adopted', 'revived') LIMIT 1) AS live_hash
       FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`,
    [sourceId, slug, atomOwnerKey({ kind: 'page', slug: sourcePageSlug })],
  );
  if (!meta) return false;
  if (!meta.not_user_curated) return true;
  if (meta.channel !== 'derive:atoms' && meta.had_extractor_version) return true;
  if (meta.live_hash !== null && !pageIdentityHashesIgnoringVisibility({ ...snap.page, tags: snap.tags }).includes(meta.live_hash)) return true;
  return false;
}

/** True when an existing atom is bound to `sourcePageSlug` or carries no source binding at all (pre-binding era). */
export function isCompatibleAtomBinding(frontmatter: unknown, sourcePageSlug: string): boolean {
  const fm = (frontmatter ?? {}) as Record<string, unknown>;
  return fm.source_slug === sourcePageSlug || (fm.source_slug == null && fm.source_path == null);
}

/** Finds a free or extractor-writable fallback slug when the primary atom slug is protected (user-edited or tombstone). */
export async function pickFallbackAtomSlug(
  engine: BrainEngine,
  sourceId: string,
  sourcePageSlug: string,
  mintSlug: (salt: string) => string,
): Promise<string> {
  for (let attempt = 1; attempt <= 32; attempt++) {
    const salt = attempt === 1 ? `extracted:${sourcePageSlug}` : `extracted:${attempt}:${sourcePageSlug}`;
    const candidate = mintSlug(salt);
    const snap = await engine.readPageSnapshot(candidate, { sourceId, includeDeleted: true });
    if (!snap) return candidate;
    const existing = snap.page;
    if (isUserDeletedTombstone(existing)) {
      if (existing.type === 'atom' && isExtractorOwnedAtom(candidate, existing.frontmatter) && isCompatibleAtomBinding(existing.frontmatter, sourcePageSlug)) {
        return candidate;
      }
      continue;
    }
    if (existing.type === 'atom' && isCompatibleAtomBinding(existing.frontmatter, sourcePageSlug)
      && isExtractorOwnedAtom(candidate, existing.frontmatter)
      && (existing.deleted_at || !await isUserEditedExistingAtom(engine, sourceId, sourcePageSlug, candidate, snap))) {
      return candidate;
    }
  }
  return mintSlug(`extracted:${Date.now()}:${sourcePageSlug}`);
}

/** Checks whether a held item can skip or must first retire proven withdrawn-quote atoms, preserving prior shrink-floor base. */
export async function checkHeldPageWithdrawals(
  engine: BrainEngine, sourceId: string, item: ExtractAtomsItem, promptContent: string,
  opts: { runId: string; originLabel: string; heldPin: string; omitRows?: ReadonlySet<number>; managed?: { session: ManagedAtomSession; origin: AtomOrigin }; atomFiles?: { write(written: string[], retired: string[]): Promise<void> } | null },
): Promise<{ action: 'skip' | 'defer' | 'continue'; minFloorBase?: number }> {
  if (item.kind !== 'page') return { action: 'skip' };
  const ownerKey = atomGenerationOrigin(sourceId, item).key.ownerKey;
  const [heldRow] = await engine.executeRaw<{ owned: string | null }>(
    `SELECT held_context->>'owned' AS owned FROM derived_generations
      WHERE source_id = $1 AND kind = 'atom' AND state = 'held' AND owner_key = $2 AND input_pin = $3`,
    [sourceId, ownerKey, opts.heldPin],
  );
  const ownedNum = heldRow?.owned != null ? Number(heldRow.owned) : NaN;
  const minFloorBase = Number.isFinite(ownedNum) && ownedNum > 0 ? ownedNum : undefined;
  const res = await retireWithdrawnQuoteAtoms(engine, sourceId, item, promptContent, opts);
  if (res.retired.length && !opts.managed) await opts.atomFiles?.write([], res.retired);
  if (res.deferred) return { action: 'defer' };
  if (res.retired.length) return { action: 'continue', minFloorBase };
  await engine.executeRaw(
    `UPDATE derived_generations SET updated_at = GREATEST(updated_at, COALESCE($4::timestamptz, clock_timestamp()))
      WHERE source_id = $1 AND kind = 'atom' AND state = 'held' AND owner_key = $2 AND input_pin = $3`,
    [sourceId, ownerKey, opts.heldPin, item.readAt ?? null],
  );
  return { action: 'skip' };
}

export async function retireWithdrawnQuoteAtoms(
  engine: BrainEngine,
  sourceId: string,
  item: Extract<ExtractAtomsItem, { kind: 'page' }>,
  promptContent: string,
  opts: {
    runId: string;
    originLabel: string;
    omitRows?: ReadonlySet<number>;
    excludeSlugs?: ReadonlySet<string>;
    managed?: { session: ManagedAtomSession; origin: AtomOrigin };
  },
): Promise<EmptyRescanRetirement> {
  const quoted = (await withdrawnQuoteAtomCandidates(engine, sourceId, item, promptContent, opts.omitRows))
    .filter(candidate => !opts.excludeSlugs?.has(candidate.slug));
  const expectedInput: InputState = {
    pin: opts.managed ? atomOriginPin(opts.managed.origin) : atomInputPin(item),
    size: Buffer.byteLength(item.content),
  };
  const outcome = await retireApprovedAtomCandidates(engine, atomGenerationOrigin(sourceId, item).key, quoted,
    { retiredBy: ATOM_RETIRED_BY_EXTRACT, runId: opts.runId, input: expectedInput, managed: opts.managed });
  if (outcome.protected.length) {
    console.error(`[extract_atoms] ${opts.originLabel}: kept ${outcome.protected.length} protected atom(s) referencing withdrawn text (${outcome.protected.join(', ')})`);
  }
  return outcome;
}

export async function retireOnEmptyRescan(engine: BrainEngine, sourceId: string, item: Extract<ExtractAtomsItem, { kind: 'page' }>, promptContent: string,
  visibility: string, opts: { runId: string; originLabel: string; signal?: AbortSignal; omitRows?: ReadonlySet<number>; managed?: { session: ManagedAtomSession; origin: AtomOrigin } }): Promise<EmptyRescanRetirement> {
  const retired = visibility === 'private' ? await retireRenamedOriginAtoms(engine, sourceId, item, opts) : [];
  const quotedOutcome = await retireWithdrawnQuoteAtoms(engine, sourceId, item, promptContent, opts);
  retired.push(...quotedOutcome.retired);
  return { retired, deferred: quotedOutcome.deferred, protected: quotedOutcome.protected };
}

/**
 * Retire pre-selected atom candidates bound to the `identityHash` captured at selection time (never re-read before
 * planning) and fenced to the extraction's `input` pin. Requires database-verified extractor provenance
 * (`requireEvidence: true`) so hand-written, user-edited, or owner-curated atoms are kept; any live candidate whose
 * identity changed before lock/admission or whose origin pin moved is marked `deferred` so the page retries next run.
 */
export async function retireApprovedAtomCandidates(
  engine: BrainEngine,
  key: GenerationKey,
  candidates: readonly WithdrawnQuoteAtomCandidate[],
  opts: {
    retiredBy: DerivedRetiredBy;
    runId: string;
    input?: InputState | null;
    expectedGeneration?: number;
    managed?: { session: ManagedAtomSession; origin: AtomOrigin; replacement?: { activationId?: string; generationKey?: GenerationKey; origin: AtomOrigin } };
  },
): Promise<EmptyRescanRetirement> {
  if (!candidates.length) return { retired: [], deferred: false, protected: [] };
  const slugs = candidates.map(candidate => candidate.slug);
  const candidateSet = new Set(slugs);
  const expect = Object.fromEntries(candidates.map(candidate => [candidate.slug, candidate.identityHash]));
  const approved = { retire: slugs, retiredBy: opts.retiredBy, expect, requireEvidence: true };
  try {
    if (opts.managed) {
      const outcome = await publishManagedAtomGeneration(engine, opts.managed.session, opts.managed.origin, [],
        { key, content: null, input: opts.input, approved, runId: opts.runId, expectedGeneration: opts.expectedGeneration, replacement: opts.managed.replacement });
      if (outcome.state === 'held') return { retired: [], deferred: true, protected: [] };
      const mismatched = outcome.mismatched ?? [];
      const protectedCandidates = (outcome.protected ?? []).filter(slug => candidateSet.has(slug));
      if (outcome.state === 'admitted') {
        const allCommitted = outcome.receipts.every(receipt => receipt.state === 'committed');
        return { retired: allCommitted ? outcome.retired : [], deferred: !allCommitted || mismatched.length > 0, protected: protectedCandidates };
      }
      return { retired: [], deferred: mismatched.length > 0, protected: protectedCandidates };
    }
    const outcome = await publishGeneration(engine, atomGenerationAdapter, { key, items: [], input: opts.input ?? await readAtomInput(engine, key), approved,
      runId: opts.runId, expectedGeneration: opts.expectedGeneration, context: { postCommit: [] } });
    if (outcome.state === 'held') return { retired: [], deferred: true, protected: [] };
    const mismatched = outcome.mismatched ?? [];
    const protectedCandidates = outcome.protected.filter(slug => candidateSet.has(slug));
    const retired = outcome.state === 'published' ? outcome.retired : [];
    return { retired, deferred: mismatched.length > 0, protected: protectedCandidates };
  } catch (err) {
    if (err instanceof OperationError && (err.code === 'generation_live_conflict' || err.code === 'generation_fenced'
      || err.code === 'page_identity_changed' || err.code === 'revision_conflict')) {
      return { retired: [], deferred: true, protected: [] };
    }
    throw err;
  }
}

/**
 * GST-4061: retire exactly `slugs` from `key`'s live generation as an approved retirement (no floor or valve), each bound
 * to the identity it has now; atoms that are not live items of the key are left alone. A managed source admits it
 * through the managed writer (`managed`). `expectedGeneration` refuses a generation published since the caller read it
 * (generation_fenced). Returns the retired slugs.
 */
export async function retireApprovedAtoms(engine: BrainEngine, key: GenerationKey, slugs: readonly string[],
  opts: { retiredBy: DerivedRetiredBy; runId: string; expectedGeneration?: number; managed?: { session: ManagedAtomSession; origin: AtomOrigin; replacement?: { activationId?: string; generationKey?: GenerationKey; origin: AtomOrigin } } }): Promise<string[]> {
  if (!slugs.length) return [];
  const rows = await atomGenerationAdapter.readItems(engine, key, slugs);
  const live = slugs.filter(slug => rows.get(slug)?.live);
  if (!live.length) return [];
  const approved = { retire: live, retiredBy: opts.retiredBy, expect: Object.fromEntries(live.map(slug => [slug, rows.get(slug)!.identityHash])) };
  if (opts.managed) {
    const outcome = await publishManagedAtomGeneration(engine, opts.managed.session, opts.managed.origin, [],
      { key, content: null, approved, runId: opts.runId, expectedGeneration: opts.expectedGeneration, replacement: opts.managed.replacement });
    return outcome.state === 'admitted' && outcome.receipts.every(receipt => receipt.state === 'committed') ? outcome.retired : [];
  }
  const outcome = await publishGeneration(engine, atomGenerationAdapter, { key, items: [], input: await readAtomInput(engine, key), approved,
    runId: opts.runId, expectedGeneration: opts.expectedGeneration, context: { postCommit: [] } });
  return outcome.state === 'published' ? outcome.retired : [];
}

/** GBRA-161: the input pin an unmanaged item was read at (a page's is bound to its row and revision, see atomPagePin). */
export function atomInputPin(item: ExtractAtomsItem): string {
  return item.kind === 'page' ? atomPagePin(item.contentHash, item.identity) : item.contentHash;
}

/**
 * GBRA-161: the generation key of one item and the context its adapter reads (a transcript's input is not in the
 * database). A transcript's key is its root label and root-relative path (resolveTranscriptKeys), or its path when the
 * caller named no root.
 */
export function atomGenerationOrigin(sourceId: string, item: ExtractAtomsItem): { key: GenerationKey; context: AtomGenerationContext; locator?: string } {
  if (item.kind === 'page') return { key: { kind: ATOM_KIND, sourceId, ownerKey: atomOwnerKey({ kind: 'page', slug: item.slug }) }, context: { postCommit: [] } };
  return { key: { kind: ATOM_KIND, sourceId, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: item.transcriptKey ?? item.filePath }) }, locator: item.filePath,
    context: { postCommit: [], locator: item.filePath, transcriptInput: { pin: item.contentHash, size: Buffer.byteLength(item.content) } } };
}

export const heldLine = (originLabel: string, key: GenerationKey, reason: string) =>
  `[extract_atoms] ${originLabel}: result held (${reason}); the previous atoms stay live. Preview: gbrain repair generations --kind ${ATOM_KIND} --mode release-held --key ${key.ownerKey} --source ${key.sourceId}`;

/** GBRA-161 PR 1b: the corpus root a discovered transcript lies under, with the label its key carries. */
export function transcriptRoot(filePath: string, corpusDir: string, meetingDir: string | undefined): { path: string; label: string } {
  const inside = (dir: string) => { const rel = relative(resolve(dir), resolve(filePath)); return rel !== '' && !relativeEscapesRoot(rel); };
  return meetingDir && inside(meetingDir) && !(inside(corpusDir) && resolve(corpusDir).length > resolve(meetingDir).length)
    ? { path: meetingDir, label: 'meetings' } : { path: corpusDir, label: 'corpus' };
}

/**
 * GBRA-161 PR 1b (Eng r3 F1): each transcript's generation key: its root label and path relative to that root, never its
 * basename or content hash, so two files of one name in two folders never share a key. A file a live generation names as
 * its locator keeps that generation's key (the rename map). A file whose key has no live generation but whose content
 * equals the input of a live transcript generation whose file is gone was moved: it keeps that key, and the generation's
 * locator follows it (recorded even when the unchanged file is not extracted again). `kind`: the ledger kind whose live
 * generations hold the rename map (atoms by default; synthesis keys its outputs the same way, GBRA-161 PR 4).
 */
export async function resolveTranscriptKeys(engine: BrainEngine, sourceId: string, transcripts: ReadonlyArray<{ filePath: string; contentHash: string; root?: { path: string; label: string } }>,
  dryRun: boolean, kind: string = ATOM_KIND): Promise<Map<string, string>> {
  const own = new Map(transcripts.map(t => [t.filePath, t.root ? `${t.root.label}/${relative(resolve(t.root.path), resolve(t.filePath)).split(sep).join('/')}` : t.filePath]));
  if (!transcripts.length) return own;
  const live = await engine.executeRaw<{ id: number; owner_key: string; locator: string | null; input_pin: string | null }>(
    `SELECT id, owner_key, locator, input_pin FROM derived_generations WHERE source_id=$1 AND kind=$2 AND state='live' AND owner_key LIKE $3`,
    [sourceId, kind, `${TRANSCRIPT_KEY_PREFIX}%`]);
  const located = new Set<string>();
  for (const t of transcripts) {
    const at = live.find(row => row.locator === t.filePath);
    if (at) { own.set(t.filePath, at.owner_key.slice(TRANSCRIPT_KEY_PREFIX.length)); located.add(t.filePath); }
  }
  const claimed = new Set([...own.values()].map(key => `${TRANSCRIPT_KEY_PREFIX}${key}`).filter(key => live.some(row => row.owner_key === key)));
  for (const t of transcripts) {
    if (located.has(t.filePath) || claimed.has(`${TRANSCRIPT_KEY_PREFIX}${own.get(t.filePath)}`)) continue;
    const moved = live.find(row => !claimed.has(row.owner_key) && row.input_pin === t.contentHash && row.locator && row.locator !== t.filePath && !existsSync(row.locator));
    if (!moved) continue;
    claimed.add(moved.owner_key);
    own.set(t.filePath, moved.owner_key.slice(TRANSCRIPT_KEY_PREFIX.length));
    if (!dryRun) await engine.executeRaw('UPDATE derived_generations SET locator=$2, updated_at=now() WHERE id=$1', [moved.id, t.filePath]);
  }
  return own;
}

/**
 * GBRA-161 PR 1b: a transcript atom's slug. The title-and-date slug, unless a live atom of another transcript already
 * holds it (two files of one name in two folders extract the same title): then the slug folds in the transcript's key.
 */
export async function resolveTranscriptAtomSlug(engine: BrainEngine, sourceId: string, title: string, item: { filePath: string; transcriptKey?: string },
  undatedDate: string, atomSlug: (title: string, srcRef: string, sourcePageSlug: string | undefined, undatedDate: string) => string): Promise<string> {
  const legacy = atomSlug(title, item.filePath, undefined, undatedDate);
  const disambiguated = atomSlug(title, item.filePath, item.transcriptKey ?? item.filePath, undatedDate);
  const [held] = await engine.executeRaw<{ type: string; deleted_at: Date | string | null; frontmatter: Record<string, unknown> | null }>(
    `SELECT type, deleted_at, frontmatter FROM pages WHERE source_id=$1 AND slug=$2`, [sourceId, legacy]);
  if (!held) return legacy;
  const fm = typeof held.frontmatter === 'string' ? JSON.parse(held.frontmatter) as Record<string, unknown> : (held.frontmatter ?? {});
  const sourcePath = typeof fm.source_path === 'string' ? fm.source_path : null;
  const sameTranscript = async (): Promise<boolean> => {
    if (sourcePath === null) return false;
    const owned = await readTranscriptGenerationOwnership(
      engine,
      { sourceId, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: item.transcriptKey ?? item.filePath }) },
      undefined,
      [legacy],
    );
    if (owned.foreignLiveItemKeys.has(legacy)) return false;
    return sourcePath === item.filePath || owned.locators.includes(sourcePath) || owned.itemKeys.has(legacy);
  };
  if (isUserDeletedTombstone({ deleted_at: held.deleted_at, frontmatter: fm })) {
    if (held.type === 'atom' && fm.source_slug == null && isExtractorOwnedAtom(legacy, fm) && (await sameTranscript() || !sourcePath)) {
      return legacy;
    }
    return disambiguated;
  }
  if (held.type !== 'atom' || fm.source_slug != null || !isExtractorOwnedAtom(legacy, fm)) return disambiguated;
  return (!sourcePath && !held.deleted_at) || await sameTranscript() ? legacy : disambiguated;
}

/**
 * #10270: a page whose complete read already has a held result for its current input pin and the current policy (the
 * hold ids `currentHoldIds` returns, bound at `placeholder`) is skipped by the phase (`heldForInput`), so discovery and
 * the backlog leave it out too; doctor's `generation_held` lists it with its release.
 */
export function heldAtomInputExclusionSql(placeholder: string): string {
  return `AND NOT EXISTS (SELECT 1 FROM derived_generations dg
        WHERE dg.source_id = p.source_id AND dg.kind = 'atom' AND dg.state = 'held' AND dg.owner_key = 'source_slug:' || p.slug
          AND dg.hold_id = ANY(${placeholder}::text[]) AND COALESCE(dg.held_context->>'partial', 'false') <> 'true'
          AND dg.input_pin IN (p.content_hash, p.content_hash || ':' || p.id::text || ':' || p.knowledge_revision::text)
          AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w
            WHERE w.source_id = p.source_id AND w.visibility = 'world' AND w.subject IN ('*', p.slug)
              AND w.withdrawn_at > dg.updated_at))`;
}
