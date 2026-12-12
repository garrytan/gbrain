/**
 * MCP and CLI `search` and `query` on the Rust engine (no raw SQL): every call answers or refuses exactly as it did
 * before the engine's keyword, title, alias and vector reads took the caller's tiers, and a call that refuses writes
 * nothing. The engine has no raw SQL for an answer's ranking, coverage and freshness reads, so these two operations
 * keep the earlier page policy for those reads (inRustSearchOp, read by the store members) and hold back every write
 * they defer, the last_retrieved_at bump, the eval capture, the semantic cache and the decide receipts included,
 * until they answer (background-work.ts holdWritesUntilSettled). SQL engines run the call as is. Not held, as before:
 * the spend row of a paid decide call that already ran (money spent is always recorded) and the in-memory
 * query-embedding and projection-readiness caches.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { holdWritesUntilSettled } from '../background-work.ts';
import { lacksRawSql } from '../engine-capabilities.ts';

const rustSearchOp = new AsyncLocalStorage<true>();

/** Inside a Rust `search` or `query` (its fire-and-forget tails included). */
export function inRustSearchOp(): boolean {
  return rustSearchOp.getStore() === true;
}

/**
 * Runs one engine member, with the op's page policy when `searchOp` and no write hold: the Rust owner calls it for a
 * member a client sent (owner-ipc/server.ts), so the owner reads with the client's policy; the client holds the writes.
 */
export function withRustSearchOp<T>(searchOp: boolean, fn: () => T): T {
  return searchOp ? rustSearchOp.run(true, fn) : fn();
}

/** Runs a `search` or `query` handler: on the Rust engine with the earlier page policy and its writes held. */
export function runSearchOp<T>(engine: object, run: () => Promise<T>): Promise<T> {
  if (!lacksRawSql(engine)) return run();
  // Each held write starts in its caller's own context (a remote caller's stays remote) without the op's page policy.
  return holdWritesUntilSettled(() => rustSearchOp.run(true, run), [rustSearchOp as AsyncLocalStorage<unknown>]);
}
