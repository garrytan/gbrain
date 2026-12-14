/**
 * C1 carry parity: `gbrain sources add` on a brain without managed storage (a fresh Rust brain; `init --rust` leaves
 * managed storage off), then a sync of the added source, on every arm (PGLite always; Postgres with DATABASE_URL; Rust
 * through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `sources add <id> --path <dir>` and `sources add <id>` (no path) register the source and print the same
 *    lines on every arm; a later `sources add <id> --path <dir>` on that path-less source attaches the path instead of
 *    refusing. With no federated choice the new source joins default search on a single-user personal brain (the
 *    stored `config.federated` and the printed `federated:` line agree with PGLite). A sync of the added folder imports
 *    its page and stamps the source anchors (path, commit, sync time, chunker version). The sync anchor helpers
 *    (src/core/sync-anchor.ts) write the same anchors on every arm, and a write from a foreign folder moves neither.
 *  - Regression (attach): on Rust the attach of a path to a path-less source ran its read, its path-and-name write and
 *    its config merge as separate store writes, while PGLite and Postgres run one UPDATE. A failure after the first
 *    write left the path set without the federated choice, and a rerun refused `source_id_taken`.
 *  - Regression (sync anchors): readSyncAnchor, writeSyncAnchor and the chunker-version pair ran `executeRaw`, so a
 *    Rust sync refused at readSyncAnchor (sync-anchor.ts:33), and the foreign-folder guards failed open on Rust.
 *  - Regression: addSource (src/core/sources-ops.ts) read, checked, inserted and re-read the source row through
 *    `executeRaw`, which the Rust engine refuses, so every `sources add` on a Rust brain failed with
 *    `engine_capability_missing` and a later sync answered `unknown_source`. The default-search choice read the MCP
 *    client usage through `executeRaw` (src/core/mcp-usage.ts readClientOpUsage) inside a try, so on Rust it fell back
 *    to "unproven" and left the source out of default search where PGLite puts it in.
 *  - Why existing coverage misses it: the sources CLI tests run on PGLite only, and no parity case added a source
 *    through addSource on a Rust arm.
 *  - A NUL byte in a source name (the MCP `sources_add` op passes the name as given): PGLite and Postgres text columns
 *    refuse it with 22021 and store nothing; the Rust store would keep it, so the adapter refuses it the same way first.
 *  - Seam: the partway-attach case injects one fault: on Rust in the store's config merge (the attach's second write),
 *    on PGLite and Postgres in the attach UPDATE itself (one statement, so there is no point between writes).
 *    Everywhere else: none. Real engines, the real CLI handler (runSources), addSource (what MCP `sources_add` calls)
 *    and performSync.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { ATTACH_SOURCE_PATH_SQL } from '../../src/core/engine-sql/source-add.ts';
import { runSources } from '../../src/commands/sources.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { performSync } from '../../src/commands/sync.ts';
import { readChunkerVersion, readSyncAnchor, writeChunkerVersion, writeSyncAnchor } from '../../src/core/sync-anchor.ts';
import { chunkerStamp } from '../../src/core/chunkers/code.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

let root = '';
let dir = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-c1-sources-add-'));
  dir = join(root, 'notes');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'alpha.md'), '---\ntitle: Alpha\n---\nAlpha note body about widgets.\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-qm', 'init']);
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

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

/** Refusals a sync case checked (the exact list) before it rethrew one; see guarded. */
const checked = new WeakSet<object>();

/**
 * A sync case's body. A typed refusal that escapes it before the case checked where the sync stopped (a sync that
 * itself rejects) fails as an ordinary failure, so the tally pin cannot absorb it.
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

/** The object on `engine`'s prototype chain that holds `member` (a proxy's target's chain), for a fault spy. */
function ownerOf(engine: object, member: string): Record<string, unknown> {
  let at: object | null = Object.getPrototypeOf(engine);
  while (at && !Object.prototype.hasOwnProperty.call(at, member)) at = Object.getPrototypeOf(at);
  if (!at) throw new Error(`no ${member} on the engine`);
  return at as Record<string, unknown>;
}

