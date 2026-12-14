/**
 * C1 carry parity: the size-state read a sync takes after its imports (src/core/page-embedding-budget.ts
 * readPageSizeStates, from commands/sync/full.ts performFullSync on a first sync and commands/sync/finalize.ts on an
 * incremental sync, and sizeStateField on a write receipt), on every arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a sync of an added git folder reports its embed_skip pages in `size_states` (`skipped`, reason
 *    `operator_marker`) and leaves an ordinary page out; a first sync reports every such page of the source, an
 *    incremental sync only the pages it touched. (Import drops a file's `embed_skip: { reason: oversized }`, which only
 *    the content gate sets, so the `oversized` reason is checked on stored pages in the third case.) readPageSizeStates answers nothing
 *    for an empty slug list, maps a small held page to no state, a large capped page to `partial` (`spend_cap`) and a
 *    large page with an open budget to `deferred` (`large_page`), and inside a transaction reads the transaction's view.
 *  - Regression: on Rust readPageSizeStates ran `executeRaw`, so every sync of an added folder imported its pages and
 *    then stopped at page-embedding-budget.ts:460 with `engine_capability_missing`.
 *  - Rust end: a sync case checks its size states on every arm, then ends on the first typed refusal a later
 *    best-effort step swallowed (endOn), so the Rust arm counts it as stopped there rather than as clean.
 *  - Why existing coverage misses it: the typed member readPageSizeRows is compared directly (sync-route,
 *    source-creation-holds-direct) but had no caller; the size-state tests run on PGLite only.
 *  - Seam: none for the read. Real engines and real git checkouts; the hold is written through the typed
 *    holdPageEmbedding member; the capped and open budgets through reservePageEmbedding, on Rust the store's own write.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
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
import { readPageSizeStates, sizeStateField } from '../../src/core/page-embedding-budget.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-size-states-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const ALPHA = '---\ntitle: Alpha\n---\nAlpha note body about widgets.\n';
const SKIP = '---\ntitle: Skip\nembed_skip: true\n---\nSkip note body about gadgets.\n';
const TIDE = '---\ntitle: Tide\nembed_skip: true\n---\nTide note body about gizmos.\n';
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

/**
 * The engine, with every typed refusal recorded in `refused` (a caller may swallow it), transactions included; each
 * refusal also goes to `errors` when given.
 */
function strict(engine: BrainEngine, refused: string[], errors?: Refusal[]): BrainEngine {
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
            refused.push(prop);
            errors?.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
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
  return { status: r.status, added: r.added, modified: r.modified, size_states: r.size_states ?? null };
}

const skipped = (slug: string, reason: string, bytes: number) => ({ slug, embedding: 'skipped' as const, reason, bytes });

/** Refusals a sync case checked (the exact list) before it rethrew one; see guarded. */
const checked = new WeakSet<object>();

/**
 * A sync case's body. A typed refusal that escapes it before the case checked where the sync stopped (a sync that
 * itself rejects, say at the size-state read) fails as an ordinary failure, so the tally pin cannot absorb it.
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
 * A sync case's end once its size states are checked: `result` when no caller swallowed a typed refusal, else the
 * first of them, so the harness counts the case as stopped there. The refusals must be exactly `expected` (on Rust
 * the sync's best-effort steps); any other, or an earlier one, fails the case as an ordinary failure.
 */
function endOn<T>(errors: Refusal[], expected: string[], result: T): T {
  if (errors.length === 0) return result;
  expect(errors.map(e => e.at)).toEqual(expected);
  checked.add(errors[0]!.error as object);
  throw errors[0]!.error;
}

/**
 * The refusals a first sync of a folder swallows on Rust after its size states: the upstream observation
 * (sync-upstream.ts:75), then dedupe's two identity-decision reads, each twice.
 */
