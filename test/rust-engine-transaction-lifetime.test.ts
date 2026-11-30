/**
 * How long a Rust engine transaction lives, and what it holds while it waits.
 *
 *  - A transaction never commits while one of its nested transactions is still pending: the whole transaction rolls
 *    back and rejects `internal_error` (reason `transaction_child_pending`). Before the fix, a caller that caught a
 *    `Promise.all` rejection and returned committed the pending sibling's writes with its own.
 *  - `disconnect` ends with the owner lock released even when a stop hook waits on a write queued behind an open
 *    transaction: the forced rollback runs alongside the stop hooks, not after them. Before the fix, `disconnect` never
 *    returned and the brain stayed locked.
 *  - A callback that never returns does not keep its transaction pending past `disconnect`: `transaction()` rejects
 *    `engine_closed` once the forced rollback has run. Before the fix it stayed pending forever.
 *  - A client write that waits for the owner's open transaction holds no owner permit, so client reads still answer.
 *    Before the fix 32 such writes took every permit and every client read waited behind them. A stop hook that waits
 *    on such a client write still lets `disconnect` end.
 *  - A served write whose adapter opens its own transaction (retryJob, a delegated admitJob) does not wait for itself,
 *    and two such writes do not wait for each other. Before the fix one waited forever for its own admission, and
 *    every later transaction waited behind it.
 *  - Sibling transactions one served write opens at once share its admission: the first to end does not count the write
 *    again while the second still waits. Before the fix the second waited forever for the write that waited for it.
 *  - A transaction started by a write that has already ended (a timer the write started) still waits for every write
 *    that is running. Before the fix it skipped one running write and opened alongside it.
 *  - A shared-skill read on the root engine leaves nothing counted. Before the fix it left its admission counted for
 *    good, and every later transaction waited forever.
 *
 * The test needs the addon `bun run rust:build` writes and skips without it. GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a
 * missing addon an error: the rust-store lane in .github/workflows/rust-engine.yml sets it and fails when no test ran,
 * so the stress gate does not stress this file where no addon exists (as test/rust-engine-withdrawn-lead.test.ts).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { rustSource } from '../src/core/shared-skills/rust-publication.ts';
import { loadRustArmAddon, openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const TARGET = detectAddonTarget();
const HAVE_ADDON = TARGET !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const NOTE = { type: 'note', title: 'Lifetime', compiled_truth: 'lifetime body', timeline: '' } as const;

const brains: RustBrainDir[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

/** How a promise ends within `ms`: `resolved`, its error code, or `pending`. */
async function within(promise: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve('pending'), ms); });
  const settled = promise.then(() => 'resolved', (error: { code?: string }) => `rejected:${error?.code ?? String(error)}`);
  try { return await Promise.race([settled, timeout]); } finally { clearTimeout(timer); }
}

/** A promise the test resolves; afterEach resolves it too, so nothing stays pending past the test. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  releases.push(open);
  return { wait, open };
}

/** Opens a transaction whose callback writes one page and then waits until the test releases it. */
async function holdWriter(brain: RustBrainDir, slug: string): Promise<{ tx: Promise<unknown>; release: () => void }> {
  const held = gate();
  const entered = gate();
  const tx = brain.engine.transaction(async (engine) => {
    await engine.putPage(slug, NOTE);
    entered.open();
    await held.wait;
  });
  tx.catch(() => undefined);
  await entered.wait;
  return { tx, release: held.open };
}

