/**
 * Pins the one-worker transaction pool (known limit: with a native Brain that runs more than one transaction worker,
 * a commit can take the store before a panicked statement marks the transaction aborted, rust/docs/store/transactions.md).
 *
 * Every shipped path that runs a Rust transaction (the TS engine, the CLI, MCP, the shadow child and the owner socket
 * daemon are all TypeScript processes on `RustEngine`) opens it in one place: `_openGatedTransaction` in
 * src/core/rust-engine.ts, on a Brain whose pool has TRANSACTION_POOL_THREADS = 1 worker. The multi-user trunk adds one
 * more, the optimistic attempt in src/core/rust-engine/optimistic-transaction.ts, which builds its Brain on a fresh
 * one-worker pool (`new Pool(1)`) right before it begins. Its session writes first probe, once per loaded addon, whether
 * the addon checks a session handle (`requireScopedTransactions`): a read-only optimistic begin on that same one-worker
 * pool, bounded by the attempt's deadline, always closed, never committed. On the Rust side only the
 * napi binding (families/transactions.rs) begins a transaction for JavaScript. A change that adds a second begin path,
 * gives the transaction pool more workers or lets another pool reach the begin fails here, so it cannot widen the
 * known limit without notice.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const ENGINE = 'src/core/rust-engine.ts';
const OPTIMISTIC = 'src/core/rust-engine/optimistic-transaction.ts';

function files(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

const count = (text: string, part: string | RegExp) => text.split(part).length - 1;

describe('the Rust transaction pool has one worker on every shipped path', () => {
  // test-reads-source-ok[structural]: the one-worker pool and the single begin site are structure no runtime call can observe.
  const engine = readFileSync(join(ROOT, ENGINE), 'utf8');

  test('TRANSACTION_POOL_THREADS is 1 and is assigned once', () => {
    expect(count(engine, 'const TRANSACTION_POOL_THREADS = 1;')).toBe(1);
    expect(count(engine, /\bTRANSACTION_POOL_THREADS\s*=(?!=)/)).toBe(1);
  });

  test('the transaction brain is built on the one-worker pool, right before it begins', () => {
    const start = engine.indexOf('private async _openGatedTransaction<');
    expect(start).toBeGreaterThan(-1);
    const body = engine.slice(start, engine.indexOf('\n  }\n', start));
    const pool = body.indexOf('this._txPool ??= new Pool(TRANSACTION_POOL_THREADS);');
    const brain = body.indexOf('const brain = new Brain(this._txPool);');
    const begin = body.indexOf('await brain.beginTransaction(rootBrain,');
    expect(pool).toBeGreaterThan(-1);
    expect(brain).toBeGreaterThan(pool);
    expect(begin).toBeGreaterThan(brain);
    // The pool field is only ever that pool or nothing.
    expect(count(engine, /\b_txPool\s*(?:\?\?)?=(?!=)/)).toBe(2);
    expect(count(engine, 'this._txPool ??= new Pool(TRANSACTION_POOL_THREADS);')).toBe(1);
    expect(count(engine, 'this._txPool = null;')).toBe(1);
  });

  test('no other TypeScript source begins a Rust transaction', () => {
    const beginners = files(join(ROOT, 'src'), (path) => path.endsWith('.ts'))
      .filter((path) => /\.beginTransaction\s*\(/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(ROOT, path).split(sep).join('/'));
    // Sorted: readdirSync returns directory order, which differs between checkouts.
    expect(beginners.sort()).toEqual([ENGINE, OPTIMISTIC].sort());
    expect(count(engine, /\.beginTransaction\s*\(/)).toBe(1);
  });

  test('the optimistic attempt (multi-user trunk) begins on its own one-worker pool, right before it begins', () => {
    const optimistic = readFileSync(join(ROOT, OPTIMISTIC), 'utf8');
    // The attempt's begin and the addon probe's read-only begin; no other.
    expect(count(optimistic, /\.beginTransaction\s*\(/)).toBe(2);
    expect(count(optimistic, 'await brain.beginTransaction(rootBrain,')).toBe(1);
    expect(count(optimistic, /new Pool\(/)).toBe(1);
    const pool = optimistic.indexOf('const pool = new Pool(1);');
    const brain = optimistic.indexOf('new Brain(pool)');
    const probed = optimistic.indexOf('await requireScopedTransactions(engine.addon as unknown as Executor, pool, rootBrain, deadlineAt);');
    const begin = optimistic.indexOf('await brain.beginTransaction(rootBrain,');
    expect(pool).toBeGreaterThan(-1);
    expect(brain).toBeGreaterThan(pool);
    expect(probed).toBeGreaterThan(brain);
    expect(begin).toBeGreaterThan(probed);
    expect(count(optimistic, /requireScopedTransactions\(/)).toBe(2);
  });

  test('the addon probe begins read-only and optimistic on the attempt\'s pool, bounded by the attempt\'s deadline, and always closes', () => {
    const optimistic = readFileSync(join(ROOT, OPTIMISTIC), 'utf8');
    const start = optimistic.indexOf('async function requireScopedTransactions(addon: Executor, pool: unknown, root: StoreBrain, deadlineAt: number | undefined)');
    expect(start).toBeGreaterThan(-1);
    const body = optimistic.slice(start, optimistic.indexOf('\n}\n', start));
    expect(count(body, /\.beginTransaction\s*\(/)).toBe(1);
    expect(count(body, /new [A-Za-z.]*Brain\(/)).toBe(1);
    const brain = body.indexOf('const probe = new addon.Brain(pool);');
    // Optimistic with the attempt's deadline, as the attempt's own begin: a probe that waits on a writer past the caller's
    // deadline, or holds a serialized transaction, fails here.
    const begin = body.indexOf("await probe.beginTransaction(root, true, { mode: 'optimistic', ...(deadlineAt !== undefined ? { deadlineAtMs: deadlineAt } : {}), scopeHandle: 'probe' });");
    const close = body.indexOf('} finally { await settle(probe.close()); }');
    expect(brain).toBeGreaterThan(-1);
    expect(begin).toBeGreaterThan(brain);
    expect(close).toBeGreaterThan(begin);
    expect(count(body, /commitTransaction/)).toBe(0);
  });

  test('on the Rust side only the napi transactions family begins a transaction outside tests', () => {
    const crates = join(ROOT, 'rust', 'crates');
    const beginners = readdirSync(crates)
      .filter((crate) => crate !== 'gbrain-store')
      .flatMap((crate) => files(join(crates, crate, 'src'), (path) => path.endsWith('.rs') && !path.endsWith('_tests.rs')))
      .filter((path) => /\.begin_transaction\s*\(/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(ROOT, path).split(sep).join('/'));
    expect(beginners).toEqual(['rust/crates/gbrain-napi/src/families/transactions.rs']);
  });
});
