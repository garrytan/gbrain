import { invokeAI, sdkInvocationUsage, hasAIInvocationGuard, hasAIInvocationObservers, type AIInvocation } from './invocation-guard.ts';
import { resolveChatContextTokens } from './model-resolver.ts';

export function chatInvocation(operation: string, model: string, maxOutputTokens: number): AIInvocation {
  let maxInputTokens: number | undefined;
  try { maxInputTokens = resolveChatContextTokens(model); } catch { /* finite admission refuses an unknown maximum */ }
  return { operation, kind: 'chat', model, maxInputTokens, maxOutputTokens };
}

/** Each SDK attempt has its own durable hold; local calls keep SDK retries. */
export function createGuardedGeneration(defaultMaxOutputTokens: () => number, operation = 'gateway.generate') {
  return async function guardedGeneration<T>(model: string, transport: (opts: any) => Promise<T>, opts: any, ttl?: AIInvocation['cacheWriteTtl']): Promise<T> {
    if (!hasAIInvocationGuard()) {
      if (!hasAIInvocationObservers()) return transport(opts);
      // Observed but unguarded: the transport sees the caller's options unchanged (SDK retries, token defaults).
      return invokeAI({ ...chatInvocation(operation, model, opts.maxOutputTokens ?? defaultMaxOutputTokens()) },
        () => transport(opts), sdkInvocationUsage);
    }
    const maxOutputTokens = opts.maxOutputTokens ?? defaultMaxOutputTokens();
    let sent = false;
    return invokeAI({ ...chatInvocation(operation, model, maxOutputTokens),
      cacheWriteTtl: ttl ?? opts.providerOptions?.anthropic?.cacheControl?.ttl ?? '5m' },
      () => {
        opts.abortSignal?.throwIfAborted();
        sent = true;
        return transport({ ...opts, maxOutputTokens, maxRetries: 0 });
      }, sdkInvocationUsage, () => sent ? null : { inputTokens: 0, outputTokens: 0 });
  };
}
