import { appliesHiddenCitationPolicy, currentCallerAccess, resolveExcludePrivatePages } from '../search/private-visibility.ts';
import type { OperationContext } from '../ops/contract.ts';
import { hiddenSourceSlugs } from '../timeline-source-blocks.ts';
import type { BrainEngine } from '../engine.ts';
import type { WriteRequest } from './model.ts';
import { remoteTargetHidden, storedWriterCannotRead } from './page-visibility.ts';
import { boundMemberId, hiddenPersonalSources } from '../access/member-sources.ts';

/**
 * Who a stored page write's reply is judged for. A write keeps the trust of the caller that submitted it (a local
 * `gbrain <op> --as <member>` preview writes as the local CLI), but the text it says back (a refusal's path, a diff, a
 * held-file detail) is what that member's key is told. The coordinator prepares a write from its stored request alone,
 * so admission records the reading on the intent (never in the replay identity) and preparation asks it here.
 */
const READS_KEY = 'reply_reads';
const HIDDEN_KEY = 'reply_hidden_sources';
const PRIVATE_KEY = 'reply_exclude_private';

const REPLY_POLICY_KEYS: readonly string[] = [READS_KEY, HIDDEN_KEY, PRIVATE_KEY];

/**
 * Records the member reading of a `--as` preview on `intent`, and drops what a caller may have supplied under those keys.
 * A preview also records whether the member's key excludes private pages, and the citation sources of the submitted text
 * its member cannot read. Returns whether the write is a preview.
 */
export async function stampReplyReads(ctx: OperationContext, intent: Record<string, unknown>, remoteAuthority: boolean, sourceId: string): Promise<boolean> {
  for (const key of REPLY_POLICY_KEYS) delete intent[key];
  if (remoteAuthority || ctx.remote !== false || !appliesHiddenCitationPolicy(ctx)) return false;
  intent[READS_KEY] = currentCallerAccess().owner ? 'owner' : 'member';
  intent[PRIVATE_KEY] = await resolveExcludePrivatePages(ctx.engine, true);
  if (typeof intent.content === 'string') stampReplyHiddenSources(intent, await hiddenSourceSlugs(ctx.engine, sourceId, [intent.content], at => remoteTargetHidden(ctx.engine, true, sourceId, at)));
  return true;
}

/** Records the citation sources the preview's member cannot read, so the prepared edit view leaves them out as the member's own edit does. */
export function stampReplyHiddenSources(intent: Record<string, unknown>, hidden: ReadonlySet<string> | undefined): void {
  if (intent[READS_KEY] !== undefined && hidden) intent[HIDDEN_KEY] = [...hidden].sort();
}

/** A `--as` preview's stored write (not a remote caller's, which reads from its authority). */
export const isPreviewReply = (row: Partial<Pick<WriteRequest, 'intent'>>): boolean => row.intent?.[READS_KEY] === 'member' || row.intent?.[READS_KEY] === 'owner';

/** Whether a stored write's reply is worded for a reader who cannot see host paths and hidden detail: a remote member or a `--as` preview. */
export const replyReadsAsMember = (row: Pick<WriteRequest, 'authority' | 'intent'>): boolean => Boolean(row.authority?.remote) || isPreviewReply(row);

/** The preview owner reads held rows too; any other member's reading leaves them out. */
export const previewReadsHeldRows = (row: Pick<WriteRequest, 'intent'>): boolean => row.intent?.[READS_KEY] === 'owner';

/** The hidden citation sources admission recorded for a preview's edit, or undefined when it recorded none (its text could not be checked, so a prepared view then hides every cited block). */
export function replyHiddenSources(row: Pick<WriteRequest, 'intent'>): ReadonlySet<string> | undefined {
  const stored = row.intent?.[HIDDEN_KEY];
  return Array.isArray(stored) ? new Set(stored.filter((s): s is string => typeof s === 'string')) : undefined;
}


/** Whether the reader a stored write's reply is worded for cannot read citation source `at`: a preview's recorded set (unrecorded hides all), else the stored writer's own reading. */
export async function replyCannotRead(engine: BrainEngine, row: WriteRequest, at: string): Promise<boolean> {
  if (isPreviewReply(row)) return replyHiddenSources(row)?.has(at) !== false;
  return storedWriterCannotRead(engine, row.authority, row.source_id, at, row.authority.ownerReads ?? !!row.authority.ownerWrite);
}

/** Whether a stored write's reply leaves out private pages: a preview's recorded reading of its member's key, else the writer's own. */
export const replyExcludesPrivate = (row: WriteRequest): boolean => isPreviewReply(row) ? row.intent?.[PRIVATE_KEY] !== false : row.authority.excludePrivate ?? row.authority.remote === true;

/**
 * The sources among `sources` the current `--as` preview's member cannot read: every personal source bound to someone else
 * (all of them for a member that cannot be resolved). A write op's preview keeps the trusted local source scope, so a
 * reply that names a source asks this first. Nothing is hidden from the owner.
 */
export async function previewHiddenSources(engine: BrainEngine, sources: readonly string[]): Promise<ReadonlySet<string>> {
  const access = currentCallerAccess();
  return access.owner ? new Set() : hiddenPersonalSources(engine, sources, boundMemberId(access.identity) ?? '', false);
}
