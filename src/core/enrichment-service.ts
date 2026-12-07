/**
 * Enrichment as a global service.
 *
 * Shared library callable from any ingest pathway. Handles the brain CRUD
 * for entity enrichment: check brain, create/update page, backlink, timeline.
 *
 * External API enrichment (people data APIs, professional networks) remains
 * agent-orchestrated per the enrich skill file. This library handles the
 * brain-side operations.
 *
 * Entity mention counts are derived from engine.searchKeyword() on the
 * existing data (clamped to 100 results). Source tracking derives from
 * page type/slug prefix since SearchResult has no metadata.skill field.
 */

import type { BrainEngine } from './engine.ts';
import type { OperationContext } from './ops/contract.ts';
import { OperationError, opError } from './ops/contract.ts';
import { waitForCapacity } from './backoff.ts';
import { quarantineMarkers } from './extraction-review.ts';
import { SLUG_WORD_CHARS, SLUG_VARIATION_SELECTORS_RE } from './cjk.ts';
import { createHash } from 'node:crypto';
import { portableSegment, RESERVED_DEVICE_NAME, segmentByteBudget, truncateUtf8 } from './portable-slug.ts';
// #3994: created stubs route through serializeMarkdown + importFromContent
// (the same parse→chunk→embed pipeline put_page uses) instead of a bare
// engine.putPage, so fresh entity pages land in the retrieval surface
// (content_chunks + embeddings) — the #2163 concept-page precedent.
import { serializeMarkdown } from './markdown.ts';
import { EntityCreateRaced, existingEntityTarget, onWrittenStub, stubPlanSource, stubWriteAuthorityRead, writeEntityStub, type WrittenStub } from './enrichment-stub-write.ts';
// #4222: shared generic-token reject list — same list gates the by-mention
// gazetteer and drives the junk_entity_hubs doctor check.
import { isJunkEntityName } from './entity-name-quality.ts';
import { validateSlug } from './utils.ts';
import { followRetirement } from './entities/resolve.ts';
import { confirmedCoMembers } from './entity-identity.ts';
import type { SearchResult } from './types.ts';
import { maintenanceTransaction } from './persistence/attribution.ts';
import { managedPersistenceEnabled } from './persistence/ownership.ts';
import { remoteReadPolicySql, remoteTargetHidden, remoteTargetUnreadable, authorizePageVisibility } from './persistence/page-visibility.ts';
import { CHECK_FAILURES } from './enrichment-stub-write.ts';
import { resolveExcludePrivatePages } from './search/private-visibility.ts';
import { assertUnmanagedCanonicalWriter } from './persistence/maintenance.ts';
import { deriveTrust, lowerDerivedPageIn, lowerToDerivedTier, type TaintRef } from './trust/taint.ts';
import type { WriteAuthority } from './persistence/model.ts';
import { derivedGateConfig, derivedGateInput, recordTimelineFlag, timelineRowAllowed } from './trust/derived-gate.ts';
import { assessTimelineForGate } from './write-gate.ts';
import { renderTimelineEntry, spliceTimelineBlock } from './timeline-write-through.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EnrichmentRequest {
  entityName: string;
  entityType: 'person' | 'company';
  context: string;
  sourceSlug: string;
  tier?: 1 | 2 | 3;
}

/**
 * Trust options for the enrichment write path (issue #160).
 *
 * `trusted: true` — the input text comes from the machine owner via the
 * trusted local CLI (ctx.remote === false) AND the caller passed an explicit
 * opt-in flag. Stubs write direct as authoritative entity pages.
 *
 * Anything else (undefined, false, absent) is UNTRUSTED — fail-closed,
 * mirroring the OperationContext.remote invariant ("anything not strictly
 * false is remote"). Created stubs land in the quarantine lane: frontmatter
 * `provenance: 'auto-extracted'` + `status: 'unverified'`. They are excluded
 * from authoritative retrieval boosts and wait in the review queue
 * (`extraction_pending` / `extraction_review` ops) until the owner promotes
 * or rejects them.
 */
export interface EnrichmentTrustOptions {
  trusted?: boolean;
  /** Source to read/write in (multi-source brains). Omitted → engine default. */
  sourceId?: string;
  /** #6262: the caller's context; on a managed brain every write goes through the coordinator under its authority. */
  ctx?: OperationContext;
  /** GBRA-431: the source page exists but the remote caller cannot read it, so it is treated exactly as a missing page (no taint read from it, no backlink to it). */
  sourceHidden?: boolean;
  /**
   * secrets.on_write redacted the source slug, so the stored slug is its redacted spelling, which names no page: no
   * backlink is made to it, and its timeline entry carries no link. `pageId` is the page the caller's own slug names
   * when the caller may read it (that page's trust passes on, read by id so its slug is never stored), else null.
   */
  sourceRedacted?: { pageId: number | null };
}

/** The source page whose trust a stub and its timeline entry restate: by id when its slug was redacted (sourceRedacted). */
function sourceTaintRef(sourceId: string, request: EnrichmentRequest, opts?: EnrichmentTrustOptions): TaintRef {
  const pageId = opts?.sourceRedacted?.pageId;
  if (pageId != null) return { table: 'pages', id: pageId };
  return { table: 'pages', sourceId, slug: request.sourceSlug, hidden: opts?.sourceHidden === true || opts?.sourceRedacted !== undefined };
}

/** Whether the stored source slug may take a backlink: not when the caller cannot read the page, or its slug was redacted. */
const sourceUnlinkable = (opts?: EnrichmentTrustOptions) => opts?.sourceHidden === true || opts?.sourceRedacted !== undefined;

/**
 * MF1: whether a managed entity's timeline bullet may carry the `[source](source)` link markup. A source page the caller
 * cannot read answers as a missing one, and a missing one answers as a hidden one: both leave the markup out, so the
 * member-visible timelines a hidden source and a missing source store are identical (the publication derives no edge
 * from either). Unlinkable at the plan as before; otherwise the source page must be one the caller can read live.
 */
async function managedSourceLinked(engine: BrainEngine, ctx: OperationContext, sourceId: string,
  request: EnrichmentRequest, opts?: EnrichmentTrustOptions): Promise<boolean> {
  if (sourceUnlinkable(opts)) return false;
  return !await remoteTargetUnreadable(engine, ctx.remote, sourceId, request.sourceSlug);
}

