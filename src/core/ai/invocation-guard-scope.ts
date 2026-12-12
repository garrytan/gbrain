import type { AIInvocation, AIInvocationGuard } from './invocation-guard.ts';

type GuardEntry = { guard: AIInvocationGuard; metered: boolean };
type Kind = AIInvocation['kind'];
type Preflight = (call: AIInvocation) => Promise<void>;

export interface InvocationGuardRuntime {
  getScope(): Record<symbol, unknown> | undefined;
  runScope<T>(key: symbol, value: unknown, run: () => T): T;
  markRefused(error: unknown): void;
  isRefused(error: unknown): boolean;
}

const runtime: { current?: InvocationGuardRuntime } = {};

export function registerInvocationGuardRuntime(rt: InvocationGuardRuntime): void {
  runtime.current = rt;
}

function requireRuntime(): InvocationGuardRuntime {
  if (!runtime.current) throw new Error('invocation-guard.ts must be loaded before invocation-guard-scope');
  return runtime.current;
}

export function createInvocationSlot<Value>() {
  const key = Symbol();
  return {
    getStore: () => requireRuntime().getScope()?.[key] as Value | undefined,
    run<T>(value: Value, run: () => T): T {
      return requireRuntime().runScope(key, value, run);
    },
  };
}

const guards = createInvocationSlot<GuardEntry>();
const scopedPreflights = createInvocationSlot<Array<{ preflight: Preflight; kinds: ReadonlySet<Kind> }>>();
export const getGuardStore = guards.getStore;
export const runWithGuardStore = guards.run;

export function markAIInvocationRefused(error: unknown): void {
  requireRuntime().markRefused(error);
}

export function isRefusedError(error: unknown): boolean {
  return runtime.current ? runtime.current.isRefused(error) : false;
}

export function withScopedAIInvocationPreflight<T>(
  preflight: Preflight,
  run: () => Promise<T>,
  opts: { kinds: readonly Kind[] },
): Promise<T> {
  const entry = { preflight, kinds: new Set(opts.kinds) };
  return scopedPreflights.run([...(scopedPreflights.getStore() ?? []), entry], run);
}

export function hasScopedPreflightForKind(kind: Kind): boolean {
  return scopedPreflights.getStore()?.some(entry => entry.kinds.has(kind)) ?? false;
}

export async function runAIInvocationPreflight(call: AIInvocation): Promise<void> {
  const stack = scopedPreflights.getStore();
  if (!stack) return;
  try {
    for (const entry of stack) {
      if (entry.kinds.has(call.kind)) await entry.preflight(call);
    }
  } catch (error) {
    markAIInvocationRefused(error);
    throw error;
  }
}

export function hasAIInvocationGuardForKind(kind: AIInvocation['kind']): boolean {
  return getGuardStore() !== undefined || hasScopedPreflightForKind(kind);
}

export function hasMeteredAIInvocationGuard(): boolean {
  return getGuardStore()?.metered === true;
}
