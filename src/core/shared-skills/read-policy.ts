/**
 * What the shared-skills catalog reads for a local `gbrain <op> --as <member>` preview. The preview runs with the remote
 * flag off (it keeps local write routing) but reads what the member's key reads, so every read decision below follows
 * appliesHiddenCitationPolicy, never the bare flag. A preview has no credential: it cannot know the member's scopes,
 * operation grant, surface or the principal id its audiences name, so each answer here is the narrowest a member key
 * can hold (read scope, the full surface, no operation grant, only the `readers` audience) and fails closed.
 */
import { opAllowedForBoundClient, readerSourceIds, sourceScopeOpts } from '../ops/context.ts';
import type { Operation, OperationContext } from '../ops/contract.ts';
import { appliesHiddenCitationPolicy } from '../search/private-visibility.ts';
import { operationScopesAllowed } from '../scope.ts';
import { filterOpsForSurface } from '../../mcp/surface.ts';

/** True for the local `--as` preview: the reader the member's key is, on a context that is not remote. */
export function previewReadsSkills(ctx: OperationContext): boolean {
  return ctx.remote === false && appliesHiddenCitationPolicy(ctx);
}

/**
 * The audience principal a preview reads as: it names no real principal (a control character, which no audience list
 * can hold), so only `readers` files and skills reach it, never one addressed to the local writer or to a credential.
 */
export const PREVIEW_READER_PRINCIPAL = '\u0000as-preview';

/** The scopes a preview assumes of the member's key: the base read scope every catalog reader holds. */
export const PREVIEW_SKILL_SCOPES: readonly string[] = ['read'];

/** The sources a catalog read spans: the member's floor for a preview, the grant ladder otherwise (null: no narrowing). */
export function skillReadSourceIds(ctx: OperationContext): string[] | null {
  if (previewReadsSkills(ctx)) return readerSourceIds(ctx) ?? [];
  const scope = sourceScopeOpts(ctx);
  return scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : null);
}

/** The transport whose publish gates apply to the reader: the HTTP gates for a preview (a member reads over HTTP). */
export function skillReadTransport(ctx: OperationContext): string | undefined {
  return previewReadsSkills(ctx) ? 'http' : ctx.transport;
}

/** Whether a member key at the preview's assumed grant can call `op`; `gateDisabled` is the publish-gate set (null: unknown, so gated ops are not callable). */
export function previewOpCallable(op: Operation, gateDisabled?: ReadonlySet<string>): boolean {
  if (op.localOnly || !opAllowedForBoundClient(undefined, op)) return false;
  if (filterOpsForSurface([op], 'full').length === 0) return false;
  if (op.publishGateKey && (!gateDisabled || gateDisabled.has(op.name))) return false;
  return operationScopesAllowed([...PREVIEW_SKILL_SCOPES], op);
}
