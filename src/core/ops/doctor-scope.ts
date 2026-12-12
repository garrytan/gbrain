/**
 * The source ids a run_doctor report is confined to. A remote key and a trusted local caller keep the scope their context
 * names (a source-bound caller's report must not grade another source); a local `--as <member>` preview reads the floor the
 * member's own key reads (the member's sources), through the same federated scope the preview's other reads use.
 */
import type { OperationContext } from './contract.ts';
import { previewSourceIds, sourceScopeOpts } from './context.ts';

export function doctorSourceIds(ctx: OperationContext): string[] | undefined {
  const preview = previewSourceIds(ctx);
  if (preview) return preview;
  const scope = sourceScopeOpts(ctx);
  return scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : undefined);
}
