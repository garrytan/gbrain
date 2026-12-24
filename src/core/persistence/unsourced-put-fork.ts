/**
 * pages-02: an unsourced local put must not fork a page that lives in another source.
 *
 * A put where nothing named or implied a source (the CLI resolved the source
 * from the sole_non_default, brain_default or seed_default tier) goes to
 * whatever source that tier picks today. Tier sole_non_default stops picking
 * the only git source as soon as 'default' holds one page, so a later
 * `gbrain put people/erin-example --force` wrote a second copy into 'default'
 * that an unscoped get then preferred, while the user's file-backed page in
 * the git source kept the old text. This admission refuses that put when the
 * slug is live in exactly one other source and has no row in the target, and
 * names the source and the retry with --source-id. A put that names its source
 * (--source-id, --source, GBRAIN_SOURCE or a .gbrain-source pin) is never
 * refused here, nor is one run from inside a source's checkout (the local_path
 * tier counts as naming that source; not for an upload commit, which writes to the source fixed at its begin). A remote
 * caller gets the narrower refusal of `privateForkSource`: only for a private page it can read itself, so it learns of no
 * page outside its grant. A local writer registered for fewer
 * sources only hears about holders in sources its grant covers, and a real put
 * is checked after the write authority and after a stored request_id replay, so
 * a refused or replayed request keeps the answer it had. Reads go through typed
 * engine members only (listAllSources, readPageSnapshot, the local writer row). A batch put (put_pages)
 * and an upload that begins a new page (begin_page_upload) are checked per page the same way.
 */
import type { BrainEngine } from '../engine.ts';
import { OperationError, opError, type OperationContext } from '../ops/contract.ts';
import type { LocalGrant } from '../engine-sql/persistence-state.ts';
import { readFix } from '../ops/op-fix.ts';
import { federatedSearchScope, remoteReadableSourceIds } from '../ops/context.ts';
import { privateSourceOwner } from '../access/private-source.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { currentCallerAccess, isPrivatePageForCaller, resolveExcludePrivatePages, withCallerAccess } from '../search/private-visibility.ts';
import { normalizeSlug, validateSlug } from '../utils.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { formatSoleNonDefaultFlip, isAuxiliaryNonKnowledgeSourceConfig, resolveRegisteredLocalPathSource } from '../source-resolver.ts';
import { hasCapability } from '../engine-capabilities.ts';
import { privacyClassOf } from './git-declared.ts';
import { resolveAdvisoryReadContext } from './page-advisories.ts';
import { currentVerifiedLocalWriter, readLocalWriter, verifyLocalWriter } from './identity.ts';

/**
 * True when `p` is a put from the trusted local CLI where nothing named or implied a source (no flag, env, dotfile or
 * cwd checkout). `uploadCommit`: a commit_page_upload writes to the source fixed at its begin, so the commit's checkout
 * names nothing and only a flag, env or dotfile on the commit counts.
 */
export function isUnsourcedLocalPut(ctx: Pick<OperationContext, 'remote' | 'localSourceImplicit' | 'localSourceFromCheckout'>, p: Record<string, unknown>,
  uploadCommit = false): boolean {
  // A put run from inside a source's checkout (the local_path tier) names that source, as a flag, env or dotfile does.
  return ctx.remote === false && ctx.localSourceImplicit === true && (uploadCommit || ctx.localSourceFromCheckout !== true) && p.source_id === undefined;
}

/** True when a put, batch or upload names no source: the trusted local case above, or a remote call without `source_id`. */
export function isUnsourcedPut(ctx: Pick<OperationContext, 'remote' | 'localSourceImplicit' | 'localSourceFromCheckout'>, p: Record<string, unknown>): boolean {
  return ctx.remote === false ? isUnsourcedLocalPut(ctx, p) : p.source_id === undefined;
}

export type UnsourcedWriteOp = 'put_page' | 'capture' | 'edit_page' | 'append_page';

/** Operations whose write a run from inside a source's checkout names (commit_page_upload is not one: see isUnsourcedLocalPut). */
const FORK_CHECKED_OPERATIONS = new Set(['put_page', 'put_pages', 'capture', 'edit_page', 'append_page', 'begin_page_upload']);

/**
 * The live owner resolves the cwd tier for a CLI caller; true when `sourceId` is the source whose checkout contains
 * `cwd`. Read only for the operations the fork check covers.
 */
export async function sourceNamedByCheckout(engine: BrainEngine, operation: string, cwd: string, sourceId: string): Promise<boolean> {
  return FORK_CHECKED_OPERATIONS.has(operation) && await resolveRegisteredLocalPathSource(engine, cwd) === sourceId;
}

