/**
 * Subagent replay reconciliation, v1->v2 content-block adaptation, and
 * doom-loop-aware tool-round dispatch (peeled from subagent.ts).
 */

import type { BrainEngine } from '../../engine.ts';
import type { ChatBlock, ChatMessage, ToolLoopDoomController } from '../../ai/gateway.ts';
import type { SubagentJobContext, SubagentRefreshHold } from './subagent-refresh-hold.ts';
import type { ContentBlock, ToolDef } from '../types.ts';
import {
  retainToolWriteRequestId,
  awaitCommittedToolWrite,
  isPendingToolWrite,
} from '../tool-write-identity.ts';
import { acquireLease, releaseLease, RateLeaseUnavailableError, renewLeaseWithBackoff } from '../rate-leases.ts';
import { logSubagentHeartbeat } from './subagent-audit.ts';
import {
  loadPriorMessages,
  persistMessage,
  persistToolExecPending,
  persistToolExecComplete,
  persistToolExecFailed,
  type PersistedMessage,
  type PersistedToolExec,
  type PersistToolExecFailedResult,
  type PersistToolExecPendingResult,
} from './subagent-persistence.ts';
import {
  DOOM_LOOP_SKIP_MESSAGE,
  DoomLoopTracker,
  attachLoopWarningToAnthropicContent,
  attachLoopWarningToGatewayOutput,
  buildPersistedExecIndex,
  doomLoopStopToDiagnostic,
  extractAssistantToolCalls,
  isBalancedToolResultMessage,
  replayBalancedAssistantTurn,
  resolvePersistedToolExec,
  type DoomLoopDecision,
  type DoomLoopStopBlock,
} from '../doom-loop.ts';

export async function buildPersistedDoomLoopResult(
  engine: BrainEngine,
  jobId: number,
  stopBlock: DoomLoopStopBlock,
) {
  const priorMessages = await loadPriorMessages(engine, jobId);
  const tokens = { in: 0, out: 0, cache_read: 0, cache_create: 0 };
  for (const m of priorMessages) {
    if (m.tokens_in) tokens.in += m.tokens_in;
    if (m.tokens_out) tokens.out += m.tokens_out;
    if (m.tokens_cache_read) tokens.cache_read += m.tokens_cache_read;
    if (m.tokens_cache_create) tokens.cache_create += m.tokens_cache_create;
  }
  return {
    result: '',
    turns_count: priorMessages.filter(m => m.role === 'assistant').length,
    stop_reason: 'doom_loop' as const,
    tokens,
    doom_loop: doomLoopStopToDiagnostic(stopBlock),
  };
}

