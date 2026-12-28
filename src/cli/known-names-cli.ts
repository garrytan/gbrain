/**
 * gskills G8: the command line's part of `gbrain known-names` (op known_names, src/core/ops/known-names.ts).
 *
 * - Its default reads every source the caller may read, so a GBRAIN_SOURCE / .gbrain-source binding never narrows it:
 *   only an explicit --source does, sent as the op's own source_id on every path (thin client, live serve, cold open).
 * - A member read (--as) is never answered by a live serve, which answers as the owner, and never waits on its lock.
 * - Over a thin client, a remote that answers unknown_tool is told apart: a server that has the op but hides it from
 *   this connection (whoami features.known_names_v1) refuses known_names_surface_hidden; an older server owner_unavailable.
 */
import type { GBrainConfig } from '../core/config.ts';
import type { Operation } from '../core/ops/contract.ts';
import { opError } from '../core/ops/contract.ts';
import { resolveSourceIdEngineFree } from '../core/source-resolver.ts';

export const AMBIENT_FREE_SCOPE_OPS: ReadonlySet<string> = new Set(['known_names']);

/** Thin client: an explicit --source becomes source_id; an ambient binding is dropped. Returns null (no ambient binding was applied). */
export function ambientFreeThinClientScope(params: Record<string, unknown>, explicit: string | null, cwd?: string): null {
  if (explicit) params.source_id = resolveSourceIdEngineFree(explicit, cwd) ?? explicit;
  return null;
}

/** Live serve and cold open: --source travels as source_id, so the routing scope (which also carries ambient bindings) never narrows the read. */
export function takeExplicitSource(op: Operation, params: Record<string, unknown>): void {
  if (!AMBIENT_FREE_SCOPE_OPS.has(op.name) || typeof params.source !== 'string' || params.source.length === 0) return;
  params.source_id ??= params.source;
  delete params.source;
}

/** The refusal for a member read (--as) while a live process holds the selected PGLite brain, else null. */
export async function memberReadBesideServe(opName: string, as: string | undefined, cfg: GBrainConfig | null, brain?: string | null): Promise<Error | null> {
  if (as === undefined || opName !== 'known_names') return null;
  const { residentOwnerHolds } = await import('../core/persistence/local-client.ts');
  if (!residentOwnerHolds(cfg, brain)) return null;
  return opError('known_names_owner_busy', 'A running gbrain serve holds this brain, and it answers known_names only as the owner, so the member read (--as) was not run.',
    "Read as the member through the member's own MCP connection, or stop the serve and run the command again.");
}

/** A remote's unknown_tool for known_names, told apart by whoami's features; any other error passes through. */
export async function knownNamesRemoteError(cfg: GBrainConfig, e: unknown, timeoutMs: number): Promise<unknown> {
  const { remoteErrorCode } = await import('./page-render.ts');
  if (remoteErrorCode(e) !== 'unknown_tool') return e;
  const { callRemoteTool, unpackToolResult } = await import('../core/mcp-client.ts');
  const who = await callRemoteTool(cfg, 'whoami', {}, { timeoutMs }).then(r => unpackToolResult(r) as { features?: Record<string, unknown> }).catch(() => null);
  if (who?.features?.known_names_v1 === true) {
    return opError('known_names_surface_hidden', "The brain has known_names, but this connection's tool surface or operation list leaves it out.",
      "Ask the brain owner to add known_names to this connection's operations (gbrain auth rescope ... --operations <current>,known_names), or to switch it to the full surface; until then treat names as unchecked.");
  }
  return opError('owner_unavailable', 'The remote brain does not offer known_names: it runs an older gbrain, or this connection cannot tell.',
    'Ask the brain owner to upgrade gbrain on the brain host; until then treat names as unchecked.');
}
