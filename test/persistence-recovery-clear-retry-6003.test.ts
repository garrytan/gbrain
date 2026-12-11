import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import {
  _setRecoveryClearTimingForTest, admitWrite, claimNextWrite, clearResolvedRecoveries, clearResolvedRecovery, completeWrite,
  getWriteRequestById, prepareRecovery,
} from '../src/core/persistence/journal.ts';
import { claimWorktree, type WorktreeBinding } from '../src/core/persistence/ownership.ts';
import { boundPublication } from '../src/core/persistence/publication-deadline.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const home = mkdtempSync(join(tmpdir(), 'gbrain-recovery-retry-'));
const root = mkdtempSync(join(tmpdir(), 'gbrain-recovery-root-'));
const hostId = randomUUID();
const sourceId = `retry-${randomUUID().slice(0, 8)}`;
let binding: WorktreeBinding;

beforeAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
    binding = await claimWorktree(engine, sourceId, root, hostId);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await registerLocalWriter(engine, 'cli');
  });
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function commitRowWithRecovery(slug: string) {
  return withEnv({ GBRAIN_HOME: home }, async () => {
  const path = join(root, `${slug.replace(/\//g, '-')}.md`);
  const before = 'before';
  const after = 'after';
  writeFileSync(path, after);
  const authority = await submissionAuthority(
    { engine, remote: false, sourceId } as unknown as OperationContext,
    'put_page', sourceId, binding.source_incarnation, slug,
  );
  const accepted = await admitWrite(engine, {
    principal: authority.principal,
    authority,
    operation: 'put_page',
    sourceId,
    sourceIncarnation: binding.source_incarnation,
    slug,
    pageId: null,
    worktreeId: binding.worktree_id,
    topologyGeneration: binding.topology_generation,
    callerIntent: { content: after },
    intent: { content: after },
  });
  const claimed = (await claimNextWrite(engine, hostId))!;
  expect(claimed.id).toBe(accepted.id);
  await prepareRecovery(engine, claimed, {
    version: 1,
    path,
    root,
    before: Buffer.from(before).toString('base64'),
    beforeHash: sha256(before),
    afterHash: sha256(after),
    mode: 0o600,
    ownerEpoch: String(binding.owner_epoch),
    attempt: claimed.execution_token!,
  }, 4096);
  await engine.transaction(tx => completeWrite(tx, claimed, 'committed', { slug }));
  return (await getWriteRequestById(engine, claimed.id))!;
  });
}

