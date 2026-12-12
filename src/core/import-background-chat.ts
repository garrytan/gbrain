import type { BrainEngine } from './engine.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { hasGuardrails, runGuardrails, type GuardrailInput } from './guardrails.ts';
import {
  BackgroundChatRefusedError,
  checkBackgroundChatSource,
  withBackgroundChatPreflight,
} from './background-chat-policy.ts';

/**
 * Observe-only import guardrail seam gated on the target source's
 * `background_chat` policy. Opted-out or unpermitted sources skip guardrail
 * dispatch cleanly without withholding the import itself.
 */
export async function runImportGuardrails(
  engine: BrainEngine,
  sourceId: string | undefined,
  input: GuardrailInput,
): Promise<void> {
  if (!hasGuardrails()) return;
  const target = sourceId ?? 'default';
  const decision = await checkBackgroundChatSource(engine, target);
  if (!decision.permitted) return;
  try {
    await withBackgroundChatPreflight(engine, [target], () => runGuardrails(input));
  } catch (err) {
    if (err instanceof BackgroundChatRefusedError) return;
    throw err;
  }
}

/** True when global image OCR opt-in is enabled AND the source allows background chat. */
export async function isImageOcrAllowedForSource(
  engine: BrainEngine,
  sourceId: string | undefined,
): Promise<boolean> {
  if (process.env.GBRAIN_EMBEDDING_IMAGE_OCR !== 'true') return false;
  const decision = await checkBackgroundChatSource(engine, sourceId ?? 'default');
  return decision.permitted;
}

/**
 * Run an image OCR provider call under the source's send-time background-chat
 * preflight. Returns `{ skippedByPolicy: true }` when refused before or during
 * dispatch so callers can undo run-budget and attempt counters without counting
 * a provider failure.
 */
export async function runSourceScopedImageOcr(
  engine: BrainEngine,
  sourceId: string | undefined,
  run: () => Promise<string>,
): Promise<{ skippedByPolicy: true } | { skippedByPolicy: false; text: string }> {
  const target = sourceId ?? 'default';
  const decision = await checkBackgroundChatSource(engine, target);
  if (!decision.permitted) return { skippedByPolicy: true };
  try {
    const text = await withBackgroundChatPreflight(engine, [target], run);
    return { skippedByPolicy: false, text };
  } catch (err) {
    if (err instanceof BackgroundChatRefusedError) return { skippedByPolicy: true };
    throw err;
  }
}

/** Best-effort decrement of a numeric config counter (used to undo `ocr_attempted` on mid-flight policy refusal). */
export async function unbumpImportConfigCounter(engine: BrainEngine, key: string): Promise<void> {
  try {
    const cur = parseInt((await engine.getConfig(key)) ?? '0', 10);
    if (Number.isFinite(cur) && cur > 0) await engine.setConfig(key, String(cur - 1));
  } catch (err) { // silent-read-ok: best-effort rollback of diagnostic ocr_attempted counter after policy refusal
    rethrowCapabilityRefusal(err);
  }
}
