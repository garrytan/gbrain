/**
 * Tool-pairing repair + opt-in doom-loop hook helper for gateway.toolLoop().
 * Peeled from src/core/ai/gateway.ts to respect the module-size ratchet.
 */
import type { ChatBlock, ChatMessage } from './gateway.ts';

export interface ToolLoopDoomDecision {
  action: 'none' | 'warn' | 'stop';
  /** Annotated tool-result output when action === 'warn' (survives toModelMessages). */
  annotatedOutput?: unknown;
  /** Server-owned stop metadata surfaced to onToolResultTurn and ToolLoopResult. */
  stop?: Record<string, unknown>;
}

export interface ToolLoopDoomController {
  observe(call: {
    turnIdx: number;
    messageIdx: number;
    ordinal: number;
    toolName: string;
    input: unknown;
    output: unknown;
    isError: boolean;
  }): ToolLoopDoomDecision;
  skipMessage?: string;
}

/**
 * Last-resort normalization at the `chat()` boundary: back-fill error stubs for
 * any assistant tool-call that isn't answered by the immediately-following
 * tool-result turn. The subagent handler already balances its own transcript
 * (see reconcileGatewayReplay), so this is a no-op there — it exists for the
 * paths reconcile can't reach: a partially-answered turn, a provider that
 * duplicates or drops tool-call IDs (local vLLM), or a `finishReason:'length'`
 * truncation mid-batch. Without it those histories throw
 * AI_MissingToolResultsError inside `generateText`. No-op on balanced input.
 *
 * @internal exported for tests.
 */
export function repairToolPairing(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (typeof m.content === 'string' || m.role !== 'assistant') continue;

    const calls = m.content.filter(
      (b): b is Extract<ChatBlock, { type: 'tool-call' }> => b.type === 'tool-call',
    );
    if (calls.length === 0) continue;

    // v6 only accepts results in the immediately-following message.
    const next = messages[i + 1];
    const nextBlocks = next && typeof next.content !== 'string' ? next.content : [];
    const resolved = new Set(
      nextBlocks
        .filter((b): b is Extract<ChatBlock, { type: 'tool-result' }> => b.type === 'tool-result')
        .map((b) => b.toolCallId),
    );

    const missing = calls.filter((c) => !resolved.has(c.toolCallId));
    if (missing.length === 0) continue;

    const stubs: ChatBlock[] = missing.map((c) => ({
      type: 'tool-result',
      toolCallId: c.toolCallId,
      toolName: c.toolName,
      output: 'tool result unavailable (recovered after interrupted run)',
      isError: true,
    }));

    if (resolved.size > 0) {
      // A tool-result message follows but is incomplete — merge the stubs in.
      out.push({ role: next!.role, content: [...(nextBlocks as ChatBlock[]), ...stubs] });
      i++; // the merged message replaces the original; don't emit it twice.
    } else {
      // No following tool-result message at all — synthesize one.
      out.push({ role: 'user', content: stubs });
    }
  }
  return out;
}

/**
 * Push one settled tool-result block into `toolResultBlocks`, consulting the
 * optional doom-loop controller with the raw outcome first. Returns the stop
 * metadata when `action === 'stop'`, else null.
 */
export function recordToolLoopResult(
  toolResultBlocks: ChatBlock[],
  call: { toolCallId: string; toolName: string; input: unknown },
  rawOutput: unknown,
  isError: boolean,
  turnIdx: number,
  messageIdx: number,
  ordinal: number,
  doomLoop?: ToolLoopDoomController,
): Record<string, unknown> | null {
  const decision = doomLoop?.observe({
    turnIdx,
    messageIdx,
    ordinal,
    toolName: call.toolName,
    input: call.input,
    output: rawOutput,
    isError,
  });
  const output = decision?.action === 'warn' && decision.annotatedOutput !== undefined
    ? decision.annotatedOutput
    : rawOutput;
  toolResultBlocks.push({
    type: 'tool-result',
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    output,
    ...(isError ? { isError: true } : {}),
  });
  return decision?.action === 'stop' ? (decision.stop ?? null) : null;
}