export interface EnrichmentResult {
  slug: string;
  action: 'created' | 'updated' | 'skipped';
  /** True when the created stub landed in the quarantine lane (issue #160). */
  quarantined?: boolean;
  /**
   * Why nothing was written: the page is retired and its superseded_by / merged_into chain has no live target (B-9),
   * or both this entity's slug and its hash-tagged slug hold pages that name another entity.
   */
  skipped_reason?: 'retired_page_unfollowable' | 'entity_slug_taken' | 'page_not_found';
  tier: 1 | 2 | 3;
  backlinkCreated: boolean;
  timelineAdded: boolean;
  mentionCount: number;
  mentionSources: string[];
  suggestedTier: 1 | 2 | 3;
  tierEscalated: boolean;
}

// ---------------------------------------------------------------------------
// Entity naming utilities
// ---------------------------------------------------------------------------

// Keep-set mirrors sync.ts:slugifySegment (single grammar, see cjk.ts
// docstring) so an entity minted here and a file synced under brain/people/
// never diverge on what counts as a slug character.
const SLUGIFY_ENTITY_KEEP_RE = new RegExp(`[^${SLUG_WORD_CHARS}]`, 'gu');

/**
 * Convert an entity name to a URL-safe slug.
 *
 * Was ASCII-only ([a-z0-9]), which silently dropped every non-Latin
 * character — Cyrillic/CJK/Arabic/etc. names slugified to '' or a bare
 * '-', producing empty or colliding people/companies slugs. Now mirrors
 * sync.ts:slugifySegment's Unicode-aware keep-set: strip Latin accents to
 * their base letter (fold, don't drop), keep every script's own letters
 * as-is (Cyrillic, CJK, Devanagari, …). A name that slugifies to a Windows
 * reserved device name gets the entity type as a suffix (`Con` →
 * `people/con-person`) and an over-long one is cut to the file-name budget
 * and tagged with a hash of its full slug (portable-slug.ts), so a stub is
 * always a page export and write-through can store and two long names sharing
 * a prefix keep separate pages; a page an older brain created as `people/con`
 * is still found through the legacy-slug lookup in enrichEntity.
 */
export function slugifyEntity(name: string, type: 'person' | 'company'): string {
  return `${type === 'person' ? 'people' : 'companies'}/${entitySegment(entitySlugBase(name), type, false)}`;
}

