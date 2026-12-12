/**
 * The operator's `gbrain <op> --as <member>` composed the way src/cli/main.ts composes it: makeContext, the preview's
 * context (remote stays false, applyRemoteReadPolicy on) and the preview's caller access around a DIRECT call of the
 * op's handler. The CLI never goes through dispatchToolCall, so a check only dispatch applies never runs here either.
 * A refusal comes back as `{ error: <code>, message }` so a case can compare it with the remote member's reply.
 * The retrieval meta the CLI prints after the result (ctx.emitResponseMeta, e.g. other_names) rides along as
 * `{ result, response_meta }` whenever the handler emitted one.
 * Only a refusal comes back that way: an OperationError the error registry does not class as a server failure (and, when
 * the case names `refusals`, one of those exact codes). Any other throw (a TypeError, an `internal_error`, a refusal the case
 * did not expect) is rethrown, so a case that asserts a field is absent never passes on a call that failed before it did its work.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { CODES } from '../../src/core/error-registry.ts';
import { makeContext } from '../../src/cli/main.ts';
import { openAsPreviewFor } from '../../src/cli/as-preview.ts';
import { withRequestIdentityMemo } from '../../src/core/persistence/identity.ts';

/** True for a refusal the preview is meant to answer with: an OperationError whose registry class is not `server` (unexpected failures are `internal_error` and the like). */
export function isPreviewRefusal(e: unknown, refusals?: readonly string[]): e is OperationError {
  if (!(e instanceof OperationError)) return false;
  if (refusals && !refusals.includes(e.code) && !refusals.includes(e.canonicalCode)) return false;
  return (CODES as Record<string, { class?: string } | undefined>)[e.canonicalCode]?.class !== 'server';
}

export async function asCliCall(engine: BrainEngine, member: string, opName: string, params: Record<string, unknown>, refusals?: readonly string[]): Promise<unknown> {
  const op = operationsByName[opName];
  if (!op) throw new Error(`no operation ${opName}`);
  const p = { ...params };
  const preview = await openAsPreviewFor(engine, member, opName, op);
  try {
    const base = await makeContext(engine, p, op);
    const meta: Record<string, unknown> = {};
    const ctx = preview.context({ ...base, emitResponseMeta: (key: string, value: unknown) => { meta[key] = value; base.emitResponseMeta?.(key, value); } }, p);
    const out = await preview.run(() => withRequestIdentityMemo(() => op.handler(ctx, p)));
    return Object.keys(meta).length ? { result: out, response_meta: meta } : out;
  } catch (e: unknown) {
    if (!isPreviewRefusal(e, refusals)) throw e;
    return { error: e.code, message: e.message };
  }
}

/** Everything one caller is handed, as one string for needle checks. */
export function asText(out: unknown): string {
  if (out && typeof out === 'object' && Array.isArray((out as { content?: unknown }).content)) {
    const o = out as { content: Array<{ text?: string }>; structuredContent?: unknown; _meta?: unknown };
    return `${o.content.map(c => c.text ?? '').join('\n')}\n${JSON.stringify(o.structuredContent ?? null)}\n${JSON.stringify(o._meta ?? null)}`;
  }
  return typeof out === 'string' ? out : JSON.stringify(out);
}
