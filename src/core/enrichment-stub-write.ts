/**
 * extract_entities' new stub page on a brain without managed writes (enrichment-service.ts planEntity). A managed brain
 * submits the stub as a put_page instead, which runs every check below itself.
 *
 *  - Readers: a remote member's stub takes the readers put_page gives a page it creates (defaultSourceWriterReaders) and
 *    passes put_page's readers and labelled-only checks (remoteLabelsChecked), so its writer can read it back. A stdio
 *    caller passes the same checks under the member its serve binds.
 *  - Read back or nothing: a saved row the write transaction cannot read back throws there, so nothing is stored.
 *  - Kept history: the direct-write fallback saves a soft-deleted page's last text as a version before it takes the slug.
 *  - Create only: the write names the base it expects (no page, or the soft-deleted page's revision) at the storage write
 *    itself, so a page that appeared after the call looked is never replaced, even one the caller's own reads cannot see.
 *  - A truthful result: an import that refused the stub stops here with its refusal; it never reports a stub it did not write.
 *  - Checked again at the write: a remote member's grant and source are read again inside the write transaction, as
 *    put_page does at publish, so a grant revoked or a source archived while the call ran stores nothing. The source
 *    is the one the call planned against (stubPlanSource): a source removed and created again under its id refuses.
 *    A stub whose readers folder rules decide is checked against those rules again, so a removed rule refuses.
 *  - One try: a page that appeared at the slug ends the name (EntityCreateRaced); the call never plans it again.
 *  - Gated as the import gates: the direct-write fallback applies the import's content and write-gate checks and saves
 *    their receipt in its own transaction, so a stub is never stored without its quarantine or flag record.
 *  - Lowered by id: the stub's trust tier and taint edges are written in the transaction that saves it, to the row it
 *    saved.
 *  - One entity, one transaction: the call's timeline entry and backlink (afterSave) run in that same transaction,
 *    after the lowering, under the grant and source checks above. A refusal there rolls the stub back too, so an
 *    entity is written whole or not at all, and a grant revoked after the stub commits finds it whole.
 *    onWrittenStub is kept for an existing page's later steps, run at the revision read.
 */
import type { BrainEngine } from './engine.ts';
import type { OperationContext } from './ops/contract.ts';
import { OperationError, opError } from './ops/contract.ts';
import { CODES, type RegistryCode } from './error-registry.ts';
import { importFromContent, type ImportResult } from './import-file.ts';
import { serializeMarkdown, type ParsedMarkdown } from './markdown.ts';
import { ContentSanityBlockError } from './content-sanity.ts';
import { contentRefusalError, isContentRefusal, settleContentDisposition } from './import-screen.ts';
import { isAvailable } from './ai/gateway.ts';
import { authorizeWrite, submissionAuthority } from './persistence/authority.ts';
import type { WriteAuthority } from './persistence/model.ts';
import { authorizePageVisibility, defaultSourceMemberWriter, folderReadersStillHold, defaultSourceWriterFolderShared, defaultSourceWriterIsOwner, defaultSourceWriterReaders,
  ownerOnlyWriteStillAllowed, remoteLabelsChecked } from './persistence/page-visibility.ts';
import { deriveTrust, lowerToDerivedTier, recordTaintEdges } from './trust/taint.ts';
import { maintenanceTransaction } from './persistence/attribution.ts';
import { derivedGateInput } from './trust/derived-gate.ts';

/** A page appeared at the stub's slug after the call looked: the stub is never written over that page. */
export class EntityCreateRaced extends Error {
  /** The entity's not-found skip, which planEntity answers a remote caller with. */
  skip: unknown = undefined;
  constructor(readonly original: unknown) { super('A page appeared at the entity slug while extract_entities ran.'); this.name = 'EntityCreateRaced'; }
}

