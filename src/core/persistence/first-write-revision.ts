/**
 * What an `idempotency_conflict` tells a caller whose first write was cut short.
 *
 * A sender that dies partway leaves a page saved from half its text under the
 * caller's request_id, and the retry with the whole text is a different write,
 * so the ID refuses it. The refusal stays. When the page is still exactly what
 * that first write saved, it also names the revision to replace: a new
 * request_id with that `expected_revision` lands only while nobody has changed
 * the page since.
 */
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import { opAllowedForBoundClient } from '../ops/context.ts';
import { cliRouting, pinRouting } from '../fix-routing.ts';
import { shellQuote } from '../shell-quote.ts';
import { normalizeSlug } from '../utils.ts';
import { ownRequestAccessible } from './authority.ts';
import type { WriteRequest } from './model.ts';
import { isSourceReadableByCaller, resolveAdvisoryReadContext } from './page-advisories.ts';
import { currentCallerAccess, withCallerAccess } from '../search/private-visibility.ts';

/** Options of the caller's own command that the repair command repeats, so the repair changes the text and nothing else. */
const REPEATED: Record<string, readonly string[]> = {
  put_page: ['content_origin', 'reason', 'allow_shrink', 'drop_timeline', 'refuse_lowering'],
  capture: ['type', 'who', 'what', 'where', 'kind', 'depth'],
};

/** The conflict to raise: with the first write's revision when it can be repaired, otherwise unchanged. */
export async function withFirstWriteRevision(ctx: OperationContext, prior: WriteRequest,
  retry: { operation: string; sourceId: string; params: Record<string, unknown> }, conflict: unknown): Promise<unknown> {
  if (!(conflict instanceof OperationError) || conflict.code !== 'idempotency_conflict') return conflict;
  const revision = prior.outcome?.revision;
  const slug = prior.slug;
  if (prior.state !== 'committed' || typeof revision !== 'string' || !slug || !(prior.operation in REPEATED)
    || prior.operation !== retry.operation || prior.source_id !== retry.sourceId
    || typeof retry.params.slug === 'string' && normalizeSlug(retry.params.slug) !== normalizeSlug(slug)) return conflict;
  try {
    // The gates dispatch puts before a read, then get_page itself: may this caller read the page (privacy, member access, trust floor), and at what revision is it now.
    // A job's tool list isn't in its context, so a job is never told.
    if (ctx.viaSubagent || !opAllowedForBoundClient(ctx.auth, { name: 'get_page', scope: 'read', mutating: false }) || !await ownRequestAccessible(ctx, prior)) return conflict;
    const reader = await resolveAdvisoryReadContext(ctx, currentCallerAccess());
    if (!reader || !isSourceReadableByCaller(reader.readCtx, prior.source_id)) return conflict;
    const { loadOperation } = await import('../operation-load.ts');
    const getPage = (await loadOperation('get_page'))!;
    const read = await withCallerAccess(reader.readAccess, () => getPage.handler({ ...reader.readCtx, dryRun: false }, { slug, source_id: prior.source_id, body: 'none' })) as { slug?: string; revision?: string };
    if (read.slug !== slug || read.revision !== revision) return conflict;
  } catch { // silent-read-ok: the extra sentence is advice; the conflict itself is always raised
    return conflict;
  }
  const current = `${slug} is still what the first write saved (revision ${revision}). If that write was cut short, `;
  // The CLI prints the message and the read-only fix, so its command goes in the message.
  if (ctx.remote === false) conflict.message += ` ${current}send the whole text on stdin to this command, which replaces the page only while nobody has changed it: ${repairCommand(prior, slug, revision, retry.params)}`;
  else conflict.suggestion = `${current}send the whole text again with a new request_id and expected_revision ${revision}, which replaces the page only while nobody has changed it. Otherwise: ${conflict.suggestion}`;
  conflict.detail = `first_write_revision=${revision}`;
  return conflict;
}

function repairCommand(prior: WriteRequest, slug: string, revision: string, params: Record<string, unknown>): string {
  const argv = prior.operation === 'capture' ? ['gbrain', 'capture', '--stdin', '--slug', slug] : ['gbrain', 'put', slug];
  for (const key of REPEATED[prior.operation]!) {
    const flag = `--${key.replace(/_/g, '-')}`;
    if (params[key] === true) argv.push(flag);
    else if (typeof params[key] === 'string') argv.push(...(params[key] as string).startsWith('-') && prior.operation === 'put_page' ? [`${flag}=${params[key] as string}`] : [flag, params[key] as string]);
  }
  return pinRouting([...argv, '--expected-revision', revision], { brain: cliRouting()?.brain, source: prior.source_id }).map(shellQuote).join(' ');
}