export function asStringIfNotObject(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function logDoomLoopDecision(jobId: number, turnIdx: number, decision: DoomLoopDecision): void {
  if (decision.action === 'warn' && decision.kind && decision.count != null && decision.windowSize != null) {
    logSubagentHeartbeat({
      job_id: jobId,
      event: 'doom_loop_warn',
      turn_idx: turnIdx,
      tool_name: decision.toolName,
      kind: decision.kind,
      count: decision.count,
      window_size: decision.windowSize,
    });
    return;
  }
  if (decision.action === 'stop' && decision.stopBlock) {
    const s = decision.stopBlock;
    logSubagentHeartbeat({
      job_id: jobId,
      event: 'doom_loop_stop',
      turn_idx: turnIdx,
      tool_name: s.tool_name,
      kind: s.kind,
      count: s.count,
      window_size: s.window_size,
      burst: s.burst,
    });
  }
}

export function makeGatewayTurnPermit(args: {
  engine: BrainEngine;
  jobId: number;
  leaseKey: string;
  maxConcurrent: number;
  leaseTtlMs: number;
  onLeaseLost: () => void;
  deferWhileRefreshing?: () => Promise<void>;
}) {
  const { engine, jobId, leaseKey, maxConcurrent, leaseTtlMs, onLeaseLost } = args;
  return async () => {
    await args.deferWhileRefreshing?.();
    const lease = await acquireLease(engine, leaseKey, jobId, maxConcurrent, { ttlMs: leaseTtlMs });
    if (!lease.acquired) {
      throw new RateLeaseUnavailableError(leaseKey, lease.activeCount, lease.maxConcurrent);
    }
    const leaseLost = new AbortController();
    let renewInFlight = false;
    const renewTimer = setInterval(() => {
      if (renewInFlight) return;
      renewInFlight = true;
      void renewLeaseWithBackoff(engine, lease.leaseId!, leaseTtlMs)
        .then((ok) => {
          if (!ok) {
            onLeaseLost();
            leaseLost.abort();
          }
        })
        .catch(() => { /* next tick retries */ })
        .finally(() => { renewInFlight = false; });
    }, Math.max(5_000, Math.floor(leaseTtlMs / 3)));
    (renewTimer as unknown as { unref?: () => void }).unref?.();
    return {
      release: () => {
        clearInterval(renewTimer);
        return releaseLease(engine, lease.leaseId!).catch(() => { /* best-effort */ });
      },
      signal: leaseLost.signal,
    };
  };
}

export function makeGatewayDoomLoopController(
  jobId: number,
  tracker: DoomLoopTracker,
): ToolLoopDoomController {
  return {
    skipMessage: DOOM_LOOP_SKIP_MESSAGE,
    observe(call) {
      const decision = tracker.record({
        messageIdx: call.messageIdx,
        ordinal: call.ordinal,
        toolName: call.toolName,
        input: call.input,
        output: call.output,
        isError: call.isError,
      });
      logDoomLoopDecision(jobId, call.turnIdx, decision);
      if (decision.action === 'warn' && decision.warningText) {
        return {
          action: 'warn',
          annotatedOutput: attachLoopWarningToGatewayOutput(call.output, call.isError, decision.warningText),
        };
      }
      if (decision.action === 'stop' && decision.stopBlock) {
        return {
          action: 'stop',
          stop: decision.stopBlock as unknown as Record<string, unknown>,
        };
      }
      return { action: 'none' };
    },
  };
}

/**
 * D5 — adapt v1 Anthropic content blocks to v2 ChatBlock shape on read.
 * Strips server-owned `gbrain_doom_loop_*` metadata blocks automatically.
 */
export function adaptContentBlocksToChatBlocks(blocks: unknown): ChatBlock[] | string {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return [];
  const out: ChatBlock[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const block = b as Record<string, unknown>;
    const t = block.type;
    const meta = block.providerMetadata && typeof block.providerMetadata === 'object'
      ? { providerMetadata: block.providerMetadata as Record<string, unknown> }
      : {};
    if (t === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text, ...meta });
    } else if (t === 'reasoning' && typeof block.text === 'string') {
      out.push({ type: 'reasoning', text: block.text, ...meta });
    } else if (t === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      out.push({
        type: 'tool-call',
        toolCallId: block.id,
        toolName: block.name,
        input: block.input ?? {},
      });
    } else if (t === 'tool-call' && typeof block.toolCallId === 'string' && typeof block.toolName === 'string') {
      out.push({
        type: 'tool-call',
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        input: block.input ?? {},
        ...meta,
      });
    } else if (t === 'tool_result' && typeof block.tool_use_id === 'string') {
      out.push({
        type: 'tool-result',
        toolCallId: block.tool_use_id,
        toolName: '__legacy__',
        output: block.content ?? null,
        isError: block.is_error === true,
      });
    } else if (t === 'tool-result' && typeof block.toolCallId === 'string') {
      out.push({
        type: 'tool-result',
        toolCallId: block.toolCallId,
        toolName: typeof block.toolName === 'string' ? block.toolName : '__legacy__',
        output: block.output ?? null,
        isError: block.isError === true,
        ...meta,
      });
    }
  }
  return out;
}

type PendingClaimResolution =
  | { action: 'execute' }
  | { action: 'adopt'; output: unknown; isError: boolean };