const RACE_CODES = new Set(['revision_conflict', 'revision_required', 'page_identity_changed']);
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
const raced = (error: unknown) => RACE_CODES.has(String(codeOf(error)));
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface StubWrite {
  ctx: OperationContext | undefined;
  derivation: Awaited<ReturnType<typeof deriveTrust>>;
  sourceId: string;
  /** The caller's own source option: absent writes to the default source, as before. */
  scope: { sourceId: string } | undefined;
  slug: string;
  stub: { frontmatter: Record<string, unknown>; content: string; type: 'person' | 'company'; title: string };
  /** The source incarnation the call planned against (stubPlanSource); null for a caller the write does not check. */
  plannedIncarnation: string | null;
  /**
   * The entity's later steps (timeline entry, backlink), run in the stub's write transaction after the stub is lowered,
   * so the stub commits with them or not at all. A throw there refuses the stub, never falls back to the direct write.
   * The writer's write authority is passed so the steps' checks read the caller live (MF2); absent for a caller the
   * write leaves unchecked.
   */
  afterSave?: (tx: BrainEngine, authority?: WriteAuthority) => Promise<void>;
}

/**
 * The source incarnation a remote member's call plans against, read before it resolves any slug, so a source removed
 * and created again under the same id while the call ran refuses at the write. Null for a caller the write does not
 * check (stubWriterReaders) and for a source that is missing now (the write refuses that itself).
 */
export async function stubPlanSource(engine: BrainEngine, ctx: OperationContext | undefined, sourceId: string): Promise<string | null> {
  if (uncheckedRemoteCaller(ctx)) throw uncheckedRefusal('planning the stub');
  if (!checksWriter(ctx)) return null;
  return (await engine.readSourceIncarnationArchived(sourceId))?.incarnation ?? null;
}

/**
 * A remote caller with a credential, or a stdio caller: its own serve, or a registered stdio writer the live owner
 * dispatches with grant ceilings and no principal (persistence/provider.ts). Either way put_page reads the verified
 * stdio writer and the member its serve binds (submissionAuthority), and so does the stub write.
 */
const checksWriter = (ctx: OperationContext | undefined): ctx is OperationContext =>
  !!ctx && ctx.remote !== false && (!!ctx.auth?.principal || ctx.transport === 'stdio');

/**
 * A remote caller with neither a verified credential principal nor a stdio transport is one the stub write's checks
 * cannot run for: it fails closed (the write is refused) instead of being left unchecked, which would store a stub
 * with no write authority and no reader limit. A local caller (ctx.remote === false) is left as before.
 */
const uncheckedRemoteCaller = (ctx: OperationContext | undefined): boolean =>
  !!ctx && ctx.remote !== false && !ctx.auth?.principal && ctx.transport !== 'stdio';

const uncheckedRefusal = (at: string): OperationError =>
  opError('permission_denied', `extract_entities could not verify this connection's write authority, so it stored nothing (${at}).`,
    'Run extract_entities through a connection that carries a credential (or the local CLI).');

/** The operator's junk refusal as the content_rejected code put_page answers it with, never an internal error. */
function junkRefusal(error: ContentSanityBlockError): OperationError {
  return contentRefusalError({ code: 'content_rejected', message: error.message },
    'The operator set content_sanity.junk_disposition to reject, so this text refuses on every retry. Remove the matched junk from the text, then run extract_entities again.');
}

/**
 * The row the call's later steps (timeline entry, backlink) write to, by id, and its revision after the call's last step
 * on it: the stub the call saved, or an existing page a checked caller found (existingEntityTarget). `authority` is the
 * caller's write authority those steps check again (none for a caller left as before); `mustRead` makes them also check
 * that the caller still reads the page, which a found page needs and the caller's own new stub does not.
 */
export interface WrittenStub { sourceId: string; slug: string; id: number; revision: string; authority?: WriteAuthority; mustRead?: boolean }