describe('Rust engine transaction lifetime', () => {
  withAddon('C1: a transaction with a nested transaction still pending rolls back instead of committing', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const held = gate();
    const pendingWrote = gate();
    let pending: Promise<unknown> | null = null;
    const outer = brain.engine.transaction(async (tx) => {
      await tx.putPage('c1/outer', NOTE);
      try {
        await Promise.all([
          tx.transaction(async (child) => { await child.putPage('c1/rejecting', NOTE); throw new Error('first failure'); }),
          (pending = tx.transaction(async (child) => { await child.putPage('c1/pending', NOTE); pendingWrote.open(); await held.wait; })),
        ]);
      } catch { /* the caller catches the first rejection while the second nested transaction is still pending */ }
      await pendingWrote.wait;
    });
    outer.catch(() => undefined);
    const outcome = await within(outer, 10_000);
    held.open();
    await within(pending as unknown as Promise<unknown>, 5_000);
    expect(outcome).toBe('rejected:internal_error');
    expect(await outer.catch((error: { reason?: string }) => error.reason)).toBe('transaction_child_pending');
    for (const slug of ['c1/outer', 'c1/rejecting', 'c1/pending']) expect(await brain.engine.getPage(slug)).toBeNull();
    expect(await within(brain.engine.putPage('c1/after', NOTE), 5_000)).toBe('resolved');
  }, 60_000);

  withAddon('S1: disconnect returns and frees the brain when a stop hook waits on a write queued behind an open transaction', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { release } = await holdWriter(brain, 's1/held');
    const queued = brain.engine.setConfig('s1_probe', '1');
    queued.catch(() => undefined);
    expect(await within(queued, 200)).toBe('pending');
    brain.engine.registerBeforeDisconnect(async () => { await queued.catch(() => undefined); });
    const closing = brain.engine.disconnect();
    closing.catch(() => undefined);
    const outcome = await within(closing, 9_000);
    release();
    await within(closing, 5_000);
    expect(outcome).toBe('resolved');
    // The owner lock is free: a second engine on the same brain becomes its owner and writes.
    const second = { engine: openRustEngine({ addon: await loadRustArmAddon(), databasePath: brain.dir }) };
    await second.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    try {
      expect(await within(second.engine.putPage('s1/after', NOTE), 5_000)).toBe('resolved');
      expect(await second.engine.getPage('s1/held')).toBeNull();
    } finally {
      await second.engine.disconnect();
    }
    await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    expect(await within(brain.engine.putPage('s1/reconnected', NOTE), 5_000)).toBe('resolved');
  }, 60_000);

  withAddon('R3-2: a callback that never returns leaves transaction() rejecting engine_closed after disconnect', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const entered = gate();
    const tx = brain.engine.transaction(async (engine) => {
      await engine.putPage('r32/stranded', NOTE);
      entered.open();
      await new Promise<never>(() => undefined);
    });
    tx.catch(() => undefined);
    await entered.wait;
    await brain.engine.disconnect();
    expect(await within(tx, 2_000)).toBe('rejected:engine_closed');
    await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    expect(await brain.engine.getPage('r32/stranded')).toBeNull();
  }, 30_000);

  withAddon('O1: client writes that wait for the owner transaction leave permits for client reads', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const connection = await connectOwner(ownerSocketPath(brain.engine.databasePath));
    const client = { kind: 'rust', capabilities: new Set<string>() } as unknown as {
      setConfig(key: string, value: string): Promise<void>; getConfig(key: string): Promise<string | null>;
    };
    const close = installOwnerClient(client, connection);
    try {
      const { tx, release } = await holdWriter(brain, 'o1/held');
      const writers = Array.from({ length: 40 }, (_, i) => { const p = client.setConfig(`o1_${i}`, '1'); p.catch(() => undefined); return p; });
      // Wait until the owner holds all 40 writes queued behind the open transaction, so the read below runs while they wait.
      for (let polls = 0; polls < 500 && brain.engine.ownerStats()?.queued !== 40; polls++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(brain.engine.ownerStats()).toMatchObject({ active: 0, queued: 40 });
      const outcome = await within(client.getConfig('o1_none'), 2_000);
      release();
      expect(await within(tx, 5_000)).toBe('resolved');
      const written = await Promise.allSettled(writers);
      expect(outcome).toBe('resolved');
      expect(written.filter((result) => result.status === 'fulfilled').length).toBe(40);
      expect(await client.getConfig('o1_39')).toBe('1');
    } finally {
      close();
    }
  }, 60_000);

  withAddon('O1+S1: disconnect ends when a stop hook waits on a client write the owner holds queued behind an open transaction', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const connection = await connectOwner(ownerSocketPath(brain.engine.databasePath));
    const client = { kind: 'rust', capabilities: new Set<string>() } as unknown as { setConfig(key: string, value: string): Promise<void> };
    const close = installOwnerClient(client, connection);
    try {
      const { release } = await holdWriter(brain, 'o1s1/held');
      const queued = client.setConfig('o1s1_probe', '1');
      queued.catch(() => undefined);
      expect(await within(queued, 300)).toBe('pending');
      expect(brain.engine.ownerStats()).toMatchObject({ active: 0, queued: 1 });
      brain.engine.registerBeforeDisconnect(async () => { await queued.catch(() => undefined); });
      const closing = brain.engine.disconnect();
      closing.catch(() => undefined);
      const outcome = await within(closing, 9_000);
      release();
      await within(closing, 5_000);
      expect(outcome).toBe('resolved');
      expect(await within(queued, 1_000)).toBe('resolved');
    } finally {
      close();
    }
    await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
    expect(await brain.engine.getPage('o1s1/held')).toBeNull();
    expect(await brain.engine.getConfig('o1s1_probe')).toBe('1');
  }, 60_000);

  withAddon('a served write that opens its own transaction does not wait for itself', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const engine = brain.engine as unknown as {
      retryJob(id: number, policy: { admit: (tx: unknown, row: unknown) => Promise<boolean> }): Promise<unknown>;
      admitJob(spec: unknown, policy: unknown): Promise<{ row: { id: number } }>;
    };
    expect(await within(engine.retryJob(999_999, { admit: async () => true }), 5_000)).toBe('resolved');
    const insert = { name: 'work', queue: 'default', status: 'waiting', priority: 0, data: { keep: 1 }, max_attempts: 3,
      backoff_type: 'fixed', backoff_delay: 1000, backoff_jitter: 0, on_child_fail: 'fail_parent', remove_on_complete: false,
      remove_on_fail: false, submission_authority: { version: 1, kind: 'application' } };
    const admitted = engine.admitJob({ maxSpawnDepth: 5, insert }, { lock: async () => null, decide: async () => 'coalesce' });
    expect(await within(admitted, 5_000)).toBe('resolved');
    // Nothing is left counted: an ordinary transaction and a root write run at once.
    expect(await within(brain.engine.transaction(async (tx) => { await tx.putPage('self/tx', NOTE); }), 5_000)).toBe('resolved');
    expect(await within(brain.engine.putPage('self/after', NOTE), 5_000)).toBe('resolved');
    expect(await brain.engine.getPage('self/tx')).not.toBeNull();
  }, 60_000);

  withAddon('two served writes that each open their own transaction do not wait for each other', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const engine = brain.engine as unknown as JobEngine;
    const both = Promise.all([
      engine.retryJob(999_991, { admit: async () => true }),
      engine.retryJob(999_992, { admit: async () => true }),
      engine.admitJob({ maxSpawnDepth: 5, insert: jobInsert(null) }, { lock: async () => null, decide: async () => 'coalesce' }),
      engine.admitJob({ maxSpawnDepth: 5, insert: jobInsert(null) }, { lock: async () => null, decide: async () => 'coalesce' }),
    ]);
    expect(await within(both, 5_000)).toBe('resolved');
    expect(await within(brain.engine.transaction(async (tx) => { await tx.putPage('pair/after', NOTE); }), 5_000)).toBe('resolved');
  }, 60_000);

  withAddon('two sibling transactions one served write opens both finish', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const engine = brain.engine as unknown as JobEngine;
    await engine.admitJob({ maxSpawnDepth: 5, insert: jobInsert('siblings/key') }, { decide: async () => 'coalesce' });
    // The write's policy opens two transactions at once and waits for both; the first to end must not count the write
    // again while the second still waits for it.
    const write = engine.coalesceOnIdempotencyKey('siblings/key', { authority: { version: 1, kind: 'mcp_client' }, decide: async () => {
      await Promise.all([
        brain.engine.transaction(async (tx) => { await tx.putPage('siblings/a', NOTE); }),
        brain.engine.transaction(async (tx) => { await tx.putPage('siblings/b', NOTE); }),
      ]);
      throw new Error('refused');
    } });
    write.catch(() => undefined);
    expect(await within(write, 5_000)).toBe('rejected:Error: refused');
    expect(await brain.engine.getPage('siblings/a')).not.toBeNull();
    expect(await brain.engine.getPage('siblings/b')).not.toBeNull();
    expect(await within(brain.engine.transaction(async (tx) => { await tx.putPage('siblings/after', NOTE); }), 5_000)).toBe('resolved');
  }, 60_000);

  withAddon('a transaction a finished write started waits for the writes still running', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const engine = brain.engine as unknown as JobEngine;
    const owner = { version: 1, kind: 'application' };
    const stranger = { version: 1, kind: 'mcp_client' };
    for (const key of ['detached/started', 'detached/running']) {
      await engine.admitJob({ maxSpawnDepth: 5, insert: { ...jobInsert(key), submission_authority: owner } }, { decide: async () => 'coalesce' });
    }
    // The first write starts a transaction for later, then ends (its policy refuses the conflicting key).
    const fire = gate();
    let late: Promise<void> | undefined;
    const started = engine.coalesceOnIdempotencyKey('detached/started', { authority: stranger, decide: async () => {
      late = fire.wait.then(() => brain.engine.transaction(async (tx) => { await tx.putPage('detached/tx', NOTE); }));
      late.catch(() => undefined);
      throw new Error('refused');
    } });
    expect(await within(started, 5_000)).toBe('rejected:Error: refused');
    // A second write is admitted and still running (its policy waits).
    const hold = gate();
    const entered = gate();
    const running = engine.coalesceOnIdempotencyKey('detached/running', { authority: stranger, decide: async () => {
      entered.open();
      await hold.wait;
      throw new Error('refused');
    } });
    running.catch(() => undefined);
    await entered.wait;
    fire.open();
    expect(await within(late!, 500)).toBe('pending');
    hold.open();
    expect(await within(running, 5_000)).toBe('rejected:Error: refused');
    expect(await within(late!, 5_000)).toBe('resolved');
    expect(await brain.engine.getPage('detached/tx')).not.toBeNull();
  }, 60_000);

  withAddon('a shared-skill read on the engine leaves no write counted', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    await rustSource(brain.engine as never, 'default');
    expect(await within(brain.engine.transaction(async (tx) => { await tx.putPage('skills/after', NOTE); }), 5_000)).toBe('resolved');
  }, 60_000);
});

interface JobEngine {
  retryJob(id: number, policy: { admit: (tx: unknown, row: unknown) => Promise<boolean> }): Promise<unknown>;
  admitJob(spec: unknown, policy: unknown): Promise<{ row: { id: number } }>;
  coalesceOnIdempotencyKey(key: string, policy: { authority: unknown; decide: (tx: unknown, row: unknown) => Promise<unknown> }): Promise<unknown>;
}

/** A waiting job row, keyed when `key` is set. */
function jobInsert(key: string | null): Record<string, unknown> {
  return { name: 'work', queue: 'default', status: 'waiting', priority: 0, data: { keep: 1 }, max_attempts: 3, backoff_type: 'fixed',
    backoff_delay: 1000, backoff_jitter: 0, on_child_fail: 'fail_parent', remove_on_complete: false, remove_on_fail: false,
    submission_authority: { version: 1, kind: 'application' }, idempotency_key: key };
}
