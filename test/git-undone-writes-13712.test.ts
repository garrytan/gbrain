/**
 * #13712: on a git-canonical source Git wins also when the commit it wins with is an old one. Fails when a commit that takes an
 * agent's write back out (`git revert`) leaves the page with the undone text or locked for the next write, whether the
 * undo came before or after a sync saw the write, or when a page an older gbrain left that way needs more than one plain sync;
 * and when a write nobody undid is taken off a page, above all one that closed it (`visibility: private`, `access: private`,
 * `readable_by`). PGLite; Postgres too when DATABASE_URL is set. Synthetic content only.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { type WriteInGit, writesUndoneInGit } from '../src/core/persistence/git-undone-writes.ts';
import { classifySyncPath, type SyncPathState } from '../src/core/persistence/sync-classify.ts';
import { readShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { testBackends } from './helpers/test-backends.ts';
import { AGENT, brain, closed, closing, FILE, type Label, LABELS, NEXT, note, OLD, other } from './helpers/undone-writes.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

for (const backend of testBackends()) describe(`a write a commit undid (${backend})`, () => {
  for (const full of [false, true]) test(`reverted after a sync had seen it, the page follows Git and takes writes (${full ? '--full' : 'plain'})`, () => brain(backend, async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    await sync();
    git('revert', '--no-edit', 'HEAD');
    await followsGit(() => sync(full));
  }), 180_000);

  test('reverted before any sync saw it, the page follows Git and takes writes', () => brain(backend, async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    git('revert', '--no-edit', 'HEAD');
    await followsGit(sync);
  }), 180_000);

  test('several writes no sync saw between, all reverted: the page follows Git and takes writes', () => brain(backend, async ({ git, sync, write, followsGit }) => {
    expect([await write(NEXT), await write(AGENT)]).toEqual(['committed', 'committed']);
    git('revert', '--no-edit', 'HEAD'); git('revert', '--no-edit', 'HEAD~2');
    await followsGit(sync);
  }), 180_000);

  test('a reset leaves no trace of an undo, so the page keeps its text until the file is committed again', () => brain(backend, async ({ root, git, sync, write, text }) => {
    expect(await write(AGENT)).toBe('committed');
    git('reset', '-q', 'HEAD~1');
    appendFileSync(join(root, FILE), '\nMore.\n');
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
    git('reset', '-q', '--hard');
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
    writeFileSync(join(root, FILE), note(`${OLD} Still.`)); git('commit', '-qam', 'the shed again');
    await sync();
    expect([await text(), await write(NEXT)]).toEqual([`${OLD} Still.`, 'committed']);
  }), 180_000);

  test('a page an older gbrain left with the undone text follows Git on the first plain sync', () => brain(backend, async ({ engine, git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    await sync();
    git('revert', '--no-edit', 'HEAD');
    const head = git('rev-parse', 'HEAD'), before = { disk_blob_oid: git('rev-parse', `HEAD:${FILE}`), disk_sha256: sha256(note(OLD)), raw_sha256: sha256(note(OLD)) };
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0}', completed_keys->0 || $1::text::jsonb)
      WHERE op='sync-import-provenance' AND completed_keys->0->>'origin'=$2`, [JSON.stringify(before), FILE]);
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(jsonb_set(completed_keys, '{0,obligations,converged,target}', to_jsonb($1::text)),
      '{0,obligations,converged,selection_fp}', '"older-version"') WHERE op='managed-sync-pass'`, [head]);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE sources SET last_commit=$1 WHERE id='default'`, [head]), TEST_WRITE_ATTRIBUTION));
    await followsGit(sync);
  }), 180_000);

  test('only the undone write leaves: one before it on the same page, and one on another page, stay', () => brain(backend, async ({ git, sync, write, text }) => {
    expect([await write(NEXT), await write(AGENT, 'notes/other')]).toEqual(['committed', 'committed']);
    await sync();
    expect(await write(AGENT)).toBe('committed');
    git('revert', '--no-edit', 'HEAD');
    await sync();
    expect([await text(), await text('notes/other')]).toEqual([NEXT, AGENT]);
  }), 180_000);

  test('undone while somebody has other text in the file: the page waits, and follows Git once the file is back', () => brain(backend, async ({ root, git, sync, write, text, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    await sync();
    git('revert', '--no-edit', 'HEAD');
    writeFileSync(join(root, FILE), note('A draft.'));
    await sync(); await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
    git('checkout', '-q', '--', FILE);
    await followsGit(sync);
  }), 180_000);

  test('a write stays on a branch that merged it and the edit after it without taking either', () => brain(backend, async ({ root, git, sync, write, text }) => {
    git('branch', 'older');
    expect(await write(AGENT)).toBe('committed');
    writeFileSync(join(root, FILE), note(NEXT)); git('commit', '-qam', 'the next edit');
    git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main');
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
    git('update-index', '--chmod=+x', FILE); git('commit', '-qm', 'executable'); git('checkout', '-q', '--', '.');
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
    writeFileSync(join(root, FILE), note('A typo.')); git('commit', '-qam', 'a typo'); git('revert', '--no-edit', 'HEAD');
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
  }), 180_000);

  test('a write the commit read does not hold yet stays', () => brain(backend, async ({ engine, git, sync, write, text }) => {
    const before = git('rev-parse', 'HEAD');
    expect(await write(AGENT)).toBe('committed');
    const level = await readShadowLevel(engine, { sourceId: 'default', pass: { episodeFullId: null, at: before } });
    expect(level!.paths.find(entry => entry.path === FILE)!.result).toMatchObject({ cls: 'db_ahead', sub: 'pending', settled: true, action: 'none' });
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
  }), 180_000);

  describe('an edit that closed the page', () => {
    for (const label of Object.keys(LABELS) as Label[]) test(`is open again once someone reverts it and the edit before it in one commit (${label})`, () => closing(backend, label, async ({ git, sync, write, close, followsGit }) => {
      expect([await write(NEXT), await close()]).toEqual(['committed', 'committed']);
      git('revert', '--no-commit', 'HEAD~2..HEAD'); git('commit', '-qm', 'take both edits out');
      await followsGit(sync);
    }), 180_000);

    test('is open again once someone reverts it, also when other text was in its place at first', () => closing(backend, 'visibility: private', async ({ root, git, sync, close, stays, holds, followsGit }) => {
      expect(await close()).toBe('committed');
      await sync();
      git('revert', '--no-edit', 'HEAD');
      writeFileSync(join(root, FILE), note('A draft.'));
      await sync(); await sync(); await stays();
      expect(await holds()).toHaveLength(1);
      git('checkout', '-q', '--', FILE);
      await followsGit(sync);
      expect(await holds()).toEqual([]);
    }), 180_000);

    for (const label of Object.keys(LABELS) as Label[]) test(`is open again once someone reverts that edit in Git (${label})`, () => closing(backend, label, async ({ git, sync, close, followsGit }) => {
      expect(await close()).toBe('committed');
      await sync();
      git('revert', '--no-edit', 'HEAD');
      await followsGit(sync);
    }), 180_000);
  });
});

describe('what the history has to show for an undone write (writesUndoneInGit)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'undone-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let repositories = 0, count = 0;
  /** A repository whose write (`commit`) left AGENT, or no file, where OLD was; `run` goes on from there. */
  const asks = async (removed: boolean, run: (at: { git: (...args: string[]) => string; file: string; save: (text: string | null) => void; back: () => void }) => void, format = 'sha1') => {
    const root = join(dir, String(repositories++)), file = join(root, FILE);
    mkdirSync(join(root, 'notes'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const save = (text: string | null) => { if (text === null) rmSync(file, { force: true }); else { mkdirSync(join(root, 'notes'), { recursive: true }); writeFileSync(file, text); } git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', `edit ${++count}`); };
    git('init', '-q', '-b', 'main', `--object-format=${format}`);
    save(note(NEXT)); save(note(OLD)); git('branch', 'older');
    save(removed ? null : note(AGENT));
    const commit = git('rev-parse', 'HEAD');
    run({ git, file, save, back: () => save(note(OLD)) });
    const level = git('ls-tree', '-r', 'HEAD', FILE).split(/\s/)[2] ?? null;
    return (await writesUndoneInGit(root, git('rev-parse', 'HEAD'), [{ path: FILE, commit, removed, level }])).get(FILE) ?? 'no';
  };
  for (const removed of [false, true]) test(`a write that ${removed ? 'removed the file' : 'changed the file'}`, async () => {
    const other = removed ? note(NEXT) : null;
    const mergedInto = (git: (...args: string[]) => string) => { git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); };
    /** The older branch, which kept its own file, merges the write's branch and a third one in one commit; then the third one's edit is reverted. */
    const thirdBranch = (merged: string[]) => ({ git, save }: { git: (...args: string[]) => string; save: (text: string | null) => void }) => {
      const elsewhere = (branch: string) => { git('checkout', '-q', branch); writeFileSync(join(git('rev-parse', '--show-toplevel'), `${branch}.txt`), branch); git('add', '-A'); git('commit', '-qm', branch); };
      mergedInto(git); git('checkout', '-qb', 'third'); save(note('From the third branch.'));
      elsewhere('main'); elsewhere('older');
      git('merge', '-q', '--no-ff', '--no-edit', ...merged); expect(git('rev-list', '--parents', '-1', 'HEAD').split(' ')).toHaveLength(4);
      git('revert', '--no-edit', 'third');
    };
    expect({
      reverted: await asks(removed, ({ back }) => back()),
      revertedSha256: await asks(removed, ({ back }) => back(), 'sha256'),
      furtherBack: await asks(removed, ({ save }) => save(note(NEXT))),
      inSteps: await asks(removed, ({ save, back }) => { save(note(NEXT)); back(); }),
      amongOthers: await asks(removed, ({ git, back }) => { git('commit', '-q', '--allow-empty', '-m', 'one'); back(); git('commit', '-q', '--allow-empty', '-m', 'two'); }),
      onABranch: await asks(removed, ({ git, back }) => { git('checkout', '-qb', 'fix'); back(); git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '--no-edit', 'fix'); }),
      byAMerge: await asks(removed, ({ git, back }) => { git('merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'older'); writeFileSync(join(git('rev-parse', '--show-toplevel'), FILE), note(OLD)); back(); }),
      checkedOutWithCrlf: await asks(removed, ({ file, back }) => { back(); writeFileSync(file, note(OLD).replaceAll('\n', '\r\n')); }),
      onTheOlderBranchAfterItTookTheWrite: await asks(removed, ({ git, back }) => { git('checkout', '-q', 'older'); git('merge', '-q', '--no-ff', '--no-edit', 'main'); back(); }),
      thenMergedIntoTheOlderBranch: await asks(removed, ({ git, back }) => { back(); git('checkout', '-q', 'older'); git('commit', '-q', '--allow-empty', '-m', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); }),
    }).toEqual({ reverted: 'undone', revertedSha256: 'undone', furtherBack: 'undone', inSteps: 'undone', amongOthers: 'undone', onABranch: 'undone', byAMerge: 'undone', checkedOutWithCrlf: 'undone', onTheOlderBranchAfterItTookTheWrite: 'undone', thenMergedIntoTheOlderBranch: 'undone' });
    expect({
      anotherFileOnDisk: await asks(removed, ({ file, back }) => { back(); writeFileSync(file, note('Not committed.')); }),
      noFileOnDisk: await asks(removed, ({ file, back }) => { back(); rmSync(file); }),
      aFolderOnDisk: await asks(removed, ({ file, back }) => { back(); rmSync(file); mkdirSync(file); }),
      aPipeOnDisk: await asks(removed, ({ file, back }) => { back(); rmSync(file); execFileSync('mkfifo', [file]); }),
    }).toEqual({ anotherFileOnDisk: 'waiting', noFileOnDisk: 'waiting', aFolderOnDisk: 'waiting', aPipeOnDisk: 'waiting' });
    expect({
      nothingHappened: await asks(removed, () => {}),
      newText: await asks(removed, ({ save }) => save(note('Somebody wrote this.'))),
      gone: await asks(removed, ({ save }) => save(null)),
      onAnotherBranch: await asks(removed, ({ git }) => git('checkout', '-q', 'older')),
      reset: await asks(removed, ({ git }) => git('reset', '-q', '--hard', 'HEAD~1')),
      resetAndOther: await asks(removed, ({ git, save }) => { git('reset', '-q', '--hard', 'HEAD~1'); save(other); save(note(OLD)); }),
      revertedElsewhere: await asks(removed, ({ git, back }) => { git('checkout', '-qb', 'fix'); back(); git('checkout', '-q', 'older'); }),
      mergedIntoTheOlderBranch: await asks(removed, ({ git }) => { git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); }),
      addedOnTheOlderBranch: await asks(removed, ({ git, save }) => { git('checkout', '-q', 'older'); save(null); save(note(OLD)); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); }),
      nextEditThenMergedIntoTheOlderBranch: await asks(removed, ({ git, save }) => { save(note(removed ? AGENT : NEXT)); git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); }),
      mergedIntoTheOlderBranchAndMadeExecutable: await asks(removed, ({ git }) => { mergedInto(git); git('update-index', '--chmod=+x', FILE); git('commit', '-qm', 'executable'); git('checkout', '-q', '--', '.'); }),
      mergedIntoTheOlderBranchAndEditedThere: await asks(removed, ({ git, save, back }) => { mergedInto(git); save(note('A typo.')); back(); }),
      mergedIntoTheOlderBranchAndRemovedThere: await asks(removed, ({ git, save, back }) => { mergedInto(git); save(null); back(); }),
      mergedIntoTheOlderBranchWithAThirdOne: await asks(removed, thirdBranch(['main', 'third'])),
      mergedIntoTheOlderBranchWithAThirdOneFirst: await asks(removed, thirdBranch(['third', 'main'])),
      ownTextMergedIntoTheOlderBranch: await asks(removed, ({ git, file, back }) => { git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'main'); writeFileSync(file, note('A typo.')); git('add', '-A'); git('commit', '-qm', 'merge'); back(); }),
    }).toEqual({ nothingHappened: 'no', newText: 'no', gone: 'no', onAnotherBranch: 'no', reset: 'no', resetAndOther: 'no', revertedElsewhere: 'no', mergedIntoTheOlderBranch: 'no', addedOnTheOlderBranch: 'no',
      nextEditThenMergedIntoTheOlderBranch: 'no', mergedIntoTheOlderBranchAndMadeExecutable: 'no', mergedIntoTheOlderBranchAndEditedThere: 'no', mergedIntoTheOlderBranchAndRemovedThere: 'no',
      mergedIntoTheOlderBranchWithAThirdOne: 'no', mergedIntoTheOlderBranchWithAThirdOneFirst: 'no', ownTextMergedIntoTheOlderBranch: 'no' });
  }, 60_000);
  test('a path with other letters, a commit this repository does not have, and a write with no commit', async () => {
    const root = join(dir, '0'), git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD'), write = { path: FILE, commit: git('rev-parse', 'HEAD~1'), removed: false, level: git('rev-parse', `HEAD:${FILE}`) };
    const of = async (change: Partial<WriteInGit>) => [...(await writesUndoneInGit(root, head, [{ ...write, ...change }])).keys()];
    expect([await of({}), await of({ path: 'notes/Shed.md' }), await of({ commit: 'f'.repeat(40) }), await of({ commit: null }), await of({ commit: 'main' }), await of({ removed: true })]).toEqual([[FILE], [], [], [], [], []]);
  });
});