/**
 * The existing page a checked caller's extract_entities found at an entity's slug, as a target for the later steps
 * (onWrittenStub): its row id and the revision read now, and the caller's write authority read as put_page reads it. Those
 * steps then run only while the page is still that row at that revision, the caller still reads it, and its grant and
 * source still allow the write, so a page replaced, made private, or moved past a revoked grant meanwhile takes nothing.
 * The revision read now must still carry `title`, the title the call chose the page by, so an edit that renamed the page
 * since the call read it takes nothing either. Null for a caller the stub write leaves unchecked; 'missing' when the page
 * is gone or renamed, or the caller may not see it.
 */
export async function existingEntityTarget(engine: BrainEngine, ctx: OperationContext | undefined, sourceId: string, slug: string,
  id: number, title: string | undefined, plannedIncarnation: string | null): Promise<WrittenStub | 'missing' | null> {
  if (uncheckedRemoteCaller(ctx)) throw uncheckedRefusal('reading the existing page');
  if (!checksWriter(ctx)) return null;
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot || Number(snapshot.page.id) !== id || (snapshot.page.title ?? '') !== (title ?? '')) return 'missing';
  const now: WrittenStub = { sourceId, slug, id, revision: snapshot.revision };
  try {
    return { ...now, authority: await submissionAuthority(ctx, 'extract_entities', sourceId, plannedIncarnation ?? '', slug), mustRead: true };
  } catch (error) {
    if (codeOf(error) === 'page_not_found') return 'missing';
    throw error;
  }
}

/**
 * C-L4-1: the authority read a create's own first check runs (stubWriterReaders' submissionAuthority), so a name whose
 * resolution met a page the caller cannot read is answered with the refusal a missing page gets: a caller whose write
 * would be refused is refused before the hidden-page skip, and one whose write could go ahead learns only what the
 * skip says — the reply and the stored effects never turn the skip into a private-existence oracle.
 */
export async function stubWriteAuthorityRead(ctx: OperationContext | undefined, sourceId: string, plannedIncarnation: string | null, slug: string): Promise<void> {
  if (!checksWriter(ctx)) return;
  await submissionAuthority(ctx, 'extract_entities', sourceId, plannedIncarnation ?? '', slug);
}

/**
 * Writes one new stub page, lowers it to the derivation's tier and records its taint edges in the same transaction, and
 * returns the row it saved. Throws EntityCreateRaced when a page appeared at its slug, and the import's refusal when it
 * refused the page.
 */
