/**
 * Issue #13137: unified post-handler MCP delivery formatting and size budgeting.
 *
 * - Compact tools (`search`, `query`, `get_backlinks`, `traverse_graph`, etc.)
 *   serialize compact JSON and stay strictly under the 50,000 UTF-16 char MCP cutoff.
 * - Whole-document retrieval tools (`get_page`, `fetch`, `get_chunks`,
 *   explicit-override `recall`, `assemble_evidence`) declare
 *   `_meta["anthropic/maxResultSizeChars"]` (300,000), serialize readable
 *   multiline JSON (`JSON.stringify(body, null, 2)`) so disk spills work cleanly
 *   with line-based `Read`, and enforce their bounded 300,000-char ceiling.
 */

import type { Notice, ToolResultShape } from '../core/agent-output.ts';
import { safeSplitIndex } from '../core/text-safe.ts';
import {
  budgetMcpRecallResult,
  hasExplicitSizingParam,
  ROOM_ACCESS_ROW_OVERHEAD_BYTES,
} from './recall-inline-budget.ts';
import { budgetMcpSearchResult, MCP_COMPACT_TOTAL_MAX_CHARS } from './search-inline-budget.ts';
import { WHOLE_READ_MAX_RESULT_CHARS } from './tool-defs.ts';

/** Body ceiling for multiline whole-read JSON, leaving headroom for notices and room marks under 300,000 chars. */
export const WHOLE_READ_BODY_MAX_CHARS = WHOLE_READ_MAX_RESULT_CHARS - 20_000;

const ALWAYS_MULTILINE_WHOLE_READ_OPS: ReadonlySet<string> = new Set([
  'get_page',
  'fetch',
  'get_chunks',
  'assemble_evidence',
]);

const COMPACT_CAPPED_OPS: ReadonlySet<string> = new Set([
  'search',
  'query',
  'get_backlinks',
  'get_links',
  'traverse_graph',
]);

export interface McpResultBudgetOpts {
  remote?: boolean;
  thinClient?: boolean;
  resultRows?: 'lean' | 'full';
  surface?: 'verbs' | 'core' | 'starter' | 'full';
  canGetPage?: boolean;
}

/** Decide compact vs readable multiline JSON serialization for an MCP tool call. */
export function mcpResultFormat(
  name: string,
  params: Record<string, unknown> | undefined,
  opts: { remote?: boolean; thinClient?: boolean },
): 'compact' | 'multiline' {
  if (opts.remote === false || opts.thinClient === true) return 'compact';
  if (ALWAYS_MULTILINE_WHOLE_READ_OPS.has(name)) return 'multiline';
  if (name === 'recall' && hasExplicitSizingParam(params)) return 'multiline';
  return 'compact';
}

function multilineJsonLength(value: unknown): number {
  return JSON.stringify(value, null, 2).length;
}

/** Enforce the 300,000-char declared whole-read ceiling on explicit-override recall responses. */
function capExplicitRecallWholeRead(
  result: unknown,
  params: Record<string, unknown> | undefined,
  opts: McpResultBudgetOpts,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const rec = result as { facts?: unknown[]; results?: unknown[] };
  const rowCount = (Array.isArray(rec.facts) ? rec.facts.length : 0) + (Array.isArray(rec.results) ? rec.results.length : 0);
  if (multilineJsonLength(result) + rowCount * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
    return result;
  }
  // Compact through the existing recall budgeter at a generous budget scaled for 2-space multiline JSON.
  let targetBytes = Math.floor(WHOLE_READ_BODY_MAX_CHARS * 0.78);
  let out: unknown = result;
  for (let attempt = 0; attempt < 4; attempt++) {
    out = budgetMcpRecallResult(result, undefined, { ...opts, resultRows: undefined, maxBytes: targetBytes });
    const outRec = out as { facts?: unknown[]; results?: unknown[] };
    const outRows = (Array.isArray(outRec.facts) ? outRec.facts.length : 0) + (Array.isArray(outRec.results) ? outRec.results.length : 0);
    if (multilineJsonLength(out) + outRows * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
      return out;
    }
    targetBytes = Math.floor(targetBytes * 0.7);
  }
  return out;
}

