import { getGuardStore, hasScopedPreflightForKind, type AIInvocation } from './invocation-guard.ts';

export {
  getGuardStore, hasScopedPreflightForKind, isAIInvocationPolicyError as isRefusedError,
  markAIInvocationRefused, runAIInvocationPreflight, runWithGuardStore, withScopedAIInvocationPreflight,
} from './invocation-guard.ts';

export function hasAIInvocationGuardForKind(kind: AIInvocation['kind']): boolean {
  return getGuardStore() !== undefined || hasScopedPreflightForKind(kind);
}

export function hasMeteredAIInvocationGuard(): boolean { return getGuardStore()?.metered === true; }