export async function writeEntityStub(engine: BrainEngine, w: StubWrite): Promise<WrittenStub> {
  if (uncheckedRemoteCaller(w.ctx)) throw uncheckedRefusal('writing the stub');
  const { slug, sourceId, scope, derivation } = w;
  const { frontmatter, content, type, title } = w.stub;
  // The base this create may replace: none, or a soft-deleted page at its revision. The storage write re-checks it
  // against the stored row, so a page the caller's reads hide still refuses there.
  const base = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  const tombstone = base && base.page.deleted_at != null ? base.page : null;
  // The grant and readers checks run first, so a page that appeared meanwhile never lets a key past its grant. They
  // see a soft-deleted page as put_page does, so reviving it never removes the readable_by line it carries.
  let writer: StubWriter | null;
  try { writer = await stubWriterReaders(engine, w.ctx, sourceId, slug, frontmatter, tombstone, w.plannedIncarnation); }
  // A page the caller cannot see appeared since the call looked (put_page's own refusal): it reads as missing.
  catch (error) { throw codeOf(error) === 'page_not_found' ? new EntityCreateRaced(error) : error; }
  // A refusal at the write, or a saved row the write cannot read back, stays terminal: it never reaches the direct-write
  // fallback, and the transaction it was thrown in stores nothing.
  let refusedAtWrite: unknown = null;
  const recheck = writer ? async (tx: BrainEngine) => {
    try { await authorityStillHolds(tx, writer!, slug); } catch (error) { refusedAtWrite = error; throw error; }
  } : undefined;
  let written: WrittenStub | null = null;
  // In the write transaction, after the page row is saved: the row this call saved is the one at the slug. A row it
  // cannot read back there throws in that transaction, so nothing is stored rather than a stub reported as failed.
  const lowerSaved = async (tx: BrainEngine, id: number | null) => {
    if (id !== null) {
      await lowerToDerivedTier(tx, 'pages', [id], derivation.trust);
      await recordTaintEdges(tx, { table: 'pages', id, sourceId }, derivation.inputs);
      const now = await writtenAt(tx, sourceId, slug, id);
      written = now && writer ? { ...now, authority: writer.authority } : now;
    }
    if (!written) { refusedAtWrite = unreadable(slug); throw refusedAtWrite; }
    if (w.afterSave) {
      try { await w.afterSave(tx, writer?.authority ?? undefined); } catch (error) { refusedAtWrite = afterSaveRefusal(slug, error); throw refusedAtWrite; }
      const saved: WrittenStub = written;
      saved.revision = (await writtenAt(tx, sourceId, slug, id!))?.revision ?? saved.revision;
    }
  };
  // A transaction its runner runs again (the Rust store reruns a conflicted attempt) starts each attempt with no refusal
  // and no saved row, so only the attempt that commits, or the last one that failed, decides what the call reports.
  const attempt = () => { refusedAtWrite = null; written = null; };
  const beforeCommit = async (tx: BrainEngine) => {
    attempt();
    await recheck?.(tx);
    const saved = await tx.readPageSnapshot(slug, { sourceId });
    await lowerSaved(tx, saved ? Number(saved.page.id) : null);
  };
  if (base && !tombstone) throw new EntityCreateRaced(null);
  const expectedRevision = base ? base.revision : null;
  const writeGate = derivedGateInput(derivation.trust);
  let result: ImportResult;
  try {
    // #3994: canonical import pipeline so the stub is chunked (+ embedded when a provider is configured) and reachable by the recall arms.
    result = await importFromContent(engine, slug, serializeMarkdown(frontmatter, content, '', { type, title, tags: [] }), {
      noEmbed: !isAvailable('embedding'), writeGate: writeGate, expectedBaseRevision: expectedRevision,
      ...(scope ? { sourceId: scope.sourceId } : {}), beforeCommit,
      // MF7: the registered-source rows the recheck holds (default and this source, plain id order, the order the
      // coordinator's publication and a policy change take them in) are locked before the page keys, so the write
      // never waits on an earlier-id source row while holding this one.
      ...(writer ? { beforeWrite: async (tx: BrainEngine) => { await tx.lockRegisteredSourceIds([...new Set(['default', sourceId])]); } } : {}),
    });
  } catch (e) {
    if (refusedAtWrite) throw refusedAtWrite;
    if (raced(e)) throw new EntityCreateRaced(e);
    if (e instanceof ContentSanityBlockError) throw junkRefusal(e);
    // A source refusal or a content refusal (the write gate, junk under junk_disposition=reject) stays terminal: the
    // direct write below would store content the import refused.
    if (codeOf(e) === 'source_changed' || isContentRefusal(String(codeOf(e) ?? ''), errorMessage(e))) throw e;
    // Fail-open fallback: any other pipeline error (a parse edge case) must never regress the batch — the pre-#3994
    // direct write still produces a page (unchunked, but present + reviewable), under the same create-only base. Warn
    // loudly: silence here would hide that the stub is invisible to vector recall until the next `gbrain embed --stale`.
    process.stderr.write(
      `[enrich] import pipeline failed for stub ${slug} (${errorMessage(e)}); ` +
      'falling back to a direct unchunked write — the page exists but is not chunked/embedded until re-imported.\n',
    );
    try {
      await maintenanceTransaction(engine, async tx => {
        attempt();
        await recheck?.(tx);
        // The import's content and write-gate checks, applied here: their markers ride on the page and their receipt
        // is saved in this transaction, so the page is stored with its quarantine or flag record or not at all.
        const parsed: ParsedMarkdown = { frontmatter: { ...frontmatter }, compiled_truth: content, timeline: '', slug, type, title, tags: [] };
        const disposition = await settleContentDisposition(tx, parsed, { slug, sourceId, stripped: true, writeGate });
        // A soft-deleted page at the slug keeps its last text as a saved version first, as the import keeps it.
        if (tombstone) await tx.createVersion(slug, { sourceId });
        const page = await tx.putPage(slug, { title, type, compiled_truth: content, timeline: '', frontmatter: parsed.frontmatter }, { sourceId, expectedRevision });
        await disposition.persistReceipt(tx, { existed: tombstone !== null });
        await lowerSaved(tx, Number(page.id));
      }, derivation.trust);
    } catch (error) {
      if (error instanceof ContentSanityBlockError) throw junkRefusal(error);
      throw raced(error) && !refusedAtWrite ? new EntityCreateRaced(error) : error;
    }
    return written!;
  }
  if (refusedAtWrite) throw refusedAtWrite;
  if (!importWrote(result, slug)) throw importRefusal(slug, result);
  // An import that reported the stub written without running its write transaction's read-back never stored it here.
  if (!written) throw unreadable(slug);
  return written;
}

