import { invokeAI, sdkInvocationUsage, isAIInvocationPolicyError, hasAIInvocationObservers, type AIInvocation } from './invocation-guard.ts';
import { hasAIInvocationGuardForKind, hasMeteredAIInvocationGuard, hasScopedPreflightForKind } from './invocation-guard-scope.ts';
import { numericStatusOf } from './errors.ts';
import { abortableSleep } from '../retry.ts';
import { resolveChatContextTokens } from './model-resolver.ts';

export function chatInvocation(operation: string, model: string, maxOutputTokens: number): AIInvocation {
  let maxInputTokens: number | undefined;
  try { maxInputTokens = resolveChatContextTokens(model); } catch { /* finite admission refuses an unknown maximum */ }
  return { operation, kind: 'chat', model, maxInputTokens, maxOutputTokens };
}

/** Each SDK attempt has its own durable hold; local calls keep SDK retries. */
export function createGuardedGeneration(
  defaultMaxOutputTokens: () => number,
  operation = 'gateway.generate',
  hasBudgetTracker: () => boolean = () => false,
) {
  return async function guardedGeneration<T>(model: string, transport: (opts: any) => Promise<T>, opts: any, ttl?: AIInvocation['cacheWriteTtl']): Promise<T> {
    if (!hasAIInvocationGuardForKind('chat')) {
      if (!hasAIInvocationObservers()) return transport(opts);
      // Observed but unguarded: the transport sees the caller's options unchanged (SDK retries, token defaults).
      return invokeAI({ ...chatInvocation(operation, model, opts.maxOutputTokens ?? defaultMaxOutputTokens()) },
        () => transport(opts), sdkInvocationUsage);
    }
    const maxOutputTokens = opts.maxOutputTokens ?? defaultMaxOutputTokens();
    const retries = !hasMeteredAIInvocationGuard() && !hasBudgetTracker() && hasScopedPreflightForKind('chat')
      ? Math.min(Number.isInteger(opts.maxRetries) ? opts.maxRetries : 2, 2) : 0;
    let dispatchedAttempts = 0;
    let lastProviderError: unknown = null;
    for (let attempt = 0; ; attempt++) {
      try {
        return await invokeAI({ ...chatInvocation(operation, model, maxOutputTokens),
          cacheWriteTtl: ttl ?? opts.providerOptions?.anthropic?.cacheControl?.ttl ?? '5m' },
          () => { dispatchedAttempts += 1; return transport({ ...opts, maxOutputTokens, maxRetries: 0 }); }, sdkInvocationUsage);
      } catch (error) {
        if (isAIInvocationPolicyError(error)) {
          if (dispatchedAttempts > 0 && lastProviderError != null) throw lastProviderError;
          throw error;
        }
        if (attempt >= retries || sdkInvocationUsage(error) !== null) throw error;
        const status = numericStatusOf(error);
        if (status === undefined || (status !== 429 && (status < 500 || status >= 600))) throw error;
        lastProviderError = error;
        await abortableSleep(250 * 2 ** attempt, opts.abortSignal);
      }
    }
  };
}