/** Other active readable sources holding a live page at `slug` while `target` holds no matching row for it. */
export async function otherSourcesHoldingSlug(engine: BrainEngine, target: string, slug: string,
  opts: { targetHasRow?: boolean; includeDeletedInTarget?: boolean; readable?: (sourceId: string) => boolean } = {}): Promise<string[]> {
  const hasRow = opts.targetHasRow ?? (opts.includeDeletedInTarget === false
    ? Boolean(await engine.readPageSnapshot(slug, { sourceId: target }))
    : Boolean(await engine.readPageSnapshot(slug, { sourceId: target, includeDeleted: true })));
  if (hasRow) return [];
  const holders: string[] = [];
  for (const source of await engine.listAllSources()) {
    if (source.id === target || opts.readable?.(source.id) === false) continue;
    if (await engine.readPageSnapshot(slug, { sourceId: source.id })) holders.push(source.id);
  }
  return holders;
}

/** The one other source in `readable` holding a live page at `slug` while `target` holds no row for it; null otherwise. */
export async function forkedFromSource(engine: BrainEngine, target: string, slug: string,
  opts: { targetHasRow?: boolean; readable?: (sourceId: string) => boolean } = {}): Promise<string | null> {
  const holders = await otherSourcesHoldingSlug(engine, target, slug, opts);
  return holders.length === 1 ? holders[0]! : null;
}

/** The refusal for an unsourced local write (`put_page`, `edit_page`, `append_page`) whose slug lives in `holder` rather than `target`. */
export function unsourcedForkRefusal(slug: string, holder: string, target: string, force: boolean, op: UnsourcedWriteOp = 'put_page') {
  const fix = {
    ...readFix(`Reads the existing page in source ${holder} before writing it there.`,
      { argv: ['gbrain', 'get', '--source', holder, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: holder } } }),
    verify: { argv: ['gbrain', 'get', '--source', holder, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: holder } } },
  };
  if (op === 'put_page' || op === 'capture') {
    const isCapture = op === 'capture';
    const flag = isCapture ? '--source' : '--source-id';
    const verb = isCapture ? 'capture' : 'put';
    const retry = isCapture
      ? ['gbrain', 'capture', '--slug', slug, '--source', holder, ...(force ? ['--force'] : [])]
      : ['gbrain', 'put', slug, '--source-id', holder, ...(force ? ['--force'] : [])];
    return opError('invalid_params',
      `Page ${slug} lives in source ${holder}. This ${verb} names no source, so it would write a second copy to source ${target}. `
        + `To update the page in ${holder}, run the same ${verb} with its source: ${retry.join(' ')}`,
      `To create a separate page in ${target} instead, pass ${flag} ${target}.`, {
        detail: 'slug_in_other_source',
        why: `A ${verb} without ${flag} writes to the source gbrain picks for this brain (source ${target} now), not to the source that already holds the page. `
          + 'A copy in another source would shadow the original on an unscoped get, while the original (and its file) kept the old text.',
        fix,
      });
  }
  const verb = op === 'edit_page' ? 'edit' : 'append';
  const flag = op === 'append_page' ? '--source' : '--source-id';
  return opError('invalid_params',
    `Page ${slug} lives in source ${holder}, not in source ${target}. This ${verb} names no source, so it resolved to source ${target} where ${slug} does not exist. `
      + `To update the canonical page in ${holder}, run the same ${verb} with ${flag} ${holder}.`,
    `Read the page in source ${holder} with gbrain get --source ${holder} -- ${slug}, then rerun ${verb} with ${flag} ${holder}.`, {
      detail: 'slug_in_other_source',
      why: `An unsourced ${verb} targets the implicit source (${target}), where ${slug} does not exist, while ${slug} lives in source ${holder}.`,
      fix,
    });
}

function unsourcedAmbiguousSourceRefusal(slug: string, holders: string[], target: string, op: 'edit_page' | 'append_page') {
  const verb = op === 'edit_page' ? 'edit' : 'append';
  const flag = op === 'append_page' ? '--source' : '--source-id';
  const listed = holders.join(', ');
  return opError('invalid_params',
    `Page ${slug} does not exist in source ${target}; it lives in multiple other sources (${listed}). This ${verb} names no source, so specify which canonical source to update with ${flag}.`,
    `Choose one of ${listed} and pass ${flag} (for example gbrain get --source ${holders[0]} -- ${slug}).`, {
      detail: 'slug_in_other_source',
      why: `An unsourced ${verb} resolved to implicit source ${target}, where ${slug} does not exist, while multiple other sources hold live copies.`,
      fix: {
        ...readFix('Lists registered sources so you can pick the canonical target source.', { argv: ['gbrain', 'sources', 'list', '--json'] }),
        verify: { argv: ['gbrain', 'sources', 'list', '--json'] },
      },
    });
}