/** The saved row's id and its revision now, read in the caller's transaction. */
async function writtenAt(tx: BrainEngine, sourceId: string, slug: string, id: number): Promise<WrittenStub | null> {
  const now = await tx.readPageSnapshot(slug, { sourceId });
  return now && Number(now.page.id) === id ? { sourceId, slug, id, revision: now.revision } : null;
}

/** A fault in the entity's later steps inside the stub's transaction: the stub is refused with them, as a typed error. */
function afterSaveRefusal(slug: string, error: unknown): OperationError {
  if (error instanceof OperationError) return error;
  return opError('internal_error', `extract_entities could not save the timeline entry or backlink for the stub page ${slug}, so it stored nothing for this name.`,
    'Run extract_entities again on the same text; entities already written are updated, not duplicated. If it fails again, report it with gbrain doctor --json.');
}

/** A write that cannot read back the row it saved: a defect, never a silent success, and thrown before it commits. */
function unreadable(slug: string): OperationError {
  return opError('internal_error', `extract_entities could not read back the stub page ${slug} in its write transaction, so it stored nothing.`,
    'Run extract_entities again; if it fails again, report this with gbrain doctor --json.');
}

/** Typed errors of the write-time check that say the check could not run, not that the write is refused. F6: a storage
 * or runtime failure (the store cannot read its records, a deadline passed, the engine closed, a capability is missing)
 * is one of them, so it fails the call instead of failing open as a missing page. */
export const CHECK_FAILURES: ReadonlySet<string> = new Set(['internal_error', 'access_identity_unavailable',
  'rust_store_unreadable', 'timeout', 'engine_closed', 'engine_capability_missing']);

/**
 * Runs `step` on the stub this call saved, only while the page at its slug is still that row at that revision and the
 * caller's grant and source still allow the write (grantStillHolds, as the stub write checked them), and, for a page the
 * call found rather than saved (`mustRead`), the caller still reads it: in one transaction that first locks the page
 * key, as a page write does, with `alsoLock` (the keys `step` locks later) in the same sorted acquisition, so two such
 * transactions never lock them in opposite orders. Returns null, and runs nothing, when another writer saved, replaced
 * or deleted the page since, or the grant was revoked or the source archived or replaced; otherwise `step`'s result,
 * and the stub's revision moves to the one the step leaves.
 */
