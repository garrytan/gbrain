import type { OperationContext } from './contract.ts';
import { invalidParam } from './op-fix.ts';

/** `query` and `recall`: the MCP layer takes a `rows:` cursor out of the call (src/mcp/answer-fit.ts); no other cursor exists for them. */
export const ROWS_CURSOR_PARAM = { type: 'string' as const, description: 'From the "Next part" line.', fullSurfaceOnly: true };

export function refuseUnknownCursor(ctx: OperationContext, op: 'query' | 'recall', p: Record<string, unknown>): void {
  if (p.cursor === undefined || p.cursor === null || p.cursor === '') return;
  throw invalidParam(ctx, op, 'cursor', `${op}: cursor is not one this tool returned.`, { def: ROWS_CURSOR_PARAM, example: op === 'recall' ? 'rows:0.7' : 'rows:7' });
}
