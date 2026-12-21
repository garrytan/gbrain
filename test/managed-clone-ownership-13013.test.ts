/**
 * Clean-room regression and defense-in-depth suite for #13013:
 *   - Path-mutating source operations (sources set-path, managed rebind,
 *     sources add --path attach, sources set-path --clear, external --clone-dir)
 *     must never leave config.managed_clone=true on a user-supplied path.
 *   - isOwnedClone and recloneIfMissing must bind clone ownership strictly to
 *     GBrain's canonical managed clones directory ($GBRAIN_HOME/.gbrain/clones/),
 *     failing closed on pre-upgrade rows with managed_clone:true on external
 *     paths, path-prefix collisions (/clones-evil), and symlink escapes.
 *   - Legitimate clones inside $GBRAIN_HOME/.gbrain/clones/ keep working.
 *
 * Runs on PGLite by default and on real Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { defaultCloneDir, isInsideManagedClonesDir, isOwnedClone, isUrlCloneRecord, urlCloneReadOnly } from '../src/core/url-clone.ts';
import { addSource, recloneIfMissing, removeSource, SourceOpError } from '../src/core/sources-ops.ts';
import { runSetPath } from '../src/commands/sources-set-path.ts';
import { runSources } from '../src/commands/sources.ts';
import { performSync } from '../src/commands/sync.ts';
import { gbrainPath } from '../src/core/config.ts';
import { parseSourceConfig } from '../src/core/sources-load.ts';
import { operations } from '../src/core/operations.ts';
import { hostIdFor, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { recordTopologyChange } from '../src/core/persistence/topology-receipts.ts';
import { claimWorktree, getWorktreeBinding, worktreeManifest } from '../src/core/persistence/ownership.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { runManagedSourceClone } from '../src/core/persistence/topology-clone.ts';
import { finishTopologyClone } from '../src/core/persistence/topology-recovery.ts';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import { topologyPrincipal } from '../src/core/persistence/topology-locks.ts';
import { isPhysicalRootMetadata } from '../src/core/persistence/physical-root.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const REAL_GIT = existsSync('/usr/bin/git') ? '/usr/bin/git' : Bun.which('git')!;
const REMOTE_URL = 'https://git.example.invalid/acme-example/team-notes.git';

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync(REAL_GIT, ['-C', cwd, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}

function initSeedRepo(dir: string): void {
  mkdirSync(join(dir, 'notes'), { recursive: true });
  runGit(dir, 'init', '-q', '-b', 'main');
  writeFileSync(
    join(dir, 'notes', 'alpha.md'),
    '---\ntitle: Alpha\ntype: note\n---\n\nAlpha note from acme-example.\n',
  );
  writeFileSync(
    join(dir, 'notes', 'beta.md'),
    '---\ntitle: Beta\ntype: note\n---\n\nBeta note from acme-example.\n',
  );
  runGit(dir, 'add', '-A');
  runGit(dir, '-c', 'user.name=Example', '-c', 'user.email=alice@example.invalid', 'commit', '-qm', 'seed notes');
}

function makeLocalGitShim(scratchRoot: string, upstreamDir: string): string {
  const binDir = join(scratchRoot, 'fake-git-bin');
  mkdirSync(binDir, { recursive: true });
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'CLEAN_PATH=""',
    'IFS=":" read -ra _parts <<< "${PATH:-}"',
    'for _p in "${_parts[@]}"; do',
    `  [ "$_p" = '${binDir}' ] && continue`,
    '  CLEAN_PATH="${CLEAN_PATH:+${CLEAN_PATH}:}${_p}"',
    'done',
    'export PATH="${CLEAN_PATH:-/usr/bin:/bin}"',
    'if [ "${GBRAIN_TEST_GIT_SHIM_ACTIVE:-0}" = "1" ]; then',
    `  exec '${REAL_GIT}' "$@"`,
    'fi',
    'export GBRAIN_TEST_GIT_SHIM_ACTIVE=1',
    'args=()',
    'is_clone=0',
    'for a in "$@"; do',
    '  case "$a" in',
    `    '${REMOTE_URL}') args+=('file://${upstreamDir}') ;;`,
    '    protocol.file.allow=never) args+=(protocol.file.allow=always) ;;',
    '    clone) is_clone=1; args+=("$a") ;;',
    '    *) args+=("$a") ;;',
    '  esac',
    'done',
    `'${REAL_GIT}' "\${args[@]}"`,
    'if [ "$is_clone" = "1" ]; then',
    `  '${REAL_GIT}' -C "\${@: -1}" remote set-url origin '${REMOTE_URL}'`,
    'fi',
  ].join('\n') + '\n';
  const shimPath = join(binDir, 'git');
  writeFileSync(shimPath, script);
  chmodSync(shimPath, 0o755);
  return binDir;
}

describe('isOwnedClone strict managed-clones containment (#13013)', () => {
  const scratchDirs: string[] = [];

  afterAll(() => {
    for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
  });

  function makeScratch(): { root: string; home: string; clonesRoot: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13013-unit-')));
    scratchDirs.push(root);
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    return { root, home, clonesRoot: join(home, '.gbrain', 'clones') };
  }

  test('pre-upgrade row with managed_clone:true on an external user path is NOT owned', async () => {
    const { root, home } = makeScratch();
    const userDir = join(root, 'user-repo', 'notes');
    mkdirSync(userDir, { recursive: true });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      expect(
        isOwnedClone({
          id: 'acme-example',
          local_path: userDir,
          config: { remote_url: REMOTE_URL, managed_clone: true },
        }),
      ).toBe(false);
    });
  });

  test('path-prefix collisions, clones root itself, dot-dot escapes, .tmp, and relative paths fail closed', async () => {
    const { home, clonesRoot } = makeScratch();
    mkdirSync(clonesRoot, { recursive: true });
    const siblingEvil = join(home, '.gbrain', 'clones-evil', 'acme');
    mkdirSync(siblingEvil, { recursive: true });
    const tmpInside = join(clonesRoot, '.tmp', 'acme');
    mkdirSync(tmpInside, { recursive: true });
    const escaped = join(home, '.gbrain', 'outside-dir');
    mkdirSync(escaped, { recursive: true });

    await withEnv({ GBRAIN_HOME: home }, async () => {
      const cfg = { remote_url: REMOTE_URL, managed_clone: true };
      expect(isOwnedClone({ id: 'acme', local_path: siblingEvil, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: clonesRoot, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: join(clonesRoot, '.'), config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: join(clonesRoot, '..', 'outside-dir'), config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: tmpInside, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: '.', config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: 'clones/acme', config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'acme', local_path: `${defaultCloneDir('acme')}\0evil`, config: cfg })).toBe(false);
    });
  });

  test('symlink leaves, dangling symlinks, intermediate symlinks, and external symlinked roots fail closed', async () => {
    const { root, home, clonesRoot } = makeScratch();
    mkdirSync(clonesRoot, { recursive: true });
    const outsideTarget = join(root, 'outside-user-dir');
    mkdirSync(outsideTarget, { recursive: true });
    const insideOther = join(clonesRoot, 'other-clone');
    mkdirSync(insideOther, { recursive: true });

    const leafOutside = join(clonesRoot, 'leaf-out');
    symlinkSync(outsideTarget, leafOutside);

    const leafDangling = join(clonesRoot, 'leaf-dangling');
    symlinkSync(join(root, 'does-not-exist'), leafDangling);

    const leafInside = join(clonesRoot, 'leaf-in');
    symlinkSync(insideOther, leafInside);

    const midOutside = join(clonesRoot, 'mid-out');
    symlinkSync(outsideTarget, midOutside);

    const midInside = join(clonesRoot, 'mid-in');
    symlinkSync(insideOther, midInside);

    const aliasParent = join(root, 'alias-clones');
    symlinkSync(clonesRoot, aliasParent);
    const realClone = join(clonesRoot, 'real-one');
    mkdirSync(realClone, { recursive: true });

    await withEnv({ GBRAIN_HOME: home }, async () => {
      const cfg = { remote_url: REMOTE_URL, managed_clone: true };
      expect(isOwnedClone({ id: 'leaf-out', local_path: leafOutside, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'leaf-out', local_path: `${leafOutside}/`, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'leaf-dangling', local_path: leafDangling, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'leaf-in', local_path: leafInside, config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'mid-out', local_path: join(midOutside, 'nested'), config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'mid-in', local_path: join(midInside, 'nested'), config: cfg })).toBe(false);
      expect(isOwnedClone({ id: 'real-one', local_path: join(aliasParent, 'real-one'), config: cfg })).toBe(false);

      // External symlink pointing to $GBRAIN_HOME/.gbrain -> must fail closed
      const extGbrainLink = join(root, 'ext-gbrain-link');
      symlinkSync(join(home, '.gbrain'), extGbrainLink);
      const realRepo = join(clonesRoot, 'real-repo');
      mkdirSync(realRepo, { recursive: true });
      expect(isInsideManagedClonesDir(join(extGbrainLink, 'clones', 'real-repo'))).toBe(false);
      expect(isOwnedClone({ id: 'real-repo', local_path: join(extGbrainLink, 'clones', 'real-repo'), config: cfg })).toBe(false);
    });

    // Symlinked $GBRAIN_HOME/.gbrain/clones root itself -> must fail closed
    const root2 = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13013-symroot-')));
    scratchDirs.push(root2);
    const home2 = join(root2, 'home');
    const outsideProjects = join(root2, 'victim-projects');
    mkdirSync(join(home2, '.gbrain'), { recursive: true });
    mkdirSync(join(outsideProjects, 'important-app'), { recursive: true });
    symlinkSync(outsideProjects, join(home2, '.gbrain', 'clones'));
    await withEnv({ GBRAIN_HOME: home2 }, async () => {
      const cfg = { remote_url: REMOTE_URL, managed_clone: true };
      expect(isInsideManagedClonesDir(join(home2, '.gbrain', 'clones', 'important-app'))).toBe(false);
      expect(isInsideManagedClonesDir(join(outsideProjects, 'important-app'))).toBe(false);
      expect(isOwnedClone({ id: 'important-app', local_path: join(home2, '.gbrain', 'clones', 'important-app'), config: cfg })).toBe(false);
    });
  });

  test('legitimate managed clones inside $GBRAIN_HOME/.gbrain/clones/ (existing, missing, legacy, or under symlinked ancestor) remain owned', async () => {
    const { root, home, clonesRoot } = makeScratch();
    const cfg = { remote_url: REMOTE_URL, managed_clone: true };

    await withEnv({ GBRAIN_HOME: home }, async () => {
      // Missing clones root & missing clone leaf (operator autopurge recovery)
      expect(isOwnedClone({ id: 'missing-src', local_path: defaultCloneDir('missing-src'), config: cfg })).toBe(true);
      expect(isOwnedClone({ id: 'legacy-src', local_path: defaultCloneDir('legacy-src'), config: { remote_url: REMOTE_URL } })).toBe(true);

      // Existing clone and nested custom clone inside managed clones dir
      const existingClone = defaultCloneDir('active-src');
      mkdirSync(existingClone, { recursive: true });
      expect(isOwnedClone({ id: 'active-src', local_path: existingClone, config: cfg })).toBe(true);

      const nestedCustom = join(clonesRoot, 'team', 'custom-clone');
      mkdirSync(nestedCustom, { recursive: true });
      expect(isOwnedClone({ id: 'custom-src', local_path: nestedCustom, config: cfg })).toBe(true);
      // Without managed_clone marker, a non-default dir inside clones/ is NOT owned
      expect(isOwnedClone({ id: 'custom-src', local_path: nestedCustom, config: { remote_url: REMOTE_URL } })).toBe(false);
    });

    // Symlinked ancestor ABOVE GBRAIN_HOME (mirrors macOS /var -> /private/var)
    const homeAlias = join(root, 'home-symlink-ancestor');
    symlinkSync(home, homeAlias);
    await withEnv({ GBRAIN_HOME: homeAlias }, async () => {
      const viaAlias = defaultCloneDir('active-src');
      const viaReal = join(home, '.gbrain', 'clones', 'active-src');
      expect(isOwnedClone({ id: 'active-src', local_path: viaAlias, config: cfg })).toBe(true);
      expect(isOwnedClone({ id: 'active-src', local_path: viaReal, config: cfg })).toBe(true);
    });
  });
});

for (const backend of testBackends()) {
  describe(`managed clone ownership & #13013 data-loss protection (${backend})`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | undefined;
    const scratchDirs: string[] = [];

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePostgres = pg.close;
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
      }
    }, 120_000);

    afterAll(async () => {
      if (engine) {
        await disposePersistenceConsumer(engine);
        if (closePostgres) await closePostgres();
        else await engine.disconnect();
      }
      for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
    });

    beforeEach(async () => {
      await resetPgliteState(engine as PGLiteEngine);
    });

    function createFixture(): {
      scratch: string;
      home: string;
      upstream: string;
      binDir: string;
      userRepo: string;
      userSubdir: string;
      plainUserDir: string;
    } {
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-13013-${backend}-`)));
      scratchDirs.push(scratch);
      const home = join(scratch, 'home');
      mkdirSync(home, { recursive: true });
      const upstream = join(scratch, 'upstream');
      initSeedRepo(upstream);
      const binDir = makeLocalGitShim(scratch, upstream);

      // User's own Git repo with a subfolder containing copied notes + an uncommitted file
      const userRepo = join(scratch, 'user-own-repo');
      const userSubdir = join(userRepo, 'team-notes');
      mkdirSync(userRepo, { recursive: true });
      cpSync(join(upstream, 'notes'), join(userSubdir, 'notes'), { recursive: true });
      runGit(userRepo, 'init', '-q', '-b', 'main');
      runGit(userRepo, 'add', '-A');
      runGit(userRepo, '-c', 'user.name=Example', '-c', 'user.email=alice@example.invalid', 'commit', '-qm', 'user repo init');
      writeFileSync(
        join(userSubdir, 'notes', 'uncommitted-draft.md'),
        '---\ntitle: Uncommitted Draft\ntype: note\n---\n\nOnly exists in user workspace.\n',
      );

      // Standalone plain non-Git directory outside any Git checkout
      const plainUserDir = join(scratch, 'plain-user-notes');
      mkdirSync(plainUserDir, { recursive: true });
      writeFileSync(join(plainUserDir, 'precious.md'), 'Precious user file outside any git repo.\n');

      return { scratch, home, upstream, binDir, userRepo, userSubdir, plainUserDir };
    }

    async function readSourceRow(id: string): Promise<{ local_path: string | null; config: Record<string, unknown>; archived: boolean }> {
      const [row] = await engine.executeRaw<{ local_path: string | null; config: unknown; archived: boolean }>(
        'SELECT local_path, config, COALESCE(archived, false) AS archived FROM sources WHERE id = $1',
        [id],
      );
      return { local_path: row!.local_path, config: parseSourceConfig(row!.config), archived: row!.archived };
    }

    test('sources set-path clears managed_clone and sync inside enclosing Git repo preserves user directory', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}` }, async () => {
        const added = await addSource(engine, { id: 'acme-setpath', remoteUrl: REMOTE_URL });
        expect(parseSourceConfig(added.config).managed_clone).toBe(true);

        await performSync(engine, {
          sourceId: 'acme-setpath',
          noPull: true,
          noEmbed: true,
          noExtract: true,
          concurrency: 1,
        } as never);

        // Dry run must NOT clear managed_clone or update local_path
        await runSetPath(engine, ['acme-setpath', fx.userSubdir, '--dry-run']);
        const afterDry = await readSourceRow('acme-setpath');
        expect(afterDry.local_path).toBe(added.local_path);
        expect(afterDry.config.managed_clone).toBe(true);

        // Real set-path clears managed_clone while preserving remote_url
        await runSetPath(engine, ['acme-setpath', fx.userSubdir]);
        const afterSet = await readSourceRow('acme-setpath');
        expect(afterSet.local_path).toBe(fx.userSubdir);
        expect(afterSet.config.managed_clone).toBeUndefined();
        expect(afterSet.config.remote_url).toBe(REMOTE_URL);

        // Next sync (inside enclosing Git repo) MUST refuse instead of re-cloning over userSubdir
        let syncErr: unknown = null;
        try {
          await performSync(engine, {
            sourceId: 'acme-setpath',
            noPull: true,
            noEmbed: true,
            noExtract: true,
            concurrency: 1,
          } as never);
        } catch (err) {
          syncErr = err;
        }
        expect(syncErr).not.toBeNull();
        expect(String((syncErr as Error).message)).toMatch(/not a clone gbrain created/i);
        expect(existsSync(join(fx.userSubdir, 'notes', 'uncommitted-draft.md'))).toBe(true);
        expect(readFileSync(join(fx.userSubdir, 'notes', 'uncommitted-draft.md'), 'utf8')).toContain('Only exists in user workspace.');
        expect(existsSync(join(fx.userSubdir, '.git'))).toBe(false);
        expect(readdirSync(fx.userRepo).filter(n => n.includes('.old-') || n.startsWith('.gbrain-reclone-'))).toEqual([]);
      });
    }, 120_000);

    test('upgrade safety: pre-existing DB row with managed_clone:true on user path is NOT deleted by sync or sources restore', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}` }, async () => {
        await addSource(engine, { id: 'acme-upgrade-sync', remoteUrl: REMOTE_URL });
        await performSync(engine, {
          sourceId: 'acme-upgrade-sync',
          noPull: true,
          noEmbed: true,
          noExtract: true,
          concurrency: 1,
        } as never);

        // Simulate a pre-fix brain that ran set-path on an earlier version:
        // local_path points at userSubdir while config still carries managed_clone: true!
        await engine.executeRaw(
          `UPDATE sources SET local_path = $1, config = $2::text::jsonb WHERE id = $3`,
          [fx.userSubdir, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true }), 'acme-upgrade-sync'],
        );

        const row = await readSourceRow('acme-upgrade-sync');
        expect(row.config.managed_clone).toBe(true);
        expect(isOwnedClone({ id: 'acme-upgrade-sync', local_path: row.local_path, config: row.config })).toBe(false);

        // Sync (both local and remote: true) must refuse and never delete or move userSubdir
        for (const remote of [false, true] as const) {
          await expect(
            performSync(engine, {
              sourceId: 'acme-upgrade-sync',
              noPull: true,
              noEmbed: true,
              noExtract: true,
              concurrency: 1,
              remote,
            } as never),
          ).rejects.toThrow(/not a clone gbrain created/i);
        }
        expect(existsSync(join(fx.userSubdir, 'notes', 'uncommitted-draft.md'))).toBe(true);
        expect(existsSync(join(fx.userSubdir, '.git'))).toBe(false);
        expect(readdirSync(fx.userRepo).filter(n => n.includes('.old-') || n.startsWith('.gbrain-reclone-'))).toEqual([]);

        // Archive and point at a plain non-Git user dir while KEEPING managed_clone: true, then restore!
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path, config, archived)
             VALUES ($1, $1, $2, $3::text::jsonb, true)`,
          ['acme-upgrade-restore', fx.plainUserDir, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );

        await expect(recloneIfMissing(engine, 'acme-upgrade-restore')).rejects.toMatchObject({ code: 'unmanaged_path' });
        await runSources(engine, ['restore', 'acme-upgrade-restore']);

        const restored = await readSourceRow('acme-upgrade-restore');
        expect(restored.archived).toBe(false);
        expect(existsSync(join(fx.plainUserDir, 'precious.md'))).toBe(true);
        expect(readFileSync(join(fx.plainUserDir, 'precious.md'), 'utf8')).toBe('Precious user file outside any git repo.\n');
        expect(existsSync(join(fx.plainUserDir, '.git'))).toBe(false);
        expect(readdirSync(fx.scratch).filter(n => n.includes('.old-') || n.startsWith('.gbrain-reclone-'))).toEqual([]);

        // Re-running set-path with the same external path heals the stale managed_clone flag
        await runSetPath(engine, ['acme-upgrade-sync', fx.userSubdir]);
        expect((await readSourceRow('acme-upgrade-sync')).config.managed_clone).toBeUndefined();
      });
    }, 120_000);

    test('recloneIfMissing refuses path-prefix tricks and symlink escapes without touching targets', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}` }, async () => {
        const clonesRoot = gbrainPath('clones');
        mkdirSync(clonesRoot, { recursive: true });

        // Prefix collision: <home>/.gbrain/clones-evil/victim
        const evilSibling = join(fx.home, '.gbrain', 'clones-evil', 'victim');
        mkdirSync(evilSibling, { recursive: true });
        writeFileSync(join(evilSibling, 'keep.md'), 'do not wipe');
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['prefix-victim', evilSibling, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await expect(recloneIfMissing(engine, 'prefix-victim')).rejects.toMatchObject({ code: 'unmanaged_path' });
        expect(existsSync(join(evilSibling, 'keep.md'))).toBe(true);

        // Symlink leaf inside clones/ pointing at outside directory
        const symLeaf = defaultCloneDir('sym-leaf-victim');
        symlinkSync(fx.plainUserDir, symLeaf);
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['sym-leaf-victim', symLeaf, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await expect(recloneIfMissing(engine, 'sym-leaf-victim')).rejects.toMatchObject({ code: 'symlink_escape' });
        expect(existsSync(join(fx.plainUserDir, 'precious.md'))).toBe(true);

        // Symlink intermediate directory inside clones/ pointing outside
        const symMid = join(clonesRoot, 'escape-mid');
        symlinkSync(fx.scratch, symMid);
        const nestedThroughMid = join(symMid, basename(fx.plainUserDir));
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['sym-mid-victim', nestedThroughMid, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await expect(recloneIfMissing(engine, 'sym-mid-victim')).rejects.toMatchObject({ code: 'unmanaged_path' });
        expect(existsSync(join(fx.plainUserDir, 'precious.md'))).toBe(true);
      });
    }, 120_000);

    test('managed rebind clears managed_clone and managed reclone refuses pre-upgrade external managed_clone rows', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}`, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await registerLocalWriter(engine, 'cli');
        const id = 'managed-clone-src';
        const cloneRoot = defaultCloneDir(id);
        mkdirSync(cloneRoot, { recursive: true });
        writeFileSync(join(cloneRoot, 'note.md'), '---\ntitle: Note\ntype: note\n---\n\nCanonical note.\n');
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          [id, cloneRoot, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await claimWorktree(engine, id, cloneRoot);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

        // Copy canonical tree to user directory and rebind there
        const reboundDir = join(fx.scratch, 'rebound-user-dir');
        cpSync(cloneRoot, reboundDir, { recursive: true, filter: p => !isPhysicalRootMetadata(basename(p)) });

        const receipt = await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: id, path: reboundDir });
        expect(receipt).toMatchObject({ state: 'committed', local_path: realpathSync(reboundDir) });
        expect((await getWorktreeBinding(engine, id))!.local_path).toBe(realpathSync(reboundDir));

        // managed_clone MUST be cleared by managed rebind
        const afterRebind = await readSourceRow(id);
        expect(afterRebind.config.managed_clone).toBeUndefined();
        expect(afterRebind.config.remote_url).toBe(REMOTE_URL);

        // Even if a pre-upgrade DB row ALREADY had managed_clone: true at reboundDir,
        // managed reclone MUST refuse with unmanaged_path and leave reboundDir intact!
        await engine.executeRaw(
          'UPDATE sources SET config = $2::text::jsonb WHERE id = $1',
          [id, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        const principal = await topologyPrincipal(engine);
        const reqId = randomUUID();
        const recloneInput = { operation: 'reclone' as const, sourceId: id, requestId: reqId };
        await expect(
          runManagedSourceClone(engine, recloneInput, principal, reqId, { ...recloneInput, requestId: undefined }),
        ).rejects.toMatchObject({ code: 'unmanaged_path' });
        expect(readFileSync(join(reboundDir, 'note.md'), 'utf8')).toContain('Canonical note.');

        // Also verify relocated symlink rebind clears managed_clone
        const relocatedDir = join(fx.scratch, 'relocated-user-dir');
        const oldReal = realpathSync(reboundDir);
        rmSync(reboundDir, { recursive: true, force: true });
        mkdirSync(relocatedDir, { recursive: true });
        writeFileSync(join(relocatedDir, 'note.md'), '---\ntitle: Note\ntype: note\n---\n\nCanonical note.\n');
        // Recreate exact physical-root-bearing copy at relocatedDir via a fresh clone source
        const relocId = 'managed-reloc-src';
        const relocStart = defaultCloneDir(relocId);
        mkdirSync(relocStart, { recursive: true });
        writeFileSync(join(relocStart, 'doc.md'), '---\ntitle: Doc\ntype: note\n---\n\nReloc doc.\n');
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          [relocId, relocStart, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await claimWorktree(engine, relocId, relocStart);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const relocTarget = join(fx.scratch, 'relocated-target');
        cpSync(relocStart, relocTarget, { recursive: true });
        rmSync(relocStart, { recursive: true, force: true });
        symlinkSync(relocTarget, relocStart);
        const relocReceipt = await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: relocId, path: relocTarget });
        expect(relocReceipt).toMatchObject({ state: 'committed', local_path: realpathSync(relocTarget) });
        expect((await readSourceRow(relocId)).config.managed_clone).toBeUndefined();
        void oldReal;
      });
    }, 120_000);

    test('attachPath, set-path --clear, external --clone-dir, and remote=true MCP sources_add enforce managed_clone boundaries', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}` }, async () => {
        // 1) sources add --path attaching to path-less row with stale managed_clone:true clears managed_clone
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, $2::text::jsonb)',
          ['attach-stale', JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await addSource(engine, { id: 'attach-stale', localPath: fx.plainUserDir, force: true });
        expect((await readSourceRow('attach-stale')).config.managed_clone).toBeUndefined();

        // 2) sources set-path --clear on legacy relative local_path clears managed_clone too
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['clear-rel', '.', JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await runSetPath(engine, ['clear-rel', '--clear']);
        const afterClear = await readSourceRow('clear-rel');
        expect(afterClear.local_path).toBeNull();
        expect(afterClear.config.managed_clone).toBeUndefined();

        // 3) sources add --url --clone-dir <external> does NOT set managed_clone:true, refuses recloneIfMissing,
        //    AND still stamps url_clone:true so #6946 non-destructive read-only write guards stay intact
        const externalCloneDir = join(fx.scratch, 'custom-external-clone');
        const extRow = await addSource(engine, { id: 'ext-clone', remoteUrl: REMOTE_URL, cloneDir: externalCloneDir });
        expect(extRow.local_path).toBe(externalCloneDir);
        const extCfg = parseSourceConfig(extRow.config);
        expect(extCfg.managed_clone).toBeUndefined();
        expect(extCfg.url_clone).toBe(true);
        expect(isOwnedClone({ id: 'ext-clone', local_path: extRow.local_path, config: extCfg })).toBe(false);
        expect(isUrlCloneRecord({ id: 'ext-clone', local_path: extRow.local_path, config: extCfg })).toBe(true);
        expect(await urlCloneReadOnly(engine, 'ext-clone')).toBe(true);
        // Idempotent set-path to same external clone dir keeps url_clone; repointing clears it
        await runSetPath(engine, ['ext-clone', externalCloneDir]);
        expect((await readSourceRow('ext-clone')).config.url_clone).toBe(true);
        rmSync(join(externalCloneDir, '.git'), { recursive: true, force: true });
        writeFileSync(join(externalCloneDir, 'user-added.md'), 'keep external');
        await expect(recloneIfMissing(engine, 'ext-clone')).rejects.toMatchObject({ code: 'unmanaged_path' });
        expect(existsSync(join(externalCloneDir, 'user-added.md'))).toBe(true);
        await runSetPath(engine, ['ext-clone', fx.plainUserDir, '--force']);
        expect((await readSourceRow('ext-clone')).config.url_clone).toBeUndefined();

        // 4) remote=true MCP sources_add ignores clone_dir, clones inside managed clones dir, and sets managed_clone:true
        const sourcesAddOp = operations.find(op => op.name === 'sources_add')!;
        const remoteCtx = {
          engine,
          config: { engine: backend },
          remote: true as const,
          sourceId: 'default',
          dryRun: false,
          auth: { transport: 'legacy' as const, clientId: 'test', scopes: ['read', 'write', 'sources_admin'] },
          logger: { info() {}, warn() {}, error() {} },
        };
        const mcpAdded = await sourcesAddOp.handler(remoteCtx as never, {
          id: 'mcp-remote-clone',
          url: REMOTE_URL,
          clone_dir: join(fx.scratch, 'attacker-chosen-dir'),
        }) as { local_path: string; config: Record<string, unknown> };
        expect(mcpAdded.local_path).toBe(defaultCloneDir('mcp-remote-clone'));
        expect(mcpAdded.config.managed_clone).toBe(true);
        expect(existsSync(join(fx.scratch, 'attacker-chosen-dir'))).toBe(false);
        expect(isOwnedClone({ id: 'mcp-remote-clone', local_path: mcpAdded.local_path, config: mcpAdded.config })).toBe(true);
      });
    }, 120_000);

    test('legitimate managed clones inside $GBRAIN_HOME/.gbrain/clones/ still auto-recover on missing and no-git states', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}` }, async () => {
        const row = await addSource(engine, { id: 'legit-clone', remoteUrl: REMOTE_URL });
        const clonePath = row.local_path!;
        expect(clonePath).toBe(defaultCloneDir('legit-clone'));

        // Missing clone dir -> recloneIfMissing recovers
        rmSync(clonePath, { recursive: true, force: true });
        expect(existsSync(clonePath)).toBe(false);
        expect(await recloneIfMissing(engine, 'legit-clone')).toBe(true);
        expect(existsSync(join(clonePath, '.git'))).toBe(true);

        // Degraded no-git inside managed clones dir -> recloneIfMissing auto-recovers
        rmSync(join(clonePath, '.git'), { recursive: true, force: true });
        expect(await recloneIfMissing(engine, 'legit-clone')).toBe(true);
        expect(existsSync(join(clonePath, '.git'))).toBe(true);

        // Missing clone dir inside managed clones dir -> performSync auto-recovers
        rmSync(clonePath, { recursive: true, force: true });
        const syncRes = await performSync(engine, {
          sourceId: 'legit-clone',
          noPull: true,
          noEmbed: true,
          noExtract: true,
          concurrency: 1,
        } as never);
        expect(['first_sync', 'synced', 'up_to_date']).toContain(syncRes.status);
        expect(existsSync(join(clonePath, '.git'))).toBe(true);

        // set-path away and back to default clone dir -> still recovers cleanly
        await runSetPath(engine, ['legit-clone', fx.plainUserDir]);
        expect((await readSourceRow('legit-clone')).config.managed_clone).toBeUndefined();
        await runSetPath(engine, ['legit-clone', clonePath]);
        rmSync(clonePath, { recursive: true, force: true });
        expect(await recloneIfMissing(engine, 'legit-clone')).toBe(true);
        expect(existsSync(join(clonePath, '.git'))).toBe(true);
      });
    }, 120_000);

    test('removeSource, set-path connector flags, backup quarantine, and managed add-attach/recovery enforce #13013 boundaries', async () => {
      const fx = createFixture();
      await withEnv({ GBRAIN_HOME: fx.home, PATH: `${fx.binDir}:${process.env.PATH ?? ''}` }, async () => {
        const clonesRoot = gbrainPath('clones');
        mkdirSync(clonesRoot, { recursive: true });

        // 1) removeSource must NOT delete a directory inside clones/ after set-path cleared managed_clone
        const unownedInside = join(clonesRoot, 'other-team-dir');
        mkdirSync(unownedInside, { recursive: true });
        writeFileSync(join(unownedInside, 'keep.md'), 'keep me');
        await addSource(engine, { id: 'repointed-rm', remoteUrl: REMOTE_URL });
        await runSetPath(engine, ['repointed-rm', unownedInside]);
        expect((await readSourceRow('repointed-rm')).config.managed_clone).toBeUndefined();
        const rmRepointed = await removeSource(engine, { id: 'repointed-rm', confirmDestructive: true });
        expect(rmRepointed.clone_removed).toBe(false);
        expect(existsSync(join(unownedInside, 'keep.md'))).toBe(true);

        // 2) removeSource must NOT delete clones/.tmp or traverse intermediate/trailing-slash symlinks
        const tmpDir = join(clonesRoot, '.tmp');
        mkdirSync(tmpDir, { recursive: true });
        writeFileSync(join(tmpDir, 'keep-tmp'), 'tmp');
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['rm-dot-tmp', tmpDir, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        const rmTmp = await removeSource(engine, { id: 'rm-dot-tmp', confirmDestructive: true });
        expect(rmTmp.clone_removed).toBe(false);
        expect(existsSync(join(tmpDir, 'keep-tmp'))).toBe(true);

        const targetInside = join(clonesRoot, 'real-other', 'nested');
        mkdirSync(targetInside, { recursive: true });
        writeFileSync(join(targetInside, 'keep.md'), 'keep nested');
        const midLink = join(clonesRoot, 'mid-link');
        symlinkSync(join(clonesRoot, 'real-other'), midLink);
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['rm-mid-sym', join(midLink, 'nested'), JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        const rmMid = await removeSource(engine, { id: 'rm-mid-sym', confirmDestructive: true });
        expect(rmMid.clone_removed).toBe(false);
        expect(existsSync(join(targetInside, 'keep.md'))).toBe(true);

        const slashLink = join(clonesRoot, 'slash-link');
        symlinkSync(join(clonesRoot, 'real-other'), slashLink);
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['rm-slash-sym', `${slashLink}/`, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        await expect(removeSource(engine, { id: 'rm-slash-sym', confirmDestructive: true }))
          .rejects.toMatchObject({ code: 'symlink_escape' });
        expect(existsSync(join(targetInside, 'keep.md'))).toBe(true);
        expect((await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['rm-slash-sym'])).length).toBe(1);

        // 3) set-path clears stale gh_managed / g_managed when repointed outside their default dirs
        const ghDefault = defaultCloneDir('gh-src-github');
        mkdirSync(ghDefault, { recursive: true });
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['gh-src', ghDefault, JSON.stringify({ kind: 'github', gh_managed: true })],
        );
        await runSetPath(engine, ['gh-src', fx.plainUserDir, '--force']);
        expect((await readSourceRow('gh-src')).config.gh_managed).toBeUndefined();

        // 4) backup quarantine detaches rows whose only external marker is managed_clone:true
        const qRoot = join(fx.scratch, 'q-root');
        mkdirSync(qRoot, { recursive: true });
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['q-managed', null, JSON.stringify({ managed_clone: true })],
        );
        const allSources = await engine.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id');
        const qInv = await engine.transaction(tx => quarantineRestoredExecution(tx, {
          originalRoot: qRoot,
          root: qRoot,
          managedPaths: [],
          restoreId: 'restore-13013',
          sources: allSources.map(s => ({ id: s.id, local_path: s.local_path, managed_relative_path: null })),
        }));
        expect(qInv.sources.some(s => s.id === 'q-managed')).toBe(true);
        const qRow = await readSourceRow('q-managed');
        expect(qRow.config.managed_clone).toBeUndefined();
        expect(qRow.config.restore_detached).toBe('restore-13013');

        // 5) Managed add-attach clears managed_clone in BOTH DB row and returned topology receipt
        await registerLocalWriter(engine, 'cli');
        const hostId = hostIdFor(engine);
        const principal = await topologyPrincipal(engine);
        const attachDir = join(fx.scratch, 'managed-attach-dir');
        mkdirSync(attachDir, { recursive: true });
        writeFileSync(join(attachDir, 'note.md'), '# Note\n');
        const externalTarget = realpathSync(fx.plainUserDir);
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, $2::text::jsonb)',
          ['managed-attach', JSON.stringify({ managed_clone: true, url_clone: true })],
        );
        await engine.executeRaw(
          'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
          ['pre-upgrade-rec', externalTarget, JSON.stringify({ remote_url: REMOTE_URL, managed_clone: true })],
        );
        const binding = await claimWorktree(engine, 'pre-upgrade-rec', externalTarget);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

        const attachReceipt = await runManagedSourceLifecycle(engine, {
          operation: 'add',
          sourceId: 'managed-attach',
          path: attachDir,
          requestId: randomUUID(),
        });
        expect((attachReceipt.config as Record<string, unknown> | undefined)?.managed_clone).toBeUndefined();
        expect((attachReceipt.config as Record<string, unknown> | undefined)?.url_clone).toBeUndefined();
        expect((await readSourceRow('managed-attach')).config.managed_clone).toBeUndefined();

        // 6) Pre-upgrade recovering reclone targeting an external user dir aborts cleanly without touching disk
        const [{ incarnation: incId }] = await engine.executeRaw<{ incarnation: string }>(
          'SELECT incarnation FROM sources WHERE id = $1',
          ['pre-upgrade-rec'],
        );
        const tok = randomUUID();
        const fakeStage = join(fx.scratch, `.gbrain-clone-${basename(externalTarget)}-${tok}`);
        const fakeAside = `${externalTarget}.gbrain-old-${tok}`;
        const recoveryPayload = {
          version: 1,
          kind: 'clone',
          phase: 'staged',
          operation: 'reclone',
          sourceId: 'pre-upgrade-rec',
          incarnation: incId,
          worktreeId: binding.worktree_id,
          ownerHostId: hostId,
          ownerEpoch: String(binding.owner_epoch),
          target: externalTarget,
          stage: fakeStage,
          aside: fakeAside,
          beforeHash: worktreeManifest(externalTarget, { scope: 'tree' }).digest,
          afterHash: 'def',
          manifest: null,
          canonicalStamp: '0',
          checkpoint: null,
          sourceRemoteUrl: REMOTE_URL,
          input: { operation: 'reclone', sourceId: 'pre-upgrade-rec' },
          cloneBudget: 100000,
        };
        const recorded = await engine.transaction(async tx => {
          await tx.executeRaw("UPDATE persistence_worktrees SET state = 'recovering' WHERE id = $1::uuid", [binding.worktree_id]);
          return recordTopologyChange(
            tx,
            {
              principal,
              requestId: randomUUID(),
              intent: { operation: 'reclone', sourceId: 'pre-upgrade-rec' },
              operation: 'reclone',
              sourceId: 'pre-upgrade-rec',
              incarnation: incId,
              worktrees: [binding.worktree_id],
            },
            { operation: 'reclone', source_id: 'pre-upgrade-rec', source_incarnation: incId },
            recoveryPayload,
            1024,
          );
        });
        const aborted = await finishTopologyClone(engine, recorded.id);
        expect(aborted.state).toBe('failed');
        expect(existsSync(join(externalTarget, 'precious.md'))).toBe(true);
        expect(existsSync(fakeAside)).toBe(false);
      });
    }, 120_000);
  });
}