export async function onWrittenStub<T>(engine: BrainEngine, stub: WrittenStub, step: (tx: BrainEngine) => Promise<T>,
  trust?: Parameters<typeof maintenanceTransaction>[2], alsoLock: Parameters<BrainEngine['lockPageKeys']>[0] = []): Promise<{ value: T } | null> {
  let refused = false;
  // The revision the attempt that commits leaves. The callback never writes the shared stub: a transaction its runner
  // runs again (a multi-user Rust attempt an OCC conflict rolled back) must leave the stub at the revision it started
  // from, or the next attempt's revision check below fails against the row's real revision and the call reports the
  // entity skipped. The stub moves to the committed attempt's revision only after that commit succeeded.
  let movedRevision: string | undefined;
  try {
    const value = await maintenanceTransaction(engine, async tx => {
      // Each attempt starts its state over: a rerun (the store's OCC retry) must not inherit the refused attempt's
      // classification or the revision a lost attempt read back, so only the attempt that commits — or the last one
      // that failed — decides what the call reports.
      refused = false;
      movedRevision = undefined;
      // MF7: the registered-source rows (plain id order) before the page keys, the order the coordinator's publication
      // and a policy change take them in; the recheck's own acquisition below is then already held.
      if (stub.authority) await tx.lockRegisteredSourceIds([...new Set(['default', stub.authority.sourceId])]);
      await tx.lockPageKeys([{ sourceId: stub.sourceId, slug: stub.slug }, ...alsoLock]);
      if (!await writtenAt(tx, stub.sourceId, stub.slug, stub.id).then(now => now?.revision === stub.revision)) return null;
      if (stub.authority) {
        try {
          await grantStillHolds(tx, stub.authority, stub.slug);
          // MF2: the caller's read of the page is judged live, from its write authority — the same check put_page's
          // publication runs (authorizePageVisibility), which re-resolves the member the authority is bound to, that
          // member's labelled-only flag and the owner-only test from the rows — and not with the caller-access record
          // the request started under, which a mid-call change to the caller's own access never reaches.
          if (stub.mustRead) await authorizePageVisibility(tx, stub.authority, stub.slug);
        } catch (error) {
          // Only a typed refusal (a revoked grant, a changed source, a page the caller no longer reads) skips the name;
          // a storage failure, or a member lookup that failed (access_identity_unavailable, which is retryable), is
          // rethrown and fails the call, so it is never reported as a missing page.
          refused = error instanceof OperationError && !CHECK_FAILURES.has(error.code);
          throw error;
        }
      }
      const value = await step(tx);
      movedRevision = (await writtenAt(tx, stub.sourceId, stub.slug, stub.id))?.revision;
      return { value };
    }, trust);
    if (movedRevision !== undefined) stub.revision = movedRevision;
    return value;
  } catch (error) {
    // A revoked grant or a changed source ends the call's later steps; the transaction it was thrown in rolled back.
    if (refused) return null;
    throw error;
  }
}

/** Whether the import stored the stub at its slug: imported, or skipped as unchanged with no refusal. */
function importWrote(result: ImportResult, slug: string): boolean {
  if (result.status === 'imported') return result.slug === slug;
  return result.status === 'skipped' && result.slug === slug && !result.refusal && !result.skip_reason && !result.error;
}

function importRefusal(slug: string, result: ImportResult): OperationError {
  const code = String(result.refusal?.code ?? result.skip_reason ?? '');
  const known = (code in CODES ? code : 'tool_error') as RegistryCode;
  const why = result.refusal?.message ?? result.error ?? (result.slug !== slug ? `the import stored it as ${result.slug}` : 'the import stored nothing');
  return opError(known, `extract_entities did not write the stub page ${slug}: ${why}`,
    'Nothing was written for this name. Shorten the context passed for it, or create the page with put_page, then run extract_entities again.');
}

/**
 * The readers put_page gives a page a remote member creates, and its readers and labelled-only checks (page-prepare.ts
 * runs the same three steps for put_page). A stdio caller is checked as put_page checks it: under the member its serve
 * binds, whose new pages put_page stamps no reader on but still refuses a labelled-only member's unlabelled page. A
 * local caller, and a remote caller with neither a credential nor stdio, are left as before. Returns the caller's write
 * authority, which the write checks again (null for a caller left as before).
 */
