/**
 * Whether the current served call reads a store that a shadow seed filled (`gbrain engine shadow seed`). The seed leaves
 * some primary tables behind (rust/docs/store/seed.md): the folder rules and their page stamps (`access_rules` and the
 * other access-policy tables), the write-gate receipts and the timeline rows' owner-only lineage marks among them. A store
 * that holds its brain as the primary writes all of those itself, so its members judge them. On a seeded store the
 * members that would read them refuse by name instead (private-provenance.ts, timeline.ts), as an answer there could show
 * a row the primary hides.
 *
 * The flag is the engine's (`openRustEngine({ seeded: true })`): the shadow child and the shadow replay open the seeded
 * store with it, and RustEngine runs each served member inside this scope. A store opened as the brain itself never sets it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { refuseMember } from './store-members/common.ts';

/** The served member a seeded read runs for. */
const seededStoreScope = new AsyncLocalStorage<string>();

/** Runs `fn` as a read of a seeded store, for served member `member`. */
export function withSeededStore<T>(fn: () => T, member = 'a seeded-store read'): T {
  return seededStoreScope.run(member, fn);
}

/** True inside {@link withSeededStore}. */
export function onSeededStore(): boolean {
  return seededStoreScope.getStore() !== undefined;
}

/** The names a store call takes flag suppression under: a member's camelCase options and the store's snake_case ones. */
const SUPPRESS_FLAGGED_KEYS = ['suppressFlagged', 'suppress_flagged'] as const;

/** Deeper than any store call's arguments nest; a value nested deeper counts as carrying the switch (fail closed). */
const MAX_DEPTH = 8;

/**
 * Whether a store call's argument turns flag suppression on: any plain object in it, at any depth, whose
 * `suppressFlagged` or `suppress_flagged` is `true`. Arrays are searched element by element. Class instances (buffers,
 * dates, maps) and functions carry no option and are not entered.
 */
export function carriesSuppressFlagged(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (depth > MAX_DEPTH) return true;
  if (Array.isArray(value)) return value.some((item) => carriesSuppressFlagged(item, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const record = value as Record<string, unknown>;
  if (SUPPRESS_FLAGGED_KEYS.some((key) => record[key] === true)) return true;
  return Object.values(record).some((item) => carriesSuppressFlagged(item, depth + 1));
}

const guardedBrains = new WeakMap<object, object>();

/**
 * The store handle a served member of a seeded engine gets. The store applies `suppressFlagged` through the write-gate
 * receipts of each row (rust/crates/gbrain-store/src/trust/write_gate.rs), and a seeded store holds none of the
 * primary's (seed/not_copied.rs), so a suppressed read there would show every row the primary hides. Every store call
 * whose arguments turn suppression on is refused by name (`suppress_flagged_unseeded`) before it reaches the store,
 * whichever member makes it; every other call goes through unchanged. A store opened as the brain itself never gets
 * this handle (rust-engine.ts).
 */
export function seededStoreBrain<T extends object>(brain: T): T {
  const held = guardedBrains.get(brain);
  if (held) return held as T;
  const methods = new Map<PropertyKey, unknown>();
  const guarded = new Proxy(brain, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      let method = methods.get(prop);
      if (!method) {
        method = function seededStoreCall(...args: unknown[]): unknown {
          if (args.some((arg) => carriesSuppressFlagged(arg))) {
            refuseMember(seededStoreScope.getStore() ?? String(prop),
              `suppressFlagged on store call ${String(prop)}: the store holds no write-gate receipts of a seeded brain`,
              'suppress_flagged_unseeded');
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
        methods.set(prop, method);
      }
      return method;
    },
  });
  guardedBrains.set(brain, guarded);
  return guarded as T;
}
