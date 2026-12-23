/**
 * #13712: on a git-canonical source Git wins also when the commit it wins with is an old one. Fails when a commit that takes an
 * agent's write back out (`git revert`, a reset) leaves the page with the undone text or locked for the next write, whether the
 * undo came before or after a sync saw the write, or when a page an older gbrain left that way needs more than one plain sync;
 * and when a write nobody undid is taken off a page, above all one that closed it (`visibility: private`, `access: private`,
 * `readable_by`). PGLite; Postgres too when DATABASE_URL is set. Synthetic content only.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { writesUndoneInGit } from '../src/core/persistence/git-undone-writes.ts';
import { classifySyncPath, type SyncPathState } from '../src/core/persistence/sync-classify.ts';
import { gitHoldFix, readGitHoldListing } from '../src/core/persistence/sync-holds.ts';
import { readShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { previewReindex } from '../src/commands/sources-reindex.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const note = (body: string) => `---\ntype: concept\ntitle: Shed\n---\n\n${body}\n`;
const OLD = 'The shed is green.', AGENT = 'The shed is red.', NEXT = 'The shed is blue.';
const PAGE = 'notes/shed', FILE = `${PAGE}.md`;
const putPage = operations.find(op => op.name === 'put_page')!, getPage = operations.find(op => op.name === 'get_page')!;

for (const backend of testBackends()) describe(`a write a commit undid (${backend})`, () => {
  const brain = (run: (at: ManagedBrain & ReturnType<typeof steps>) => Promise<void>, canonical = true) => managedBrain(async at => {
    const does = steps(at);
    expect(await does.sync()).toBe('first_sync');
    if (canonical) await at.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await run({ ...at, ...does });
  }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: ({ root }) => {
    const { git } = steps({ root } as ManagedBrain);
    mkdirSync(join(root, 'notes')); git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Example'); git('config', 'user.email', 'example@example.invalid');
    writeFileSync(join(root, '.gitignore'), '\n');
    writeFileSync(join(root, FILE), note(OLD)); writeFileSync(join(root, 'notes/other.md'), note(OLD));
    git('add', '-A'); git('commit', '-qm', 'notes');
  } });

  function steps({ engine, ctx, root }: ManagedBrain) {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const put = async (content: string, slug = PAGE) => {
      const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const done = await (putPage.handler(ctx, { slug, content, request_id: randomUUID(), wait_ms: 30_000, expected_revision: revision }) as Promise<{ state: string }>)
        .then(({ state }) => state, (error: { code?: string }) => String(error.code));
      await settleManagedGitEffects(engine);
      return done;
    };
    const text = async (slug = PAGE) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth.trim();
    return { git, text, put,
      sync: async (full = false) => (await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full })).status as string,
      write: (body: string, slug?: string) => put(note(body), slug),
      /** The page follows the file in HEAD, a later sync has nothing to do, and the page takes the next write. */
      followsGit: async (sync: () => Promise<string>) => {
        expect(readFileSync(join(root, FILE), 'utf8')).toContain(OLD);
        const { overwrites, imports } = await previewReindex(engine, 'default');
        expect({ replaces: overwrites.length + imports, first: await sync(), text: await text() }).toEqual({ replaces: 1, first: 'synced', text: OLD });
        expect({ again: await sync(), write: await steps({ engine, ctx, root }).write(NEXT), text: await text() }).toMatchObject({ write: 'committed', text: NEXT });
        await sync();
        expect(await text()).toBe(NEXT);
      } };
  }

  for (const full of [false, true]) test(`reverted after a sync had seen it, the page follows Git and takes writes (${full ? '--full' : 'plain'})`, () => brain(async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    await sync();
    git('revert', '--no-edit', 'HEAD');
    await followsGit(() => sync(full));
  }), 180_000);

  test('reverted before any sync saw it, the page follows Git and takes writes', () => brain(async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    git('revert', '--no-edit', 'HEAD');
    await followsGit(sync);
  }), 180_000);

  test('several writes no sync saw between, all reverted: the page follows Git and takes writes', () => brain(async ({ git, sync, write, followsGit }) => {
    expect([await write(NEXT), await write(AGENT)]).toEqual(['committed', 'committed']);
    git('revert', '--no-edit', 'HEAD'); git('revert', '--no-edit', 'HEAD~2');
    await followsGit(sync);
  }), 180_000);

  test('a reset leaves no trace of an undo, so the page keeps its text until the file is committed again', () => brain(async ({ root, git, sync, write, text }) => {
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

  test('a page an older gbrain left with the undone text follows Git on the first plain sync', () => brain(async ({ engine, git, sync, write, followsGit }) => {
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

  test('only the undone write leaves: one before it on the same page, and one on another page, stay', () => brain(async ({ git, sync, write, text }) => {
    expect([await write(NEXT), await write(AGENT, 'notes/other')]).toEqual(['committed', 'committed']);
    await sync();
    expect(await write(AGENT)).toBe('committed');
    git('revert', '--no-edit', 'HEAD');
    await sync();
    expect([await text(), await text('notes/other')]).toEqual([NEXT, AGENT]);
  }), 180_000);

  test('a write the commit read does not hold yet stays', () => brain(async ({ engine, git, sync, write, text }) => {
    const before = git('rev-parse', 'HEAD');
    expect(await write(AGENT)).toBe('committed');
    const level = await readShadowLevel(engine, { sourceId: 'default', pass: { episodeFullId: null, at: before } });
    expect(level!.paths.find(entry => entry.path === FILE)!.result).toMatchObject({ cls: 'db_ahead', sub: 'pending', settled: true, action: 'none' });
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
  }), 180_000);

  describe('an edit that closed the page', () => {
    const LABELS = { 'visibility: private': 'visibility', 'access: private': 'access', 'readable_by: [member:alice-example]': 'readable_by' } as const;
    type Label = keyof typeof LABELS;
    const closed = (label: Label, body = AGENT) => note(body).replace('---\n\n', `${label}\n---\n\n`);
    /** The brain with the page closed by an agent's edit, and `stays`: the page still has the label, and a remote caller gets nothing of it. */
    const closing = (label: Label, run: (at: ManagedBrain & ReturnType<typeof steps> & { close: () => Promise<string>; stays: (body?: string) => Promise<void>; holds: () => Promise<unknown[]>; heldUntilRemoved: (path?: string) => Promise<void> }) => Promise<void>, canonical = true) =>
      brain(async at => {
        const remote = () => (getPage.handler({ ...at.ctx, remote: true }, { slug: PAGE }) as Promise<unknown>).then(page => JSON.stringify(page), (error: { code?: string }) => String(error.code));
        const stays = async (body = AGENT) => {
          const page = (await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page;
          expect({ labelled: LABELS[label] in page.frontmatter, text: page.compiled_truth.trim() }).toEqual({ labelled: true, text: body });
          expect(await remote()).not.toMatch(/The shed is/);
        };
        expect(await remote()).toContain(OLD);
        const holds = async () => (await readGitHoldListing(at.engine, ['default'], 10)).flatMap(source => source.holds).map(hold => ({ path: hold.path, code: hold.code, asks: gitHoldFix(hold).user_message }));
        /** The file is held beside the closed page, the hold asks for its removal, and after that the page takes writes again. */
        const heldUntilRemoved = async (path = FILE) => {
          expect(await holds()).toEqual([{ path, code: 'file_drift', asks: expect.stringContaining('Then remove the file and commit') }]);
          rmSync(join(at.root, path), { force: true }); at.git('rm', '-q', '--cached', path); at.git('commit', '-qm', 'remove the file');
          await at.sync();
          expect(await holds()).toEqual([]);
          expect(await at.put(closed(label, NEXT))).toBe('committed');
          await stays(NEXT);
        };
        await run({ ...at, stays, holds, heldUntilRemoved, close: () => at.put(closed(label)) });
      }, canonical);
    const other = (root: string, git: (...args: string[]) => string, text: string) => { writeFileSync(join(root, 'notes/other.md'), note(text)); git('commit', '-qm', text, '--', 'notes/other.md'); };

    for (const label of Object.keys(LABELS) as Label[]) test(`stays closed when nobody undid it, before and after a sync saw it (${label})`, () => closing(label, async ({ root, git, sync, put, close, stays }) => {
      expect(await close()).toBe('committed');
      await stays();
      for (const full of [false, false, true]) { await sync(full); await stays(); }
      other(root, git, NEXT);
      await sync(); await stays();
      expect(await put(closed(label, NEXT))).toBe('committed');
      await stays(NEXT);
      await sync(); await sync(true); await stays(NEXT);
    }), 180_000);

    for (const label of Object.keys(LABELS) as Label[]) test(`stays closed when a sync or a second write runs beside it (${label})`, () => closing(label, async ({ root, git, sync, put, close, stays, text }) => {
      const at: string[] = [];
      for (const [k, point] of (['sync:round_start', 'sync:level_read', 'sync:batch_entries', 'sync:after_freeze'] as const).entries()) {
        other(root, git, `Other ${k}.`);
        const body = `The shed is red ${k}.`;
        let wrote: string | null = null;
        installFaultHook(async reached => { if (reached === point && wrote === null) { wrote = ''; wrote = await put(closed(label, body)); at.push(point); } });
        try { await sync(); } finally { installFaultHook(undefined); }
        expect({ point, wrote: wrote as string | null }).toEqual({ point, wrote: 'committed' });
        await stays(body);
        await sync(); await stays(body);
      }
      expect(at).toHaveLength(4);
      for (let k = 0; k < 4; k++) {
        const [state] = await Promise.all([put(closed(label, `Round ${k}.`)), sync(), sync(k % 2 === 1).catch(() => 'busy')]);
        expect(state).toBe('committed');
        await stays(`Round ${k}.`);
      }
      const states = await Promise.all([close(), put(closed(label, NEXT)), sync()]);
      expect(states.slice(0, 2)).toContain('committed');
      const last = await text() === NEXT ? NEXT : AGENT;
      await stays(last); await sync(); await sync(true); await stays(last);
    }), 240_000);

    for (const label of Object.keys(LABELS) as Label[]) for (const touched of [false, true]) test(`stays closed when a sync starts at the same moment (${label}${touched ? ', and somebody has the file open' : ''})`, () => closing(label, async ({ engine, root, git, sync, put, close, stays, holds }) => {
      other(root, git, NEXT);
      let armed = false, ask!: () => void;
      const seen: string[] = [];
      // The edit runs outside the sync's own async context, as another caller's does.
      const wrote = new Promise<void>(resolve => { ask = resolve; }).then(close).then(state => { if (touched) appendFileSync(join(root, FILE), '\nA line nobody committed.\n'); return state; });
      const method = engine.kind === 'postgres' ? 'transaction' : 'executeRaw', read = engine[method] as (...args: unknown[]) => Promise<unknown>;
      Object.assign(engine, { [method]: async function (this: unknown, ...args: unknown[]) {
        if (armed && /RoundSnapshot/.test(new Error().stack ?? '')) { armed = false; ask(); await wrote; }
        return read.apply(this, args);
      } });
      installFaultHook(async point => {
        const wasClosed = git('log', '--format=%s', '-1').startsWith('gbrain');
        if (point === 'sync:round_start') armed ||= !wasClosed;
        // Not only at the end: no round of the pass may open the page.
        if (wasClosed && /^sync:(round_start|level_read|batch_entries|after_freeze)$/.test(point)) { seen.push(point); await stays(); }
      });
      try { expect(await sync()).toBe('synced'); } finally { installFaultHook(undefined); Object.assign(engine, { [method]: read }); }
      ask();
      expect({ armed, wrote: await wrote, seen: seen.length > 0 }).toEqual({ armed: false, wrote: 'committed', seen: true });
      await stays(); await sync(); await sync(true); await stays();
      expect(await holds()).toEqual([]);
      if (touched) { if (label === 'readable_by: [member:alice-example]') git('checkout', '-q', '--', FILE); else rmSync(join(root, FILE)); }
      expect(await put(closed(label, NEXT))).toBe('committed');
      await stays(NEXT);
    }), 180_000);

    for (const label of ['visibility: private', 'readable_by: [member:alice-example]'] as const) for (const touched of [false, true]) test(`stays closed when a commit takes the older file from an index left behind (${label}${touched ? ', the file edited since' : ''})`, () => closing(label, async ({ root, git, sync, close, stays, holds, heldUntilRemoved }) => {
      const old = git('rev-parse', `HEAD:${FILE}`);
      expect(await close()).toBe('committed');
      await sync();
      git('update-index', '--add', '--cacheinfo', `100644,${old},${FILE}`);
      writeFileSync(join(root, 'notes/other.md'), note(NEXT)); git('add', 'notes/other.md'); git('commit', '-qm', 'other');
      expect(git('rev-parse', `HEAD:${FILE}`)).toBe(old);
      if (touched) writeFileSync(join(root, FILE), closed(label).replaceAll('\n', '\r\n'));
      await sync(); await stays();
      await sync(true); await stays();
      if (label === 'visibility: private') await heldUntilRemoved(); else expect(await holds()).toEqual([]);
    }), 180_000);

    test('stays closed when it was edited after it was closed, and the closing commit is reverted later', () => closing('visibility: private', async ({ git, sync, put, close, stays, heldUntilRemoved }) => {
      expect(await close()).toBe('committed');
      const commit = git('rev-parse', 'HEAD');
      expect(await put(closed('visibility: private', NEXT))).toBe('committed');
      git('revert', '--no-edit', commit);
      await sync(); await stays(NEXT);
      await sync(true); await stays(NEXT);
      await heldUntilRemoved();
    }), 180_000);

    for (const label of ['visibility: private', 'readable_by: [member:alice-example]'] as const) test(`stays closed when the checkout is replaced by one that never had the edit (${label})`, () => closing(label, async ({ root, git, sync, close, stays, holds, heldUntilRemoved }) => {
      cpSync(join(root, '.git'), join(root, '../git-before'), { recursive: true });
      expect(await close()).toBe('committed');
      await sync();
      rmSync(join(root, '.git'), { recursive: true }); renameSync(join(root, '../git-before'), join(root, '.git'));
      git('checkout', '-q', '--', '.');
      expect(readFileSync(join(root, FILE), 'utf8')).toBe(note(OLD));
      await sync(); await stays();
      await sync(true); await stays();
      if (label === 'visibility: private') await heldUntilRemoved(); else expect(await holds()).toEqual([]);
    }), 180_000);

    for (const label of ['visibility: private', 'readable_by: [member:alice-example]'] as const) for (const [name, ...checkout] of [['an older commit', '--detach', 'HEAD~1'], ['a branch without the edit', 'before']] as const) {
      test(`stays closed while the checkout is on ${name} (${label})`, () => closing(label, async ({ root, git, sync, put, close, stays, holds }) => {
        git('branch', 'before');
        expect(await close()).toBe('committed');
        await sync();
        git('checkout', '-q', ...checkout);
        expect(readFileSync(join(root, FILE), 'utf8')).toBe(note(OLD));
        await sync(); await stays();
        await sync(true); await stays();
        git('checkout', '-q', 'main');
        await sync(); await stays();
        expect(await holds()).toEqual([]);
        expect(await put(closed(label, NEXT))).toBe('committed');
        await stays(NEXT);
      }), 180_000);
    }

    for (const label of ['visibility: private', 'access: private'] as const) for (const path of [FILE, 'notes/Shed.md', `${PAGE}.mdx`]) test(`stays closed when somebody commits a new file for it (${label}, ${path})`, () => closing(label, async ({ root, git, sync, close, stays, heldUntilRemoved }) => {
      expect(await close()).toBe('committed');
      await sync();
      writeFileSync(join(root, path), note('A new note.')); git('add', path); git('commit', '-qm', 'a new note');
      await sync(); await stays();
      await sync(true); await stays();
      await heldUntilRemoved(path);
    }), 180_000);

    test('stays closed when an older branch with its own version of the file is merged', () => closing('visibility: private', async ({ root, git, sync, close, stays, heldUntilRemoved }) => {
      git('checkout', '-qb', 'older'); writeFileSync(join(root, FILE), note('Written on the older branch.')); git('commit', '-qam', 'older'); git('checkout', '-q', 'main');
      expect(await close()).toBe('committed');
      await sync();
      try { git('merge', '-q', 'older'); } catch { git('add', FILE); git('commit', '-qm', 'merge the older branch'); }
      expect(git('show', `HEAD:${FILE}`)).toContain('Written on the older branch.');
      await sync(); await stays();
      await sync(true); await stays();
      await heldUntilRemoved();
    }), 180_000);

    test('stays closed when it was never committed and the source becomes git-canonical', () => closing('visibility: private', async ({ engine, git, sync, close, stays }) => {
      expect(await close()).toBe('committed');
      expect(git('status', '--porcelain')).toContain(FILE);
      git('checkout', '-q', '--', FILE);
      await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
      await sync(); await stays();
      await sync(true); await stays();
    }, false), 180_000);

    for (const label of Object.keys(LABELS) as Label[]) test(`is open again once someone reverts it and the edit before it in one commit (${label})`, () => closing(label, async ({ git, sync, write, close, followsGit }) => {
      expect([await write(NEXT), await close()]).toEqual(['committed', 'committed']);
      git('revert', '--no-commit', 'HEAD~2..HEAD'); git('commit', '-qm', 'take both edits out');
      await followsGit(sync);
    }), 180_000);

    for (const label of Object.keys(LABELS) as Label[]) test(`is open again once someone reverts that edit in Git (${label})`, () => closing(label, async ({ git, sync, close, followsGit }) => {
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
    const save = (text: string | null) => { if (text === null) rmSync(file, { force: true }); else writeFileSync(file, text); git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', `edit ${++count}`); };
    git('init', '-q', '-b', 'main', `--object-format=${format}`);
    save(note(NEXT)); save(note(OLD)); git('branch', 'older');
    save(removed ? null : note(AGENT));
    const commit = git('rev-parse', 'HEAD');
    run({ git, file, save, back: () => save(note(OLD)) });
    const level = git('ls-tree', '-r', 'HEAD', FILE).split(/\s/)[2] ?? null;
    return (await writesUndoneInGit(root, git('rev-parse', 'HEAD'), [{ path: FILE, commit, removed, level }])).has(FILE);
  };
  for (const removed of [false, true]) test(`a write that ${removed ? 'removed the file' : 'changed the file'}`, async () => {
    const other = removed ? note(NEXT) : null;
    expect({
      reverted: await asks(removed, ({ back }) => back()),
      revertedSha256: await asks(removed, ({ back }) => back(), 'sha256'),
      furtherBack: await asks(removed, ({ save }) => save(note(NEXT))),
      inSteps: await asks(removed, ({ save, back }) => { save(note(NEXT)); back(); }),
      amongOthers: await asks(removed, ({ git, back }) => { git('commit', '-q', '--allow-empty', '-m', 'one'); back(); git('commit', '-q', '--allow-empty', '-m', 'two'); }),
      onABranch: await asks(removed, ({ git, back }) => { git('checkout', '-qb', 'fix'); back(); git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '--no-edit', 'fix'); }),
      byAMerge: await asks(removed, ({ git, back }) => { git('merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'older'); writeFileSync(join(git('rev-parse', '--show-toplevel'), FILE), note(OLD)); back(); }),
      checkedOutWithCrlf: await asks(removed, ({ file, back }) => { back(); writeFileSync(file, note(OLD).replaceAll('\n', '\r\n')); }),
    }).toEqual({ reverted: true, revertedSha256: true, furtherBack: true, inSteps: true, amongOthers: true, onABranch: true, byAMerge: true, checkedOutWithCrlf: true });
    expect({
      nothingHappened: await asks(removed, () => {}),
      newText: await asks(removed, ({ save }) => save(note('Somebody wrote this.'))),
      gone: await asks(removed, ({ save }) => save(null)),
      anotherFileOnDisk: await asks(removed, ({ file, back }) => { back(); writeFileSync(file, note('Not committed.')); }),
      noFileOnDisk: await asks(removed, ({ file, back }) => { back(); rmSync(file); }),
      onAnotherBranch: await asks(removed, ({ git }) => git('checkout', '-q', 'older')),
      reset: await asks(removed, ({ git }) => git('reset', '-q', '--hard', 'HEAD~1')),
      resetAndOther: await asks(removed, ({ git, save }) => { git('reset', '-q', '--hard', 'HEAD~1'); save(other); save(note(OLD)); }),
      revertedElsewhere: await asks(removed, ({ git, back }) => { git('checkout', '-qb', 'fix'); back(); git('checkout', '-q', 'older'); }),
      mergedIntoTheOlderBranch: await asks(removed, ({ git }) => { git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); }),
      addedOnTheOlderBranch: await asks(removed, ({ git, save }) => { git('checkout', '-q', 'older'); save(null); save(note(OLD)); git('merge', '-q', '-s', 'ours', '--no-edit', 'main'); }),
    }).toEqual({ nothingHappened: false, newText: false, gone: false, anotherFileOnDisk: false, noFileOnDisk: false, onAnotherBranch: false, reset: false, resetAndOther: false, revertedElsewhere: false,
      mergedIntoTheOlderBranch: false, addedOnTheOlderBranch: false });
  }, 60_000);
  test('a path with other letters, a commit this repository does not have, and a write with no commit', async () => {
    const root = join(dir, '0'), git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD'), write = { path: FILE, commit: git('rev-parse', 'HEAD~1'), removed: false, level: git('rev-parse', `HEAD:${FILE}`) };
    const of = async (change: Partial<typeof write> & { commit?: string | null }) => [...await writesUndoneInGit(root, head, [{ ...write, ...change }])];
    expect([await of({}), await of({ path: 'notes/Shed.md' }), await of({ commit: 'f'.repeat(40) }), await of({ commit: null }), await of({ commit: 'main' }), await of({ removed: true })]).toEqual([[FILE], [], [], [], [], []]);
  });
});

describe('the strict verdict on a file that is not the page\'s last write', () => {
  const pending: SyncPathState = { mode: 'committed', tree: 'OLD', level: 'OLD', present: true, dirty: 'clean', diskOid: null, page: { live: true, revision: 'R2', originMatches: true },
    record: { blobOids: ['OLD'], revision: 'R1', parserSame: true }, attested: { hash: 'agent', arm1: false }, levelSha256: 'old', published: false, hold: null, marker: null, baseline: null,
    spelling: false, episodeUnsatisfied: false, keepDb: false, openWork: false, undoneInGit: true };
  const adopted = { ...pending, record: { blobOids: ['NEW', 'OLD'], revision: 'R2', parserSame: true } };
  const strict = (s: SyncPathState) => classifySyncPath(s, { strict: true });

  test('imports the commit, seen by a sync or not', () => {
    expect(strict(pending)).toMatchObject({ cls: 'import', action: 'import', settled: false, gitWins: 'db_ahead' });
    expect(strict(adopted)).toMatchObject({ cls: 'import', action: 'import', settled: false, gitWins: 'matched' });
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
