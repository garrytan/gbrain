import { OperationError, type OperationContext } from './contract.ts';

/** A page the nightly cleanup erased is gone, but the owner may still have its copy (persistence/kept-pages.ts): tells a local caller where to look, whether there is one or not. */
export function namingKeptCopies(ctx: OperationContext, p: Record<string, unknown>, error: unknown): unknown {
  if (ctx.remote === false && error instanceof OperationError && error.code === 'page_not_found') {
    error.suggestion = `The nightly cleanup keeps a copy of each page it erases. Look for one with gbrain pages kept ${String(p.slug)}.`;
  }
  return error;
}