/**
 * #295631: the source where a remote caller's private page lives, when its put names no source and would make a second page
 * at the same slug in `target`. An agent that reads a private page in one source and saves it back without `source_id`
 * would otherwise publish it: the copy is open unless the mark is sent along. A page counts as private by its own mark, a
 * privacy alias or its lineage, or because it lives in a private source (access/private-source.ts). Judged with the
 * caller's own reads (get_page's grant, visibility and rederive rules); a page it can't read changes nothing, and an open
 * page in another source doesn't stop a put. As get_page does, it follows the old name of a renamed page, and answers with
 * the page's own slug. A deleted page in `target` doesn't count as the page there. Null when nothing is in the way.
 */
async function privateForkSource(ctx: OperationContext, target: string, slug: string, targetHasPage: boolean | undefined): Promise<{ source: string; slug: string } | null> {
  if (targetHasPage ?? Boolean(await ctx.engine.readPageSnapshot(slug, { sourceId: target }))) return null;
  const reader = await resolveAdvisoryReadContext(ctx, currentCallerAccess());
  // Most connections read one source, so they have nothing to look up.
  if (!reader || !remoteReadableSourceIds(reader.readCtx).some(id => id !== target)) return null;
  return withCallerAccess(reader.readAccess, async () => {
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
    for (const source of await ctx.engine.listAllSources()) {
      if (source.id === target) continue;
      try { federatedSearchScope(reader.readCtx, source.id); } catch { continue; } // outside the caller's grant
      const page = (await ctx.engine.readPageSnapshot(slug, { sourceId: source.id, excludePrivate, resolveAlias: true }))?.page;
      if (!page || (excludePrivate && isPrivatePageForCaller(page)) || await isPageHiddenByRederive(ctx.engine, page)) continue;
      if (privateSourceOwner(parseSourceConfig(source.config)) !== null || await privacyClassOf(ctx.engine, source.id, page) !== null) return { source: source.id, slug: page.slug };
    }
    return null;
  });
}

function privateForkRefusal(slug: string, holder: string, target: string) {
  const why = `Without source_id this call writes to source ${target}. It would make a second page there, readable by everyone who reads ${target} unless it is marked private too, and leave the private page in ${holder} unchanged.`;
  return opError('invalid_params', `The private page ${slug} lives in source ${holder}, and this call names no source, so nothing was written.`,
    `To change that page, send the same call with source_id ${holder} and its current revision as expected_revision; if this connection may not write there, use one that may. For a separate page in ${target}, pass source_id ${target}.`,
    { detail: 'slug_in_other_source', why, fix: readFix(`Reads page ${slug} in source ${holder}, with its revision.`,
      { argv: ['gbrain', 'get', '--source', holder, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: holder } } }) });
}

/** The CLI writer's grant; null when this installation has no registration yet (a first-use dry run: nothing to restrict it). */
async function localGrant(engine: BrainEngine): Promise<LocalGrant | null> {
  try {
    return (currentVerifiedLocalWriter() ?? await verifyLocalWriter(engine, await readLocalWriter(engine, 'cli'))).grant;
  } catch (error) {
    if (error instanceof OperationError && error.code === 'writer_registration_required') return null;
    throw error;
  }
}

/** Restricted source set for the host local_cli writer grant; null when unrestricted or unregistered, empty set (fail closed) on verification error. */
export async function localWriterAllowedSourceIds(engine: BrainEngine): Promise<ReadonlySet<string> | null> {
  if (!engine?.capabilities || !hasCapability(engine, 'persistence_journal')) return null;
  try {
    const grant = await localGrant(engine);
    return grant && !grant.sourceIds.includes('*') ? new Set(grant.sourceIds) : null;
  } catch { // silent-read-ok: revoked, tampered, or unreadable local writer registration fails closed to empty set
    return new Set<string>();
  }
}

/** Restricted source set for a direct stdio local writer; returns 'unregistered' when no stdio writer is registered yet, null when unrestricted, or empty set on verification failure. */
export async function stdioWriterAllowedSourceIds(engine: BrainEngine): Promise<ReadonlySet<string> | null | 'unregistered'> {
  const verified = currentVerifiedLocalWriter();
  if (verified) return verified.grant.sourceIds.includes('*') ? null : new Set(verified.grant.sourceIds);
  if (!engine?.capabilities || !hasCapability(engine, 'persistence_journal')) return 'unregistered';
  try {
    const grant = (await verifyLocalWriter(engine, await readLocalWriter(engine, 'stdio'))).grant;
    return grant.sourceIds.includes('*') ? null : new Set(grant.sourceIds);
  } catch (error) {
    if (error instanceof OperationError && error.code === 'writer_registration_required') return 'unregistered';
    return new Set<string>();
  }
}

