/**
 * New commits before the files an update makes old (src/core/persistence/sync-pass-reread.ts).
 *
 * Before: a GBrain update that raised the parser version made every import record old, a pass read all of those files again in
 * path order with the round's new work, and `last_commit` moved only when the last one was done. On a source of a few hundred
 * thousand files the next commit waited most of a day.
 *
 * Protects, on a source of 500 notes whose records all name an older parser:
 * - A pass imports, deletes and renames what the new commits changed, stamps HEAD, and only then reads old files again, a step
 *   at a time. When its time is up it ends `synced` and says how many are left; later passes read those, each once, and only
 *   then is a sync idle again.
 * - A commit made in the middle of the re-read ends it after the step, and the next pass imports that commit before the rest.
 * - A rename is one step: the page keeps its id, and its old address is never deleted without the new one.
 * - A mass deletion is withheld with the same count whether or not old files wait, and stays withheld across re-read passes.
 * - A stop or a crash during the re-read keeps the stamp and every step that committed.
 * - A writer that never pauses cannot stop the re-read: each pass stamps the commit it settled and reads at least one step.
 * - A file that is refused on its re-read (`sync.holds=fail`) keeps no later commit out.
 * - `--full` still reads everything before it stamps, and a handful of old files is read in the round as before.
 * Real PGLite (and Postgres when DATABASE_URL is set), real managed syncs and real Git; the time limits are set, never waited for.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { SYNC_IMPORT_PARSER_VERSION } from '../src/core/persistence/sync-holds.ts';
import { MANAGED_SYNC_PASS_OP } from '../src/core/persistence/sync-pass-row.ts';
import { __setRereadLimitsForTests, rereadOrder } from '../src/core/persistence/sync-pass-reread.ts';
import type { ShadowPath } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { __resetTreeReuseForTests } from '../src/core/persistence/sync-tree-reuse.ts';
import { git, movingHeadFixture, note, OPTS } from './helpers/moving-head-pass.ts';
import { testBackends } from './helpers/test-backends.ts';

afterEach(() => { installFaultHook(undefined); __setRereadLimitsForTests(); __resetTreeReuseForTests(); });

const NOTES = 500, STEP = 128;

for (const backend of testBackends()) describe(`[${backend}] re-reads after an update wait for new commits`, () => {
  const large = movingHeadFixture(backend, NOTES), small = movingHeadFixture(backend);
  const { commit, write, slugs, lastCommit, convergence } = large;
  /** What an update that raises the parser version leaves: every record, and the last stamp, name an older parser. */
  const age = async (engine: BrainEngine) => {
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys,'{0,parser,parser_version}','"an-older-parser"'::jsonb)
      WHERE completed_keys->0->'parser'->>'parser_version' IS NOT NULL`);
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys,'{0,obligations,converged,parser_fp}','"an-older-parser"'::jsonb)
      WHERE op=$1 AND completed_keys->0->'obligations'->'converged' IS NOT NULL`, [MANAGED_SYNC_PASS_OP]);
  };
  const old = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM op_checkpoints WHERE completed_keys->0->'parser'->>'parser_version'='an-older-parser'`))[0]!.n);
  let writes = 0;
  /** A file an older GBrain imported and this one refuses: its record names the bytes the checkout holds. */
  const refusedNow = async (engine: BrainEngine, root: string, name: string) => {
    writeFileSync(join(root, `notes/${name}.md`), `${note(name, 'A table without its header.')}\n## Facts\n\n<!--- gbrain:facts:begin -->\n| 1 | A claim. |\n<!--- gbrain:facts:end -->\n`);
    commit(root, 'a file this version refuses');
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(jsonb_set(completed_keys,'{0,blob_oid}',to_jsonb($1::text)),'{0,disk_blob_oid}',to_jsonb($1::text))
      WHERE completed_keys->0->>'origin'=$2 AND completed_keys->0->'parser' IS NOT NULL`, [git(root, 'rev-parse', `HEAD:notes/${name}.md`), `notes/${name}.md`]);
  };
  const pageOf = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ id: number; deleted: boolean }>(
    "SELECT id::int AS id, deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id='default' AND slug=$1", [slug]))[0] ?? null;
  const live = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE source_id='default' AND deleted_at IS NULL"))[0]!.n);

  test('new, deleted and renamed files land and are stamped first; the old files follow in steps, and a commit in the middle goes before the rest', () => large.brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await age(engine);
    expect(await old(engine)).toBe(NOTES);
    const last = `notes/n${NOTES - 1}`;
    const moved = await pageOf(engine, last);
    write(root, 'w0');
    rmSync(join(root, 'notes/n1.md'));
    renameSync(join(root, `${last}.md`), join(root, 'notes/w9.md'));
    commit(root, 'a deletion and a rename');
    const first = git(root, 'rev-parse', 'HEAD');

    // One step per pass: the time is up as soon as one step is done.
    __setRereadLimitsForTests({ minMs: 0, maxMs: 0 });
    const atFirstStep: unknown[] = [];
    installFaultHook(async (point, detail) => {
      if (point === 'sync:reread_step' && detail.round === 0) atFirstStep.push({ old: await old(engine), commit: await lastCommit(engine), slugs: await slugs(engine), n1: (await pageOf(engine, 'notes/n1'))?.deleted });
    });
    const one = await performManagedSync(engine, OPTS);
    const waiting = NOTES - 2; // the deleted note's record and the renamed one's are not old files any more
    expect(atFirstStep).toEqual([{ old: expect.any(Number), commit: first, slugs: ['notes/w0', 'notes/w9'], n1: true }]);
    expect((atFirstStep[0] as { old: number }).old).toBeGreaterThanOrEqual(waiting);
    expect({ status: one.status, toCommit: one.toCommit, added: one.added, deleted: one.deleted, reread: one.pass?.reread })
      .toEqual({ status: 'synced', toCommit: first, added: 1, deleted: 1, reread: { done: STEP, left: waiting - STEP } });
    expect((await pageOf(engine, 'notes/w9'))!.id).toBe(moved!.id);

    // A commit in the middle: the step under way ends, the pass ends, and the next pass imports the commit before it reads on.
    __setRereadLimitsForTests({ minMs: 0 });
    let committed = '';
    installFaultHook(async (point, detail) => {
      if (point === 'sync:reread_step' && detail.round === STEP) { write(root, 'w1'); committed = git(root, 'rev-parse', 'HEAD'); }
    });
    const two = await performManagedSync(engine, OPTS);
    expect({ status: two.status, toCommit: two.toCommit, reread: two.pass?.reread }).toEqual({ status: 'synced', toCommit: first, reread: { done: 2 * STEP, left: waiting - 3 * STEP } });
    const landed: string[][] = [];
    installFaultHook(async (point, detail) => { if (point === 'sync:reread_step' && detail.round === 0) landed.push([await lastCommit(engine), ...await slugs(engine)]); });
    const three = await performManagedSync(engine, OPTS);
    expect(landed).toEqual([[committed, 'notes/w0', 'notes/w1', 'notes/w9']]);
    expect({ status: three.status, reread: three.pass?.reread }).toEqual({ status: 'synced', reread: { done: waiting - 3 * STEP, left: 0 } });
    installFaultHook(undefined);

    // Everything was read again exactly once, nothing else changed, and the source goes idle.
    expect(Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM op_checkpoints WHERE completed_keys->0->'parser'->>'parser_version'=$1`, [SYNC_IMPORT_PARSER_VERSION]))[0]!.n)).toBeGreaterThanOrEqual(NOTES);
    expect(await live(engine)).toBe(NOTES + 1);
    expect((await performManagedSync(engine, OPTS)).status).toBe('up_to_date');
    expect((await performManagedSync(engine, OPTS)).status).toBe('up_to_date');
    expect((await convergence(engine)).kind).toBe('idle');
  }), 900_000);

  test('a mass deletion is withheld with the same count while old files wait, also across re-read passes', () => small.brain(async ({ engine, root }) => {
    __setRereadLimitsForTests({ inline: 0, step: 8, minMs: 0, maxMs: 0 });
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    const pages = await live(engine);
    for (let i = 0; i < 90; i++) rmSync(join(root, `notes/n${i}.md`));
    commit(root, 'most notes gone');
    const control = await performManagedSync(engine, OPTS);
    expect(control.deletes_withheld?.count).toBe(90);
    await age(engine);
    for (let pass = 1; pass <= 3; pass++) {
      const next = await performManagedSync(engine, OPTS);
      expect({ count: next.deletes_withheld?.count, deleted: next.deleted, reread: next.pass?.reread, live: await live(engine) })
        .toEqual({ count: 90, deleted: 0, reread: { done: 8, left: 30 - 8 * pass }, live: pages });
    }
  }), 300_000);

  test('a crash and a stop during the re-read keep the stamp and the steps that committed', () => small.brain(async ({ engine, root }) => {
    __setRereadLimitsForTests({ inline: 0, step: 10 });
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await age(engine);
    write(root, 'w0');
    const head = git(root, 'rev-parse', 'HEAD');
    installFaultHook((point, detail) => { if (point === 'sync:reread_step' && detail.round === 20) throw new Error('killed in the re-read'); });
    await expect(performManagedSync(engine, OPTS)).rejects.toThrow('killed in the re-read');
    expect({ commit: await lastCommit(engine), slugs: await slugs(engine), old: await old(engine) }).toEqual({ commit: head, slugs: ['notes/w0'], old: 100 });
    const stop = new AbortController();
    installFaultHook((point, detail) => { if (point === 'sync:reread_step' && detail.round === 30) stop.abort(new DOMException('stop', 'AbortError')); });
    const stopped = await performManagedSync(engine, { ...OPTS, signal: stop.signal });
    expect({ status: stopped.status, reread: stopped.pass?.reread, old: await old(engine) }).toEqual({ status: 'synced', reread: { done: 30, left: 70 }, old: 70 });
    installFaultHook(undefined);
    expect((await performManagedSync(engine, OPTS)).pass?.reread).toEqual({ done: 70, left: 0 });
    expect(await old(engine)).toBe(0);
  }), 300_000);

  test('a writer that commits during every round and never pauses: the pass stamps the commit it settled, and the re-read still gets its time', () => small.brain(async ({ engine, root }) => {
    __setRereadLimitsForTests({ inline: 0, step: 10, minMs: 0 });
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await age(engine);
    write(root, 'w0');
    for (let pass = 1; pass <= 2; pass++) {
      const moving = await small.movingPass(engine, root, () => write(root, `w${++writes}`));
      expect(moving.confirms).toEqual([true]);
      expect({ status: moving.pass.status, toCommit: moving.pass.toCommit, commit: await lastCommit(engine), reread: moving.pass.pass?.reread, old: await old(engine) })
        .toEqual({ status: 'synced', toCommit: moving.seen[2]!.head, commit: moving.seen[2]!.head, reread: { done: 10, left: 120 - 10 * pass }, old: 120 - 10 * pass });
    }
  }), 300_000);

  test('with sync.holds=fail, an old file that is refused now does not keep a later commit out, whether or not the pass could stamp first', () => small.brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await engine.setConfig('sync.holds', 'fail');
    await refusedNow(engine, root, 'n0');
    await age(engine);
    __setRereadLimitsForTests({ inline: 0, step: 10 });
    // Reading the working tree, a pass whose HEAD moves in every round stamps nothing; it still re-reads, and meets the refused file.
    await engine.setConfig('sync.include_working_tree', 'true');
    write(root, 'w0');
    const before = await lastCommit(engine);
    const unstamped = await small.movingPass(engine, root, () => write(root, `w${++writes}`));
    expect({ status: unstamped.pass.status, commit: await lastCommit(engine), reread: unstamped.pass.pass?.reread }).toEqual({ status: 'blocked_by_failures', commit: before, reread: { done: 0, left: 120 } });
    await engine.setConfig('sync.include_working_tree', 'false');
    write(root, 'w_later');
    const next = await performManagedSync(engine, OPTS);
    expect({ status: next.status, commit: await lastCommit(engine), later: (await slugs(engine)).includes('notes/w_later') }).toEqual({ status: 'blocked_by_failures', commit: git(root, 'rev-parse', 'HEAD'), later: true });
    write(root, 'w_last');
    await performManagedSync(engine, OPTS);
    expect((await slugs(engine)).includes('notes/w_last')).toBe(true);
  }), 300_000);

  test('the last few files of a refused backlog stay behind new commits, and a pass goes on behind the last path read', () => small.brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await engine.setConfig('sync.holds', 'fail');
    await refusedNow(engine, root, 'n50');
    await age(engine);
    __setRereadLimitsForTests({ inline: 60, step: 10 });
    // The refused file is in the middle of the path order; the cutoff is then raised over the files that are left.
    const first = await performManagedSync(engine, OPTS);
    expect(first.status).toBe('blocked_by_failures');
    const left = first.pass!.reread!.left;
    expect(left).toBeLessThan(120);
    __setRereadLimitsForTests({ inline: 100, step: 10 });
    for (const name of ['w1', 'w2', 'w3']) {
      write(root, name);
      expect((await performManagedSync(engine, OPTS)).status).toBe('blocked_by_failures');
      expect({ commit: await lastCommit(engine), landed: (await slugs(engine)).includes(`notes/${name}`) }).toEqual({ commit: git(root, 'rev-parse', 'HEAD'), landed: true });
    }
    expect(rereadOrder(['c', 'a', 'd', 'b'].map(path => ({ path }) as ShadowPath), 'b').map(entry => entry.path)).toEqual(['c', 'd', 'a', 'b']);
    expect(rereadOrder(['b', 'a'].map(path => ({ path }) as ShadowPath), 'z').map(entry => entry.path)).toEqual(['a', 'b']);
  }), 300_000);

  test('--full reads everything before its stamp, and a few old files are read in the round', () => small.brain(async ({ engine }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await age(engine);
    const inRound = await performManagedSync(engine, OPTS);
    expect({ reread: inRound.pass?.reread, old: await old(engine) }).toEqual({ reread: undefined, old: 0 });
    await age(engine);
    __setRereadLimitsForTests({ inline: 0, step: 8, minMs: 0, maxMs: 0 });
    const full = await performManagedSync(engine, { ...OPTS, full: true });
    expect({ reread: full.pass?.reread, old: await old(engine) }).toEqual({ reread: undefined, old: 0 });
  }), 300_000);
});
