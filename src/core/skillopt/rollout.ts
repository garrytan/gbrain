/**
 * SkillOpt rollout: execute a skill against one benchmark task.
 *
 * Per D2: uses `gateway.toolLoop` directly with NO persistence callbacks.
 * SkillOpt rollouts are transient eval data — they don't pollute
 * `subagent_messages` / `subagent_tool_executions`.
 *
 * Per D13: tool registry is the read-only subset of BRAIN_TOOL_ALLOWLIST.
 * Excluded ops: `put_page`, `submit_job`, `file_upload` (the latter two
 * aren't in BRAIN_TOOL_ALLOWLIST anyway, but documenting for clarity).
 * The optimizer's loop can call `search`, `query`, `get_page`, etc., but
 * cannot WRITE to the user's brain.
 *
 * Each rollout returns a `Trajectory` capturing the final assistant text,
 * tool calls (with inputs + outputs), token usage, and stop reason. The
 * caller (orchestrator) feeds the trajectory to the judge for scoring.
 */

import { chat as gatewayChat, toolLoop, type ChatMessage, type ChatToolDef, type ToolHandler } from '../ai/gateway.ts';
import { BRAIN_TOOL_ALLOWLIST } from '../minions/tools/brain-allowlist.ts';
import { paramDefToSchema } from '../../mcp/tool-defs.ts';
import { findInvalidParam, normalizeOptionalParams, schemaInvalidParams } from '../../mcp/validate-params.ts';
import { asAgentToolError } from '../../mcp/dispatch.ts';
import { operations, type OperationContext } from '../operations.ts';
import { loadConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { ALL_SOURCES, localFederatedSourceIds, resolveSourceWithTier, SourceTargetError } from '../source-resolver.ts';
import { SKILLOPT_PURPOSE, type BenchmarkTask, type Trajectory } from './types.ts';
import { sharedSkillToolAccess } from '../shared-skills/tool-access.ts';
import { authorizeSkillRead } from '../shared-skills/policy.ts';
import { parseSkillFrontmatter } from '../skill-frontmatter.ts';

/** An op a rollout may call: it exists, is not mutating and is not local-only. */
function isRolloutReadOp(name: string): boolean {
  const op = operations.find((o) => o.name === name);
  return op !== undefined && !op.mutating && !op.localOnly;
}

/**
 * D13: which tools SkillOpt rollouts are allowed to call: BRAIN_TOOL_ALLOWLIST
 * minus every mutating or local-only op (put_page, add_timeline_entry). The
 * rollout test pins the zero-write invariant.
 */
export const READ_ONLY_BRAIN_TOOLS: ReadonlySet<string> = new Set([...BRAIN_TOOL_ALLOWLIST].filter(isRolloutReadOp));

/**
 * B1.5: read ops a skill may add to its rollouts by naming them in its
 * frontmatter `tools:`. Each was reviewed for side effects under remote=true;
 * add one only after the same review.
 */
const SKILL_DECLARABLE_TOOLS: ReadonlySet<string> = new Set(['recall', 'get_timeline']);

/** The tools a rollout of this skill offers: the read-only base plus the reviewed read ops its frontmatter declares. */
export function rolloutToolsForSkill(skillText: string): ReadonlySet<string> {
  const declared = (parseSkillFrontmatter(skillText)?.tools ?? []).filter((n) => SKILL_DECLARABLE_TOOLS.has(n) && isRolloutReadOp(n));
  return new Set([...READ_ONLY_BRAIN_TOOLS, ...declared]);
}

export interface RolloutOpts {
  operationContext?: OperationContext;
  engine: BrainEngine;
  skillText: string;
  task: BenchmarkTask;
  /** Provider:model string for the target model. */
  targetModel: string;
  /** Max agent turns. Default 20. */
  maxTurns?: number;
  /** AbortSignal for cooperative cancellation (e.g. budget exhausted). */
  abortSignal?: AbortSignal;
  /** F10: when true, enable write-capture (virtual put_page/submit_job/file_upload). */
  writeCapture?: boolean;
  /** B1.5: tool names to offer instead of rolloutToolsForSkill(skillText); mutating and local-only ops are still dropped. */
  allowedTools?: ReadonlySet<string>;
  /** Test seam — substitute the toolLoop call. */
  toolLoopFn?: typeof toolLoop;
  /** Test seam — substitute chat (currently unused; toolLoop wraps chat). */
  chatFn?: typeof gatewayChat;
}

/**
 * Run one rollout. Returns a Trajectory; never throws on agent-side failures
 * (max_turns, refusal, aborted) — those land in `trajectory.stop_reason` so
 * the caller can score them appropriately.
 *
 * Throws ONLY on infrastructure errors (no engine, unknown target model) or
 * BudgetExhausted (which propagates via gateway → MUST_ABORT_ERROR_TAGS).
 */
export async function runRollout(opts: RolloutOpts): Promise<Trajectory> {
  const { engine, skillText, task, targetModel } = opts;
  const startedAt = Date.now();

  // Build the tool handlers + defs. F10: when write-capture is on, swap
  // in the virtual-write registry (read-only base + virtual put_page /
  // submit_job / file_upload). Default: read-only allowlist only (D13).
  const original = opts.operationContext;
  const ctx = original ?? (() => localSkillOptContext(engine));
  if (original && original.engine !== engine) throw new Error('Optimizer context engine mismatch');
  const allowed = original && original.remote !== false ? new Set(await sharedSkillToolAccess(original)) : undefined;
  let defs, handlers;
  if (opts.writeCapture) {
    const { buildWriteCaptureRegistry } = await import('./write-capture.ts');
    const registry = buildWriteCaptureRegistry(engine, buildReadOnlyToolRegistry(ctx, READ_ONLY_BRAIN_TOOLS, allowed));
    defs = registry.defs;
    handlers = registry.handlers;
  } else {
    const r = buildReadOnlyToolRegistry(ctx, opts.allowedTools ?? rolloutToolsForSkill(skillText), allowed);
    defs = r.defs;
    handlers = r.handlers;
  }

  // The skill text becomes the system prompt (D11: cacheSystem=true so the
  // candidate skill is cached across all rollouts in a single batch).
  const system = skillText;
  const initialMessages: ChatMessage[] = [{ role: 'user', content: task.task }];

  const toolLoopImpl = opts.toolLoopFn ?? toolLoop;

  // Capture tool calls as they fire. The toolLoop's callbacks fire in
  // ordering: onToolCallStart -> handler.execute -> onToolCallComplete|Failed.
  // We capture outputs in a Map keyed by gbrainToolUseId so we can stitch
  // them into the trajectory's tool_calls array (preserving call order).
  const toolCalls: Trajectory['tool_calls'] = [];
  const callsById = new Map<string, number>(); // gbrainToolUseId -> index in toolCalls
  let nextOrdinal = 0;

  const result = await toolLoopImpl({
    model: targetModel,
    system,
    initialMessages,
    tools: defs,
    toolHandlers: handlers,
    maxTurns: opts.maxTurns ?? 20,
    cacheSystem: true, // D11: candidate skill is stable for a step's batch.
    abortSignal: opts.abortSignal,
    purpose: SKILLOPT_PURPOSE.target,
    allowFallback: false,
    onToolCallStart: async (_turnIdx, _messageIdx, _ordinal, toolName, input, providerToolCallId) => {
      const gbrainToolUseId = `skillopt-${nextOrdinal++}-${providerToolCallId}`;
      const idx = toolCalls.length;
      callsById.set(gbrainToolUseId, idx);
      toolCalls.push({ name: stripBrainPrefix(toolName), input });
      return { gbrainToolUseId };
    },
    onToolCallComplete: async (gbrainToolUseId, output) => {
      const idx = callsById.get(gbrainToolUseId);
      if (idx !== undefined && toolCalls[idx]) {
        toolCalls[idx]!.output = output;
      }
    },
    onToolCallFailed: async (gbrainToolUseId, error) => {
      const idx = callsById.get(gbrainToolUseId);
      if (idx !== undefined && toolCalls[idx]) {
        toolCalls[idx]!.failed = true;
        toolCalls[idx]!.output = { error };
      }
    },
  });

  // Final assistant text: concatenate text blocks from the last assistant message.
  const lastAssistant = [...result.messages].reverse().find((m) => m.role === 'assistant');
  let finalText = '';
  if (lastAssistant && typeof lastAssistant.content === 'string') {
    finalText = lastAssistant.content;
  } else if (lastAssistant && Array.isArray(lastAssistant.content)) {
    finalText = lastAssistant.content
      .filter((b) => b.type === 'text')
      .map((b) => ('text' in b ? b.text : ''))
      .join('\n')
      .trim();
  }

  return {
    task_id: task.task_id,
    task: task.task,
    final_text: finalText,
    tool_calls: toolCalls,
    usage: result.totalUsage,
    turns: result.totalTurns,
    stop_reason: result.stopReason,
    duration_ms: Date.now() - startedAt,
  };
}

// ─── Tool registry construction ──────────────────────────────────────────

/** Bind the local caller's read scope before scoring. Model-chosen tool calls still execute as remote. */
export async function localSkillOptContext(engine: BrainEngine, config = loadConfig()): Promise<OperationContext> {
  const { source_id: sourceId, tier } = await resolveSourceWithTier(engine, null);
  if (sourceId === ALL_SOURCES) {
    throw new SourceTargetError('SkillOpt rollouts require a bound source. Set GBRAIN_SOURCE to a source id or unset it to use the local default.');
  }
  return {
    engine,
    config: config ?? { engine: engine.kind },
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
    remote: false,
    sourceId,
    localFederatedSourceIds: await localFederatedSourceIds(engine, sourceId, tier),
  };
}

interface ToolRegistry {
  defs: ChatToolDef[];
  handlers: Map<string, ToolHandler>;
}

/**
 * Build the read-only tool registry that SkillOpt rollouts call into.
 *
 * Tool names are prefixed `brain_` for Anthropic-name compliance (same
 * convention as the subagent handler's buildBrainTools).
 */
export function buildReadOnlyToolRegistry(context: OperationContext | (() => Promise<OperationContext>), offered = READ_ONLY_BRAIN_TOOLS, allowed?: ReadonlySet<string>): ToolRegistry {
  // Standalone registries can be inspected without a brain read. Bind once if a tool actually runs.
  let local: Promise<OperationContext> | undefined;
  const defs: ChatToolDef[] = [];
  const handlers = new Map<string, ToolHandler>();
  const ops = operations.filter(op => offered.has(op.name) && !op.mutating && !op.localOnly && (!allowed || allowed.has(op.name)));
  const opNames = new Set(ops.map(op => op.name));
  for (const op of ops) {
    const toolName = `brain_${op.name}`;
    defs.push({
      name: toolName,
      description: op.description,
      inputSchema: paramsToSchema(op.params),
    });
    handlers.set(toolName, {
      idempotent: true, // All read-only ops are idempotent by construction.
      execute: async (input: unknown) => {
        let active: OperationContext | undefined;
        try {
          active = typeof context === 'function' ? await (local ??= context()) : context;
          if (active.remote !== false) active = await authorizeSkillRead(active, op.name);
          const params = normalizeOptionalParams(op, (input as Record<string, unknown>) ?? {});
          const failure = findInvalidParam(op, params);
          if (failure) throw schemaInvalidParams(op, failure, { remote: true }, params);
          return await op.handler({ ...active, remote: true }, params);
        } catch (e) {
          throw asAgentToolError(e, op.name, active ?? { sourceId: '' }, opNames);
        }
      },
    });
  }
  return { defs, handlers };
}

function stripBrainPrefix(toolName: string): string {
  return toolName.startsWith('brain_') ? toolName.slice('brain_'.length) : toolName;
}

/**
 * Build a valid JSON Schema for a tool's params via the shared `paramDefToSchema`
 * (the single source of truth, also used by the stdio MCP + subagent registries).
 * The prior inline mapper dropped `items` on array params, producing an invalid
 * `{type:'array'}` that AI SDK v6's tool-schema validation rejects — every real
 * rollout crashed before this. Recursive on items/enum/default per param.
 */
function paramsToSchema(params: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'object' as const,
    properties: Object.fromEntries(
      Object.entries(params).map(([k, v]) => [k, paramDefToSchema(v as never)]),
    ),
    required: Object.entries(params)
      .filter(([, v]) => (v as { required?: boolean }).required === true)
      .map(([k]) => k),
  };
}