/**
 * Refuses an unsourced put that would fork a page living in exactly one other source (local), or a private page the
 * caller can read there (remote, `privateForkSource`).
 * `admitted` comes from the durable write path, after the write authority and the replay check, with whether the
 * target already has a row (for a remote caller: a live page); without it (a dry run, which has no admission) a slug-restricted writer is left alone.
 */
export async function assertUnsourcedPutKeepsSource(ctx: OperationContext, target: string, p: Record<string, unknown>,
  admitted?: { targetHasRow?: boolean; uploadCommit?: true; operation?: UnsourcedWriteOp }): Promise<void> {
  if (ctx.remote !== false) {
    // An upload names its source when it begins, where this ran; an edit or append of a missing page is refused by itself.
    const creates = admitted?.operation === undefined || admitted.operation === 'put_page' || admitted.operation === 'capture';
    if (!creates || admitted?.uploadCommit || !isUnsourcedPut(ctx, p) || typeof p.slug !== 'string') return;
    const slug = normalizeSlug(p.slug), holder = await privateForkSource(ctx, target, slug, admitted?.targetHasRow);
    if (holder) throw privateForkRefusal(holder.slug, holder.source, target);
    return;
  }
  if (!isUnsourcedLocalPut(ctx, p, admitted?.uploadCommit === true) || typeof p.slug !== 'string') return;
  let slug: string;
  try { slug = validateSlug(p.slug); } catch { return; } // the write path refuses a bad slug with its own message
  const operation = admitted?.operation ?? 'put_page';
  // An engine without persistence_journal (Rust) has no local-writer grants and no stored requests to consult.
  const grant = hasCapability(ctx.engine, 'persistence_journal') ? await localGrant(ctx.engine) : null;
  const covers = (sourceId: string) => grant === null || grant.sourceIds.includes('*') || grant.sourceIds.includes(sourceId);
  if (!covers(target) || (admitted?.targetHasRow === undefined && grant?.slugPrefixes?.length)) return; // the write authority answers these
  const holders = await otherSourcesHoldingSlug(ctx.engine, target, slug, {
    targetHasRow: admitted?.targetHasRow,
    includeDeletedInTarget: operation === 'put_page' || operation === 'capture',
    readable: covers,
  });
  if (holders.length === 1) throw unsourcedForkRefusal(slug, holders[0]!, target, p.force === true, operation);
  if (holders.length > 1 && operation !== 'put_page' && operation !== 'capture') throw unsourcedAmbiguousSourceRefusal(slug, holders, target, operation);
}

/**
 * The check a write makes before admission: a dry run and an engine with no persistence journal have no admission to
 * hold it, so they refuse here (and a put dry run previews the routing-flip notice, which a real put prints once it landed).
 * A remote dry run stays free of database reads: it writes nothing, and the real call is checked at admission.
 */
export async function guardUnsourcedPutEarly(ctx: OperationContext, target: string, p: Record<string, unknown>, operation: UnsourcedWriteOp = 'put_page'): Promise<void> {
  if (!ctx.dryRun && hasCapability(ctx.engine, 'persistence_journal')) return;
  if (ctx.dryRun && ctx.remote !== false) return;
  await assertUnsourcedPutKeepsSource(ctx, target, p, { operation });
  if (ctx.dryRun && (operation === 'put_page' || operation === 'capture')) await noteSuppressedSourceFlip(ctx, target, p);
}

/**
 * Prints the documented routing-flip notice for an unsourced local put that
 * goes to 'default' while one other git-backed source exists. The resolver
 * prints it already unless that source is federated (GST-2732 keeps reads
 * quiet there, since default search spans it), so only that case prints here:
 * a write still lands in 'default', not in the source.
 */
export async function noteSuppressedSourceFlip(ctx: OperationContext, target: string, p: Record<string, unknown>): Promise<void> {
  if (!isUnsourcedLocalPut(ctx, p) || target !== 'default' || ctx.cliOpts?.quiet === true) return; // --quiet silences the notice
  try {
    if (await ctx.engine.getConfig('sources.default')) return; // config picked 'default', not the #3070 flip
    const others = (await ctx.engine.listAllSources({ localPathOnly: true }))
      .filter(s => s.id !== 'default' && !isAuxiliaryNonKnowledgeSourceConfig(s.config));
    if (others.length !== 1 || (parseSourceConfig(others[0]!.config) as { federated?: unknown }).federated !== true) return;
    const flip = formatSoleNonDefaultFlip(others[0]!.id);
    if (flip !== null) console.error(flip);
  } catch {
    // Advisory only: a failed read never blocks the put.
  }
}
