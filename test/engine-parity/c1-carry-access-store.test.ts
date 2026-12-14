/**
 * C1 carry parity: the folder-rule store read a sync of an added folder takes (src/core/access/policy.ts
 * readAccessStore and coverageRows, from access/policy-git.ts syncGitPolicy <- syncAccessPolicyAt <-
 * commands/sync/preflight.ts preflightIncrementalSync), on every arm (PGLite always; Postgres with DATABASE_URL; Rust
 * through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readAccessStore answers null for an added source with no store, the stored value for `git` or
 *    `database`, null for any other stored value, and refuses an unknown source with `unknown_source` and the same
 *    message on every arm. The sync policy hook of an added git folder with no committed policy file skips it
 *    (`no_policy`); on a database-store source it skips it as `database_store`.
 *  - Regression: on Rust readAccessStore ran `executeRaw`, so every sync of an added git folder stopped at
 *    access/policy.ts:92 with `engine_capability_missing`, and so did `gbrain access` and the doctor's folder-access
 *    check. The no-policy skip then read the pending coverage through `executeRaw` too (coverageRows).
 *  - Why existing coverage misses it: the typed members (readAccessStoreConfig, listAccessCoverage) are compared
 *    directly (access-store-config-direct, access-policy-reads-direct) but had no caller, and the access-policy tests
 *    run on PGLite only.
 *  - Seam: none. Real engines; the store value is written through the typed writeAccessStoreConfig member every arm
 *    serves, and the hook reads a real git checkout.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { coverageRows, readAccessStore } from '../../src/core/access/policy.ts';
import { syncAccessPolicyAt } from '../../src/core/access/policy-git.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

let root = '';
let dir = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-c1-access-store-'));
  dir = join(root, 'notes');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'alpha.md'), '---\ntitle: Alpha\n---\nAlpha note body about widgets.\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-qm', 'init']);
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

/** The engine, with every typed refusal recorded in `refused` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, refused: string[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refused.push(prop);
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

/** readAccessStore's answer, or its `unknown_source` refusal as a value; every other error propagates. */
async function store(engine: BrainEngine, id: string): Promise<unknown> {
  try {
    return { store: await readAccessStore(engine, id) };
  } catch (error) {
    const e = error as { code?: unknown; message?: unknown };
    if (e?.code !== 'unknown_source') throw error;
    return { code: e.code, message: e.message };
  }
}

describe('c1 carry: the folder-rule store read on a brain without managed storage', () => {
  parityTest('readAccessStore reads the store of an added source and refuses an unknown source', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAccessStoreConfig', 'writeAccessStoreConfig'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    const fresh = await store(engine, 'notes');
    const unknown = await store(engine, 'elsewhere');
    await engine.writeAccessStoreConfig('notes', 'database');
    const database = await store(engine, 'notes');
    await engine.writeAccessStoreConfig('notes', 'git');
    const git = await store(engine, 'notes');
    await engine.writeAccessStoreConfig('notes', 'fixture-store');
    const other = await store(engine, 'notes');
    const result = { fresh, unknown, database, git, other };
    expect(refused).toEqual([]);
    expect(result).toEqual({
      fresh: { store: null },
      unknown: { code: 'unknown_source', message: 'No source "elsewhere".' },
      database: { store: 'database' }, git: { store: 'git' }, other: { store: null },
    });
    return result;
  });

  parityTest('the sync policy hook skips an added git folder with no policy file, and a database-store source', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAccessStoreConfig', 'listAccessCoverage', 'writeAccessStoreConfig'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    const fresh = await syncAccessPolicyAt(engine, 'notes', dir, 'HEAD');
    await engine.writeAccessStoreConfig('notes', 'database');
    const database = await syncAccessPolicyAt(engine, 'notes', dir, 'HEAD');
    const result = { fresh, database };
    expect(refused).toEqual([]);
    expect(result).toEqual({
      fresh: { source_id: 'notes', state: 'skipped', reason: 'no_policy' },
      database: { source_id: 'notes', state: 'skipped', reason: 'database_store' },
    });
    return result;
  });

  parityTest('the coverage read lists invalid prefixes in order, and inside a transaction sees an uncommitted change that a rollback undoes', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'ensureAccessPolicyState', 'replaceAccessInvalidCoverage', 'listAccessCoverage', 'readAccessStoreConfig', 'writeAccessStoreConfig'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    await engine.ensureAccessPolicyState('notes');
    await engine.replaceAccessInvalidCoverage('notes', ['zeta/', 'alpha/', 'beta/sub/'], { file: '.gbrain/access.yml', line: 3 });
    const committed = await coverageRows(engine, 'notes');
    const rollback = new Error('fixture rollback');
    let inside: unknown = null;
    await engine.transaction(async (tx) => {
      await tx.replaceAccessInvalidCoverage('notes', ['gamma/'], { file: '.gbrain/access.yml', line: 9 });
      await tx.writeAccessStoreConfig('notes', 'git');
      inside = { coverage: await coverageRows(tx, 'notes'), store: await readAccessStore(tx, 'notes') };
      throw rollback;
    }).catch((e: unknown) => { if (e !== rollback) throw e; });
    const after = { coverage: await coverageRows(engine, 'notes'), store: await readAccessStore(engine, 'notes') };
    const result = { committed, inside, after };
    const invalid = (prefix: string, line: number) => ({ prefix, reason: 'invalid' as const, revision: null, detail: { file: '.gbrain/access.yml', line } });
    expect(refused).toEqual([]);
    expect(result).toEqual({
      committed: [invalid('alpha/', 3), invalid('beta/sub/', 3), invalid('zeta/', 3)],
      inside: { coverage: [invalid('gamma/', 9)], store: 'git' },
      after: { coverage: [invalid('alpha/', 3), invalid('beta/sub/', 3), invalid('zeta/', 3)], store: null },
    });
    return result;
  });
});

// Carry alone: all three cases are compared. A store or coverage read that starts refusing on Rust changes this pin.
test('the Rust arm compares the three cases of this file', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-access-store.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
