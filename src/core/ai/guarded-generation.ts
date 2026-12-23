import { invokeAI, sdkInvocationUsage, hasAIInvocationGuard, hasAIInvocationObservers, type AIInvocation } from './invocation-guard.ts';
import { resolveChatContextTokens } from './model-resolver.ts';
import { estimateChatInputTokens } from './chat-input-estimate.ts';
import { readSpendHook } from '../spend-hook/setting.ts';

/** `input`: the request (system, messages, tools), for the size the spending hook is told. */
export function chatInvocation(operation: string, model: string, maxOutputTokens: number, input?: { system?: unknown; messages?: unknown; tools?: unknown }): AIInvocation {
  let maxInputTokens: number | undefined;
  try { maxInputTokens = resolveChatContextTokens(model); } catch { /* finite admission refuses an unknown maximum */ }
  const system = (input?.system as { content?: unknown } | undefined)?.content ?? input?.system;
  return { operation, kind: 'chat', model, maxInputTokens, maxOutputTokens,
    ...(input ? { estimatedInputTokens: estimateChatInputTokens({ ...input, system: typeof system === 'string' ? system : undefined } as Parameters<typeof estimateChatInputTokens>[0]) } : {}) };
}

/** Each SDK attempt has its own durable hold; local calls keep SDK retries. */
export function createGuardedGeneration(defaultMaxOutputTokens: () => number, operation = 'gateway.generate') {
  return async function guardedGeneration<T>(model: string, transport: (opts: any) => Promise<T>, opts: any, ttl?: AIInvocation['cacheWriteTtl']): Promise<T> {
    if (!hasAIInvocationGuard()) {
      if (!hasAIInvocationObservers() && !readSpendHook()) return transport(opts);
      // Observed, or with a spending hook, but unguarded: the transport sees the caller's options unchanged (SDK retries, token defaults).
      return invokeAI({ ...chatInvocation(operation, model, opts.maxOutputTokens ?? defaultMaxOutputTokens(), opts), cacheWriteTtl: ttl },
        () => transport(opts), sdkInvocationUsage);
    }
    const maxOutputTokens = opts.maxOutputTokens ?? defaultMaxOutputTokens();
    return invokeAI({ ...chatInvocation(operation, model, maxOutputTokens, opts),
      cacheWriteTtl: ttl ?? opts.providerOptions?.anthropic?.cacheControl?.ttl ?? '5m' },
      () => transport({ ...opts, maxOutputTokens, maxRetries: 0 }), sdkInvocationUsage);
  };
}