/** The CLI handler's printed lines (the temp folder written as `<dir>`) and exit code. */
async function cli(engine: BrainEngine, args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  let code = 0;
  const push = (...a: unknown[]) => { lines.push(a.map(String).join(' ').split(dir).join('<dir>')); };
  const log = spyOn(console, 'log').mockImplementation(push);
  const error = spyOn(console, 'error').mockImplementation(push);
  const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c ?? 0; throw new Error(`EXIT:${c}`); }) as never);
  try {
    await runSources(engine, args);
  } catch (e) {
    if (!String(e).includes('EXIT:')) { code = -1; push(`threw ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`); }
  } finally { log.mockRestore(); error.mockRestore(); exit.mockRestore(); }
  return { code, lines };
}

/** The stored source as a user sees it: name, path and default-search membership. */
async function stored(engine: BrainEngine, id: string) {
  const row = await engine.getSource(id);
  if (!row) return null;
  const config = (typeof row.config === 'string' ? JSON.parse(row.config) : row.config ?? {}) as Record<string, unknown>;
  return { id: row.id, name: row.name, local_path: row.local_path ? row.local_path.split(dir).join('<dir>') : null, federated: config.federated ?? null };
}

describe('c1 carry: sources add on a brain without managed storage', () => {
  parityTest('sources add <id> --path <dir> --federated prints and stores the same source', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    const again = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    const result = { add, again, row: await stored(engine, 'notes') };
    expect(refused).toEqual([]);
    expect(add.code).toBe(0);
    expect(result.row?.local_path).toBe('<dir>');
    return result;
  });

  parityTest('sources add <id> with no path, then --path attaches the folder to it', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'attachSourceLocalPath', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'nopath', '--no-federated']);
    const before = await stored(engine, 'nopath');
    const attach = await cli(engine, ['add', 'nopath', '--path', dir, '--name', 'Notes', '--federated']);
    const result = { add, before, attach, after: await stored(engine, 'nopath') };
    expect(refused).toEqual([]);
    expect(add.code).toBe(0);
    expect(attach.code).toBe(0);
    expect(result.after).toEqual({ id: 'nopath', name: 'Notes', local_path: '<dir>', federated: true });
    return result;
  });

  parityTest('with no federated choice a new source joins default search on a single-user personal brain', { methods: ['readClientOpUsageRows', 'readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'notes', '--path', dir]);
    const result = { add, row: await stored(engine, 'notes') };
    expect(refused).toEqual([]);
    expect(add.code).toBe(0);
    expect(result.row?.federated).toBe(true);
    return result;
  });

  parityTest('an attach that fails partway leaves the source as it was, and a rerun attaches it', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'attachSourceLocalPath', 'getSource'] }, async (raw, backend) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    await addSource(engine, { id: 'halfway', federated: false });
    // The fault: on Rust the attach's second store write (the config merge) fails after the first (path and name) ran;
    // PGLite and Postgres run the attach as one UPDATE, so the fault there is that statement failing.
    const fault = new Error('injected attach fault');
    const spy = backend === 'rust'
      ? spyOn(Object.getPrototypeOf((await (raw as unknown as RustEngine).storeFor('attachSourceLocalPath')).brain), 'updateSourceConfig').mockImplementationOnce(() => Promise.reject(fault))
      : (() => {
        const owner = ownerOf(raw, 'executeRaw');
        const original = owner.executeRaw as (this: unknown, sql: string, params?: unknown[]) => Promise<unknown>;
        return spyOn(owner, 'executeRaw').mockImplementation(function (this: unknown, sql: string, params?: unknown[]) {
          return sql === ATTACH_SOURCE_PATH_SQL ? Promise.reject(fault) : original.call(this, sql, params);
        } as never);
      })();
    let failed: boolean;
    try {
      failed = await addSource(engine, { id: 'halfway', name: 'Halfway', localPath: dir, federated: true }).then(() => false, () => true);
    } finally { spy.mockRestore(); }
    const afterFault = await stored(engine, 'halfway');
    const rerun = await addSource(engine, { id: 'halfway', name: 'Halfway', localPath: dir, federated: true }).then(() => 'ok', (e: unknown) => String((e as { code?: unknown }).code ?? (e as Error).message));
    const result = { failed, afterFault, rerun, afterRerun: await stored(engine, 'halfway') };
    expect(refused).toEqual([]);
    expect(result).toEqual({
      failed: true, afterFault: { id: 'halfway', name: 'halfway', local_path: null, federated: false },
      rerun: 'ok', afterRerun: { id: 'halfway', name: 'Halfway', local_path: '<dir>', federated: true },
    });
    return result;
  });

  parityTest('a NUL byte in the name refuses the insert and the attach with 22021 and stores nothing', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'attachSourceLocalPath', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const attempt = async (opts: Parameters<typeof addSource>[1]) => {
      try { await addSource(engine, opts); return { ok: true }; }
      catch (e) { return { code: (e as { code?: unknown }).code ?? null, message: (e as Error).message }; }
    };
    const insert = await attempt({ id: 'nulname', name: 'Notes\u0000x', localPath: dir, federated: true });
    const blank = await attempt({ id: 'nulattach', federated: false });
    const attach = await attempt({ id: 'nulattach', name: 'Notes\u0000x', localPath: dir, federated: true });
    const result = { insert, inserted: await stored(engine, 'nulname'), blank, attach, attached: await stored(engine, 'nulattach') };
    expect(refused).toEqual([]);
    expect(insert).toEqual({ code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' });
    expect(attach).toEqual({ code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' });
    expect(result.inserted).toBeNull();
    expect(result.attached?.local_path).toBeNull();
    return result;
  });

  parityTest('a sync of the added folder imports its page and stamps the source anchors', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'readSourceSyncAnchor', 'readSourceAnchorPath', 'setSourceAnchorPath', 'advanceSourceCommit', 'readSourceChunkerVersion', 'setSourceChunkerVersion', 'getPage', 'getSource'] }, async (raw) => guarded(async () => {
    const refused: string[] = [];
    const errors: Refusal[] = [];
    const engine = strict(raw, refused, errors);
    const add = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    expect(add.code).toBe(0);
    const sync = await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    const page = await engine.getPage('alpha', { sourceId: 'notes' });
    const row = await engine.getSource('notes');
    const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD']).toString().trim();
    const result = {
      status: sync.status, added: sync.added, chunks: sync.chunksCreated, title: page?.title ?? null,
      anchor: { path: await readSyncAnchor(engine, 'notes', 'repo_path') === dir, commit: await readSyncAnchor(engine, 'notes', 'last_commit') === head,
        synced: row?.last_sync_at instanceof Date, chunker: await readChunkerVersion(engine, 'notes') === chunkerStamp() },
    };
    expect(result.title).toBe('Alpha');
    expect(result.anchor).toEqual({ path: true, commit: true, synced: true, chunker: true });
    // On Rust the sync swallows exactly these refusals after its imports (the upstream observation, then dedupe); the
    // case ends on the first. Any other, or an earlier one, fails as an ordinary failure.
    if (errors.length > 0) {
      expect(errors.map(e => e.at)).toEqual(['executeRaw: SELECT local_path,last_commit FROM sources WHERE', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions']);
      checked.add(errors[0]!.error as object);
      throw errors[0]!.error;
    }
    expect(refused).toEqual([]);
    return result;
  }));

  parityTest('the sync anchor helpers stamp the source, and a foreign folder moves neither its path nor its commit', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'readSourceAnchorPath', 'setSourceAnchorPath', 'advanceSourceCommit', 'readSourceSyncAnchor', 'readSourceChunkerVersion', 'setSourceChunkerVersion', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    expect(add.code).toBe(0);
    const foreign = join(root, 'elsewhere');
    const lines: string[] = [];
    const error = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ').split(root).join('<root>')); });
    try {
      await writeSyncAnchor(engine, 'notes', 'repo_path', foreign);
      await writeSyncAnchor(engine, 'notes', 'last_commit', 'f'.repeat(40), 1_700_000_000_000, foreign);
      await writeSyncAnchor(engine, 'notes', 'last_commit', 'e'.repeat(40), null, dir);
      await writeSyncAnchor(engine, 'notes', 'repo_path', dir);
      await writeChunkerVersion(engine, 'notes', 'chunker-v-test');
    } finally { error.mockRestore(); }
    const row = await engine.getSource('notes');
    const result = {
      lines, path: row?.local_path === dir, anchor: await readSyncAnchor(engine, 'notes', 'repo_path') === dir,
      commit: await readSyncAnchor(engine, 'notes', 'last_commit'), synced: row?.last_sync_at instanceof Date, chunker: await readChunkerVersion(engine, 'notes'),
    };
    expect(refused).toEqual([]);
    expect(lines.length).toBe(2);
    expect(result).toMatchObject({ path: true, anchor: true, commit: 'e'.repeat(40), synced: true, chunker: 'chunker-v-test' });
    return result;
  });

  parityTest('the anchor path write moves the path, refuses a NUL byte, and never creates a source', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'readSourceAnchorPath', 'setSourceAnchorPath', 'readSourceSyncAnchor', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    expect((await cli(engine, ['add', 'notes', '--path', dir, '--federated'])).code).toBe(0);
    const outcome = async (run: () => Promise<unknown>) => {
      try { await run(); return 'ok'; } catch (e) { return `${(e as { code?: unknown }).code ?? null}: ${(e as Error).message}`; }
    };
    const moved = join(root, 'moved');
    const result = {
      moved: await outcome(() => engine.setSourceAnchorPath('notes', moved)), path: await engine.readSourceAnchorPath('notes') === moved,
      unknown: await outcome(() => engine.setSourceAnchorPath('ghost', moved)), created: await engine.getSource('ghost'),
      nulPath: await outcome(() => engine.setSourceAnchorPath('notes', 'a\u0000b')), keptAfterNul: await engine.readSourceAnchorPath('notes') === moved,
      nulAnchorRead: await outcome(() => engine.readSourceSyncAnchor('no\u0000tes', 'last_commit')),
      nulPathRead: await outcome(() => engine.readSourceAnchorPath('no\u0000tes')),
      empty: await outcome(() => engine.setSourceAnchorPath('notes', '')), emptyPath: await engine.readSourceAnchorPath('notes'),
    };
    const nul = '22021: invalid byte sequence for encoding "UTF8": 0x00';
    expect(refused).toEqual([]);
    expect(result).toEqual({
      moved: 'ok', path: true, unknown: 'ok', created: null, nulPath: nul, keptAfterNul: true, nulAnchorRead: nul, nulPathRead: nul,
      empty: 'ok', emptyPath: '',
    });
    return result;
  });
});

// Carry alone: the default-search case fails (brainServes, access/serves.ts:30, journal lane), and the sync passes the
// anchor, hold, folder-rule store and size-state reads, imports the page and stamps its anchors, and stops next on the
// upstream observation's executeRaw (sync-upstream.ts:75, from sync/perform.ts:151), which the sync swallows; dedupe's
// listIdentityDecisions refuses after it. The partway-attach case, the anchor
// helpers case and the anchor path write case are compared, so the attach and the sync anchor members are served. A
// served case that starts refusing changes this pin.
test('the Rust arm compares six cases of this file and stops only the sync on a typed refusal', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-sources-add.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 6, refused: 1, diverged: 0 });
});
