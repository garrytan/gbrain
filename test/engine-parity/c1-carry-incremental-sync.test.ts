/**
 * C1 carry parity: the resumable-op checkpoint an incremental sync loads and writes (src/core/op-checkpoint.ts
 * loadOpCheckpoint, recordCompleted, appendCompleted, appendCompletedOnce, clearOpCheckpoint, from
 * commands/sync/preflight.ts, incremental.ts, sync-run.ts and finalize.ts), on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a second sync of an added git folder, after three files changed and one was added, loads and pins its
 *    checkpoint, imports them and reports the same counts and size states; a small page with a capped or an open
 *    embedding budget stays out of the size states; a third sync finds nothing to do. The checkpoint helpers load nothing for an unknown op, bank appended
 *    paths once each (over the 1000-path chunk too), replace the legacy keys sorted, keep the paths when the keys are
 *    replaced, and clear both.
 *  - Regression: on Rust the checkpoint helpers ran `executeRaw` / `executeRawDirect`, so an incremental sync loaded no
 *    checkpoint (op-checkpoint.ts:141, swallowed), failed its pin write (:202) and aborted before its import with
 *    "[sync] checkpoint target write failed (pool unavailable)" (commands/sync/sync-run.ts abortUnpersistedPin).
 *  - Rust end: the sync case checks on every arm that the second sync passed its checkpoint and imported the added
 *    file, then ends on the first typed refusal a step swallowed (endOn), so the Rust arm counts it as stopped there
 *    rather than as clean. The changed files still stop at createVersion on Rust (SECOND_REFUSALS, a named limit).
 *  - Why existing coverage misses it: the typed checkpoint members are compared directly elsewhere but had no caller;
 *    the incremental sync tests run on PGLite and Postgres only.
 *  - Seam: none for the sync. Real engines and real git checkouts. The capped and open budgets are written through
 *    reservePageEmbedding; the Rust engine does not serve that member yet, so on Rust the fixture reaches the store's
 *    own write (as test/engine-parity/c1-carry-embedding-held.test.ts does).
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case unless it is exactly the named list.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { performSync } from '../../src/commands/sync.ts';
import { appendCompleted, appendCompletedOnce, clearOpCheckpoint, loadOpCheckpoint, recordCompleted } from '../../src/core/op-checkpoint.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-incremental-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const ALPHA = '---\ntitle: Alpha\n---\nAlpha note body about widgets.\n';
const CAPPED = '---\ntitle: Capped\n---\nCapped note body about levers.\n';
const OPEN = '---\ntitle: Open\n---\nOpen note body about pulleys.\n';
const SKIP = '---\ntitle: Skip\nembed_skip: true\n---\nSkip note body about gadgets.\n';
/** The stored body bytes of a fixture file: its text after the frontmatter, trimmed. */
const bodyBytes = (file: string) => file.split('---\n')[2]!.trim().length;

/** Writes `files` into the git folder `name` under the temp root and commits them; returns the folder. */
function commit(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  execFileSync('git', ['init', '-q', dir]);
  for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-qm', `commit ${Object.keys(files).join(' ')}`]);
  return dir;
}

/** A typed refusal a caller swallowed: the member, with the start of its statement for raw SQL, and the error. */
interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, errors: Refusal[]): BrainEngine {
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
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            errors.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
          }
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

/** What a user reads from a sync: its status, counts and size-state tally. */
async function sync(engine: BrainEngine, id: string) {
  const r = await performSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
  return { status: r.status, added: r.added, modified: r.modified, deleted: r.deleted, size_states: r.size_states ?? null };
}

const skipped = (slug: string, reason: string, bytes: number) => ({ slug, embedding: 'skipped' as const, reason, bytes });

/** Refusals a sync case checked (the exact list) before it rethrew one; see guarded. */
const checked = new WeakSet<object>();

/**
 * A sync case's body. A typed refusal that escapes it before the case checked where the sync stopped fails as an
 * ordinary failure, so the tally pin cannot absorb it.
 */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing' && !checked.has(error as object)) {
      throw new Error(`a typed refusal escaped before the case checked where the sync stopped: ${(error as Error).message}`);
    }
    throw error;
  }
}

