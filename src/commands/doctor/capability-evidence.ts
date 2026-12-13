import { isEngineCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import type { Check } from '../doctor.ts';

/** Observe typed engine refusals that existing doctor reads deliberately catch. */
export function observeDoctorCapabilities<T extends object>(engine: T): { engine: T; refused: () => boolean; observe: (error: unknown) => void } {
  let didRefuse = false;
  const observe = (error: unknown): void => { if (isEngineCapabilityRefusal(error)) didRefuse = true; };
  const methods = new Map<PropertyKey, unknown>();
  const observed = new Proxy(engine, {
    get(target, property) {
      let value: unknown;
      try {
        value = Reflect.get(target, property, target);
      } catch (error) {
        observe(error);
        throw error;
      }
      if (typeof value !== 'function') return value;
      if (methods.has(property)) return methods.get(property);
      const method = function(this: unknown, ...args: unknown[]) {
        try {
          const result = Reflect.apply(value, target, args);
          if (result instanceof Promise) {
            // Observe separately so callers receive the original promise unchanged.
            void result.then(undefined, (error: unknown) => {
              observe(error);
            });
          }
          return result;
        } catch (error) {
          observe(error);
          throw error;
        }
      };
      methods.set(property, method);
      return method;
    },
  });
  return { engine: observed, refused: () => didRefuse, observe };
}

/** A doctor check must never represent a refused read as an empty or healthy result. */
export function doctorCapabilityWarning(name: string, error?: unknown): Check | null {
  if (error !== undefined && !isEngineCapabilityRefusal(error)) return null;
  return {
    name,
    status: 'warn',
    message: `${name} could not be checked (engine_capability_missing); the result is unknown, not zero.`,
    details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown', docs: 'rust/README.md#named-limits' },
    fix_unavailable_reason: 'check_errored',
  };
}
