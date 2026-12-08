/**
 * Op-layer validation, actionable refusals, notices, and redaction-safe meta
 * emission for inline query operators (sb2-09 Part 1 PR 2, GST-5482).
 */
import { hasCJK } from '../cjk.ts';
import { opError, type OperationContext, type OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { redactQueryForDiagnostics } from './output-redaction.ts';
import {
  buildOperatorsMeta,
  parseQueryOperators,
  type ParsedQueryOperators,
  type QueryOperatorRefusal,
  type QueryOperatorsMeta,
} from './query-operators.ts';

export type OperatorTool = 'search' | 'query' | 'recall';

export interface OperatorValidationOpts {
  sourceId?: string;
  protocolVersion?: number;
}

/** Throw a typed OperationError('invalid_params') for a query-operator refusal. */
export function throwQueryOperatorRefusal(
  refusal: QueryOperatorRefusal,
  tool: OperatorTool,
  opts?: OperatorValidationOpts,
): never {
  const sourceId = opts?.sourceId && opts.sourceId !== '__all__' ? opts.sourceId : undefined;
  let err: OperationError;
  if (refusal.kind === 'path_operator_unsupported') {
    const pattern = refusal.firstPattern;
    const findArgs: Record<string, unknown> = { pattern, ...(sourceId ? { source_id: sourceId } : {}) };
    const findArgv = ['gbrain', 'find', pattern, ...(sourceId ? ['--source-id', sourceId] : [])];
    err = opError('invalid_params', `${tool}: ${refusal.message}`, refusal.suggestion, {
      reason: refusal.kind,
      fix: readFix(`List pages matching "${pattern}" with find_pages.`, {
        argv: findArgv,
        mcp: { tool: 'find_pages', arguments: findArgs },
      }),
    });
  } else if (refusal.kind === 'operator_only' && refusal.firstPathPattern) {
    const pattern = refusal.firstPathPattern;
    const findArgs: Record<string, unknown> = { pattern, ...(sourceId ? { source_id: sourceId } : {}) };
    const findArgv = ['gbrain', 'find', pattern, ...(sourceId ? ['--source-id', sourceId] : [])];
    err = opError('invalid_params', `${tool}: ${refusal.message}`, refusal.suggestion, {
      reason: refusal.kind,
      fix: readFix(`List pages matching "${pattern}" with find_pages.`, {
        argv: findArgv,
        mcp: { tool: 'find_pages', arguments: findArgs },
      }),
    });
  } else {
    err = opError('invalid_params', `${tool}: ${refusal.message}`, refusal.suggestion, {
      reason: refusal.kind,
    });
  }
  if (opts?.protocolVersion !== undefined) err.protocolVersion = opts.protocolVersion;
  throw err;
}

/** Parse and validate query operators in Wave 1 (path:/-path: refused with find_pages pointer). */
export function parseAndValidateQueryOperators(
  raw: string,
  tool: OperatorTool,
  opts?: OperatorValidationOpts,
): ParsedQueryOperators {
  const parsed = parseQueryOperators(raw, { allowPathGlobs: false });
  if (parsed.refusal) throwQueryOperatorRefusal(parsed.refusal, tool, opts);
  return parsed;
}

/** Wave 1 refusal: CJK match: "keyword" (or CJK exclusions / CJK aliases under match: "keyword") requires engine-level CJK negation pushdown (Part 2). */
export function refuseCjkKeywordExclusions(
  _ctx: Pick<OperationContext, 'remote'>,
  p: Record<string, unknown>,
  ops: ParsedQueryOperators,
  hasCjkAlias = false,
): void {
  if (!ops.hasExclusions) return;
  if (!hasCjkAlias && !ops.ftsExclusionsOmitted && !hasCJK(ops.cleanQuery) && !ops.hasCjkExclusions) return;
  const retryArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === 'match' || k === 'cursor' || k.startsWith('_') || v === undefined) continue;
    retryArgs[k] = v;
  }
  const argv = ['gbrain', 'search', String(p.query ?? '')];
  if (p.source_id === '__all__' || p.all_sources === true) argv.push('--all-sources');
  else if (typeof p.source_id === 'string' && p.source_id.length > 0) argv.push('--source-id', p.source_id);
  if (typeof p.type === 'string' && p.type.length > 0) argv.push('--type', p.type);
  if (Array.isArray(p.types) && p.types.length > 0) argv.push('--types', JSON.stringify(p.types));
  if (typeof p.limit === 'number' && Number.isFinite(p.limit)) argv.push('--limit', String(p.limit));
  throw opError(
    'invalid_params',
    'search: inline exclusions (-term / -"phrase") cannot be pushed down in match: "keyword" for this query (CJK, non-English FTS, stopword-only aliases, or compiled query length limit).',
    'Confirm rerunning without match: "keyword" (hybrid mode enforces exclusions across every arm and may call the configured embedding provider).',
    {
      reason: 'cjk_keyword_exclusions_unsupported',
      fix: {
        ask_user: true,
        argv,
        mcp: { tool: 'search', arguments: retryArgs },
        consent: ['egress'],
        actor: 'agent',
        why: 'Hybrid search enforces inline exclusions across every arm and may send the positive query to the configured embedding provider.',
        user_message: 'Inline exclusions on this query require hybrid search instead of keyword-only mode, which may call the configured embedding provider. Confirm before rerunning.',
        requires_exclusive: false,
      },
    },
  );
}

/** Emit any non-fatal operator normalization notices (e.g. degenerate OR branch). */
export function emitQueryOperatorNotices(
  ctx: Pick<OperationContext, 'emitNotice'>,
  ops: ParsedQueryOperators,
): void {
  for (const n of ops.notices) ctx.emitNotice?.(n);
}

/**
 * Deterministic caller-only `_meta.retrieval.operators` payload, fail-closed
 * when the raw query contains any recognized secret (zero existence oracle,
 * zero secret echo).
 */
export function safeOperatorsMeta(ops: ParsedQueryOperators): QueryOperatorsMeta | undefined {
  if (!ops.hasOperators) return undefined;
  if (redactQueryForDiagnostics(ops.raw) === '') return undefined;
  return buildOperatorsMeta(ops);
}