async function stubWriterReaders(engine: BrainEngine, ctx: OperationContext | undefined, sourceId: string, slug: string,
  frontmatter: Record<string, unknown>, stored: { frontmatter?: unknown; deleted_at?: unknown } | null,
  plannedIncarnation: string | null): Promise<StubWriter | null> {
  if (!checksWriter(ctx)) return null;
  const source = await engine.readSourceIncarnationArchived(sourceId);
  // The page write checks only that the source exists, so an inactive source, or one replaced since the call planned,
  // refuses here, before any write or fallback.
  if (!source || source.archived || source.incarnation !== plannedIncarnation) {
    throw opError('source_changed', `The source ${sourceId} is archived, replaced or not registered, so extract_entities wrote no stub page ${slug}.`,
      'Write to an active source (sources_list shows them), then run extract_entities again.');
  }
  const authority = await submissionAuthority(ctx, 'extract_entities', sourceId, source.incarnation, slug);
  const writer = await defaultSourceMemberWriter(engine, authority);
  const isOwner = await defaultSourceWriterIsOwner(engine, writer);
  const folderShared = !isOwner && await defaultSourceWriterFolderShared(engine, authority, sourceId, slug, writer);
  defaultSourceWriterReaders(writer, frontmatter, stored, isOwner || folderShared);
  await remoteLabelsChecked(engine, authority, slug, stored, { parsedPage: { frontmatter } });
  // The folder rules both checks rested on are read again at the write (folderReadersStillHold).
  return { authority, folderWriter: folderShared ? writer : null, stored, frontmatter };
}

/**
 * The caller's write authority, the member whose folder rules decide the stub's readers (null when they do not), and
 * the stored base and stub frontmatter the readers checks ran on.
 */
interface StubWriter { authority: WriteAuthority; folderWriter: string | null; stored: { deleted_at?: unknown } | null; frontmatter: Record<string, unknown> }

/**
 * Inside the write transaction: the source is still the one the call was granted (not archived or replaced) and the
 * caller's grant still allows this write, read under lock as put_page's publish reads them (persistence/journal.ts).
 * The folder rules the readers checks rested on still hold (folderReadersStillHold): the source lock above is the one
 * a folder-rule change takes (access/policy.ts lockSource), so a removed rule refuses here and never leaves a stub
 * with no reader limit, or a labelled-only member's stub it could not read back.
 */
async function authorityStillHolds(tx: BrainEngine, writer: StubWriter, slug: string): Promise<void> {
  await grantStillHolds(tx, writer.authority, slug);
  await folderReadersStillHold(tx, writer.authority, slug, writer.stored, writer.frontmatter, writer.folderWriter, 'extract_entities', true);
}

/**
 * The source is still the one the caller was granted, the caller's grant still allows this write, and an owner-only
 * source still takes it (ownerOnlyWriteStillAllowed, as put_page's publish checks page visibility), read under lock.
 * The registered-source lock (F2) comes first, so default's row and this source's are held before the membership read
 * below takes this source's again: a change to default's federation that started before this write (runFederate holds
 * every source row its scan found, missing a source registered after) then commits first, and the live sharing read in
 * folderReadersStillHold sees its result and refuses the page unstamped, instead of the write passing against default's
 * old sharing. Share locks only, taken first: neither side waits on a lock the other takes after, so no new cycle.
 */
async function grantStillHolds(tx: BrainEngine, authority: WriteAuthority, slug: string): Promise<void> {
  await tx.lockRegisteredSourceIds([...new Set(['default', authority.sourceId])]);
  const source = await tx.readSourceMembership(authority.sourceId, { lock: true });
  if (!source || source.archived || source.incarnation !== authority.sourceIncarnation) {
    throw opError('source_changed', `The source ${authority.sourceId} was archived or replaced while extract_entities ran, so it wrote no stub page ${slug}.`,
      'Write to an active source (sources_list shows them), then run extract_entities again.');
  }
  await authorizeWrite(tx, authority, 'extract_entities', slug, true);
  await ownerOnlyWriteStillAllowed(tx, authority);
}