function resolvePendingClaim(args: {
  pending: PersistToolExecPendingResult;
  prior: PersistedToolExec | undefined;
  toolDef: ToolDef;
  toolCallId: string;
  toolName: string;
  messageIdx: number;
  ordinal: number;
}): PendingClaimResolution {
  const { pending, prior, toolDef, toolCallId, toolName, messageIdx, ordinal } = args;
  if (pending.claimed) return { action: 'execute' };
  const existing = pending.existing;
  if (prior?.status === 'pending' && existing?.tool_use_id === toolCallId) {
    if (existing.status === 'complete') {
      return { action: 'adopt', output: existing.output ?? null, isError: false };
    }
    if (existing.status === 'failed') {
      return { action: 'adopt', output: existing.error ?? 'tool failed', isError: true };
    }
    if (existing.status === 'pending' && toolDef.idempotent) {
      return { action: 'execute' };
    }
  }
  throw new Error(
    `concurrent tool execution conflict for "${toolName}" at message ${messageIdx} ordinal ${ordinal} ` +
    `(status=${existing?.status ?? 'unknown'}); reload and retry`,
  );
}

function resolveFailedSettlement(args: {
  failed: PersistToolExecFailedResult;
  fallbackError: string;
  toolCallId: string;
  toolName: string;
  messageIdx: number;
  ordinal: number;
}): { output: unknown; isError: boolean; applied: boolean } {
  const { failed, fallbackError, toolCallId, toolName, messageIdx, ordinal } = args;
  if (failed.applied) {
    return { output: fallbackError, isError: true, applied: true };
  }
  if (failed.tool_use_id !== toolCallId) {
    throw new Error(
      `concurrent tool execution conflict for "${toolName}" at message ${messageIdx} ordinal ${ordinal} ` +
      `(status=${failed.status}); reload and retry`,
    );
  }
  if (failed.status === 'complete') {
    return { output: failed.output ?? null, isError: false, applied: false };
  }
  return { output: failed.error ?? fallbackError, isError: true, applied: false };
}

// ── Gateway replay reconciliation (with DoomLoopTracker) ────

export interface ReconcileGatewayArgs {
  engine: BrainEngine;
  jobId: number;
  priorMessages: PersistedMessage[];
  priorTools: PersistedToolExec[];
  toolDefs: ToolDef[];
  signal: AbortSignal;
  jobDeadlineAtMs: number | null;
  refreshHold?: Partial<SubagentRefreshHold>;
  tracker: DoomLoopTracker;
}

export interface ReconcileGatewayResult {
  chatMessages: ChatMessage[];
  nextMessageIdx: number;
  terminalText: string | null;
  doomLoopStop: DoomLoopStopBlock | null;
  assistantTurns: number;
}

