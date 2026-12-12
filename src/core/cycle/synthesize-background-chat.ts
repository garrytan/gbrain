import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import { isAIInvocationPolicyError } from '../ai/invocation-guard.ts';
import {
  BackgroundChatRefusedError,
  checkBackgroundChatSource,
  isExplicitBackgroundChatOptOut,
  withBackgroundChatPreflight,
  type BackgroundChatSourceRef,
} from '../background-chat-policy.ts';

export type SynthesizeBackgroundChatGate =
  | { permitted: true; ref: { sourceId: string; expectedIncarnation?: string | null } }
  | { permitted: false; skipResult: PhaseResult };

export async function checkSynthesizeBackgroundChat(
  engine: BrainEngine,
  sourceId: string,
): Promise<SynthesizeBackgroundChatGate> {
  const verdict = await checkBackgroundChatSource(engine, sourceId);
  if (verdict.permitted) {
    return { permitted: true, ref: { sourceId, expectedIncarnation: verdict.incarnation } };
  }
  const reason = isExplicitBackgroundChatOptOut(verdict.reason) ? 'source_background_chat_off' : verdict.reason;
  return {
    permitted: false,
    skipResult: {
      phase: 'synthesize',
      status: 'skipped',
      duration_ms: 0,
      summary: `synthesize: skipped — source ${sourceId} has background_chat withheld (${verdict.reason})`,
      details: { reason, source_id: sourceId },
    },
  };
}

export function withSynthesizePreflight<T>(
  engine: BrainEngine,
  sourceRef: BackgroundChatSourceRef,
  run: () => Promise<T>,
): Promise<T> {
  return withBackgroundChatPreflight(engine, [sourceRef], run);
}

export function rethrowIfBackgroundChatRefused(err: unknown): void {
  if (isAIInvocationPolicyError(err)) throw err;
}

export async function runGuardedGrounding<T>(
  engine: BrainEngine,
  sourceId: string,
  fallback: T,
  run: () => Promise<T>,
): Promise<T> {
  const verdict = await checkBackgroundChatSource(engine, sourceId);
  if (!verdict.permitted) return fallback;
  try {
    return await withBackgroundChatPreflight(
      engine,
      [{ sourceId, expectedIncarnation: verdict.incarnation }],
      run,
    );
  } catch (err) {
    if (err instanceof BackgroundChatRefusedError) return fallback;
    throw err;
  }
}