/**
 * A sync case's end once its result is checked: `result` when no caller swallowed a typed refusal, else the first of
 * them, so the harness counts the case as stopped there. The refusals must be exactly `expected` (on Rust the sync's
 * best-effort steps); any other, or an earlier one, fails the case as an ordinary failure.
 */
function endOn<T>(errors: Refusal[], expected: string[], result: T): T {
  if (errors.length === 0) return result;
  expect(errors.map(e => e.at)).toEqual(expected);
  checked.add(errors[0]!.error as object);
  throw errors[0]!.error;
}

/**
 * The refusals two syncs of a folder swallow on Rust. Each sync ends with the upstream observation (sync-upstream.ts:75)
 * and dedupe's two identity-decision reads, each twice. Between them the second sync's changed files stop at
 * createVersion: the import versions an existing page with the sync's change reason, and the Rust store member refuses
 * the `reason` option (rust-engine/store-members/versions.ts), so the import transaction of each file fails.
 */
const UPSTREAM = 'executeRaw: SELECT local_path,last_commit FROM sources WHERE';
const DEDUPE = ['listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions'];
const SECOND_REFUSALS = [UPSTREAM, ...DEDUPE,
  'createVersion: open', 'transaction', 'createVersion: capped', 'transaction', 'createVersion: alpha', 'transaction',
  UPSTREAM, ...DEDUPE];

/** Writes a capped (no cap left) or an open (cap enough) budget on the page; on Rust through the store (module docs). */
async function budget(engine: BrainEngine, backend: string, slug: string, state: 'capped' | 'open'): Promise<string> {
  const id = Number((await engine.getPage(slug, { sourceId: 'notes' }))!.id);
  const ledger = backend === 'rust' ? (await (engine as unknown as RustEngine).storeFor('holdPageEmbedding')).brain : engine;
  await ledger.reservePageEmbedding(id, state === 'capped'
    ? { approved: true, approvedCapUsd: 0, configuredCapUsd: 0, signature: 'fixture', chunks: [{ chunkIndex: 0, costUsd: 1 }], junk: { reason: null } }
    : { approved: false, approvedCapUsd: null, configuredCapUsd: 10, signature: 'fixture', chunks: [{ chunkIndex: 0, costUsd: 1 }], junk: null });
  return (await ledger.readPageEmbeddingBudget(id)).state;
}

