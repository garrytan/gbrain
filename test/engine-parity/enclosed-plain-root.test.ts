/**
 * BrainEngine parity: master's #10979 (GST-4933) on every arm. A plain source folder that only sits inside a parent Git
 * repository (an untracked notes folder under a dotfiles home) is not that repository's checkout: it is claimed at itself,
 * never inherits the repository's Git durability, and a foreign brain's ownership record at (or above) the folder, or a
 * checkout that moved, refuses the claim with its own named exit. The trunk reads the engine through typed members at the
 * sites that change here, so this file drives each site through those members.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite (always), Postgres (DATABASE_URL) and Rust (GBRAIN_TEST_RUST_ARM=1) the cases below return the
 *    same answers: where a claim roots an untracked folder and a tracked one; what a re-claim of a hoisted binding keeps;
 *    which bound roots `foreignCheckout` calls a foreign Git checkout (the canonical read goes through
 *    `getSourceStrictness`); the refusals `writer claim` (dry run and reviewed) gives for a foreign owner at the folder or
 *    above it, and for a moved checkout, and the exemption a local host binding gives; what `assertLegacyFilesystemWriter`
 *    admits as a read-only import of a verified foreign root on a classic brain (`listSourceLocalPaths`); and how a
 *    managed refresh treats an enclosed plain folder.
 *  - Regression: master's test (test/sources-add-owner-marker-a7.test.ts) runs on PGLite and Postgres with raw SQL, so it
 *    cannot run on the Rust arm, and the trunk replaced the raw reads at these sites (administration.ts
 *    `readTopologyRecoveryStops`, git-durability-policy.ts `getSourceStrictness`, ownership.ts
 *    `readWedgedPhysicalRootReservation` through the claim store, topology-locks.ts `topologyStore().hostBindingPaths`,
 *    worktree-refresh.ts `refreshStore`, filesystem-guard.ts `listSourceLocalPaths`). An engine that read one of them
 *    differently would treat the enclosed folder as the parent's checkout, or lose a refusal.
 *  - Why existing coverage misses it: no parity case builds a folder under a parent repository, a foreign ownership
 *    record, a moved checkout beside `writer claim`, or a read-only import admission.
 *  - Seam: claimWorktree, runPersistenceAdministration (writer_claim), foreignCheckout, gitDurabilityPolicy,
 *    assertLegacyFilesystemWriter and refreshWorktree, with real directories and real Git repositories under a scratch
 *    GBRAIN_HOME. Generated ids and the scratch path are normalised away; the foreign brain's id is a fixed constant.
 *
 * Sites with no engine read (pure filesystem logic): `enclosedPlainRoot`, `isOwnGitCheckoutRoot`, `checkoutGitMetadata`
 * and the `claimedWorktreeRoot` decision are checked here as part of the cases (the answers must match on each arm) and
 * unit-tested in test/sources-add-owner-marker-a7.test.ts (cases (a), (e), (h)).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { assertLegacyFilesystemWriter } from '../../src/core/persistence/filesystem-guard.ts';
import { enclosedPlainRoot, foreignCheckout, gitDurabilityPolicy } from '../../src/core/persistence/git-durability-policy.ts';
import { localHostId } from '../../src/core/persistence/identity.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { PHYSICAL_ROOT_MARKER, physicalRootReservationPath } from '../../src/core/persistence/physical-root-record.ts';
import { checkoutGitMetadata, isOwnGitCheckoutRoot, recordManagedRoots } from '../../src/core/persistence/root-registry.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { claimedWorktreeRoot } from '../../src/core/persistence/topology-locks.ts';
import { refreshWorktree } from '../../src/core/persistence/worktree-refresh.ts';

const { parityTest } = parityArms(testBackends());

/** Another brain: the owner of every foreign record below. A fixed id, so the arms compare. */
const FOREIGN_BRAIN = 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A dotfiles home: a Git repository whose one tracked file is `.bashrc`, with a tracked `wiki/` folder beside an untracked `notes/`. */
function dotfilesHome(outer: string): { notes: string; wiki: string } {
  mkdirSync(join(outer, 'notes'), { recursive: true });
  mkdirSync(join(outer, 'wiki'), { recursive: true });
  git(outer, 'init', '-q', '-b', 'main');
  writeFileSync(join(outer, '.bashrc'), 'export EDITOR=vi\n');
  writeFileSync(join(outer, '.gitignore'), '.gbrain/\n');
  writeFileSync(join(outer, 'wiki', 'acme-example.md'), '---\ntitle: Acme Example\n---\nTracked wiki page.\n');
  writeFileSync(join(outer, 'notes', 'alice-example.md'), '---\ntitle: Alice Example\n---\nUntracked notes page.\n');
  git(outer, 'add', '.bashrc', '.gitignore', 'wiki/acme-example.md');
  git(outer, 'commit', '-qm', 'dotfiles');
  return { notes: join(outer, 'notes'), wiki: join(outer, 'wiki') };
}

