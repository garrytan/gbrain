/**
 * A remote caller's keyword view (SearchOpts.visibleKeyword, src/core/search/visible-keyword.ts) across the owner socket.
 *
 * The hook is three async functions that return rows, and the socket carries only void notifications back to a client, so
 * the functions cannot cross. The client sends a tag per function instead, and the owner builds the same hook over its own
 * engine under the caller's access record the frame carries (server.ts runs the call inside it). The keyword statements run
 * on the owner, so the decisions the hook takes (the any-word retry, the probes, the full page) are taken there on the rows
 * the caller can read; the client never sees a row the hook would drop.
 */
import type { BrainEngine } from '../../engine.ts';
import type { OperationContext } from '../../ops/contract.ts';
import type { VisibleKeyword } from '../../search/visible-keyword.ts';

const PARTS: ReadonlySet<string> = new Set<keyof VisibleKeyword>(['strict', 'rows', 'redact']);

/** The part of the hook a function at `path` is (`args[1].visibleKeyword.strict` is `strict`), or null when it is some other function. */
export function visibleKeywordPart(path: string): string | null {
  const match = /\.visibleKeyword\.([a-z]+)$/.exec(path);
  return match && PARTS.has(match[1]!) ? match[1]! : null;
}

/** The function a client's tag stands for, over the owner's engine; null when the wire is not one of this module's tags. */
export function rebuildVisibleKeywordPart(wire: { [key: string]: unknown }, engine: BrainEngine): ((...args: unknown[]) => Promise<unknown>) | null {
  const part = wire.visibleKeyword;
  if (typeof part !== 'string' || !PARTS.has(part)) return null;
  return async (...args: unknown[]) => {
    // Loaded when first used: the owner socket's modules do not take the search stack in at load.
    const { visibleKeywordFor } = await import('../../search/visible-keyword.ts');
    const hook = visibleKeywordFor({ engine, remote: true } as unknown as OperationContext).visibleKeyword as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    return hook[part]!(...args);
  };
}