export async function reconcileGatewayReplay(args: ReconcileGatewayArgs): Promise<ReconcileGatewayResult> {
  const { engine, jobId, priorMessages, priorTools, toolDefs, signal, tracker } = args;
  const execIndex = buildPersistedExecIndex(priorTools);

  const work = priorMessages.map(m => {
    const adapted = adaptContentBlocksToChatBlocks(m.content_blocks);
    return {
      message_idx: m.message_idx,
      role: m.role,
      raw: m,
      blocks: typeof adapted === 'string' ? [{ type: 'text', text: adapted } as ChatBlock] : adapted,
    };
  });

  let maxIdx = work.reduce((mx, w) => Math.max(mx, w.message_idx), -1);
  let assistantSeen = 0;

  for (let i = 0; i < work.length; i++) {
    const msg = work[i]!;
    if (msg.role !== 'assistant') continue;
    const turnIdx = assistantSeen++;
    const toolCalls = msg.blocks.filter(
      (b): b is Extract<ChatBlock, { type: 'tool-call' }> => b.type === 'tool-call',
    );
    if (toolCalls.length === 0) continue;

    const next = work[i + 1];
    if (next && next.role === 'user' && next.blocks.some(b => b.type === 'tool-result')) {
      replayBalancedAssistantTurn(tracker, msg.raw, next.raw, execIndex);
      continue;
    }

    const idCounts = new Map<string, number>();
    for (const c of toolCalls) idCounts.set(c.toolCallId, (idCounts.get(c.toolCallId) ?? 0) + 1);

    const results: ChatBlock[] = [];
    let roundStop: DoomLoopStopBlock | null = null;

    for (let callIdx = 0; callIdx < toolCalls.length; callIdx++) {
      const call = toolCalls[callIdx]!;
      const idIsUniqueInTurn = (idCounts.get(call.toolCallId) ?? 0) <= 1;
      const exec = resolvePersistedToolExec(execIndex, msg.message_idx, callIdx, call.toolCallId, call.toolName, idIsUniqueInTurn);

      // Only synthesize a skip when no execution row exists; honor already-settled
      // or pending ledger rows truthfully (e.g. upgrade replay after an older worker).
      if (roundStop && !exec) {
        results.push({
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: DOOM_LOOP_SKIP_MESSAGE,
          isError: true,
        });
        continue;
      }

      let rawOutcome: unknown;
      let isError = false;
      if (exec?.status === 'complete') {
        rawOutcome = exec.output ?? null;
      } else if (exec?.status === 'failed') {
        rawOutcome = exec.error ?? 'tool failed';
        isError = true;
      } else {
        const toolDef = toolDefs.find(t => t.name === call.toolName);
        if (!toolDef) {
          const failed = await persistToolExecFailed(
            engine, jobId, msg.message_idx, callIdx, call.toolCallId, call.toolName, call.input,
            `tool "${call.toolName}" is not in the registry for this subagent`,
          );
          const settled = resolveFailedSettlement({
            failed,
            fallbackError: `tool "${call.toolName}" is not available`,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            messageIdx: msg.message_idx,
            ordinal: callIdx,
          });
          rawOutcome = settled.output;
          isError = settled.isError;
        } else {
          if (exec?.status === 'pending' && !toolDef.idempotent) {
            throw new Error(`non-idempotent tool "${call.toolName}" pending on resume; cannot safely re-run`);
          }
          retainToolWriteRequestId(call.input, jobId, msg.message_idx, callIdx, call.toolCallId, call.toolName);
          const pending = await persistToolExecPending(engine, jobId, msg.message_idx, callIdx, call.toolCallId, call.toolName, call.input);
          const claim = resolvePendingClaim({
            pending,
            prior: exec,
            toolDef,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            messageIdx: msg.message_idx,
            ordinal: callIdx,
          });
          if (claim.action === 'adopt') {
            rawOutcome = claim.output;
            isError = claim.isError;
          } else {
            try {
              rawOutcome = await awaitCommittedToolWrite({ deadlineAtMs: args.jobDeadlineAtMs, signal, ...args.refreshHold }, call.toolName,
                () => toolDef.execute(call.input, { engine, jobId, remote: true, signal }));
              await persistToolExecComplete(engine, jobId, msg.message_idx, callIdx, call.toolCallId, rawOutcome);
            } catch (e) {
              if (isPendingToolWrite(e)) throw e;
              const errText = e instanceof Error ? (e.stack ?? e.message) : String(e);
              const failed = await persistToolExecFailed(engine, jobId, msg.message_idx, callIdx, call.toolCallId, call.toolName, call.input, errText);
              const settled = resolveFailedSettlement({
                failed,
                fallbackError: errText,
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                messageIdx: msg.message_idx,
                ordinal: callIdx,
              });
              rawOutcome = settled.output;
              isError = settled.isError;
            }
          }
        }
      }

      let renderedOutput = rawOutcome;
      if (!roundStop) {
        const decision = tracker.record({
          messageIdx: msg.message_idx,
          ordinal: callIdx,
          toolName: call.toolName,
          input: exec?.input ?? call.input,
          output: rawOutcome,
          isError,
        });
        logDoomLoopDecision(jobId, turnIdx, decision);
        if (decision.action === 'warn' && decision.warningText) {
          renderedOutput = attachLoopWarningToGatewayOutput(rawOutcome, isError, decision.warningText);
        }
        if (decision.action === 'stop' && decision.stopBlock) {
          roundStop = decision.stopBlock;
        }
      }
      results.push({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: renderedOutput,
        ...(isError ? { isError: true } : {}),
      });
    }

    const resultIdx = msg.message_idx + 1;
    const persistedBlocks: ContentBlock[] = [
      ...(results as unknown as ContentBlock[]),
      ...(roundStop ? [roundStop as unknown as ContentBlock] : []),
    ];
    await persistMessage(engine, jobId, {
      message_idx: resultIdx,
      role: 'user',
      content_blocks: persistedBlocks,
      tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
    });
    maxIdx = Math.max(maxIdx, resultIdx);
    const insertedRaw: PersistedMessage = {
      message_idx: resultIdx,
      role: 'user',
      content_blocks: persistedBlocks,
      tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
    };
    work.splice(i + 1, 0, { message_idx: resultIdx, role: 'user' as const, raw: insertedRaw, blocks: results });
    i++;

    if (roundStop) {
      const chatMessages: ChatMessage[] = work.map(w => ({ role: w.role, content: w.blocks }));
      return {
        chatMessages,
        nextMessageIdx: maxIdx + 1,
        terminalText: null,
        doomLoopStop: roundStop,
        assistantTurns: work.filter(w => w.role === 'assistant').length,
      };
    }
  }

  const chatMessages: ChatMessage[] = work.map(w => ({ role: w.role, content: w.blocks }));
  const lastMsg = work[work.length - 1];
  let terminalText: string | null = null;
  if (lastMsg && lastMsg.role === 'assistant' && !lastMsg.blocks.some(b => b.type === 'tool-call')) {
    terminalText = lastMsg.blocks
      .filter((b): b is Extract<ChatBlock, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n');
  }

  return {
    chatMessages,
    nextMessageIdx: maxIdx + 1,
    terminalText,
    doomLoopStop: null,
    assistantTurns: work.filter(w => w.role === 'assistant').length,
  };
}

// ── Direct Anthropic replay reconciliation & live round ─────

export interface DirectToolRoundArgs {
  engine: BrainEngine;
  ctx: SubagentJobContext;
  assistantIdx: number;
  turnIdx: number;
  toolUses: Array<{ id: string; name: string; input: unknown }>;
  toolDefs: ToolDef[];
  execIndex: ReturnType<typeof buildPersistedExecIndex>;
  tracker: DoomLoopTracker;
  emitToolHeartbeats: boolean;
}

/**
 * Execute (or reconcile from settled rows) one direct-Anthropic assistant
 * tool-use turn with doom-loop detection, zero-row suffix skipping, and
 * wire-surviving warning injection into tool_result blocks.
 */
export async function dispatchDirectToolRound(args: DirectToolRoundArgs): Promise<{
  toolResults: ContentBlock[];
  stopBlock: DoomLoopStopBlock | null;
}> {
  const { engine, ctx, assistantIdx, turnIdx, toolUses, toolDefs, execIndex, tracker, emitToolHeartbeats } = args;
  const idCounts = new Map<string, number>();
  for (const u of toolUses) idCounts.set(u.id, (idCounts.get(u.id) ?? 0) + 1);

  const toolResults: ContentBlock[] = [];
  let stopBlock: DoomLoopStopBlock | null = null;

  for (const [useOrdinal, use] of toolUses.entries()) {
    if (emitToolHeartbeats && (ctx.signal.aborted || ctx.shutdownSignal.aborted)) {
      throw new Error('subagent aborted during tool dispatch');
    }

    const idIsUnique = (idCounts.get(use.id) ?? 0) <= 1;
    const prior = resolvePersistedToolExec(execIndex, assistantIdx, useOrdinal, use.id, use.name, idIsUnique);

    // Honor already-settled or pending ledger rows truthfully before synthesizing skips.
    if (stopBlock && !prior) {
      toolResults.push({
        type: 'tool_result',
        tool_use_id: use.id,
        content: DOOM_LOOP_SKIP_MESSAGE,
        is_error: true,
      } as ContentBlock);
      continue;
    }

    let rawOutcome: unknown;
    let renderedContent = '';
    let isError = false;

    if (prior?.status === 'complete') {
      rawOutcome = prior.output;
      renderedContent = asStringIfNotObject(prior.output);
    } else if (prior?.status === 'failed') {
      rawOutcome = prior.error ?? 'tool failed';
      renderedContent = prior.error ?? 'tool failed';
      isError = true;
    } else {
      const toolDef = toolDefs.find(t => t.name === use.name);
      if (!toolDef) {
        const failed = await persistToolExecFailed(
          engine, ctx.id, assistantIdx, useOrdinal, use.id, use.name, use.input,
          `tool "${use.name}" is not in the registry for this subagent`,
        );
        const settled = resolveFailedSettlement({
          failed,
          fallbackError: `tool "${use.name}" is not available`,
          toolCallId: use.id,
          toolName: use.name,
          messageIdx: assistantIdx,
          ordinal: useOrdinal,
        });
        rawOutcome = settled.output;
        renderedContent = asStringIfNotObject(settled.output);
        isError = settled.isError;
        if (settled.applied && emitToolHeartbeats) {
          logSubagentHeartbeat({
            job_id: ctx.id,
            event: 'tool_failed',
            turn_idx: turnIdx,
            tool_name: use.name,
            error: 'not in registry',
          });
        }
      } else {
        if (prior?.status === 'pending' && !toolDef.idempotent) {
          throw new Error(`non-idempotent tool "${use.name}" pending on resume; cannot safely re-run`);
        }
        retainToolWriteRequestId(use.input, ctx.id, assistantIdx, useOrdinal, use.id, use.name);
        const pending = await persistToolExecPending(engine, ctx.id, assistantIdx, useOrdinal, use.id, use.name, use.input);
        const claim = resolvePendingClaim({
          pending,
          prior,
          toolDef,
          toolCallId: use.id,
          toolName: use.name,
          messageIdx: assistantIdx,
          ordinal: useOrdinal,
        });
        if (claim.action === 'adopt') {
          rawOutcome = claim.output;
          renderedContent = asStringIfNotObject(claim.output);
          isError = claim.isError;
        } else {
          if (emitToolHeartbeats) {
            logSubagentHeartbeat({ job_id: ctx.id, event: 'tool_called', turn_idx: turnIdx, tool_name: use.name });
          }
          const toolStart = Date.now();
          try {
            rawOutcome = await awaitCommittedToolWrite(ctx, use.name, () => toolDef.execute(use.input, {
              engine,
              jobId: ctx.id,
              remote: true,
              signal: ctx.signal,
            }));
            await persistToolExecComplete(engine, ctx.id, assistantIdx, useOrdinal, use.id, rawOutcome);
            renderedContent = asStringIfNotObject(rawOutcome);
            if (emitToolHeartbeats) {
              logSubagentHeartbeat({
                job_id: ctx.id,
                event: 'tool_result',
                turn_idx: turnIdx,
                tool_name: use.name,
                ms_elapsed: Date.now() - toolStart,
              });
            }
          } catch (e) {
            if (isPendingToolWrite(e)) throw e;
            const errText = e instanceof Error ? (e.stack ?? e.message) : String(e);
            const failed = await persistToolExecFailed(engine, ctx.id, assistantIdx, useOrdinal, use.id, use.name, use.input, errText);
            const settled = resolveFailedSettlement({
              failed,
              fallbackError: errText,
              toolCallId: use.id,
              toolName: use.name,
              messageIdx: assistantIdx,
              ordinal: useOrdinal,
            });
            rawOutcome = settled.output;
            renderedContent = asStringIfNotObject(settled.output);
            isError = settled.isError;
            if (settled.applied && emitToolHeartbeats) {
              logSubagentHeartbeat({
                job_id: ctx.id,
                event: 'tool_failed',
                turn_idx: turnIdx,
                tool_name: use.name,
                ms_elapsed: Date.now() - toolStart,
                error: errText,
              });
            }
          }
        }
      }
    }

    let finalContent = renderedContent;
    if (!stopBlock) {
      const decision = tracker.record({
        messageIdx: assistantIdx,
        ordinal: useOrdinal,
        toolName: use.name,
        input: prior?.input ?? use.input,
        output: rawOutcome,
        isError,
      });
      logDoomLoopDecision(ctx.id, turnIdx, decision);
      if (decision.action === 'warn' && decision.warningText) {
        finalContent = attachLoopWarningToAnthropicContent(renderedContent, decision.warningText);
      }
      if (decision.action === 'stop' && decision.stopBlock) {
        stopBlock = decision.stopBlock;
      }
    }
    toolResults.push({
      type: 'tool_result',
      tool_use_id: use.id,
      content: finalContent,
      ...(isError ? { is_error: true } : {}),
    } as ContentBlock);
  }

  return { toolResults, stopBlock };
}

/**
 * Rehydrate `tracker` across all already-closed turns in `priorMessages`,
 * then reconcile a dangling tail assistant turn if one exists.
 */
export async function reconcileDirectReplay(args: {
  engine: BrainEngine;
  ctx: SubagentJobContext;
  priorMessages: PersistedMessage[];
  priorTools: PersistedToolExec[];
  toolDefs: ToolDef[];
  tracker: DoomLoopTracker;
  nextMessageIdx: number;
}): Promise<{
  synthesizedUserBlocks: ContentBlock[] | null;
  nextMessageIdx: number;
  doomLoopStop: DoomLoopStopBlock | null;
  execIndex: ReturnType<typeof buildPersistedExecIndex>;
}> {
  const { engine, ctx, priorMessages, priorTools, toolDefs, tracker } = args;
  const execIndex = buildPersistedExecIndex(priorTools);

  // Replay all already-closed assistant turns silently into tracker.
  let assistantSeen = 0;
  for (let i = 0; i < priorMessages.length; i++) {
    const msg = priorMessages[i]!;
    if (msg.role !== 'assistant') continue;
    assistantSeen++;
    const next = priorMessages[i + 1];
    if (isBalancedToolResultMessage(next)) {
      replayBalancedAssistantTurn(tracker, msg, next!, execIndex);
    }
  }

  const last = priorMessages[priorMessages.length - 1];
  if (!last || last.role !== 'assistant') {
    return { synthesizedUserBlocks: null, nextMessageIdx: args.nextMessageIdx, doomLoopStop: null, execIndex };
  }

  const pendingToolUses = extractAssistantToolCalls(last.content_blocks);
  if (pendingToolUses.length === 0) {
    return { synthesizedUserBlocks: null, nextMessageIdx: args.nextMessageIdx, doomLoopStop: null, execIndex };
  }

  const turnIdx = Math.max(0, assistantSeen - 1);
  const { toolResults, stopBlock } = await dispatchDirectToolRound({
    engine,
    ctx,
    assistantIdx: last.message_idx,
    turnIdx,
    toolUses: pendingToolUses,
    toolDefs,
    execIndex,
    tracker,
    emitToolHeartbeats: false,
  });

  const userIdx = args.nextMessageIdx;
  const persistedBlocks: ContentBlock[] = [
    ...toolResults,
    ...(stopBlock ? [stopBlock as unknown as ContentBlock] : []),
  ];
  await persistMessage(engine, ctx.id, {
    message_idx: userIdx,
    role: 'user',
    content_blocks: persistedBlocks,
    tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
  });

  return {
    synthesizedUserBlocks: toolResults,
    nextMessageIdx: userIdx + 1,
    doomLoopStop: stopBlock,
    execIndex,
  };
}