/** Enforce the 300,000-char declared whole-read ceiling on assemble_evidence responses. */
function capAssembleEvidenceWholeRead(result: unknown): { result: unknown; notice?: Notice } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { result };
  const rec = result as { results?: Array<Record<string, unknown>>; delivery?: Record<string, unknown> };
  if (!Array.isArray(rec.results) || rec.results.length === 0) return { result };
  if (multilineJsonLength(result) + rec.results.length * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
    return { result };
  }
  const kept = [...rec.results];
  while (kept.length > 1) {
    kept.pop();
    const candidate = { ...rec, results: kept };
    if (multilineJsonLength(candidate) + kept.length * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
      return {
        result: candidate,
        notice: {
          code: 'listing_truncated',
          kind: 'info',
          why: `assemble_evidence returned ${kept.length} of ${rec.results.length} hits to stay within its 300,000-char limit; pass fewer hits or a smaller budget_tokens to read the rest.`,
        },
      };
    }
  }
  const single = { ...kept[0]! };
  if (typeof single.chunk_text === 'string' && multilineJsonLength({ ...rec, results: [single] }) > WHOLE_READ_BODY_MAX_CHARS) {
    const cut = safeSplitIndex(single.chunk_text, Math.max(1_000, WHOLE_READ_BODY_MAX_CHARS - 8_000));
    single.chunk_text = single.chunk_text.slice(0, cut) + '\n\n[…]';
  }
  return {
    result: { ...rec, results: [single] },
    notice: {
      code: 'listing_truncated',
      kind: 'info',
      why: 'assemble_evidence was trimmed to stay within its 300,000-char limit; use get_page with lines or bytes to read the remaining text.',
    },
  };
}

/**
 * Single dispatch seam for post-handler MCP result budgeting:
 * - default `recall` -> 23 KB compact inline budget (GST-5567)
 * - explicit-override `recall` -> bounded <= 300k multiline whole-read ceiling
 * - `search` / `query` -> query-relevant compact excerpts (< 50k chars)
 * - `assemble_evidence` -> bounded <= 300k multiline whole-read ceiling
 */
export function applyMcpResultBudget(
  name: string,
  result: unknown,
  params: Record<string, unknown> | undefined,
  opts: McpResultBudgetOpts,
  notices: Notice[],
): unknown {
  if (opts.remote === false || opts.thinClient === true) return result;
  if (name === 'recall') {
    return hasExplicitSizingParam(params)
      ? capExplicitRecallWholeRead(result, params, opts)
      : budgetMcpRecallResult(result, params, opts);
  }
  if (name === 'search' || name === 'query') {
    const { result: budgeted, notice } = budgetMcpSearchResult(name, result, params, opts);
    if (notice) notices.push(notice);
    return budgeted;
  }
  if (name === 'assemble_evidence') {
    const { result: budgeted, notice } = capAssembleEvidenceWholeRead(result);
    if (notice) notices.push(notice);
    return budgeted;
  }
  return result;
}

/**
 * Final guard on extra evidence blocks spliced after content[0] so notices +
 * evidence blocks never push a compact MCP response past 50,000 UTF-16 chars.
 */
export function clampCompactExtraBlocks(
  name: string,
  built: ToolResultShape,
  evidenceBlockCount: number,
  opts: { remote?: boolean; thinClient?: boolean },
): void {
  if (opts.remote === false || opts.thinClient === true) return;
  if (!COMPACT_CAPPED_OPS.has(name) || evidenceBlockCount <= 0) return;
  const total = () => built.content.reduce((sum, b) => sum + b.text.length, 0);
  if (total() <= MCP_COMPACT_TOTAL_MAX_CHARS) return;
  // Trim extra evidence blocks (indices 1..evidenceBlockCount) from last to first.
  for (let i = evidenceBlockCount; i >= 1 && total() > MCP_COMPACT_TOTAL_MAX_CHARS; i--) {
    const excess = total() - MCP_COMPACT_TOTAL_MAX_CHARS;
    const block = built.content[i];
    if (!block) continue;
    const keep = block.text.length - excess - 24;
    if (keep < 120) {
      built.content.splice(i, 1);
    } else {
      const cut = safeSplitIndex(block.text, keep);
      block.text = block.text.slice(0, cut) + '\n[…]';
    }
  }
}
