/**
 * A transaction over the wire whose abort signal fires (round 23, mu-158).
 *
 * 1. Protects: a transaction whose `opts.signal` aborts while its callback runs is rolled back, never committed, and the call
 *    ends with the AbortError the in-process engines throw (`transactionAborted`, postgres-engine/transaction-abort.ts):
 *    nothing is kept after a cancel. A signal already aborted when the call is made ends the same way, before anything begins.
 * 2. Fails on: a client that sends commit after the signal aborted (the callback's writes are kept, the call resolves), or
 *    that ends a cancelled call with another error than the AbortError.
 * 3. Existing coverage: rust-served-txn-retry.test.ts covers lost commits and rollback failures, never the signal.
 * 4. Seam: a fake engine whose `transaction` commits what the callback wrote when the callback resolves and keeps nothing when
 *    it throws, on a real owner server and loopback listener.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServedEngine } from '../src/core/rust-engine/served/engine.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';
import type { ServedServerOptions } from '../src/core/rust-engine/served/session.ts';

const TOKEN = 'gbrain_txn_abort_owner_token';
const ownerInfo = { principal: { kind: 'legacy_token', id: 'tok-1' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };

let dir: string;
let server: OwnerEngineServer;
let listener: ServedListener;
const committed: string[] = [];
let begun = 0;

const fake = {
  kind: 'rust', capabilities: new Set<string>(['persistence_journal', 'transactions', 'multi_writer']),
  getConfig: async (key: string) => key === OWNER_TOKEN_IDS_CONFIG_KEY ? JSON.stringify(['tok-1']) : null,
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    begun++;
    const writes: string[] = [];
    const tx = { putPage: async (slug: unknown) => { writes.push(String(slug)); return { slug }; } };
    const value = await fn(tx);
    committed.push(...writes);
    return value;
  },
} as unknown as BrainEngine;

const servedOpts: ServedServerOptions = {
  verify: { verify: async (_engine, token) => { if (token === TOKEN) return { ...ownerInfo }; throw new Error('Invalid token'); } },
  transactions: () => true,
  log: () => {},
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-served-txn-abort-'));
  server = (await serveOwnerEngine(fake, join(dir, 'owner.sock'), { served: servedOpts }))!;
  listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await listener?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const undo: Array<() => void> = [];
afterEach(() => { for (const u of undo.splice(0)) u(); committed.length = 0; begun = 0; });

async function servedEngine(): Promise<BrainEngine> {
  const engine = { kind: 'rust', capabilities: new Set<string>() };
  undo.push(await connectServedEngine(engine, { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN }));
  return engine as unknown as BrainEngine;
}

const endedWith = (run: () => Promise<unknown>) => run().then(() => 'resolved', (error: unknown) => (error as Error).name);

describe('a transaction over the wire whose abort signal fires', () => {
  test('aborted while the callback runs: rolled back, never committed, ends AbortError', async () => {
    const engine = await servedEngine();
    const controller = new AbortController();
    const ended = await endedWith(() => engine.transaction(async (tx) => {
      await tx.putPage('notes/aborted', {} as never);
      controller.abort(new Error('cancelled by the caller'));
    }, { signal: controller.signal }));
    expect({ ended, committed }).toEqual({ ended: 'AbortError', committed: [] });
  });

  test('aborted before the call: ends AbortError and nothing begins', async () => {
    const engine = await servedEngine();
    const controller = new AbortController();
    controller.abort(new Error('cancelled by the caller'));
    const ended = await endedWith(() => engine.transaction(async (tx) => { await tx.putPage('notes/never', {} as never); }, { signal: controller.signal }));
    expect({ ended, begun, committed }).toEqual({ ended: 'AbortError', begun: 0, committed: [] });
  });

  test('a signal that never aborts leaves the transaction to commit', async () => {
    const engine = await servedEngine();
    const controller = new AbortController();
    const ended = await endedWith(() => engine.transaction(async (tx) => { await tx.putPage('notes/kept', {} as never); }, { signal: controller.signal }));
    expect({ ended, committed }).toEqual({ ended: 'resolved', committed: ['notes/kept'] });
  });
});
