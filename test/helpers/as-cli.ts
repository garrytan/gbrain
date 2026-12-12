/**
 * The operator's `gbrain <op> --as <member>` composed the way src/cli/main.ts composes it: makeContext, the preview's
 * context (remote stays false, applyRemoteReadPolicy on) and the preview's caller access around a DIRECT call of the
 * op's handler. The CLI never goes through dispatchToolCall, so a check only dispatch applies never runs here either.
 * A refusal comes back as `{ error: <code>, message }` so a case can compare it with the remote member's reply.
 * The retrieval meta the CLI prints after the result (ctx.emitResponseMeta, e.g. other_names) rides along as
 * `{ result, response_meta }` whenever the handler emitted one.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { makeContext } from '../../src/cli/main.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { withRequestIdentityMemo } from '../../src/core/persistence/identity.ts';

export async function asCliCall(engine: BrainEngine, member: string, opName: string, params: Record<string, unknown>): Promise<unknown> {
  const op = operationsByName[opName];
  if (!op) throw new Error(`no operation ${opName}`);
  const p = { ...params };
  const preview = await openAsPreview(engine, member, opName, op.mutating === false);
  try {
    const base = await makeContext(engine, p, op);
    const meta: Record<string, unknown> = {};
    const ctx = preview.context({ ...base, emitResponseMeta: (key: string, value: unknown) => { meta[key] = value; base.emitResponseMeta?.(key, value); } }, p);
    const out = await preview.run(() => withRequestIdentityMemo(() => op.handler(ctx, p)));
    return Object.keys(meta).length ? { result: out, response_meta: meta } : out;
  } catch (e: unknown) {
    const err = e as { code?: unknown; message?: unknown };
    return { error: err?.code ?? 'error', message: String(err?.message ?? e) };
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