/** The full slug segment a name maps to before portability escaping: the identity two names share when it is equal. */
function entitySlugBase(name: string): string {
  return name
    .replace(/['‘’]/g, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .normalize('NFC')
    .replace(SLUG_VARIATION_SELECTORS_RE, '')
    .toLowerCase()
    .replace(SLUGIFY_ENTITY_KEEP_RE, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The portable file name for a slug base: a reserved name gets the entity type
 * as a suffix, and a name over the budget (or any name when `tagged`) ends in
 * the first 8 hex digits of the base's SHA-256, cut to fit before the tag.
 */
function entitySegment(base: string, type: 'person' | 'company', tagged: boolean): string {
  const renamed = base.replace(RESERVED_DEVICE_NAME, name => `${name}-${type}`);
  const budget = segmentByteBudget(true);
  if (!tagged && Buffer.byteLength(renamed) <= budget) return renamed;
  const tag = createHash('sha256').update(base).digest('hex').slice(0, 8);
  return `${truncateUtf8(renamed, budget - tag.length - 1).replace(/[-._:]+$/, '')}-${tag}`;
}

/**
 * The slug the pre-Unicode slugifier produced for the same name (ASCII only:
 * every non-[a-z0-9] run became '-'). Kept so enrichment can find entity pages
 * that existing brains created before slugifyEntity learned other scripts,
 * instead of minting a second page for the same entity.
 */
export function legacyAsciiEntitySlug(name: string, type: 'person' | 'company'): string {
  const slug = name
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefix = type === 'person' ? 'people' : 'companies';
  return `${prefix}/${slug}`;
}

/** Get the brain page path for an entity. */
export function entityPagePath(name: string, type: 'person' | 'company'): string {
  return slugifyEntity(name, type);
}

// ---------------------------------------------------------------------------
// Core enrichment
// ---------------------------------------------------------------------------

/**
 * Enrich a single entity: check brain, create/update, backlink, timeline.
 * Uses searchKeyword to count mentions and derive source skills.
 */
export async function enrichEntity(
  engine: BrainEngine,
  request: EnrichmentRequest,
  opts?: EnrichmentTrustOptions,
): Promise<EnrichmentResult> {
  const step = await planEntity(engine, request, opts);
  if (!('managed' in step)) return step;
  const [written] = await writeManagedEntities(engine, [step]);
  if ('error' in written!) throw written.error;
  return written!;
}

/**
 * G6: a managed entity's one page write, planned before it is submitted: a new stub (its first timeline bullet inside
 * its markdown when the gate allows the row outright) or the bullet for an existing page. A stub whose bullet the gate
 * flags takes the bullet as a second write (add_timeline_entry records the flag). `result` is the reply before the write.
 */
interface ManagedEntity {
  managed: true;
  result: EnrichmentResult;
  ctx: OperationContext;
  derivation: Awaited<ReturnType<typeof deriveTrust>>;
  sourceId: string;
  sourceSlug: string;
  /** False when the source slug was redacted: its timeline entry carries no link, so the publication derives no backlink. */
  sourceLinked: boolean;
  stub: { frontmatter: Record<string, unknown>; content: string; type: 'person' | 'company'; title: string } | null;
  entry: { date: string; summary: string; source: string } | null;
  /** The stub's markdown carries the bullet (the page add_timeline_entry would have left after it). */
  inline: boolean;
}

/**
 * Everything enrichEntity decides and, on an unmanaged brain, writes; a managed entity comes back as its planned write.
 * A stub whose slug a page took while the call ran (EntityCreateRaced) is never planned again inside the call, so no
 * second try runs on a source or grant that changed meanwhile: the name skips as not found for a remote caller and
 * refuses with the conflict for a local one, and the caller runs the whole call again.
 */
async function planEntity(engine: BrainEngine, request: EnrichmentRequest, opts?: EnrichmentTrustOptions): Promise<EnrichmentResult | ManagedEntity> {
  try { return await planEntityOnce(engine, request, opts); } catch (e) {
    if (!(e instanceof EntityCreateRaced)) throw e;
    if (opts?.ctx && opts.ctx.remote !== false && e.skip) return e.skip as EnrichmentResult;
    throw opError('revision_conflict', `A page appeared at ${request.entityName}'s slug while extract_entities ran; nothing was written for it.`,
      'Read the page that holds the slug now, then run extract_entities again.');
  }
}

async function planEntityOnce(
  engine: BrainEngine,
  request: EnrichmentRequest,
  opts?: EnrichmentTrustOptions,
): Promise<EnrichmentResult | ManagedEntity> {
  const base = entitySlugBase(request.entityName);
  const prefix = request.entityType === 'person' ? 'people' : 'companies';
  const candidateSlug = `${prefix}/${entitySegment(base, request.entityType, false)}`;
  const sourceId = opts?.sourceId ?? 'default';
  // Read before any slug is resolved: a stub write refuses if the source was replaced after the call planned on it.
  const plannedIncarnation = await stubPlanSource(engine, opts?.ctx, sourceId);
  let slug = await engine.resolveSlugWithAlias(candidateSlug, sourceId);
  // Fail-closed: only an explicit `trusted: true` writes authoritative pages.
  const trusted = opts?.trusted === true;
  const scope = opts?.sourceId ? { sourceId: opts.sourceId } : undefined;
  // #5575 I2: a stub and its timeline row restate the source page's mention, so they carry its taint (capped at agent_written).
  const derivation = await deriveTrust(engine, [sourceTaintRef(sourceId, request, opts)], { channel: 'derive:enrichment' });
  const ctx = opts?.ctx;
  // #6262: a managed brain refuses direct writes, so each one goes through the coordinator under the caller's authority.
  const managedBrain = await managedPersistenceEnabled(engine);
  const managed = ctx !== undefined && managedBrain;
  // G6: the direct branch below writes the database first (and falls back to a raw page write), so a git-canonical source refuses here.
  if (!managedBrain) await assertUnmanagedCanonicalWriter(engine, 'extract_entities', { sourceId });
  // 1. Count existing mentions for tier auto-escalation
  // GBRA-431: a remote caller's count covers only the pages it can read.
  // Count once: a trusted caller counts the mentions of every member of the entity's confirmed duplicate group, each page once.
  const remoteCaller = ctx !== undefined && ctx.remote !== false;
  const coMembers = remoteCaller ? [] : await confirmedCoMembers(engine, sourceId, slug).catch(() => []);
  const { mentionCount, mentionSources } = await countMentions(engine,
    [{ name: request.entityName, sourceId: opts?.sourceId }, ...coMembers.map(m => ({ name: m.title ?? '', sourceId: m.source_id }))],
    remoteCaller && await resolveExcludePrivatePages(engine, ctx.remote));

  // 2. Determine tier (auto-escalate based on mentions)
  const suggestedTier = suggestTier(mentionCount, mentionSources, request.context);
  const tier = request.tier || suggestedTier;
  const tierEscalated = suggestedTier < (request.tier || 3); // lower tier number = higher importance

  // 3. Check if entity page exists
  // GBRA-431: a remote caller never writes onto, or learns anything from, an entity page it cannot read. Each such page
  // met while resolving the slug is resolved as if neither it nor an alias to it existed: the name goes on to the
  // fallbacks a missing page reaches, under the slugs a missing page takes, so the reply, the refusal text and what the
  // call writes never depend on the hidden page or name its slug. A Rust brain's member read answers no page for a page
  // it hides, so the probe runs whether or not the read found a row.
  let hiddenSeen = false;
  const visible = async <P>(asked: string, resolved: string, read: (at: string) => Promise<P | null>): Promise<{ at: string; found: P | null }> => {
    // An alias whose page is hidden is as if it did not exist, so the name's own slug is read, as without the alias.
    for (const at of resolved === asked ? [asked] : [resolved, asked]) {
      if (ctx === undefined || ctx.remote === false) return { at, found: await read(at) };
      // The page used, its title included, must be the revision the visibility check judged: the page and its revision
      // come from one snapshot, and the revision is read again after the check. A page that changed between them is read
      // again; a page that keeps changing is treated as hidden. The engine's own page read still runs, so its refusals for
      // this caller stand (a seeded Rust store refuses it), and a page that read does not return is hidden.
      // An alias whose page is gone (purged after the alias was read, so no hidden row is left to judge) leads nowhere:
      // the name's own slug is read, so the refusal or the new page never takes the slug the purged page had.
      let missingAlias = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = await engine.readPageSnapshot(at, { sourceId });
        const engineRead = await read(at);
        const hidden = (snapshot !== null && engineRead === null) || await remoteTargetHidden(engine, ctx.remote, sourceId, at);
        if ((snapshot?.revision ?? null) !== ((await engine.readPageSnapshot(at, { sourceId }))?.revision ?? null)) continue;
        if (!hidden && (snapshot !== null || at === asked)) return { at, found: (snapshot?.page ?? null) as P | null };
        missingAlias = !hidden;
        break;
      }
      if (!missingAlias) hiddenSeen = true;
    }
    return { at: asked, found: null };
  };
  const notFound = (): EnrichmentResult => ({ slug: candidateSlug, action: 'skipped', skipped_reason: 'page_not_found', tier, backlinkCreated: false,
    timelineAdded: false, mentionCount, mentionSources, suggestedTier, tierEscalated });
  let existingPage: Awaited<ReturnType<BrainEngine['getPage']>>;
  ({ at: slug, found: existingPage } = await visible(candidateSlug, slug, at => engine.getPage(at, scope)));
  // F8: a page whose title maps to this slug base names this entity; any other page at the slug may name another one.
  const namesEntity = (title: string | undefined) => entitySlugBase(title ?? '') === base;
  if (!existingPage || !namesEntity(existingPage.title)) {
    // A page an older brain created under the ASCII-only slug is the same entity.
    const legacy = legacyAsciiEntitySlug(request.entityName, request.entityType);
    let legacyFound = false;
    if (legacy !== candidateSlug && !/^(people|companies)\/$/.test(legacy)) {
      const resolvedLegacy = await engine.resolveSlugWithAlias(legacy, sourceId);
      const { at: legacySlug, found: legacyPage } = await visible(legacy, resolvedLegacy, at => engine.getPage(at, { sourceId }));
      // The legacy slug is lossy (José -> people/jos), so only reuse a page that names this entity.
      const same = (t: string) => t.normalize('NFC').trim().toLowerCase();
      if (legacyPage && same(legacyPage.title ?? '') === same(request.entityName)) { slug = legacySlug; existingPage = legacyPage; legacyFound = true; }
    }
    // An over-budget name an older gbrain minted at its cut slug with no hash tag; that slug is shared by every name with the same prefix.
    const untagged = `${prefix}/${portableSegment(base, true, request.entityType)}`;
    if (!legacyFound && !existingPage && untagged !== candidateSlug) {
      const resolvedUntagged = await engine.resolveSlugWithAlias(untagged, sourceId);
      const { at: untaggedSlug, found: untaggedPage } = await visible(untagged, resolvedUntagged, at => engine.getPage(at, scope));
      if (untaggedPage && namesEntity(untaggedPage.title)) { slug = untaggedSlug; existingPage = untaggedPage; legacyFound = true; }
    }
    // An escaped slug (Aux -> companies/aux-company) can be another entity's natural slug, and a natural slug can be
    // the escaped slug another entity was minted at (Prn Company's companies/prn-company held by Prn): either way the
    // page names another entity, so this one takes its hash-tagged slug. A page a person titled differently at this
    // entity's natural slug stays this entity's page.
    const heldByOther = !legacyFound && existingPage !== null &&
      (candidateSlug !== `${prefix}/${base}` || slugifyEntity(existingPage.title ?? '', request.entityType) === candidateSlug);
    if (heldByOther) {
      const tagged = `${prefix}/${entitySegment(base, request.entityType, true)}`;
      const resolvedTagged = tagged === candidateSlug ? null : await engine.resolveSlugWithAlias(tagged, sourceId);
      const { at: taggedSlug, found: taggedPage } = resolvedTagged === null ? { at: null, found: null }
        : await visible(tagged, resolvedTagged, at => engine.getPage(at, scope));
      if (taggedSlug === null || (taggedPage && !namesEntity(taggedPage.title))) {
        return { slug, action: 'skipped', skipped_reason: 'entity_slug_taken', tier, backlinkCreated: false, timelineAdded: false,
          mentionCount, mentionSources, suggestedTier, tierEscalated };
      }
      slug = taggedSlug;
      existingPage = taggedPage;
    }
  }
  // B-9: a retired page (canonical: false, superseded_by) answers through its canonical page, as fact resolution does (#6898).
  // A remote caller's hops read under remoteReadPolicySql's policy: the caller's page policy, else member access alone.
  if (existingPage) {
    const live = await followRetirement(engine, sourceId, slug, ctx && ctx.remote !== false ? (await resolveExcludePrivatePages(engine, true) ? 'caller' : 'member_access') : 'none');
    if (!live) {
      return { slug, action: 'skipped', skipped_reason: 'retired_page_unfollowable', tier, backlinkCreated: false, timelineAdded: false,
        mentionCount, mentionSources, suggestedTier, tierEscalated };
    }
    if (live.slug !== slug) {
      slug = live.slug;
      existingPage = await engine.getPage(slug, { sourceId });
      // F9: the live target the retirement named is gone or unreadable at the reread (deleted, purged or hidden while
      // the call ran): the retirement is unfollowable, as if followRetirement had answered null — the name skips and
      // nothing is written, never a new stub over the target's row.
      if (!existingPage) {
        return { slug, action: 'skipped', skipped_reason: 'retired_page_unfollowable', tier, backlinkCreated: false, timelineAdded: false,
          mentionCount, mentionSources, suggestedTier, tierEscalated };
      }
    }
  }
  let action: 'created' | 'updated' | 'skipped';
  // The row the timeline entry and backlink go to, and only to (onWrittenStub): the stub this call saved, or the existing
  // page a checked caller found, at the revision read now.
  let stub: WrittenStub | null = null;
  // One entity commits whole or not at all: its stub (when new), its timeline entry and its backlink are saved in one
  // transaction (mentionIn), so a refusal or a fault at any step stores nothing for the name.
  let mentioned: Mentioned = { timelineAdded: false, backlinkCreated: false };
  // Read before any write transaction opens (the gate's config is read on the engine, never inside the write).
  const mentionIn = managed ? null : await unmanagedMention(engine, ctx, opts, request, sourceId, scope, () => slug, derivation);

  if (existingPage) {
    // UPDATE path — add timeline entry
    action = 'updated';
    if (!managed) {
      const target = await existingEntityTarget(engine, ctx, sourceId, slug, Number(existingPage.id), existingPage.title, plannedIncarnation);
      if (target === 'missing') return notFound();
      stub = target;
    }
  } else {
    // #4222: refuse to MINT a page for a junk entity name — a single
    // generic token ("Will", "Info", "Chief", "Unknown") or a bare
    // @handle. These come from over-eager extractors and become
    // near-empty mega-hubs that accrete thousands of mention edges.
    // Existing pages are user-visible and stay trusted (CK12 precedent);
    // only creation is gated — no auto-delete, ever.
    if (isJunkEntityName(request.entityName)) {
      return { slug, action: 'skipped', tier, backlinkCreated: false, timelineAdded: false, mentionCount, mentionSources, suggestedTier, tierEscalated };
    }
    // An unmanaged brain writes a stub directly, so a name whose resolution met a page the caller cannot read is never
    // created over it: it answers as not found (a missing page would get a stub here). A managed brain refuses every new
    // stub below, so a hidden page and a missing one stop the call alike.
    // C-L4-1: the skip first runs the create's own authority read (stubWriteAuthorityRead), so a caller whose write
    // would be refused gets that refusal whether the page at the slug is hidden or missing, and only a caller whose
    // write could have gone ahead is answered with the skip — the reply never betrays a hidden page's existence. The
    // read's page-visibility refusal answers as the skip, exactly as the missing page's write answers it (the stub
    // write turns that one refusal into EntityCreateRaced and the name skips).
    if (hiddenSeen && !managed) {
      try { await stubWriteAuthorityRead(ctx, sourceId, plannedIncarnation, slug); }
      catch (error) { if ((error as { code?: unknown } | null)?.code === 'page_not_found') return notFound(); throw error; }
      return notFound();
    }
    // CREATE path — new entity page
    const title = request.entityName;
    const type = request.entityType;
    const content = generateStubContent(request.entityName, request.entityType, request.context);
    const frontmatter = {
      created: new Date().toISOString().split('T')[0],
      source: request.sourceSlug,
      tier,
      // issue #160 quarantine lane: stubs extracted from untrusted input
      // carry provenance + unverified markers until the owner reviews them.
      ...(trusted ? {} : quarantineMarkers()),
    };
    if (managed) {
      // No direct-write fallback: a refusal or a pending write reaches the caller as its envelope.
      return managedEntity(engine, { managed: true, ctx: ctx!, derivation, sourceId, sourceSlug: request.sourceSlug, sourceLinked: await managedSourceLinked(engine, ctx!, sourceId, request, opts), stub: { frontmatter, content, type, title }, entry: null, inline: false,
        result: { slug, action: 'created', ...(!trusted ? { quarantined: true } : {}), tier, backlinkCreated: false, timelineAdded: false,
          mentionCount, mentionSources, suggestedTier, tierEscalated } }, request.context);
    }
    // A page that appeared at the slug since the call looked is never written over: the name skips or refuses (planEntity).
    // The timeline entry and backlink are saved in the stub's own write transaction, after the stub is lowered.
    try {
      stub = await writeEntityStub(engine, { ctx, derivation, sourceId, scope, slug, stub: { frontmatter, content, type, title }, plannedIncarnation,
        afterSave: async (tx, authority) => { mentioned = await mentionIn!(tx, authority); } });
    } catch (e) { if (e instanceof EntityCreateRaced) e.skip = notFound(); throw e; }
    action = 'created';
  }
  if (managed) return managedEntity(engine, { managed: true, ctx: ctx!, derivation, sourceId, sourceSlug: request.sourceSlug, sourceLinked: await managedSourceLinked(engine, ctx!, sourceId, request, opts), stub: null, entry: null, inline: false,
    result: { slug, action, tier, backlinkCreated: false, timelineAdded: false, mentionCount, mentionSources, suggestedTier, tierEscalated } }, request.context);

  // 4-5. An existing page takes its timeline entry and backlink in one transaction: on the row and revision the call
  // found, while the caller's grant and source still allow the write (onWrittenStub), or for a caller left as before in
  // one maintenance transaction. A refused recheck stores neither; a fault in either step refuses the name.
  if (action === 'updated') {
    // The source page's key is locked with the entity's, in one sorted acquisition, so two calls that mention each
    // other's pages never lock them in opposite orders; a source slug no page key accepts is left to the step, which
    // saves no link and answers as a missing source page (D2). A refused recheck wrote nothing, so the name answers as not found.
    let done: { value: Mentioned } | null;
    try {
      done = stub ? await onWrittenStub(engine, stub, async tx => mentionIn!(tx, stub.authority), derivation.trust, sourceUnlinkable(opts) || !lockableSlug(request.sourceSlug) ? [] : [{ sourceId, slug: request.sourceSlug }])
        : { value: await maintenanceTransaction(engine, mentionIn!, derivation.trust) };
    } catch (error) { throw mentionRefusal(slug, error); }
    if (!done) return notFound();
    mentioned = done.value;
  }
  const { timelineAdded, backlinkCreated } = mentioned;

  return {
    slug,
    action,
    ...(action === 'created' && !trusted ? { quarantined: true } : {}),
    tier,
    backlinkCreated,
    timelineAdded,
    mentionCount,
    mentionSources,
    suggestedTier,
    tierEscalated,
  };
}

/** What an entity's mention steps saved: its timeline entry (written or already there) and its backlink. */
interface Mentioned { timelineAdded: boolean; backlinkCreated: boolean }

/**
 * An unmanaged entity's timeline entry and backlink, as one step inside the transaction that saves them (the stub's own
 * write transaction, or the existing page's onWrittenStub transaction), so they commit with the stub or not at all.
 * The gate assessment is read before that transaction opens.
 *
 * D2, checked before the link: the source page's key is locked, then the page is read; a remote caller links only to a
 * live page it can read at that point, and any caller only to a page row that exists. Otherwise the step saves no link
 * and the timeline entry still commits, so the reply is the one a missing source page gets. A slug no page key accepts
 * (validateSlug rejects its spelling) never reaches the lock: the step treats it as a missing source page, so a caller's
 * unvalidated source slug cannot abort the whole call with an internal error.
 */
async function unmanagedMention(engine: BrainEngine, ctx: OperationContext | undefined, opts: EnrichmentTrustOptions | undefined,
  request: EnrichmentRequest, sourceId: string, scope: { sourceId: string } | undefined, slugNow: () => string,
  derivation: Awaited<ReturnType<typeof deriveTrust>>): Promise<(tx: BrainEngine, authority?: WriteAuthority) => Promise<Mentioned>> {
  const entry = timelineEntryFor(request.sourceSlug, request.context, opts?.sourceRedacted === undefined);
  // #5575 B3: the caller's context lands on the entity page, so it passes the write gate at the derived tier.
  const assessment = assessTimelineForGate(entry, derivedGateInput(derivation.trust), await derivedGateConfig(engine));
  const remoteCaller = ctx !== undefined && ctx.remote !== false;
  return async (tx, authority) => {
    const slug = slugNow();
    let timelineAdded = false;
    if (timelineRowAllowed(assessment)) {
      const added = await tx.addTimelineEntry(slug, entry, scope); // gbrain-allow-direct-insert: auto-timeline reconciliation triggered by entity reference in source markdown
      if (added) await recordTimelineFlag(tx, assessment, { slug, source_id: sourceId, ...entry });
      timelineAdded = true;
    }
    if (sourceUnlinkable(opts) || !lockableSlug(request.sourceSlug)) return { timelineAdded, backlinkCreated: false };
    await tx.lockPageKeys([{ sourceId, slug: request.sourceSlug }]);
    // MF2: a checked caller's read of the source page is judged live, from its write authority (put_page's publication
    // check, which re-resolves the member the authority is bound to), never with the caller-access record the request
    // started under — a member disabled, relabelled or rebound while the call ran takes no link.
    const linkable = remoteCaller ? !await sourceUnreadableForWriter(tx, authority, ctx!.remote, sourceId, request.sourceSlug)
      : !!await tx.readPageSnapshot(request.sourceSlug, { sourceId }); // a live page only: a deleted source page gets no backlink
    if (!linkable) return { timelineAdded, backlinkCreated: false };
    await tx.addLink(slug, request.sourceSlug, `Entity mention from ${request.sourceSlug}`, undefined, undefined, undefined, undefined, opts?.sourceId ? { fromSourceId: opts.sourceId, toSourceId: opts.sourceId } : undefined); // gbrain-allow-direct-insert: auto-link reconciliation triggered by entity reference in source markdown
    return { timelineAdded, backlinkCreated: true };
  };
}

/**
 * Whether the caller must treat the source page as missing: no live row, or one the writer cannot read at that point.
 * With the writer's write authority (MF2), the page is judged as put_page's publication judges a write target
 * (authorizePageVisibility), which re-resolves the member the authority is bound to and that member's access from the
 * rows; without one, the caller-access record the request started under decides, as before. A check that could not run
 * (CHECK_FAILURES) or any other fault is rethrown, so it fails the call instead of answering as a missing page; only a
 * typed visibility refusal answers as unreadable.
 */
async function sourceUnreadableForWriter(tx: BrainEngine, authority: WriteAuthority | undefined, remote: boolean | undefined,
  sourceId: string, slug: string): Promise<boolean> {
  if (!authority) return await remoteTargetUnreadable(tx, remote, sourceId, slug);
  if (!await tx.readPageSnapshot(slug, { sourceId })) return true; // a live page only
  try { await authorizePageVisibility(tx, authority, slug); return false; } catch (error) {
    // Only a typed visibility refusal answers as unreadable. A storage or runtime fault — an untyped error, or one of
    // the CHECK_FAILURES codes (F6) — is rethrown, so it fails the call instead of silently dropping the backlink, as
    // onWrittenStub's classification of the same fault does.
    if (!(error instanceof OperationError) || CHECK_FAILURES.has(error.code)) throw error;
    return true; // the writer may not read the page: no link, the reply a missing source page gets
  }
}

/** A fault in an entity's mention steps, as the typed refusal that names it (enrichEntities adds the entities written before it). */
function mentionRefusal(slug: string, error: unknown): unknown {
  if (error instanceof OperationError) return error;
  return opError('internal_error', `extract_entities could not save the timeline entry or backlink for ${slug}, so it stored nothing for this name.`,
    'Run extract_entities again on the same text; entities already written are updated, not duplicated. If it fails again, report it with gbrain doctor --json.');
}

/**
 * Enrich multiple entities with throttling between each.
 * config.onProgress is called after each entity so callers can stream
 * progress to a reporter (CLI) or job.updateProgress (Minion).
 */
export async function enrichEntities(
  engine: BrainEngine,
  requests: EnrichmentRequest[],
  config?: { throttle?: boolean; onProgress?: (done: number, total: number, name: string) => void } & EnrichmentTrustOptions,
): Promise<EnrichmentResult[]> {
  const results: EnrichmentResult[] = [];
  // G6: a managed brain's entity writes are planned first and submitted together (writeManagedEntities), so Postgres
  // publishes them in groups. A page planned twice is written by the first plan, then planned again against its result.
  let pending: Array<{ step: ManagedEntity; name: string }> = [];
  const refused = (e: unknown, name: string) => {
    // #6262: a managed refusal stops the batch and says which entities were already written.
    // A skipped entity wrote nothing, so only the entities that were written are named.
    const written = results.filter(r => r.action !== 'skipped');
    if (e instanceof OperationError && written.length) {
      e.why = `${e.why ?? ''} ${written.length} of ${requests.length} entities were written before ${name}: ${written.map(r => r.slug).join(', ')}. Run extract_entities again on the same text once the write can commit; written entities are updated, not duplicated.`.trim();
    }
    return e;
  };
  const settle = (result: EnrichmentResult, name: string) => {
    results.push(result);
    config?.onProgress?.(results.length, requests.length, name);
  };
  const flush = async () => {
    const batch = pending;
    pending = [];
    const written = await writeManagedEntities(engine, batch.map(entry => entry.step));
    const failed = written.findIndex(entry => 'error' in entry);
    written.forEach((entry, i) => { if (!('error' in entry)) settle(entry, batch[i]!.name); });
    if (failed >= 0) throw refused((written[failed] as { error: unknown }).error, batch[failed]!.name);
  };
  for (const req of requests) {
    if (config?.throttle !== false) {
      await waitForCapacity({ maxAttempts: 5 }); // shorter timeout for batch items
    }
    // A name refused while it is planned stops the call, but the entities planned before it are written first (a
    // failure there stops the call in their place), so the refusal names every entity that was written.
    const plan = async () => {
      try { return await planEntity(engine, req, { trusted: config?.trusted, sourceId: config?.sourceId, ctx: config?.ctx, sourceHidden: config?.sourceHidden, sourceRedacted: config?.sourceRedacted }); }
      catch (e) { await flush(); throw refused(e, req.entityName); }
    };
    let step = await plan();
    if ('managed' in step && pending.some(entry => entry.step.result.slug === (step as ManagedEntity).result.slug)) { await flush(); step = await plan(); }
    if ('managed' in step) pending.push({ step, name: req.entityName });
    else settle(step, req.entityName);
    if (pending.length >= MANAGED_ENTITY_BATCH) await flush();
  }
  await flush();
  return results;
}

/** Entities a managed batch submits at once: put_pages' page cap (page-batch.ts PAGE_BATCH_MAX_PAGES). */
const MANAGED_ENTITY_BATCH = 50;

/** Whether a page key accepts `slug` (lockPageKeys validates every key's slug). */
function lockableSlug(slug: string): boolean {
  try { validateSlug(slug); return true; } catch { return false; }
}

/** A mention's timeline entry; `linked: false` (a redacted source slug) leaves out the link a managed publication would turn into a backlink. */
const timelineEntryFor = (sourceSlug: string, context: string, linked = true) =>
  ({ date: new Date().toISOString().split('T')[0] ?? '', summary: `Referenced in ${linked ? `[${sourceSlug}](${sourceSlug})` : sourceSlug} — ${context}`, source: sourceSlug });

/**
 * Completes a managed entity's plan with its timeline bullet: the gate decides whether it is written and whether a stub
 * carries it inline. An entity is one unit: until a managed entity publishes as one write, a name that needs a new stub
 * (whose trust lowering, and a flagged bullet, follow it as separate writes) is refused here, before anything is written
 * for it, so no stub ever commits without its bullet or its tier. A page the caller cannot read resolves as a missing
 * one (planEntityOnce), so a hidden page and a missing one stop the call alike.
 */
async function managedEntity(engine: BrainEngine, step: ManagedEntity, context: string): Promise<ManagedEntity> {
  if (step.stub !== null) throw managedSecondWrite(step.result.slug, 'a new entity page');
  const entry = timelineEntryFor(step.sourceSlug, context, step.sourceLinked);
  // #5575 B3: the caller's context lands on the entity page, so it passes the write gate at the derived tier.
  const assessment = assessTimelineForGate(entry, derivedGateInput(step.derivation.trust), await derivedGateConfig(engine));
  if (!timelineRowAllowed(assessment)) return step;
  return { ...step, entry, inline: false };
}

/** The typed refusal of a managed entity that would take more than one write. */
function managedSecondWrite(slug: string, what: string): OperationError {
  return opError('managed_extract_stub_unavailable',
    `extract_entities did not write ${slug}: on a managed brain, ${what} takes more than one write, so nothing was written for this name.`,
    'Create the entity page with put_page (its timeline entry inline), then run extract_entities again; entities already written are updated, not duplicated.');
}

/** A stub's markdown; an inline bullet is spliced into its timeline, as add_timeline_entry would after it. */
function stubMarkdown(step: ManagedEntity): string {
  const { frontmatter, content, type, title } = step.stub!;
  const bullet = step.inline ? renderTimelineEntry(step.entry!, step.result.slug)!.block : null;
  return bullet ? serializeMarkdown(frontmatter, content.trimEnd(), spliceTimelineBlock('', step.entry!.date, bullet), { type, title, tags: [] })
    : serializeMarkdown(frontmatter, content, '', { type, title, tags: [] });
}

/**
 * G6: writes planned managed entities as page-mutation batches: every entity's first write (its stub, or its bullet),
 * then the bullets of stubs whose bullet the gate flagged. A stub's page is lowered to the derived tier after it lands;
 * an unknown-tier derivation lowers its new timeline row as on an unmanaged brain. G5: the bullet's [source](source) link
 * is the backlink, derived by the publication from the page's markdown. Each entity settles on its own. While
 * managedEntity refuses a new stub, every step here is an existing page's bullet; the stub paths stay for the single
 * publication that replaces them.
 */
async function writeManagedEntities(engine: BrainEngine, steps: ManagedEntity[]): Promise<Array<EnrichmentResult | { error: unknown }>> {
  if (!steps.length) return [];
  const { submitPageMutations } = await import('./persistence/page-batch.ts');
  const { coordinatedDatabaseWrite } = await import('./persistence/database-write.ts');
  const ctx = steps[0]!.ctx;
  type PageWrite = { step: ManagedEntity; input: { operation: 'put_page' | 'add_timeline_entry'; params: Record<string, unknown> } };
  const origin = (step: ManagedEntity) => step.derivation.trust.tier === 'external_untrusted' ? { content_origin: 'tool_output' } : {};
  const bullet = (step: ManagedEntity): PageWrite => ({ step, input: { operation: 'add_timeline_entry', params: { slug: step.result.slug, ...step.entry!, ...origin(step) } } });
  const submit = async (writes: PageWrite[]) => {
    const replies = await submitPageMutations(ctx, writes.map(write => write.input));
    return new Map(writes.map((write, i) => [write.step, replies[i]!]));
  };
  const first = await submit(steps.flatMap((step): PageWrite[] => step.stub !== null
    ? [{ step, input: { operation: 'put_page', params: { slug: step.result.slug, content: stubMarkdown(step), ...origin(step) } } }]
    : step.entry ? [bullet(step)] : []));
  const out = new Map<ManagedEntity, EnrichmentResult | { error: unknown }>();
  for (const step of steps) {
    const reply = first.get(step);
    if (reply && 'error' in reply) { out.set(step, reply); continue; }
    const slug = step.result.slug;
    if (step.stub !== null) {
      try { await coordinatedDatabaseWrite(ctx, 'extract_entities', slug, [slug], tx => lowerDerivedPageIn(tx, step.derivation, step.sourceId, slug), step.derivation.trust); }
      catch (error) { out.set(step, { error }); }
    }
  }
  const second = await submit(steps.filter(step => step.stub !== null && step.entry && !step.inline && !out.has(step)).map(bullet));
  return Promise.all(steps.map(async step => {
    const reply = second.get(step) ?? (step.stub === null || step.inline ? first.get(step) : undefined);
    if (out.has(step)) return out.get(step)!;
    if (reply && 'error' in reply) return reply;
    const slug = step.result.slug;
    try {
      const response = reply?.response;
      // The door stamps agent_written (an unknown-tier derivation declares no content origin); the second write lowers the
      // row as on an unmanaged brain. A duplicate is lowered too, so a retry after a failed lowering still lowers the entry.
      // The second write finds the row again by its content, so it lowers only while the caller still reads the page
      // (rechecked under the page's lock) and only a row at agent_written: a row another writer saved, or saved again
      // between the two writes, at a higher tier keeps it.
      const stored = !response ? undefined : step.inline ? renderTimelineEntry(step.entry!, slug)!.canonical
        : response.status === 'ok' || response.reason === 'duplicate' ? response.entry as { date: string; summary: string; source: string } | undefined : undefined;
      if (stored && step.derivation.trust.tier === 'unknown') await coordinatedDatabaseWrite(ctx, 'extract_entities', slug, [slug], async tx => {
        if (await remoteTargetHidden(tx, ctx.remote, step.sourceId, slug)) return;
        const rows = await tx.executeRaw<{ id: number }>(`SELECT te.id FROM timeline_entries te JOIN pages p ON p.id=te.page_id
          WHERE p.source_id=$1 AND p.slug=$2 AND te.date=$3::date AND te.summary=$4 AND COALESCE(te.source,'')=$5
            AND te.trust_tier='agent_written'`, [step.sourceId, slug, stored.date, stored.summary, stored.source]);
        await lowerToDerivedTier(tx, 'timeline_entries', rows.map(row => Number(row.id)), step.derivation.trust);
      }, step.derivation.trust);
      // D2: a source page the caller cannot read, or one with no live row, answers as a missing one, so the reply never
      // says a link to it exists. One read checks the link, both live rows and the caller's read policy on the linked
      // row, so a page renamed, replaced or made private around the read is judged as the row the link names. Only the
      // entity page's own edge counts (no origin, or the entity page itself): an edge another page made, such as a
      // private page's frontmatter, is never reported — and one whose origin page was purged (origin_page_id SET NULL)
      // is still a frontmatter edge, so the no-origin arm counts markdown and wikilink edges only.
      // The holding page (f, the entity page the edge lives on) is judged with the caller's read policy too: an edge on
      // a page the caller cannot read is never reported, as one to a source page it cannot read is not.
      const readable = ctx.remote === false ? 'TRUE'
        : `(${await remoteReadPolicySql(engine, 'f')} AND ${await remoteReadPolicySql(engine, 't')})`;
      const backlinkCreated = (await engine.executeRaw(`SELECT 1 FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
        WHERE f.source_id=$1 AND f.slug=$2 AND t.source_id=$1 AND t.slug=$3 AND f.deleted_at IS NULL AND t.deleted_at IS NULL
          AND ((l.origin_page_id IS NULL AND l.link_source IN ('markdown','wikilink-resolved')) OR l.origin_page_id=f.id) AND (${readable}) LIMIT 1`,
        [step.sourceId, slug, step.sourceSlug])).length > 0;
      return { ...step.result, timelineAdded: step.entry !== null, backlinkCreated };
    } catch (error) { return { error }; }
  }));
}

/**
 * Extract entities from text, then enrich each.
 * Uses simple regex patterns for entity detection.
 * This is the first fail-improve integration candidate (per Codex review).
 */
export async function extractAndEnrich(
  engine: BrainEngine,
  text: string,
  sourceSlug: string,
  opts?: EnrichmentTrustOptions & { throttle?: boolean; maxEntities?: number },
): Promise<EnrichmentResult[]> {
  // Bounded by default (#160 hardening): the greedy regex on a large paste
  // can produce thousands of hits; each enrichment is several DB round-trips.
  const entities = extractEntities(text).slice(0, opts?.maxEntities ?? 200);
  if (entities.length === 0) return [];

  const requests: EnrichmentRequest[] = entities.map(e => ({
    entityName: e.name,
    entityType: e.type,
    context: e.context,
    sourceSlug,
  }));

  return enrichEntities(engine, requests, { trusted: opts?.trusted, sourceId: opts?.sourceId, throttle: opts?.throttle });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Count entity mentions using keyword search: each name in its source (or brain-wide), a page that mentions several once. */
async function countMentions(
  engine: BrainEngine,
  names: Array<{ name: string; sourceId?: string }>,
  excludePrivate = false,
): Promise<{ mentionCount: number; mentionSources: string[] }> {
  try {
    const byPage = new Map<number, SearchResult>();
    const wanted = new Map(names.filter(n => n.name.trim()).map(n => [`${n.sourceId ?? ''}
${n.name}`, n]));
    for (const { name, sourceId } of wanted.values()) {
      const hits = await engine.searchKeyword(name, { limit: 100, ...(sourceId ? { sourceId } : {}), ...(excludePrivate ? { excludePrivate } : {}) });
      for (const hit of hits) if (!byPage.has(hit.page_id)) byPage.set(hit.page_id, hit);
    }
    const results = [...byPage.values()];
    // Derive sources from slug prefixes since SearchResult has no metadata.skill
    const sources = new Set<string>();
    for (const r of results) {
      const prefix = r.slug.split('/')[0];
      if (prefix === 'people' || prefix === 'companies') sources.add('enrich');
      else if (prefix === 'meetings') sources.add('meeting-ingestion');
      else if (prefix === 'media') sources.add('media-ingest');
      else if (prefix === 'sources' || prefix === 'ideas') sources.add('idea-ingest');
      else if (prefix === 'voice-notes') sources.add('voice-note');
      else sources.add('brain-ops');
    }
    return { mentionCount: results.length, mentionSources: [...sources] };
  } catch {
    return { mentionCount: 0, mentionSources: [] };
  }
}

/** Suggest enrichment tier based on mention frequency. */
function suggestTier(
  mentionCount: number,
  mentionSources: string[],
  context: string,
): 1 | 2 | 3 {
  // 8+ mentions OR meeting/conversation source → Tier 1
  if (mentionCount >= 8) return 1;
  if (mentionSources.includes('meeting-ingestion') || mentionSources.includes('voice-note')) return 1;

  // 3-7 mentions across 2+ sources → Tier 2
  if (mentionCount >= 3 && mentionSources.length >= 2) return 2;

  // Default → Tier 3
  return 3;
}

/** Generate stub content for a new entity page. */
function generateStubContent(name: string, type: 'person' | 'company', context: string): string {
  if (type === 'person') {
    return `# ${name}\n\n**Type:** Person\n\n## Summary\n\n*Stub page. ${context}*\n\n## Timeline\n`;
  }
  return `# ${name}\n\n**Type:** Company\n\n## Summary\n\n*Stub page. ${context}*\n\n## Timeline\n`;
}

/** Simple entity extraction from text using regex patterns. */
export function extractEntities(text: string): Array<{ name: string; type: 'person' | 'company'; context: string }> {
  const entities: Array<{ name: string; type: 'person' | 'company'; context: string }> = [];
  const seen = new Set<string>();

  // Match capitalized multi-word names (likely people or companies)
  // Pattern: 2-4 capitalized words in sequence, scoped to a single line so a
  // paragraph break (or any line break) can't splice unrelated capitalized
  // words from adjacent sentences into one bogus candidate. The pattern
  // excludes all vertical whitespace -- CR, LF, VT (U+000B), FF (U+000C),
  // and the Unicode line/paragraph separators (U+2028/U+2029) -- while
  // retaining horizontal whitespace (spaces, tabs, NBSP, other Unicode
  // space separators), unlike a plain `[ \t]+`.
  const namePattern = /(?<!\p{L})(\p{Lu}[\p{Ll}\p{M}]+(?:[^\S\r\n\v\f\u2028\u2029]+\p{Lu}[\p{Ll}\p{M}]+){1,3})(?!\p{L})/gu;
  let match;
  while ((match = namePattern.exec(text)) !== null) {
    const name = match[1];
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());

    // Simple heuristics for type classification
    const isCompany = /Inc\b|Corp\b|Ltd\b|LLC\b|Co\b|Labs?\b|Tech\b|AI\b|Capital\b|Ventures?\b|Fund\b/i.test(name);
    const type = isCompany ? 'company' : 'person';

    // Extract surrounding context (50 chars each side)
    const idx = match.index;
    const start = Math.max(0, idx - 50);
    const end = Math.min(text.length, idx + name.length + 50);
    const context = text.slice(start, end).replace(/\n/g, ' ').trim();

    entities.push({ name, type, context });
  }

  return entities;
}