describe('c1 carry: the checkpoint of an incremental sync on a brain without managed storage', () => {
  parityTest('an incremental sync imports a changed and an added file and reports the same size states', { methods: ['readSourceIdAndPath', 'insertPathSource', 'readOpCheckpointKeys', 'writeOpCheckpointKeys', 'appendOpCheckpointPaths', 'deleteOpCheckpoint', 'deleteOpCheckpointPaths', 'readPageSizeRows', 'getPage'], timeout: 120000 }, async (raw, backend) => guarded(async () => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const dir = commit(`incremental-${backend}`, { 'alpha.md': ALPHA, 'capped.md': CAPPED, 'open.md': OPEN });
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    const first = await sync(engine, 'notes');
    const budgets = { capped: await budget(engine, backend, 'capped', 'capped'), open: await budget(engine, backend, 'open', 'open') };
    commit(`incremental-${backend}`, {
      'skip.md': SKIP,
      'alpha.md': ALPHA.replace('widgets', 'sprockets'),
      'capped.md': CAPPED.replace('levers', 'cranks'),
      'open.md': OPEN.replace('pulleys', 'winches'),
    });
    const second = await sync(engine, 'notes');
    const body = async (slug: string) => (await engine.getPage(slug, { sourceId: 'notes' }))?.compiled_truth ?? null;
    // Every arm loads and pins the checkpoint and imports the added file. On Rust the changed files then stop at
    // createVersion (the store member refuses its `reason` option), so the case ends there (named in SECOND_REFUSALS).
    expect(errors.map(e => e.at)).not.toContain('readOpCheckpointKeys');
    expect(errors.map(e => e.at)).not.toContain('writeOpCheckpointKeys');
    expect({ first, budgets, skip: await body('skip') }).toEqual({
      first: { status: 'first_sync', added: 3, modified: 0, deleted: 0, size_states: null },
      budgets: { capped: 'capped', open: 'open' },
      skip: 'Skip note body about gadgets.',
    });
    endOn(errors, SECOND_REFUSALS, null);
    const third = await sync(engine, 'notes');
    const result = { first, budgets, second, third, alpha: await body('alpha'), skip: await body('skip'), capped: await body('capped'), open: await body('open') };
    expect(result).toEqual({
      first: { status: 'first_sync', added: 3, modified: 0, deleted: 0, size_states: null },
      budgets: { capped: 'capped', open: 'open' },
      second: { status: 'synced', added: 1, modified: 3, deleted: 0, size_states: { total: 1, pages: [skipped('skip', 'operator_marker', bodyBytes(SKIP))] } },
      third: { status: 'up_to_date', added: 0, modified: 0, deleted: 0, size_states: null },
      alpha: 'Alpha note body about sprockets.',
      skip: 'Skip note body about gadgets.',
      capped: 'Capped note body about cranks.',
      open: 'Open note body about winches.',
    });
    return result;
  }));

  parityTest('the checkpoint helpers load, append, replace and clear an op checkpoint', { methods: ['readOpCheckpointKeys', 'writeOpCheckpointKeys', 'appendOpCheckpointPaths', 'deleteOpCheckpoint', 'deleteOpCheckpointPaths'] }, async (raw) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const key = { op: 'c1-parity', fingerprint: 'fp-1' };
    const other = { op: 'c1-parity', fingerprint: 'fp-2' };
    const sortedLoad = async (k: typeof key) => (await loadOpCheckpoint(engine, k)).sort();
    const none = await sortedLoad(key);
    const appended = await appendCompleted(engine, key, ['b.md', 'a.md', 'b.md']);
    const once = await appendCompletedOnce(engine, key, ['c.md', 'a.md']);
    const afterAppend = await sortedLoad(key);
    const recorded = await recordCompleted(engine, key, ['z', 'y']);
    const afterRecord = await sortedLoad(key);
    await recordCompleted(engine, key, ['y']);
    const afterReplace = await sortedLoad(key);
    const many = Array.from({ length: 1001 }, (_, i) => `p${String(i).padStart(4, '0')}.md`);
    const chunked = await appendCompleted(engine, other, many);
    const manyLoaded = (await sortedLoad(other)).length;
    await clearOpCheckpoint(engine, key);
    const cleared = await sortedLoad(key);
    const otherKept = (await sortedLoad(other)).length;
    await clearOpCheckpoint(engine, other);
    const result = { none, appended, once, afterAppend, recorded, afterRecord, afterReplace, chunked, manyLoaded, cleared, otherKept, otherCleared: await sortedLoad(other) };
    expect(errors.map(e => e.at)).toEqual([]);
    expect(result).toEqual({
      none: [], appended: true, once: true, afterAppend: ['a.md', 'b.md', 'c.md'], recorded: true, afterRecord: ['a.md', 'b.md', 'c.md', 'y', 'z'],
      afterReplace: ['a.md', 'b.md', 'c.md', 'y'], chunked: true, manyLoaded: 1001, cleared: [], otherKept: 1001, otherCleared: [],
    });
    return result;
  });
});

// Carry alone: the helper case is compared. The sync case checks on Rust that the second sync loads and pins its
// checkpoint and imports the added file, then ends on the refusals named in SECOND_REFUSALS: the upstream observation's
// executeRaw (sync-upstream.ts:75, from commands/sync/perform.ts:151), dedupe's listIdentityDecisions, and createVersion
// with a change reason for each changed file. A checkpoint helper that starts refusing on Rust, or a sync that runs
// clean, changes this pin.
test('the Rust arm compares the helper case and stops the sync case where its comment names', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-incremental-sync.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
