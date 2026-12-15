import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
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

type ChildOutcome = { jobId: number; status: string; errorText?: string | null };

export function classifySynthesisChildren(children: ChildOutcome[]) {
  const nonPolicyChildren = children.filter(o => o.status !== 'cancelled' || o.errorText !== 'source_background_chat_off');
  const deadChildren = nonPolicyChildren.filter(o => o.status === 'dead' || o.status === 'cancelled');
  return {
    nonPolicyChildren, deadChildren,
    allPolicySkipped: children.length > 0 && nonPolicyChildren.length === 0,
    allDead: nonPolicyChildren.length > 0 && deadChildren.length === nonPolicyChildren.length,
  };
}

export function skippedSynthesisChildren(children: ChildOutcome[], discovered: number, start: number, spend: unknown): PhaseResult {
  return {
    phase: 'synthesize', status: 'skipped', duration_ms: Date.now() - start,
    summary: `synthesize: skipped — ${children.length} child job(s) withheld because source background_chat is off`,
    details: {
      reason: 'source_background_chat_off', transcripts_discovered: discovered,
      children_submitted: children.length, child_outcomes: children, spend,
    },
  };
}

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
  if (err instanceof BackgroundChatRefusedError) throw err;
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
