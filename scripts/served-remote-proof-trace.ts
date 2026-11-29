/**
 * Test preload for the served remote proof inventory (multi-user lane L3b; scripts/served-remote-proof-inventory.ts).
 * It changes no answer: it only writes down, for each member of OWNER_IPC_REMOTE_READS a served client sends while its
 * caller is remote (owner-ipc/client.ts callerIsRemote), whether the brain server answered or refused, and the test
 * (by name) the call ran in.
 *
 * Use it as a `bun test` preload on the served Rust arm, for example through the served set gate:
 *
 *   SERVED_PROOF_TRACE_DIR=<dir> RUST_SERVED_SET_RUNNER="bun test --timeout=120000 --preload ./scripts/served-remote-proof-trace.ts" \
 *     bash scripts/run-rust-served-set.sh env
 *
 * Each test process appends JSON lines to <dir>/<pid>.jsonl: {file, member, outcome, code, test}. `outcome` is `answered`
 * or `refused`; `test` is the name of the running `test()` (a parityTest case registers its own name; null outside any
 * test, for example in beforeAll). Without SERVED_PROOF_TRACE_DIR the preload does nothing.
 *
 * How: connectServedEngine (served/engine.ts) installs the forwarded members on the engine as own properties; the
 * preload wraps the remote-read ones after it returns. The disconnect deletes them, wrappers included. `test` and `it`
 * of bun:test are wrapped so each test body runs inside an AsyncLocalStorage that holds its name (a call stack loses
 * the test frames across the owner IPC awaits, so the stack cannot name the case).
 */
import * as bunTest from 'bun:test';
import { mock } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const DIR = process.env.SERVED_PROOF_TRACE_DIR;
const ROOT = join(import.meta.dir, '..');

if (DIR) {
  mkdirSync(DIR, { recursive: true });
  const out = join(DIR, `${process.pid}.jsonl`);
  const testFile = process.argv.find(a => /\.test\.ts$/.test(a)) ?? null;
  const file = testFile ? relative(ROOT, resolve(process.cwd(), testFile)) : null;
  const served = await import('../src/core/rust-engine/served/engine.ts');
  const { OWNER_IPC_REMOTE_READS } = await import('../src/core/rust-engine/owner-ipc/routes.ts');
  const { callerIsRemote } = await import('../src/core/rust-engine/owner-ipc/client.ts');
  const original = served.connectServedEngine;

  const current = new AsyncLocalStorage<string>();
  // test(name, fn, ...) runs fn inside `current`; every other property (todo, skip, each, if, ...) is the real one.
  const named = <T extends object>(real: T): T => new Proxy(real, {
    get: (target, key) => { const v = Reflect.get(target, key, target); return typeof v === 'function' ? v.bind(target) : v; },
    apply: (target, self, [name, fn, ...rest]: unknown[]) => Reflect.apply(target as (...a: unknown[]) => unknown, self, [name,
      typeof fn === 'function' ? function (this: unknown, ...a: unknown[]) { return current.run(String(name), () => (fn as (...b: unknown[]) => unknown).apply(this, a)); } : fn,
      ...rest]),
  });
  mock.module('bun:test', () => ({ ...bunTest, test: named(bunTest.test), it: named(bunTest.it) }));
  const write = (row: Record<string, unknown>) => { try { appendFileSync(out, `${JSON.stringify(row)}\n`); } catch { /* the trace never fails a test */ } };

  const wrap = (engine: Record<string, unknown>) => {
    for (const member of OWNER_IPC_REMOTE_READS) {
      const installed = engine[member];
      if (typeof installed !== 'function') continue;
      const traced = function (this: unknown, ...args: unknown[]): unknown {
        if (!callerIsRemote()) return (installed as (...a: unknown[]) => unknown).apply(this, args);
        const at = current.getStore() ?? null;
        const result = (installed as (...a: unknown[]) => unknown).apply(this, args);
        Promise.resolve(result).then(
          () => write({ file, member, outcome: 'answered', code: null, test: at }),
          (error: unknown) => write({ file, member, outcome: 'refused', code: (error as { code?: unknown })?.code ?? String(error), test: at }),
        );
        return result;
      };
      Object.defineProperty(engine, member, { value: traced, writable: true, configurable: true, enumerable: false });
    }
  };

  mock.module('../src/core/rust-engine/served/engine.ts', () => ({
    ...served,
    connectServedEngine: async (engine: object, target: Parameters<typeof original>[1]) => {
      const leave = await original(engine, target);
      wrap(engine as Record<string, unknown>);
      return leave;
    },
  }));
}