describe('clearResolvedRecovery transient lock-contention retry (#6003)', () => {
  test('retries transient 55P03 lock_timeout while holding the worktree lock instead of leaking recovery IS NOT NULL', async () => {
    const row = await commitRowWithRecovery('notes/retry-single');
    expect(row.recovery).not.toBeNull();

    let injected = 0;
    const realTx = engine.transaction.bind(engine);
    const flakyEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T>(fn: (tx: BrainEngine) => Promise<T>) => {
            if (injected < 2) {
              injected++;
              throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
            }
            return realTx(fn);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    await clearResolvedRecovery(flakyEngine, row.id, row);
    expect(injected).toBe(2);
    expect((await getWriteRequestById(engine, row.id))?.recovery).toBeNull();
  });

  test('clearResolvedRecoveries retries transient 40P01 deadlock across a batch and clears all recovery records', async () => {
    const rows = await withEnv({ GBRAIN_HOME: home }, async () => {
      const slugs = ['notes/retry-batch-1', 'notes/retry-batch-2'];
      const admitted = [];
      for (const slug of slugs) {
        const authority = await submissionAuthority(
          { engine, remote: false, sourceId } as unknown as OperationContext,
          'put_page', sourceId, binding.source_incarnation, slug,
        );
        admitted.push(await admitWrite(engine, {
          principal: authority.principal,
          authority,
          operation: 'put_page',
          sourceId,
          sourceIncarnation: binding.source_incarnation,
          slug,
          pageId: null,
          worktreeId: binding.worktree_id,
          topologyGeneration: binding.topology_generation,
          callerIntent: { content: 'after' },
          intent: { content: 'after' },
        }));
      }
      const claimed = [];
      for (const row of admitted) {
        const token = randomUUID();
        await engine.executeRaw(`UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
          claim_expires_at=now()+interval '1 minute' WHERE id=$1::uuid`, [row.id, token]);
        claimed.push((await getWriteRequestById(engine, row.id))!);
      }
      for (const row of claimed) {
        const path = join(root, `${row.slug!.replace(/\//g, '-')}.md`);
        writeFileSync(path, 'after');
        await prepareRecovery(engine, row, {
          version: 1,
          path,
          root,
          before: Buffer.from('before').toString('base64'),
          beforeHash: sha256('before'),
          afterHash: sha256('after'),
          mode: 0o600,
          ownerEpoch: String(binding.owner_epoch),
          attempt: row.execution_token!,
        }, 4096);
        await engine.transaction(tx => completeWrite(tx, row, 'committed', { slug: row.slug }));
      }
      return Promise.all(claimed.map(row => getWriteRequestById(engine, row.id)));
    });
    const [r1, r2] = rows as [NonNullable<(typeof rows)[0]>, NonNullable<(typeof rows)[1]>];
    expect(r1.recovery).not.toBeNull();
    expect(r2.recovery).not.toBeNull();

    let callerCalls = 0;
    const flakyTx = async <T>(_fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
      callerCalls++;
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    };

    await clearResolvedRecoveries(engine, [r1, r2], flakyTx);
    expect(callerCalls).toBe(1);
    expect((await getWriteRequestById(engine, r1.id))?.recovery).toBeNull();
    expect((await getWriteRequestById(engine, r2.id))?.recovery).toBeNull();
  });

  test('falls back to fresh engine.transaction when boundPublication deadline has already passed', async () => {
    const row = await commitRowWithRecovery('notes/retry-deadline');
    let callerTxCalls = 0;
    const deadlineTx = async <T>(_fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
      callerTxCalls++;
      throw Object.assign(new Error('publication deadline passed'), { code: 'publication_deadline' });
    };
    const callbacks: Array<() => void> = [];
    await boundPublication(async () => {
      await Promise.resolve();
      callbacks[1]!();
      await clearResolvedRecovery(engine, row.id, row, deadlineTx);
    }, {
      ceilingMs: 1,
      graceMs: 1,
      settleMs: 1,
      later: (_ms, fn) => { callbacks.push(fn); return () => {}; },
    });
    expect(callerTxCalls).toBe(1);
    expect((await getWriteRequestById(engine, row.id))?.recovery).toBeNull();
  });

  test('rethrows non-transient errors on attempt 1 without retrying', async () => {
    const row = await commitRowWithRecovery('notes/retry-nontransient');
    let attempts = 0;
    const fatalEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async () => {
            attempts++;
            throw Object.assign(new Error('duplicate key violation'), { code: '23505' });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    try {
      await expect(clearResolvedRecovery(fatalEngine, row.id, row)).rejects.toThrow('duplicate key violation');
      expect(attempts).toBe(1);
      expect((await getWriteRequestById(engine, row.id))?.recovery).not.toBeNull();
    } finally {
      await clearResolvedRecovery(engine, row.id, row);
    }
  });

  test('exhausts 4 attempts and rethrows when transient 55P03 persists', async () => {
    const row = await commitRowWithRecovery('notes/retry-exhaust');
    let attempts = 0;
    const stuckEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async () => {
            attempts++;
            throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    try {
      await expect(clearResolvedRecovery(stuckEngine, row.id, row)).rejects.toThrow('lock timeout');
      expect(attempts).toBe(4);
      expect((await getWriteRequestById(engine, row.id))?.recovery).not.toBeNull();
    } finally {
      await clearResolvedRecovery(engine, row.id, row);
    }
  });

  test('bounds hung fresh cleanup transaction acquisition via AbortSignal deadline instead of waiting indefinitely', async () => {
    const row = await commitRowWithRecovery('notes/retry-hung-pool');
    let freshSignals: AbortSignal[] = [];
    const hungEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (_fn: unknown, opts?: { signal?: AbortSignal }) => {
            if (!opts?.signal) {
              throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
            }
            freshSignals.push(opts.signal);
            return await new Promise((_resolve, reject) => {
              if (opts.signal!.aborted) return reject(opts.signal!.reason);
              opts.signal!.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
            });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    _setRecoveryClearTimingForTest({ attemptTimeoutMs: 40, totalTimeoutMs: 110, retryDelaysMs: [5, 5, 5] });
    const started = Date.now();
    try {
      let caught: unknown;
      try {
        await clearResolvedRecovery(hungEngine, row.id, row);
      } catch (e) {
        caught = e;
      }
      expect((caught as { code?: string })?.code).toBe('recovery_clear_timeout');
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(freshSignals.length).toBeGreaterThanOrEqual(1);
      expect(freshSignals.every(s => s.aborted)).toBe(true);
    } finally {
      _setRecoveryClearTimingForTest(undefined);
      await clearResolvedRecovery(engine, row.id, row);
    }
  });
});
