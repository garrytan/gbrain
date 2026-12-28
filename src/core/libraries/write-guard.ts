/**
 * Refuses a write that carries a quoted reference-library excerpt into the user's own memory.
 *
 * Wraps every write operation (operation-load.ts), so pages, takes, timeline entries, links and
 * skills follow the rule `remember` has always had: gbrain keeps no copy that would outlive
 * access to the library. Notes in the assistant's own words, with or without a citation, pass.
 */
import type { Operation, OperationContext } from '../ops/contract.ts';
import { extractLibrarySlugsFromText, hasLibraryQuoteFence, withoutQuoteMarker } from './envelope-markers.ts';
import { LIBRARY_SERVING_TOOL_RE } from './session-mark.ts';

/**
 * `remember` and `memory_write` take an explicit promotion and check it themselves; `extract_facts` cuts the excerpt
 * out; the rest match against stored text, ask about it, or hand it to a job without saving it as memory.
 */
const CHECKED_ELSEWHERE = new Set([
  'remember', 'memory_write', 'extract_facts', 'forget', 'forget_fact', 'purge_fact', 'think',
  'submit_job', 'submit_agent', 'send_job_message', 'replay_job', 'request_tools',
]);

/** Every string at any depth, keys included. */
function quotedSlugs(root: unknown): string[] {
  const found = new Set<string>();
  const visited = new Set<object>();
  const left: unknown[] = [root];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value === 'string') {
      if (hasLibraryQuoteFence(value)) for (const slug of extractLibrarySlugsFromText(value)) found.add(slug);
    } else if (value && typeof value === 'object' && !visited.has(value)) {
      visited.add(value);
      for (const [k, v] of Object.entries(value)) left.push(k, v);
    }
  }
  return [...found];
}

const libraryKnown = async (ctx: OperationContext, slugs: readonly string[]) =>
  (await import('../engine-sql/libraries.ts')).anyLibraryKnown(ctx.engine, slugs);

export function withLibraryTextGuard(op: Operation, handler: Operation['handler']): Operation['handler'] {
  if (op.mutating !== true || CHECKED_ELSEWHERE.has(op.name)) return handler;
  return async (ctx, params) => {
    const slugs = quotedSlugs(params);
    if (slugs.length > 0 && await libraryKnown(ctx, slugs)) {
      throw (await import('../ops/contract.ts')).opError(
        'library_promotion_forbidden',
        `${op.name} was refused because its text quotes an excerpt from a reference library (${slugs.join(', ')}). Nothing was saved.`,
        'Write the finding in your own words and keep the cit:v1 citation id. To save the excerpt itself because the user asked for it, call remember with promote_from_library: true and provenance.',
      );
    }
    return handler(ctx, params);
  };
}

/**
 * A page can hold the excerpt format without any library behind it, such as a note about gbrain. Found by a search, it
 * would cost the conversation every later reply, so the marker of a library this brain never had is rewritten.
 */
export function withOwnQuotesUnmarked(op: Operation, handler: Operation['handler']): Operation['handler'] {
  if (op.mutating === true || !LIBRARY_SERVING_TOOL_RE.test(op.name)) return handler;
  return async (ctx, params) => {
    const result = await handler(ctx, params);
    const unknown: string[] = [];
    for (const slug of quotedSlugs(result)) if (!await libraryKnown(ctx, [slug])) unknown.push(slug);
    return unknown.length > 0 ? rewriteStrings(result, (text) => withoutQuoteMarker(text, unknown)) : result;
  };
}

function rewriteStrings(value: unknown, rewrite: (text: string) => string): unknown {
  if (typeof value === 'string') return rewrite(value);
  if (!value || typeof value !== 'object') return value;
  for (const [k, v] of Object.entries(value)) {
    const next = rewriteStrings(v, rewrite);
    if (next !== v) (value as Record<string, unknown>)[k] = next;
  }
  return value;
}