const FIRST_SYNC_REFUSALS = ['executeRaw: SELECT local_path,last_commit FROM sources WHERE', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions'];

/**
 * The refusals an incremental sync swallows on Rust: the changed file's createVersion with the sync's change reason
 * (the Rust store member refuses the `reason` option), which fails that file's import, then the upstream observation
 * and dedupe. Its checkpoint loads and pins (test/engine-parity/c1-carry-incremental-sync.test.ts).
 */
const INCREMENTAL_REFUSALS = ['createVersion: alpha', 'transaction', 'executeRaw: SELECT local_path,last_commit FROM sources WHERE', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions'];

describe('c1 carry: the size-state read of a sync on a brain without managed storage', () => {
  parityTest('a first sync of an added folder reports its embed_skip pages and leaves the ordinary page out', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readSourceSyncAnchor', 'advanceSourceCommit', 'readPageSizeRows', 'getPage'] }, async (raw, backend) => guarded(async () => {
    const refused: string[] = [];
    const errors: Refusal[] = [];
    const engine = strict(raw, refused, errors);
    const dir = commit(`first-${backend}`, { 'alpha.md': ALPHA, 'skip.md': SKIP, 'tide.md': TIDE });
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    const first = await sync(engine, 'notes');
    const result = { first, alpha: (await engine.getPage('alpha', { sourceId: 'notes' }))?.title ?? null };
    expect(refused).not.toContain('readPageSizeRows');
    expect(result.alpha).toBe('Alpha');
    expect(first.size_states).toEqual({ total: 2, pages: [skipped('skip', 'operator_marker', bodyBytes(SKIP)), skipped('tide', 'operator_marker', bodyBytes(TIDE))] });
    return endOn(errors, FIRST_SYNC_REFUSALS, result);
  }));

  parityTest('an incremental sync reports only the embed_skip page it added', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readSourceSyncAnchor', 'advanceSourceCommit', 'readPageSizeRows', 'getPage'] }, async (raw, backend) => guarded(async () => {
    const refused: string[] = [];
    const errors: Refusal[] = [];
    const engine = strict(raw, refused, errors);
    const dir = commit(`incremental-${backend}`, { 'alpha.md': ALPHA, 'tide.md': TIDE });
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    const first = await sync(engine, 'notes');
    expect(refused).not.toContain('readPageSizeRows');
    expect(first.size_states).toEqual({ total: 1, pages: [skipped('tide', 'operator_marker', bodyBytes(TIDE))] });
    commit(`incremental-${backend}`, { 'skip.md': SKIP, 'alpha.md': ALPHA.replace('widgets', 'sprockets') });
    const mark = errors.length;
    const second = await sync(engine, 'notes');
    const skip = (await engine.getPage('skip', { sourceId: 'notes' }))?.title ?? null;
    // Every arm imports the added embed_skip page. On Rust the changed alpha.md stops at createVersion
    // (INCREMENTAL_REFUSALS); a sync blocked by a failed file reports no size states, so the case ends on the first
    // refusal of that run before its size states.
    expect(skip).toBe('Skip');
    const result = endOn(errors.slice(mark), INCREMENTAL_REFUSALS, { first, second, skip });
    expect(second.size_states).toEqual({ total: 1, pages: [skipped('skip', 'operator_marker', bodyBytes(SKIP))] });
    return endOn(errors, FIRST_SYNC_REFUSALS, result);
  }));

  parityTest('readPageSizeStates maps stored pages, held, capped and open budgets and an empty list, and reads inside a transaction', { methods: ['putPage', 'getPage', 'holdPageEmbedding', 'readPageSizeRows'], timeout: 120000 }, async (raw, backend) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const put = (slug: string, title: string, frontmatter: Record<string, unknown>, body = `The ${title} note.`) =>
      engine.putPage(slug, { type: 'note', title, compiled_truth: body, timeline: 'one line', source_path: null, frontmatter }, { sourceId: 'default' });
    const pageId = async (slug: string) => Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
    await put('notes/skip', 'Skip', { embed_skip: true });
    await put('notes/vast', 'Vast', { embed_skip: { reason: 'oversized' } });
    await put('notes/held', 'Held', {});
    await put('notes/plain', 'Plain', {});
    await engine.holdPageEmbedding(await pageId('notes/held'), 'awaiting_approval');
    // Two inline pages over the 1 MiB inline size: one capped (no cap left), one with an open budget. reservePageEmbedding
    // is not served by the Rust engine yet, so on Rust the fixture reaches the store's own write (as
    // c1-carry-embedding-held.test.ts does).
    const large = 'x'.repeat(1024 ** 2 + 1);
    await put('notes/big-capped', 'Big capped', {}, large);
    await put('notes/big-open', 'Big open', {}, large);
    const ledger = backend === 'rust' ? (await (raw as unknown as RustEngine).storeFor('holdPageEmbedding')).brain : raw;
    await ledger.reservePageEmbedding(await pageId('notes/big-capped'), { approved: true, approvedCapUsd: 0, configuredCapUsd: 0, signature: 'fixture', chunks: [{ chunkIndex: 0, costUsd: 1 }], junk: { reason: null } });
    await ledger.reservePageEmbedding(await pageId('notes/big-open'), { approved: false, approvedCapUsd: null, configuredCapUsd: 10, signature: 'fixture', chunks: [{ chunkIndex: 0, costUsd: 1 }], junk: null });
    const states = { capped: (await ledger.readPageEmbeddingBudget(await pageId('notes/big-capped'))).state, open: (await ledger.readPageEmbeddingBudget(await pageId('notes/big-open'))).state };
    const all = await readPageSizeStates(engine, 'default', null);
    const listed = await readPageSizeStates(engine, 'default', ['notes/vast', 'notes/held', 'notes/plain', 'notes/gone']);
    const none = await readPageSizeStates(engine, 'default', []);
    const field = await sizeStateField(engine, 'default', 'notes/skip', { compiled_truth: 'The Skip note.', timeline: 'one line', frontmatter: { embed_skip: true } });
    const quiet = await sizeStateField(engine, 'default', 'notes/plain', { compiled_truth: 'The Plain note.', timeline: 'one line', frontmatter: {} });
    let inside: unknown = null;
    await engine.transaction(async (tx) => { inside = await readPageSizeStates(tx, 'default', ['notes/skip']); });
    const result = { states, all, listed, none, field, quiet, inside };
    const bytes = (title: string) => `The ${title} note.`.length + 'one line'.length;
    const bigBytes = large.length + 'one line'.length;
    expect(refused).toEqual([]);
    expect(result).toEqual({
      states: { capped: 'capped', open: 'open' },
      all: [
        { slug: 'notes/big-capped', embedding: 'partial', reason: 'spend_cap', bytes: bigBytes },
        { slug: 'notes/big-open', embedding: 'deferred', reason: 'large_page', bytes: bigBytes },
        skipped('notes/skip', 'operator_marker', bytes('Skip')), skipped('notes/vast', 'oversized', bytes('Vast')),
      ],
      listed: [skipped('notes/vast', 'oversized', bytes('Vast'))],
      none: [],
      field: { size_state: { embedding: 'skipped', reason: 'operator_marker', bytes: bytes('Skip') } },
      quiet: {},
      inside: [skipped('notes/skip', 'operator_marker', bytes('Skip'))],
    });
    return result;
  });

  parityTest('size states come in the database order on Postgres and in byte order on PGLite and Rust', { methods: ['putPage', 'readPageSizeRows'] }, async (raw, backend) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    // Named limit: Postgres keeps its own collation (the old statement's `ORDER BY p.slug`); the Rust store scans in
    // byte order. Under en_US.utf8 notes/aa comes before notes/a-b (the dash weighs last); in bytes the dash (0x2d)
    // comes before the letter. PGLite's database sorts as C here, like Rust; on a C Postgres database all agree.
    const slugs = ['notes/aa', 'notes/a-b', 'notes/a'];
    for (const slug of slugs) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Body.', timeline: '', source_path: null, frontmatter: { embed_skip: true } }, { sourceId: 'default' });
    }
    const all = (await readPageSizeStates(engine, 'default', null)).map(s => s.slug);
    const listed = (await readPageSizeStates(engine, 'default', ['notes/aa', 'notes/a-b'])).map(s => s.slug);
    const bytes = (list: string[]) => [...list].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    // The arm's own order: the Postgres database sorts the slugs itself; PGLite and Rust sort in bytes.
    const own = async (list: string[]) => backend === 'postgres'
      ? (await raw.executeRaw<{ s: string }>('SELECT s FROM unnest($1::text[]) AS s ORDER BY s', [list])).map(r => r.s)
      : bytes(list);
    expect(refused).toEqual([]);
    expect({ all, listed }).toEqual({ all: await own(slugs), listed: await own(['notes/aa', 'notes/a-b']) });
    // The arms compare the same slugs in one order; each arm's own order is checked above.
    const result = { all: bytes(all), listed: bytes(listed) };
    expect(result).toEqual({ all: ['notes/a', 'notes/a-b', 'notes/aa'], listed: ['notes/a-b', 'notes/aa'] });
    return result;
  });
});

// Carry alone: the direct and order cases are compared. A first sync reports its size states on Rust (checked in each case) and
// then swallows refusals: the upstream observation's executeRaw (sync-upstream.ts:75, from commands/sync/perform.ts:151),
// then dedupe's listIdentityDecisions. The first-sync case ends on the first of them. The incremental run loads and pins
// its checkpoint and imports the added page, then its changed file stops at createVersion (the `reason` option) and the
// blocked sync reports no size states; that case ends there. A size-state read that starts refusing on Rust, or a sync that runs clean, changes
// this pin.
test('the Rust arm compares the direct and order cases and stops each sync where its comment names', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-size-states.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 2, diverged: 0 });
});
