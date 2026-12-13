import { opError } from './contract.ts';

/**
 * Every MCP operation accepts `dry_run` and dispatch turns it into ctx.dryRun.
 * A mutating handler with no preview path must refuse it, or the "preview"
 * writes for real (the GST-6787 class, here for the household, pinned
 * question, notice, onboarding, proposal, source and ontology writers).
 */
export function refuseUnsupportedPreview(ctx: { dryRun: boolean }, operation: string, inspect: string): void {
  if (ctx.dryRun) throw opError('invalid_params', `${operation} does not support dry_run. Nothing was changed.`, inspect);
}
