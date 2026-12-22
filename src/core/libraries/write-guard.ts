/**
 * Refuses a write that carries a quoted reference-library excerpt into the user's own memory.
 *
 * Wraps every write operation (operation-load.ts), so pages, takes, timeline entries, links and
 * skills follow the rule `remember` has always had: gbrain keeps no copy that would outlive
 * access to the library. Notes in the assistant's own words, with or without a citation, pass.
 */
import type { Operation } from '../ops/contract.ts';
import { extractLibrarySlugsFromText, hasLibraryQuoteFence } from './envelope-markers.ts';

/**
 * `remember` and `memory_write` take an explicit promotion and check it themselves; `extract_facts` cuts the excerpt
 * out; the rest match against stored text, ask about it, or hand it to a job without saving it as memory.
 */
const CHECKED_ELSEWHERE = new Set([
  'remember', 'memory_write', 'extract_facts', 'forget', 'forget_fact', 'purge_fact', 'think',
  'submit_job', 'submit_agent', 'send_job_message', 'replay_job', 'request_tools',
]);

function quotedSlugs(value: unknown, found: Set<string>, depth = 0): Set<string> {
  if (typeof value === 'string') {
    if (hasLibraryQuoteFence(value)) for (const slug of extractLibrarySlugsFromText(value)) found.add(slug);
  } else if (value && typeof value === 'object' && depth < 6) {
    for (const v of Object.values(value)) quotedSlugs(v, found, depth + 1);
  }
  return found;
}

export function withLibraryTextGuard(op: Operation, handler: Operation['handler']): Operation['handler'] {
  if (op.mutating !== true || CHECKED_ELSEWHERE.has(op.name)) return handler;
  return async (ctx, params) => {
    const slugs = [...quotedSlugs(params, new Set())];
    if (slugs.length > 0 && await (await import('../engine-sql/libraries.ts')).anyLibraryKnown(ctx.engine, slugs)) {
      throw (await import('../ops/contract.ts')).opError(
        'library_promotion_forbidden',
        `${op.name} was refused because its text quotes an excerpt from a reference library (${slugs.join(', ')}). Nothing was saved.`,
        'Write the finding in your own words and keep the cit:v1 citation id. To save the excerpt itself because the user asked for it, call remember with promote_from_library: true and provenance.',
      );
    }
    return handler(ctx, params);
  };
}