describe('the strict verdict on a file that is not the page\'s last write', () => {
  const pending: SyncPathState = { mode: 'committed', tree: 'OLD', level: 'OLD', present: true, dirty: 'clean', diskOid: null, page: { live: true, revision: 'R2', originMatches: true },
    record: { blobOids: ['OLD'], revision: 'R1', parserSame: true }, attested: { hash: 'agent', arm1: false }, levelSha256: 'old', published: false, hold: null, marker: null, baseline: null,
    spelling: false, episodeUnsatisfied: false, keepDb: false, openWork: false, undoneInGit: 'undone' };
  const adopted = { ...pending, record: { blobOids: ['NEW', 'OLD'], revision: 'R2', parserSame: true } };
  const strict = (s: SyncPathState) => classifySyncPath(s, { strict: true });

  test('imports the commit, seen by a sync or not', () => {
    expect(strict(pending)).toMatchObject({ cls: 'import', action: 'import', settled: false, gitWins: 'db_ahead' });
    expect(strict(adopted)).toMatchObject({ cls: 'import', action: 'import', settled: false, gitWins: 'matched' });
  });

  test('waits, with the file counted as uncommitted, while the disk has other text', () => {
    for (const state of [pending, adopted]) expect(strict({ ...state, undoneInGit: 'waiting' })).toMatchObject({ cls: 'dirty', action: 'none', settled: true, classAction: 'none' });
  });

  test('leaves the page where nobody took the write back, with work open, in a database-only folder, and where the bytes are unknown', () => {
    for (const state of [{ ...pending, undoneInGit: undefined }, { ...pending, openWork: true }, { ...pending, dbOnly: true }, { ...pending, dbOnly: 'unknown' as const }, { ...pending, levelSha256: null },
      { ...pending, attested: { hash: null, arm1: true } }]) expect(strict(state)).toMatchObject({ cls: 'db_ahead', settled: true, action: 'none' });
    expect(strict({ ...adopted, levelSha256: 'agent' })).toMatchObject({ cls: 'matched' });
  });

  test('a source that is not strict never imports it by itself', () => {
    for (const state of [pending, adopted]) expect(classifySyncPath(state).action).not.toBe('import');
  });
});