async function inHome<T>(prefix: string, body: (home: string) => Promise<T>): Promise<T> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    return await withEnv({ GBRAIN_HOME: home, GBRAIN_COORDINATION_HOME: join(home, 'locks'), GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      () => body(home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The text with the scratch home, the arm's own brain id, every other generated id and the path hash of a reservation file written as stable words. */
async function plain(engine: BrainEngine, home: string, text: string | null | undefined): Promise<string | null> {
  if (text == null) return null;
  const own = await engine.readPersistenceBrainId();
  let out = text.split(home).join('<home>');
  if (own) out = out.split(own).join('<this-brain>');
  // A reservation file is named by a hash of its folder's path, which changes with the scratch directory.
  return out.split(FOREIGN_BRAIN).join('<foreign-brain>').replace(/\.gbrain-owner-[0-9a-f]{64}\.json/g, '.gbrain-owner-<path-hash>.json').replace(UUID, '<uuid>');
}

interface Refusal { code?: string; detail?: string; message?: string; suggestion?: string; fix?: { ask_user?: boolean; actor?: string } }
const refusalOf = (run: () => Promise<unknown>): Promise<Refusal | null> => run().then(() => null, (error: Refusal) => error);
async function shown(engine: BrainEngine, home: string, error: Refusal | null) {
  if (!error) return null;
  return { code: error.code ?? null, detail: error.detail ?? null, message: await plain(engine, home, error.message),
    suggestion: await plain(engine, home, error.suggestion), askUser: error.fix?.ask_user ?? null, actor: error.fix?.actor ?? null };
}

/** A reservation another brain left for `root`: every field valid, its lock outside the folder (as a real claim writes it). */
function foreignReservation(root: string, home: string): string {
  const path = physicalRootReservationPath(root);
  writeFileSync(path, JSON.stringify({ version: 1, token: '11111111-1111-4111-8111-111111111111', brainId: FOREIGN_BRAIN, worktreeId: '22222222-2222-4222-8222-222222222222',
    hostId: '33333333-3333-4333-8333-333333333333', root, coordinationPath: join(home, 'foreign-locks', 'x.lock'), initialDevice: null, initialInode: null, initialBirth: null }));
  chmodSync(path, 0o600);
  return path;
}

const reviewed = async (engine: BrainEngine, operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });

describe('a plain folder inside a parent Git repository (#10979)', () => {
  parityTest('a claim roots an untracked folder at itself and a tracked one at the repository, and a re-claim keeps a hoisted binding', {
    methods: ['worktreeClaimStore', 'getWorktreeBinding'],
  }, async (engine, backend) => inHome('gbrain-enclosed-claim-', async home => {
    // Two homes: a root claimed at the repository (a tracked folder) and a root claimed inside it (an untracked one) cannot share
    // one repository, so the untracked folders live in `user-home` and the tracked ones in `tracked-home`.
    const outer = join(home, 'user-home'), trackedOuter = join(home, 'tracked-home');
    const { notes } = dotfilesHome(outer);
    const { wiki } = dotfilesHome(trackedOuter);
    const sibling = join(outer, 'sibling');
    mkdirSync(sibling);
    await createSource(engine, backend, 'notes-src', {}, notes);
    await createSource(engine, backend, 'sibling-src', {}, sibling);
    await createSource(engine, backend, 'wiki-src', {}, wiki);
    try {
      const hostId = await localHostId();
      const rel = (path: string | null | undefined) => (path ? relative(home, path) : null);
      const decided = { notes: rel(claimedWorktreeRoot(notes)), wiki: rel(claimedWorktreeRoot(wiki)), notesGit: checkoutGitMetadata(notes), wikiGit: rel(checkoutGitMetadata(wiki)), ownRoot: isOwnGitCheckoutRoot(notes), repoRoot: isOwnGitCheckoutRoot(outer) };
      const notesBinding = await claimWorktree(engine, 'notes-src', notes, hostId);
      const siblingBinding = await claimWorktree(engine, 'sibling-src', sibling, hostId);
      const wikiBinding = await claimWorktree(engine, 'wiki-src', wiki, hostId);
      const again = await claimWorktree(engine, 'notes-src', notes, hostId);
      // Upgrade: a source bound while its notes were tracked (the binding sits at the repository, the folder is a relative path)
      // is claimed again after they are untracked; it keeps the repository binding and does not fork a second worktree.
      const later = join(trackedOuter, 'later');
      mkdirSync(later);
      writeFileSync(join(later, 'carol-example.md'), '---\ntitle: Carol Example\n---\nLater notes.\n');
      git(trackedOuter, 'add', 'later/carol-example.md');
      git(trackedOuter, 'commit', '-qm', 'track later');
      await createSource(engine, backend, 'later-src', {}, later);
      const hoisted = await claimWorktree(engine, 'later-src', later, hostId);
      git(trackedOuter, 'rm', '-q', '--cached', 'later/carol-example.md');
      git(trackedOuter, 'commit', '-qm', 'untrack later');
      const upgradedDecision = rel(claimedWorktreeRoot(later));
      const upgraded = await claimWorktree(engine, 'later-src', later, hostId);
      const out = {
        decided,
        upgradedDecision,
        notes: { local: rel(notesBinding.local_path), relative: notesBinding.relative_path },
        sibling: { local: rel(siblingBinding.local_path), relative: siblingBinding.relative_path, ownWorktree: siblingBinding.worktree_id !== notesBinding.worktree_id },
        wiki: { local: rel(wikiBinding.local_path), relative: wikiBinding.relative_path },
        reclaim: { sameWorktree: again.worktree_id === notesBinding.worktree_id, local: rel(again.local_path) },
        hoisted: { local: rel(hoisted.local_path), relative: hoisted.relative_path },
        upgraded: { sameWorktree: upgraded.worktree_id === hoisted.worktree_id, local: rel(upgraded.local_path), relative: upgraded.relative_path },
        outerStamped: [outer, trackedOuter].map(root => existsSync(join(root, PHYSICAL_ROOT_MARKER)) || existsSync(physicalRootReservationPath(root))),
        notesStamped: existsSync(join(notes, PHYSICAL_ROOT_MARKER)) && existsSync(physicalRootReservationPath(notes)),
      };
      expect(out).toEqual({
        decided: { notes: 'user-home/notes', wiki: 'tracked-home', notesGit: null, wikiGit: 'tracked-home/.git', ownRoot: false, repoRoot: true },
        upgradedDecision: 'tracked-home/later',
        notes: { local: 'user-home/notes', relative: '' },
        sibling: { local: 'user-home/sibling', relative: '', ownWorktree: true },
        wiki: { local: 'tracked-home', relative: 'wiki' },
        reclaim: { sameWorktree: true, local: 'user-home/notes' },
        hoisted: { local: 'tracked-home', relative: 'later' },
        upgraded: { sameWorktree: true, local: 'tracked-home', relative: 'later' },
        outerStamped: [false, true],
        notesStamped: true,
      });
      return out;
    } finally {
      await disposePersistenceConsumer(engine);
    }
  }));

  parityTest('an enclosed plain root is never a foreign Git checkout and never inherits Git durability; a tracked folder and an own checkout are, unless the source is canonical git', {
    methods: ['getSourceStrictness'],
  }, async (engine, backend) => inHome('gbrain-enclosed-durability-', async home => {
    const outer = join(home, 'user-home');
    const { notes, wiki } = dotfilesHome(outer);
    const own = join(home, 'own-checkout');
    mkdirSync(own);
    git(own, 'init', '-q', '-b', 'main');
    writeFileSync(join(own, 'a.md'), 'a\n');
    git(own, 'add', 'a.md');
    git(own, 'commit', '-qm', 'a');
    mkdirSync(join(outer, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(outer, '.git', 'hooks', 'post-commit'), '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\n', { mode: 0o755 });
    for (const id of ['plain-src', 'canon-src']) await createSource(engine, backend, id, id === 'canon-src' ? { canonical: 'git' } : {});
    const unhooked = async () => false;
    const asked = (sourceId: string, local_path: string, relative_path = '') => foreignCheckout(engine, sourceId, { git_durability: null, local_path, relative_path }, unhooked);
    const out = {
      strict: { plain: await engine.getSourceStrictness('plain-src'), canon: await engine.getSourceStrictness('canon-src'), unknown: await engine.getSourceStrictness('no-such-source') },
      enclosed: { plain: await asked('plain-src', notes), canon: await asked('canon-src', notes) },
      tracked: { plain: await asked('plain-src', outer, 'wiki'), canon: await asked('canon-src', outer, 'wiki'), unknown: await asked('no-such-source', outer, 'wiki') },
      own: { plain: await asked('plain-src', own), canon: await asked('canon-src', own) },
      default: await asked('default', own),
      noPath: await foreignCheckout(engine, 'plain-src', null, unhooked),
      enclosedRoot: { notes: enclosedPlainRoot(notes), wiki: enclosedPlainRoot(wiki), outer: enclosedPlainRoot(outer), own: enclosedPlainRoot(own) },
      policy: {
        enclosed: await gitDurabilityPolicy({ git_durability: 'enabled' }, notes),
        enclosedLegacy: await gitDurabilityPolicy(null, notes),
        repoHooked: await gitDurabilityPolicy(null, outer),
        repoBinding: await gitDurabilityPolicy({ git_durability: 'enabled' }, outer),
      },
    };
    expect(out).toEqual({
      strict: { plain: false, canon: true, unknown: false },
      enclosed: { plain: false, canon: false },
      tracked: { plain: true, canon: false, unknown: true },
      own: { plain: true, canon: false },
      default: false,
      noPath: false,
      enclosedRoot: { notes: true, wiki: false, outer: false, own: false },
      policy: { enclosed: { durable: false, source: 'no_hook' }, enclosedLegacy: { durable: false, source: 'no_hook' },
        repoHooked: { durable: true, source: 'legacy_hook' }, repoBinding: { durable: true, source: 'binding' } },
    });
    return out;
  }));

  parityTest('writer claim refuses a foreign owner at the folder or above it with the requested folder as its exit, and a local binding that encloses the folder exempts it', {
    methods: ['worktreeClaimStore', 'topologyStore', 'readPersistenceBrainId', 'readWriterAdminState'],
  }, async (engine, backend) => inHome('gbrain-enclosed-foreign-', async home => {
    const owned = join(home, 'owned'), requested = join(owned, 'notes'), direct = join(home, 'direct'), mine = join(home, 'mine'), mineSub = join(mine, 'sub');
    for (const dir of [requested, direct, mineSub]) mkdirSync(dir, { recursive: true });
    foreignReservation(owned, home);
    foreignReservation(direct, home);
    await createSource(engine, backend, 'above-src', {}, requested);
    await createSource(engine, backend, 'direct-src', {}, direct);
    await createSource(engine, backend, 'mine-src', {}, mine);
    await createSource(engine, backend, 'sub-src', {}, mineSub);
    try {
      const claim = (sourceId: string, path: string, params: Record<string, unknown>) => runPersistenceAdministration(engine, 'writer_claim', { source_id: sourceId, path, ...params });
      const out = {
        aboveDry: await shown(engine, home, await refusalOf(() => claim('above-src', requested, { dry_run: true }))),
        aboveReal: await shown(engine, home, await refusalOf(async () => claim('above-src', requested, await reviewed(engine, 'writer_claim')))),
        directDry: await shown(engine, home, await refusalOf(() => claim('direct-src', direct, { dry_run: true }))),
        directReal: await shown(engine, home, await refusalOf(async () => claim('direct-src', direct, await reviewed(engine, 'writer_claim')))),
        directInternal: await shown(engine, home, await refusalOf(() => claimWorktree(engine, 'direct-src', direct))),
        bound: null as unknown,
        subDryAfter: null as unknown,
        subReal: null as unknown,
      };
      // The same foreign record as `direct`, under a folder this host already has a binding for (topologyStore().hostBindingPaths):
      // the claim's dry run does not refuse on it, where `direct` (no binding) does.
      out.bound = { local: relative(home, (await claimWorktree(engine, 'mine-src', mine, await localHostId())).local_path ?? '') };
      foreignReservation(mineSub, home);
      out.subDryAfter = await shown(engine, home, await refusalOf(async () => { const res = await claim('sub-src', mineSub, { dry_run: true }); if (!res.dry_run) throw new Error('not a dry run'); }));
      expect(out.aboveDry).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      expect(out.aboveDry?.message).toContain('<foreign-brain>');
      expect(out.aboveDry?.message).toContain('<this-brain>');
      expect(out.aboveReal).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker', askUser: true, actor: 'user' });
      // The owner is named at the root above; the read-only import exit is the folder that was asked for, never the whole owner.
      expect(out.aboveDry?.suggestion).toContain(`gbrain import '<home>/owned/notes' --no-embed`);
      expect(out.aboveDry?.suggestion).not.toContain(`gbrain import '<home>/owned' --no-embed`);
      expect(out.aboveReal?.suggestion).toContain(`gbrain import '<home>/owned/notes' --no-embed`);
      expect(out.directDry).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      expect(out.directReal).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      expect(out.directInternal).toMatchObject({ detail: 'foreign_ownership_marker' });
      expect(out.subDryAfter).toBeNull();
      // A refusal writes nothing: the foreign record is still there and no stamp was made in the folder.
      expect(existsSync(physicalRootReservationPath(owned))).toBe(true);
      expect(existsSync(join(requested, PHYSICAL_ROOT_MARKER))).toBe(false);
      return out;
    } finally {
      await disposePersistenceConsumer(engine);
    }
  }));

  parityTest('writer claim of a checkout that moved names the moved root, in the dry run and the reviewed claim, and a foreign owner is named before it', {
    methods: ['worktreeClaimStore', 'topologyStore', 'readPersistenceBrainId', 'readWriterAdminState'],
  }, async (engine, backend) => inHome('gbrain-enclosed-moved-', async home => {
    const root = join(home, 'checkout');
    mkdirSync(root);
    writeFileSync(join(root, 'a.md'), '---\ntitle: A\n---\nA.\n');
    await createSource(engine, backend, 'work', {}, root);
    await createSource(engine, backend, 'other-src', {});
    try {
      const claimed = await claimWorktree(engine, 'work', root, await localHostId());
      const moved = join(home, 'moved-root');
      renameSync(root, moved);
      await createSource(engine, backend, 'moved-src', {}, moved);
      const claim = (path: string, params: Record<string, unknown>) => runPersistenceAdministration(engine, 'writer_claim', { source_id: 'moved-src', path, ...params });
      const dry = await shown(engine, home, await refusalOf(() => claim(moved, { dry_run: true })));
      const real = await shown(engine, home, await refusalOf(async () => claim(moved, await reviewed(engine, 'writer_claim'))));
      // A foreign reservation at the moved folder wins: the order is local binding, then foreign owner, then the marker check.
      foreignReservation(moved, home);
      const foreignFirst = await shown(engine, home, await refusalOf(() => claim(moved, { dry_run: true })));
      const out = { boundHere: relative(home, claimed.local_path ?? ''), dry, real, foreignFirst };
      expect(dry).toMatchObject({ code: 'recovery_required', detail: 'physical_root_moved' });
      expect(real).toMatchObject({ code: 'recovery_required', detail: 'physical_root_moved' });
      expect(foreignFirst).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      return out;
    } finally {
      await disposePersistenceConsumer(engine);
    }
  }));

  parityTest('a classic brain admits a read-only import of a verified foreign root only while no source of its own overlaps it', {
    methods: ['listSourceLocalPaths'],
  }, async (engine, backend) => inHome('gbrain-enclosed-import-', async home => {
    const owned = join(home, 'owned'), notes = join(owned, 'notes'), nested = join(notes, 'sub'), unrelated = join(home, 'unrelated');
    for (const dir of [nested, unrelated]) mkdirSync(dir, { recursive: true });
    // The foreign brain's managed root: its registry record and its `.gbrain-managed` marker (written with the record).
    recordManagedRoots(FOREIGN_BRAIN, [{ local_path: notes, source_id: 'owned-src' }]);
    const marker = join(notes, '.gbrain-managed');
    expect(existsSync(marker)).toBe(true);
    const code = (run: () => Promise<unknown>) => run().then(value => ({ value }), (error: { code?: string }) => ({ refused: error.code ?? String(error) }));
    const admit = (path: string, allow: boolean) => code(() => assertLegacyFilesystemWriter(engine, path, allow ? { allowForeignManagedRead: true } : {}));
    const out: Record<string, unknown> = {
      root: await admit(notes, true),
      nested: await admit(nested, true),
      unrelated: await admit(unrelated, true),
      writeNotAllowed: await admit(notes, false),
      nestedWriteNotAllowed: await admit(nested, false),
    };
    // A source of this brain that overlaps the root fails the admission closed: it is read through listSourceLocalPaths.
    await createSource(engine, backend, 'mine-src', {}, notes);
    out.overlapping = await admit(notes, true);
    out.overlappingNested = await admit(nested, true);
    expect(out).toEqual({
      root: { value: true }, nested: { value: true }, unrelated: { value: false },
      writeNotAllowed: { refused: 'writer_coordinator_required' }, nestedWriteNotAllowed: { refused: 'writer_coordinator_required' },
      overlapping: { refused: 'writer_coordinator_required' }, overlappingNested: { refused: 'writer_coordinator_required' },
    });
    return out;
  }));
});

describe('a managed refresh of a plain folder inside a parent Git repository (#10979)', () => {
  parityTest('refreshWorktree names an enclosed plain folder as no Git checkout: no upstream, nothing fetched', {
    methods: ['getWorktreeBinding', 'refreshStore'],
    timeout: 180_000,
  }, async (engine, backend) => {
    if (backend === 'rust') liftManagedHold(engine);
    return inHome('gbrain-enclosed-refresh-', async home => {
      const outer = join(home, 'user-home');
      const { notes } = dotfilesHome(outer);
      await createSource(engine, backend, 'work', {}, notes);
      const reviewedOp = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
      try {
        await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'work', path: notes, ...await reviewedOp('writer_claim') });
        await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewedOp('writer_activate') });
        const headBefore = git(outer, 'rev-parse', 'HEAD');
        const refusal = await refusalOf(() => refreshWorktree(engine, 'work', { syncBudgetMs: 0 }));
        const dry = await refusalOf(() => refreshWorktree(engine, 'work', { dryRun: true }));
        const out = { refusal: await shown(engine, home, refusal), dry: await shown(engine, home, dry), headKept: git(outer, 'rev-parse', 'HEAD') === headBefore };
        expect(out.refusal?.message ?? '').toContain('is not a Git checkout');
        expect(out.refusal?.code).toBe('refresh_no_upstream');
        expect(out.dry?.code).toBe('refresh_no_upstream');
        expect(out.headKept).toBe(true);
        return out;
      } finally {
        await disposePersistenceConsumer(engine);
      }
    });
  });
});
