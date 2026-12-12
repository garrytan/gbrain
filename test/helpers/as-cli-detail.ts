/**
 * asCliCall (test/helpers/as-cli.ts) keeps only an error's code and message. The CLI prints the rest of a refusal too
 * (detail, suggestion, fix, reason, docs), so a case that compares what a `--as` preview is told with what the member's
 * key is told needs those fields: this runs the same composition and returns every field a refusal carries.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { makeContext } from '../../src/cli/main.ts';
import { openAsPreviewFor } from '../../src/cli/as-preview.ts';
import { withRequestIdentityMemo } from '../../src/core/persistence/identity.ts';

export async function asCliCallDetail(engine: BrainEngine, member: string, opName: string, params: Record<string, unknown>): Promise<unknown> {
  const op = operationsByName[opName];
  if (!op) throw new Error(`no operation ${opName}`);
  const p = { ...params };
  const preview = await openAsPreviewFor(engine, member, opName, op);
  try {
    const ctx = preview.context(await makeContext(engine, p, op), p);
    return await preview.run(() => withRequestIdentityMemo(() => op.handler(ctx, p)));
  } catch (e: unknown) {
    const err = e as Record<string, unknown>;
    const out: Record<string, unknown> = { error: err?.code ?? 'error', message: String(err?.message ?? e) };
    for (const key of ['detail', 'suggestion', 'fix', 'reason', 'docs', 'retryable']) if (err?.[key] !== undefined) out[key] = err[key];
    return out;
  }
}
