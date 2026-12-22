/**
 * #13111: Hardening a subdirectory source installs the post-commit push hook,
 * credential wiring, and cron wrapper at the enclosing Git repository root
 * (CX2-3). Every teardown path (sources unharden, sources remove, sources
 * purge, sources_remove op, and unattended purgeExpiredSources) must undo that
 * hardening at the enclosing repository root, preserve shared hooks/credentials
 * while another hardened source remains in the same repository (including
 * toplevel+subdir and multi-source layouts), and tear down cleanly even when
 * the subdirectory has already been deleted from disk.
 *
 * Runs against BOTH PGLite and isolated Docker Postgres (when DATABASE_URL is
 * set) with real git repositories, local bare remotes, and a PATH-shimmed
 * crontab stand-in.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSources } from '../src/commands/sources.ts';
import { runUnharden } from '../src/commands/sources-harden.ts';
import { purgeExpiredSources, softDeleteSource } from '../src/core/destructive-guard.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import {
  hardenBrainRepo,
  isDurabilityHardened,
  type HardenOpts,
  teardownDeletedSourceDurability,
  unhardenBrainRepo,
} from '../src/core/brain-repo-durability.ts';
import { readManifest, writeManifest } from '../src/core/bootstrap/format.ts';
import { deriveWorkspaceSourceId, verifyWorkspace } from '../src/core/bootstrap/verify.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { executeDurabilityTeardown } from '../src/core/brain-repo-durability-roots.ts';
import { configuredSourceRoots } from '../src/core/git/commit-push.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-subdir-teardown-13111-')));
const binDir = join(tmpRoot, 'bin');
const cronStore = join(tmpRoot, 'fake-crontab.txt');
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
let seq = 0;

function runGit(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'protocol.file.allow=always', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  }).trim();
}

function gitConfigGet(dir: string, key: string): string {
  try {
    return runGit(dir, 'config', '--local', '--get', key);
  } catch {
    return '';
  }
}

function gitConfigAll(dir: string, key: string): string[] {
  try {
    return runGit(dir, 'config', '--local', '--get-all', key)
      .split(/\r?\n/)
      .map((v) => v.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readCronTable(): string {
  return existsSync(cronStore) ? readFileSync(cronStore, 'utf8') : '';
}

function hasScheduledJob(homeDir: string, sourceId: string): boolean {
  if (process.platform === 'darwin') {
    return existsSync(join(homeDir, 'Library', 'LaunchAgents', 'com.gbrain.brain-pull.' + sourceId + '.plist'));
  }
  const marker = '# com.gbrain.brain-pull.' + sourceId;
  return readCronTable()
    .split('\n')
    .some((line) => line.trimEnd().endsWith(marker));
}

function hasCredentialManaged(repoPath: string): boolean {
  return gitConfigGet(repoPath, 'gbrain.durability.managedcredential') === 'true';
}

function hardeningState(work: string) {
  return {
    hook: isDurabilityHardened(work),
    hookFile: existsSync(join(work, '.git', 'hooks', 'post-commit')),
    managedCredential: hasCredentialManaged(work),
    credHelper: gitConfigGet(work, 'credential.helper'),
  };
}

function makeWorkspaceRepo(name: string, subdirs: string[] = []): { work: string; bare: string } {
  const bare = join(tmpRoot, name + '-bare-' + (++seq) + '.git');
  const work = join(tmpRoot, name + '-work-' + seq);
  mkdirSync(bare, { recursive: true });
  runGit(bare, 'init', '--bare', '-q', '-b', 'main');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, work], {
    stdio: 'ignore',
    env: process.env,
  });
  runGit(work, 'config', 'user.name', 'Alice Example');
  runGit(work, 'config', 'user.email', 'alice-example@example.invalid');
  writeFileSync(join(work, 'README.md'), '# Workspace\n');
  for (const sub of subdirs) {
    const dir = join(work, sub);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'note.md'), '# ' + sub + '\n');
  }
  runGit(work, 'add', '.');
  runGit(work, 'commit', '-q', '-m', 'init');
  runGit(work, 'push', '-q', 'origin', 'main');
  try {
    runGit(work, 'remote', 'set-head', 'origin', 'main');
  } catch { /* ignore */ }
  return { work, bare };
}

async function captureRun(fn: () => Promise<void>): Promise<{ exit: number | null }> {
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  const errSpy = spyOn(console, 'error').mockImplementation(() => {});
  let exit: number | null = null;
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exit = code ?? 0;
    throw new Error('EXIT:' + (code ?? 0));
  }) as never);
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('EXIT:')) throw err;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { exit };
}

async function waitForOrigin(bare: string, expectedSha: string, ms = 25_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (runGit(bare, 'rev-parse', 'refs/heads/main') === expectedSha) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

const KEYLESS: CapabilityReport = {
  embeddings: { available: false }, extraction: { available: false }, search: 'keyword-only', mode: 'keyless',
};

async function withDurabilityEnv(name: string, fn: (homeDir: string) => Promise<void>): Promise<void> {
  const homeDir = join(tmpRoot, 'home-' + name + '-' + (++seq));
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(cronStore, '', 'utf8');
  await withEnv({
    HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
  }, () => fn(homeDir));
}

async function registerSource(engine: BrainEngine, id: string, localPath: string): Promise<void> {
  await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)", [id, localPath]);
}

function hardenLocal(repoPath: string, sourceId: string, extra: Partial<HardenOpts> = {}) {
  return hardenBrainRepo({ repoPath, sourceId, pat: 'synthetic-pat', installCron: false, verify: false, ...extra });
}

function expectUnwired(work: string): void {
  expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
  expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
  expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
}

/** A PATH whose git runs the given lines before the real one. */
function gitShim(homeDir: string, lines: string[]): string {
  const dir = join(homeDir, 'git-shim-' + (++seq));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'git'), ['#!/usr/bin/env bash', ...lines, 'exec "' + Bun.which('git') + '" "$@"', ''].join('\n'), { mode: 0o755 });
  return dir + ':' + process.env.PATH;
}

function durabilityCommand(fn: 'hardenBrainRepo' | 'unhardenBrainRepo', opts: Record<string, unknown>): string[] {
  const mod = join(import.meta.dir, '..', 'src', 'core', 'brain-repo-durability.ts');
  return [process.execPath, '-e', 'const m = await import(' + JSON.stringify(mod) + '); await m.' + fn + '(' + JSON.stringify(opts) + ');'];
}

function spawnDurability(fn: 'hardenBrainRepo' | 'unhardenBrainRepo', opts: Record<string, unknown>, path: string): Promise<number> {
  return Bun.spawn(durabilityCommand(fn, opts), { env: { ...process.env, PATH: path }, stdout: 'ignore', stderr: 'inherit' }).exited;
}

beforeAll(async () => {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(cronStore, '', 'utf8');
  const fakeCrontab = join(binDir, 'crontab');
  writeFileSync(
    fakeCrontab,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'STORE="' + cronStore + '"',
      'if [ "${1:-}" = "-l" ]; then',
      '  if [ -s "$STORE" ]; then cat "$STORE"; exit 0; else echo "no crontab for alice-example" >&2; exit 1; fi',
      'elif [ "${1:-}" = "-" ]; then',
      '  cat > "$STORE"',
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n'),
    'utf8',
  );
  chmodSync(fakeCrontab, 0o755);

  const fakeLaunchctl = join(binDir, 'launchctl');
  writeFileSync(fakeLaunchctl, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
  chmodSync(fakeLaunchctl, 0o755);

  const gbrainShim = join(binDir, 'gbrain');
  writeFileSync(
    gbrainShim,
    '#!/usr/bin/env bash\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(join(import.meta.dir, '..', 'src', 'cli.ts')) + ' "$@"\n',
    'utf8',
  );
  chmodSync(gbrainShim, 0o755);

  await withEnv({ GBRAIN_HOME: join(tmpRoot, 'boot-home'), GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    engines.push(lite);

    if (process.env.DATABASE_URL) {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
      engines.push(pg.engine);
      closePostgres = pg.close;
    }
  });
}, 180_000);

afterAll(async () => {
  await engines[0]?.disconnect();
  await closePostgres?.();
  rmSync(tmpRoot, { recursive: true, force: true });
});

for (const backend of ['pglite', 'postgres'] as const) {
  const engineOf = () => engines.find((e) => e.kind === backend)!;

  describe('[' + backend + '] #13111 subdirectory source durability teardown', () => {
    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'unharden, remove, purge, purgeExpiredSources, and local sources_remove all clear enclosing repo hook, credential wiring, config, and cron (while remote=true stays hands-off)',
      async () => {
        const engine = engineOf();
        const homeDir = join(tmpRoot, 'home-paths-' + backend + '-' + (++seq));
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(cronStore, '', 'utf8');

        const env = {
          HOME: homeDir,
          GBRAIN_HOME: homeDir,
          PATH: binDir + ':' + (process.env.PATH ?? ''),
          GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
        };

        await withEnv(env, async () => {
          const ids = {
            unharden: 'sd-uh-' + backend + '-' + (++seq),
            remove: 'sd-rm-' + backend + '-' + (++seq),
            purge: 'sd-pg-' + backend + '-' + (++seq),
            sweep: 'sd-sw-' + backend + '-' + (++seq),
            localOp: 'sd-op-' + backend + '-' + (++seq),
            remoteOp: 'sd-rem-' + backend + '-' + (++seq),
          };
          const roots: Record<string, { work: string; sub: string }> = {};

          for (const [label, id] of Object.entries(ids)) {
            const { work } = makeWorkspaceRepo(backend + '-' + label, ['brain']);
            const sub = join(work, 'brain');
            roots[id] = { work, sub };
            await engine.executeRaw(
              "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)",
              [id, sub],
            );
            await hardenBrainRepo({
              repoPath: sub,
              sourceId: id,
              pat: 'synthetic-pat-fixture-value',
              installCron: true,
              verify: false,
            });
            expect(hardeningState(work)).toEqual({
              hook: true,
              hookFile: true,
              managedCredential: true,
              credHelper: expect.stringContaining('store --file'),
            });
            expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['brain']);
            expect(hasScheduledJob(homeDir, id)).toBe(true);
            expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + id + '.sh'))).toBe(true);
          }

          // Dry-run unharden reports what would be removed without mutating anything.
          const drySteps = await unhardenBrainRepo({
            repoPath: roots[ids.unharden]!.sub,
            sourceId: ids.unharden,
            dryRun: true,
          });
          expect(drySteps.find((s) => s.step === 'hook')?.status).toBe('fixed');
          expect(drySteps.find((s) => s.step === 'credential')?.status).toBe('fixed');
          expect(hardeningState(roots[ids.unharden]!.work).hook).toBe(true);
          expect(hardeningState(roots[ids.unharden]!.work).managedCredential).toBe(true);
          expect(gitConfigAll(roots[ids.unharden]!.work, 'gbrain.sourceRoot')).toEqual(['brain']);

          // 1. sources unharden <id>
          const rUh = await captureRun(() => runUnharden(engine, [ids.unharden]));
          expect(rUh.exit).toBeNull();

          // 2. sources remove <id>
          const rRm = await captureRun(() => runSources(engine, ['remove', ids.remove, '--confirm-destructive']));
          expect(rRm.exit).toBeNull();

          // 3. sources purge <id> --confirm-destructive
          await softDeleteSource(engine as never, ids.purge);
          const rPg = await captureRun(() => runSources(engine, ['purge', ids.purge, '--confirm-destructive']));
          expect(rPg.exit).toBeNull();

          // 4. Unattended 72h archive expiry sweep: purgeExpiredSources
          await softDeleteSource(engine as never, ids.sweep);
          await engine.executeRaw(
            "UPDATE sources SET archived_at = now() - interval '73 hours', archive_expires_at = now() - interval '1 hour' WHERE id = $1",
            [ids.sweep],
          );
          const sweepRes = await purgeExpiredSources(engine as never);
          expect(sweepRes.purged).toContain(ids.sweep);

          // 5. sources_remove op with trusted local CLI (remote: false)
          const sourcesRemoveOp = operations.find((o) => o.name === 'sources_remove')!;
          const localCtx: OperationContext = {
            engine,
            sourceId: ids.localOp,
            remote: false,
            dryRun: false,
            config: { engine: engine.kind },
            logger: { info() {}, warn() {}, error() {} },
          } as OperationContext;
          const localRes = (await sourcesRemoveOp.handler(localCtx, {
            id: ids.localOp,
            confirm_destructive: true,
          })) as { dryRun: boolean };
          expect(localRes.dryRun).toBe(false);

          for (const id of [ids.unharden, ids.remove, ids.purge, ids.sweep, ids.localOp]) {
            const { work } = roots[id]!;
            expect(hardeningState(work)).toEqual({
              hook: false,
              hookFile: false,
              managedCredential: false,
              credHelper: '',
            });
            expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
            expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
            expect(hasScheduledJob(homeDir, id)).toBe(false);
            expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + id + '.sh'))).toBe(false);
          }

          // 6. Security boundary: remote=true sources_remove MUST NOT touch host git hooks/credentials/cron.
          const remoteCtx: OperationContext = {
            engine,
            sourceId: ids.remoteOp,
            remote: true,
            dryRun: false,
            config: { engine: engine.kind },
            logger: { info() {}, warn() {}, error() {} },
          } as OperationContext;
          const remoteRes = (await sourcesRemoveOp.handler(remoteCtx, {
            id: ids.remoteOp,
            confirm_destructive: true,
          })) as { dryRun: boolean };
          expect(remoteRes.dryRun).toBe(false);
          expect(hardeningState(roots[ids.remoteOp]!.work).hook).toBe(true);
          expect(hardeningState(roots[ids.remoteOp]!.work).managedCredential).toBe(true);
          expect(hasScheduledJob(homeDir, ids.remoteOp)).toBe(true);
        });
      },
      120_000,
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'after purgeExpiredSources of a subdir source, later commits stay local and are not auto-pushed to the bare remote',
      async () => {
        const engine = engineOf();
        const homeDir = join(tmpRoot, 'home-pushprobe-' + backend + '-' + (++seq));
        mkdirSync(homeDir, { recursive: true });

        const env = {
          HOME: homeDir,
          GBRAIN_HOME: homeDir,
          PATH: binDir + ':' + (process.env.PATH ?? ''),
          GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
        };

        await withEnv(env, async () => {
          const { work, bare } = makeWorkspaceRepo('pushprobe-' + backend, ['brain']);
          const sub = join(work, 'brain');
          const id = 'sd-probe-' + backend + '-' + (++seq);
          await engine.executeRaw(
            "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)",
            [id, sub],
          );
          await hardenBrainRepo({
            repoPath: sub,
            sourceId: id,
            pat: 'synthetic-pat-fixture-value',
            installCron: false,
            verify: false,
          });

          // Control: while hardened, a commit inside brain/ auto-pushes via the post-commit hook.
          writeFileSync(join(sub, 'live.md'), 'while hardened\n');
          runGit(work, 'add', 'brain/live.md');
          runGit(work, 'commit', '-q', '-m', 'commit while hardened');
          const liveSha = runGit(work, 'rev-parse', 'HEAD');
          expect(await waitForOrigin(bare, liveSha)).toBe(true);

          // Archive & purge the subdirectory source.
          await softDeleteSource(engine as never, id);
          await engine.executeRaw(
            "UPDATE sources SET archived_at = now() - interval '73 hours', archive_expires_at = now() - interval '1 hour' WHERE id = $1",
            [id],
          );
          expect((await purgeExpiredSources(engine as never)).purged).toContain(id);
          expect(hardeningState(work)).toEqual({
            hook: false,
            hookFile: false,
            managedCredential: false,
            credHelper: '',
          });

          // After teardown, a new commit MUST remain local-only and never push to origin.
          writeFileSync(join(sub, 'after-purge.md'), 'must stay local\n');
          runGit(work, 'add', 'brain/after-purge.md');
          runGit(work, 'commit', '-q', '-m', 'commit after purge');
          const localSha = runGit(work, 'rev-parse', 'HEAD');
          expect(localSha).not.toBe(liveSha);
          // gstack-timing-ok: bounded settle window confirming no detached background hook push lands after teardown
          await new Promise((r) => setTimeout(r, 1_500));
          expect(runGit(bare, 'rev-parse', 'refs/heads/main')).toBe(liveSha);
        });
      },
      120_000,
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'deleted subdirectory teardown removes enclosing repo hook, credential wiring, config, and cron',
      async () => {
        const engine = engineOf();
        const homeDir = join(tmpRoot, 'home-deleted-' + backend + '-' + (++seq));
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(cronStore, '', 'utf8');

        const env = {
          HOME: homeDir,
          GBRAIN_HOME: homeDir,
          PATH: binDir + ':' + (process.env.PATH ?? ''),
          GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
        };

        await withEnv(env, async () => {
          const { work } = makeWorkspaceRepo('deleted-sub-' + backend, ['nested/deep/brain']);
          const sub = join(work, 'nested', 'deep', 'brain');
          const id = 'sd-del-' + backend + '-' + (++seq);
          await engine.executeRaw(
            "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)",
            [id, sub],
          );
          await hardenBrainRepo({
            repoPath: sub,
            sourceId: id,
            pat: 'synthetic-pat-fixture-value',
            installCron: true,
            verify: false,
          });
          expect(hardeningState(work).hook).toBe(true);
          expect(hardeningState(work).managedCredential).toBe(true);
          expect(hasScheduledJob(homeDir, id)).toBe(true);

          // Delete multiple directory levels on disk before archive purge runs.
          rmSync(join(work, 'nested'), { recursive: true, force: true });
          expect(existsSync(sub)).toBe(false);

          await softDeleteSource(engine as never, id);
          await engine.executeRaw(
            "UPDATE sources SET archived_at = now() - interval '73 hours', archive_expires_at = now() - interval '1 hour' WHERE id = $1",
            [id],
          );
          expect((await purgeExpiredSources(engine as never)).purged).toContain(id);

          expect(hardeningState(work)).toEqual({
            hook: false,
            hookFile: false,
            managedCredential: false,
            credHelper: '',
          });
          expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
          expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
          expect(hasScheduledJob(homeDir, id)).toBe(false);
          expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + id + '.sh'))).toBe(false);
        });
      },
      120_000,
    );

    describe.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)('blocking teardown defects', () => {
      test('sources harden then bootstrap repo leaves no unowned "." root, so removing the source clears the hook and token', async () => {
        const engine = engineOf();
        await withDurabilityEnv('unowned-root-' + backend, async () => {
          const { work } = makeWorkspaceRepo('unowned-root-' + backend, ['brain', 'notes']);
          const id = 'ur-' + backend + '-' + (++seq);
          await registerSource(engine, id, join(work, 'brain'));
          await hardenLocal(join(work, 'brain'), id);
          await hardenLocal(work, id, { trackedRel: 'brain' });
          expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['brain']);
          expect((await captureRun(() => runSources(engine, ['remove', id, '--confirm-destructive']))).exit).toBeNull();
          expectUnwired(work);

          const sibling = 'ur-notes-' + backend + '-' + (++seq);
          await registerSource(engine, id, join(work, 'brain'));
          await registerSource(engine, sibling, join(work, 'notes'));
          await hardenLocal(join(work, 'notes'), sibling);
          await hardenLocal(work, id, { trackedRel: 'brain' });
          expect(gitConfigAll(work, 'gbrain.sourceRoot').sort()).toEqual(['brain', 'notes']);
          expect((await captureRun(() => runSources(engine, ['remove', id, '--confirm-destructive']))).exit).toBeNull();
          expect(hardeningState(work).hook).toBe(true);
          expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['notes']);
          expect((await captureRun(() => runSources(engine, ['remove', sibling, '--confirm-destructive']))).exit).toBeNull();
          expectUnwired(work);

          // A workspace nested below the repository root records its brain relative to the workspace, not the root.
          const { work: outer } = makeWorkspaceRepo('nested-ws-' + backend, ['team/brain']);
          const nested = 'ur-nested-' + backend + '-' + (++seq);
          await registerSource(engine, nested, join(outer, 'team', 'brain'));
          await hardenLocal(join(outer, 'team'), nested, { trackedRel: 'brain' });
          expect(gitConfigAll(outer, 'gbrain.durability.source')).toEqual([nested + ':team%2Fbrain']);
          expect((await captureRun(() => runSources(engine, ['remove', nested, '--confirm-destructive']))).exit).toBeNull();
          expectUnwired(outer);
        });
      }, 120_000);

      test('removing a workspace source that bootstrap verify renamed clears its hook, token and pull job, and verify itself never touches the crontab', async () => {
        const engine = engineOf();
        await withDurabilityEnv('collision-' + backend, async (homeDir) => {
          const { work: first } = makeWorkspaceRepo('collision-first-' + backend, ['brain']);
          const { work: second } = makeWorkspaceRepo('collision-second-' + backend, ['brain']);
          const taken = 'taken-' + backend + '-' + (++seq);
          await registerSource(engine, taken, join(first, 'brain'));
          writeManifest(second, {
            format_version: 1, initialized: true, agent_name: 'Second', created_by: 'test',
            created_at: new Date().toISOString(), source_id: taken,
          });
          await hardenLocal(second, taken, { trackedRel: 'brain', installCron: true });
          expect(hasScheduledJob(homeDir, taken)).toBe(true);
          const cronBefore = readFileSync(cronStore, 'utf8');

          await verifyWorkspace(engine, second, {
            sourceId: taken, gbrainHomeDir: join(homeDir, '.gbrain'), capabilities: KEYLESS, skipHooksSmoke: true, sweepBudgetMs: 1_000,
          });
          const derived = deriveWorkspaceSourceId(second);
          const manifest = readManifest(second);
          expect(manifest.state === 'initialized' && manifest.manifest.source_id).toBe(derived);
          expect(readFileSync(cronStore, 'utf8')).toBe(cronBefore);

          await registerSource(engine, derived, join(second, 'brain'));
          expect((await captureRun(() => runSources(engine, ['remove', derived, '--confirm-destructive']))).exit).toBeNull();
          expectUnwired(second);
          expect(hasScheduledJob(homeDir, taken)).toBe(false);
          expect(hasScheduledJob(homeDir, derived)).toBe(false);
        });
      }, 240_000);

      test('removing a source on a workspace an older bootstrap set up stops its pull job, hook and token', async () => {
        const engine = engineOf();
        await withDurabilityEnv('old-bootstrap-' + backend, async (homeDir) => {
          for (const sibling of [false, true]) {
            const { work } = makeWorkspaceRepo('old-bootstrap-' + backend, ['brain', 'notes']);
            const id = 'old-boot-' + backend + '-' + (++seq);
            writeManifest(work, {
              format_version: 1, initialized: true, agent_name: 'Old', created_by: 'test', created_at: new Date().toISOString(), source_id: id,
            });
            await registerSource(engine, id, join(work, 'brain'));
            await hardenLocal(work, id, { installCron: true });
            runGit(work, 'config', '--local', '--unset-all', 'gbrain.durability.source');
            if (sibling) await hardenLocal(join(work, 'notes'), 'notes-' + id);
            expect(hasScheduledJob(homeDir, id)).toBe(true);

            expect((await captureRun(() => runSources(engine, ['remove', id, '--confirm-destructive']))).exit).toBeNull();
            expect(hasScheduledJob(homeDir, id)).toBe(false);
            if (sibling) {
              expect(hardeningState(work).hook).toBe(true);
              expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['notes']);
              await unhardenBrainRepo({ repoPath: join(work, 'notes'), sourceId: 'notes-' + id });
            }
            expectUnwired(work);
          }
        });
      }, 120_000);

      test('two processes removing sibling sources at once clear the shared hook and token', async () => {
        const engine = engineOf();
        await withDurabilityEnv('race-' + backend, async (homeDir) => {
          const { work } = makeWorkspaceRepo('race-' + backend, ['a', 'b']);
          const a = 'race-a-' + backend + '-' + (++seq);
          const b = 'race-b-' + backend + '-' + (++seq);
          await registerSource(engine, a, join(work, 'a'));
          await hardenLocal(join(work, 'a'), a);
          await hardenLocal(join(work, 'b'), b);

          // The child stops at its first ownership write, after it has decided b's teardown, until a's removal has had time to run.
          const planned = join(homeDir, 'planned');
          const shim = gitShim(homeDir, [
            'if [[ "$*" == *"--unset-all gbrain.durability.source"* && ! -e "' + planned + '" ]]; then touch "' + planned + '"; sleep 3; fi',
          ]);
          const child = spawnDurability('unhardenBrainRepo', { repoPath: join(work, 'b'), sourceId: b }, shim);
          const deadline = Date.now() + 30_000;
          while (!existsSync(planned) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
          expect(existsSync(planned)).toBe(true);
          expect((await captureRun(() => runSources(engine, ['remove', a, '--confirm-destructive']))).exit).toBeNull();
          expect(await child).toBe(0);
          expectUnwired(work);
        });
      }, 120_000);

      test('a sibling hardened while removal is stopping the pull job keeps its hook and token', async () => {
        const engine = engineOf();
        await withDurabilityEnv('reverse-race-' + backend, async (homeDir) => {
          const { work } = makeWorkspaceRepo('reverse-race-' + backend, ['a', 'b']);
          const a = 'rev-a-' + backend + '-' + (++seq);
          const b = 'rev-b-' + backend + '-' + (++seq);
          await registerSource(engine, a, join(work, 'a'));
          await hardenLocal(join(work, 'a'), a, { installCron: true });

          const once = join(homeDir, 'hardened-b');
          const cronBin = join(homeDir, 'cron-bin');
          mkdirSync(cronBin, { recursive: true });
          const hardenB = durabilityCommand('hardenBrainRepo', {
            repoPath: join(work, 'b'), sourceId: b, pat: 'synthetic-pat', installCron: false, verify: false,
          });
          for (const name of ['crontab', 'launchctl']) {
            writeFileSync(join(cronBin, name), [
              '#!/usr/bin/env bash',
              'if [ ! -e "' + once + '" ]; then touch "' + once + '"; PATH="' + process.env.PATH + '" ' + hardenB.map((x) => "'" + x + "'").join(' ') + ' >/dev/null 2>&1; fi',
              'exec "' + join(binDir, name) + '" "$@"', '',
            ].join('\n'), { mode: 0o755 });
          }
          await withEnv({ PATH: cronBin + ':' + process.env.PATH }, async () => {
            expect((await captureRun(() => runSources(engine, ['remove', a, '--confirm-destructive']))).exit).toBeNull();
          });
          expect(existsSync(once)).toBe(true);
          expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([b + ':b']);
          expect(hardeningState(work).hook).toBe(true);
          expect(hardeningState(work).managedCredential).toBe(true);
          await unhardenBrainRepo({ repoPath: join(work, 'b'), sourceId: b });
          expectUnwired(work);
        });
      }, 120_000);

      test('a locked Git config never reports the token removed while it is still wired', async () => {
        const engine = engineOf();
        await withDurabilityEnv('cred-lock-' + backend, async (homeDir) => {
          const { work } = makeWorkspaceRepo('cred-lock-' + backend, ['brain']);
          const id = 'cl-' + backend + '-' + (++seq);
          await registerSource(engine, id, join(work, 'brain'));
          await hardenLocal(join(work, 'brain'), id);

          const locked = gitShim(homeDir, ['if [[ "$*" == *"--unset-all credential.helper"* ]]; then echo "error: could not lock config file" >&2; exit 255; fi']);
          await withEnv({ PATH: locked }, async () => {
            await expect(captureRun(() => runUnharden(engine, [id]))).rejects.toThrow();
          });
          expect(hardeningState(work).credHelper).not.toBe('');
          expect(hasCredentialManaged(work)).toBe(true);
          expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([id + ':brain']);
          expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['brain']);

          // A lock that clears is waited out, and the retry finishes the job.
          const once = join(homeDir, 'locked-once');
          const brief = gitShim(homeDir, ['if [[ "$*" == *"--unset-all credential.helper"* && ! -e "' + once + '" ]]; then touch "' + once + '"; exit 255; fi']);
          await withEnv({ PATH: brief }, async () => {
            expect((await captureRun(() => runUnharden(engine, [id]))).exit).toBeNull();
          });
          expect(existsSync(once)).toBe(true);
          expectUnwired(work);
        });
      }, 120_000);
    });
  });
}

describe('#13111 shared repository ref-counting, toplevel+subdir ordering, and safety boundaries', () => {
  test('two subdir sources in one repo keep hook & credential until the second is unhardened', async () => {
    const homeDir = join(tmpRoot, 'home-two-subs-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      const { work } = makeWorkspaceRepo('two-subs', ['projects', 'archive']);
      const projects = join(work, 'projects');
      const archive = join(work, 'archive');
      await hardenBrainRepo({ repoPath: projects, sourceId: 'projects', pat: 'synthetic-pat', installCron: true, verify: false });
      await hardenBrainRepo({ repoPath: archive, sourceId: 'archive', pat: 'synthetic-pat', installCron: true, verify: false });

      expect(gitConfigAll(work, 'gbrain.sourceRoot').sort()).toEqual(['archive', 'projects']);

      const steps1 = await unhardenBrainRepo({ repoPath: projects, sourceId: 'projects', verifyCronOwnership: true });
      expect(steps1.find((s) => s.step === 'cron')?.status).toBe('fixed');
      expect(steps1.find((s) => s.step === 'hook')?.detail).toContain('another hardened source');
      expect(steps1.find((s) => s.step === 'credential')?.detail).toContain('another hardened source');
      expect(hardeningState(work).hook).toBe(true);
      expect(hardeningState(work).managedCredential).toBe(true);
      expect(hasScheduledJob(homeDir, 'projects')).toBe(false);
      expect(hasScheduledJob(homeDir, 'archive')).toBe(true);
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['archive']);

      // Deleting archive on disk before tearing it down still finishes removing the shared hook & credential.
      rmSync(archive, { recursive: true, force: true });
      const steps2 = await unhardenBrainRepo({ repoPath: archive, sourceId: 'archive', verifyCronOwnership: true });
      expect(steps2.find((s) => s.step === 'hook')?.status).toBe('fixed');
      expect(steps2.find((s) => s.step === 'credential')?.status).toBe('fixed');
      expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'archive')).toBe(false);
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
    });
  });

  test('toplevel source hardened BEFORE subdir source: removing subdir preserves toplevel hook/credential and commit-push scope', async () => {
    const homeDir = join(tmpRoot, 'home-top-then-sub-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      const { work } = makeWorkspaceRepo('top-then-sub', ['brain']);
      const sub = join(work, 'brain');

      // 1. Harden toplevel first — single-toplevel must keep gbrain.sourceRoot unset.
      await hardenBrainRepo({ repoPath: work, sourceId: 'root-src', pat: 'synthetic-pat', installCron: true, verify: false });
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
      expect(configuredSourceRoots(work)).toEqual(['']);

      // 2. Harden subdir second — commit-push must STILL cover the whole repo while root-src is hardened.
      await hardenBrainRepo({ repoPath: sub, sourceId: 'sub-src', pat: 'synthetic-pat', installCron: true, verify: false });
      expect(configuredSourceRoots(work)).toEqual(['']);

      // 3. Dry-run unharden on subdir reports kept (no mutation).
      const dry = await unhardenBrainRepo({ repoPath: sub, sourceId: 'sub-src', dryRun: true });
      expect(dry.find((s) => s.step === 'hook')?.status).toBe('skipped');
      expect(dry.find((s) => s.step === 'hook')?.detail).toContain('another hardened source');

      // 4. Unharden subdir — root-src's hook, credential wiring, and cron MUST remain intact.
      const subSteps = await unhardenBrainRepo({ repoPath: sub, sourceId: 'sub-src', verifyCronOwnership: true });
      expect(subSteps.find((s) => s.step === 'hook')?.status).toBe('skipped');
      expect(hardeningState(work).hook).toBe(true);
      expect(hardeningState(work).managedCredential).toBe(true);
      expect(hasScheduledJob(homeDir, 'sub-src')).toBe(false);
      expect(hasScheduledJob(homeDir, 'root-src')).toBe(true);
      expect(configuredSourceRoots(work)).toEqual(['']);

      // 5. Unharden toplevel — now hook, credential wiring, cron, and tracking config are all removed.
      const rootSteps = await unhardenBrainRepo({ repoPath: work, sourceId: 'root-src', verifyCronOwnership: true });
      expect(rootSteps.find((s) => s.step === 'hook')?.status).toBe('fixed');
      expect(rootSteps.find((s) => s.step === 'credential')?.status).toBe('fixed');
      expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'root-src')).toBe(false);
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
    });
  });

  test('subdir source hardened BEFORE toplevel source: removing toplevel preserves subdir hook and restores narrow gbrain.sourceRoot', async () => {
    const homeDir = join(tmpRoot, 'home-sub-then-top-' + (++seq));
    mkdirSync(homeDir, { recursive: true });

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      const { work } = makeWorkspaceRepo('sub-then-top', ['brain']);
      const sub = join(work, 'brain');

      await hardenBrainRepo({ repoPath: sub, sourceId: 'sub-src', pat: 'synthetic-pat', installCron: false, verify: false });
      expect(configuredSourceRoots(work)).toEqual(['brain']);

      await hardenBrainRepo({ repoPath: work, sourceId: 'root-src', pat: 'synthetic-pat', installCron: false, verify: false });
      expect(configuredSourceRoots(work)).toEqual(['']);

      // Unharden toplevel first -> subdir stays hardened and commit-push narrows back to ['brain'].
      await unhardenBrainRepo({ repoPath: work, sourceId: 'root-src' });
      expect(hardeningState(work).hook).toBe(true);
      expect(hardeningState(work).managedCredential).toBe(true);
      expect(configuredSourceRoots(work)).toEqual(['brain']);

      // Unharden subdir -> everything cleared.
      await unhardenBrainRepo({ repoPath: sub, sourceId: 'sub-src' });
      expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
    });
  });

  test('legacy pre-fix toplevel repo + newly hardened subdir, and legacy pre-fix deleted subdir', async () => {
    const homeDir = join(tmpRoot, 'home-legacy-' + (++seq));
    mkdirSync(homeDir, { recursive: true });

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // Case A: simulate a repo hardened at toplevel BEFORE gbrain.durability.source existed.
      const { work: legacyTop } = makeWorkspaceRepo('legacy-top', ['brain']);
      await hardenBrainRepo({ repoPath: legacyTop, sourceId: 'old-top', pat: 'synthetic-pat', installCron: false, verify: false });
      try { runGit(legacyTop, 'config', '--local', '--unset-all', 'gbrain.durability.source'); } catch { /* ignore */ }
      try { runGit(legacyTop, 'config', '--local', '--unset-all', 'gbrain.sourceRoot'); } catch { /* ignore */ }

      // Hardening a subdir on top of that legacy toplevel repo must preserve the toplevel source.
      await hardenBrainRepo({ repoPath: join(legacyTop, 'brain'), sourceId: 'sub', pat: 'synthetic-pat', installCron: false, verify: false });
      expect(configuredSourceRoots(legacyTop)).toEqual(['']);

      await unhardenBrainRepo({ repoPath: join(legacyTop, 'brain'), sourceId: 'sub' });
      expect(hardeningState(legacyTop).hook).toBe(true);
      expect(hardeningState(legacyTop).managedCredential).toBe(true);

      await unhardenBrainRepo({ repoPath: legacyTop, sourceId: 'old-top' });
      expect(hardeningState(legacyTop)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });

      // Case B: simulate a repo hardened at subdir BEFORE gbrain.durability.source existed (only gbrain.sourceRoot=brain), then deleted.
      const { work: legacySub } = makeWorkspaceRepo('legacy-sub', ['brain']);
      const subDir = join(legacySub, 'brain');
      await hardenBrainRepo({ repoPath: subDir, sourceId: 'old-sub', pat: 'synthetic-pat', installCron: false, verify: false });
      try { runGit(legacySub, 'config', '--local', '--unset-all', 'gbrain.durability.source'); } catch { /* ignore */ }
      expect(gitConfigAll(legacySub, 'gbrain.sourceRoot')).toEqual(['brain']);

      rmSync(subDir, { recursive: true, force: true });
      await teardownDeletedSourceDurability('old-sub', subDir);
      expect(hardeningState(legacySub)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(gitConfigAll(legacySub, 'gbrain.sourceRoot')).toEqual([]);
    });
  });

  test('two sources sharing one subdir, same sourceId across two subdirs, and unhardened sibling never strip active hardening', async () => {
    const homeDir = join(tmpRoot, 'home-shared-edge-' + (++seq));
    mkdirSync(homeDir, { recursive: true });

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // 1. Two sourceIds pointing to the exact same subdir.
      const { work: sameDir } = makeWorkspaceRepo('same-dir', ['brain', 'other']);
      const brainDir = join(sameDir, 'brain');
      await hardenBrainRepo({ repoPath: brainDir, sourceId: 'wiki-a', pat: 'synthetic-pat', installCron: false, verify: false });
      await hardenBrainRepo({ repoPath: brainDir, sourceId: 'wiki-b', pat: 'synthetic-pat', installCron: false, verify: false });

      // Removing an unhardened sibling must keep everything intact.
      await unhardenBrainRepo({ repoPath: join(sameDir, 'other'), sourceId: 'other' });
      expect(hardeningState(sameDir).hook).toBe(true);
      expect(gitConfigAll(sameDir, 'gbrain.sourceRoot')).toEqual(['brain']);

      // Removing wiki-a must keep wiki-b's hook, credential wiring, and gbrain.sourceRoot.
      await unhardenBrainRepo({ repoPath: brainDir, sourceId: 'wiki-a' });
      expect(hardeningState(sameDir).hook).toBe(true);
      expect(hardeningState(sameDir).managedCredential).toBe(true);
      expect(gitConfigAll(sameDir, 'gbrain.sourceRoot')).toEqual(['brain']);

      // Removing wiki-b clears everything.
      await unhardenBrainRepo({ repoPath: brainDir, sourceId: 'wiki-b' });
      expect(hardeningState(sameDir)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(gitConfigAll(sameDir, 'gbrain.sourceRoot')).toEqual([]);

      // 2. Two brains sharing sourceId='default' in different subdirs of the same monorepo.
      const { work: multiBrain } = makeWorkspaceRepo('multi-brain', ['brain-1', 'brain-2']);
      await hardenBrainRepo({ repoPath: join(multiBrain, 'brain-1'), sourceId: 'default', pat: 'synthetic-pat', installCron: false, verify: false });
      await hardenBrainRepo({ repoPath: join(multiBrain, 'brain-2'), sourceId: 'default', pat: 'synthetic-pat', installCron: false, verify: false });
      await unhardenBrainRepo({ repoPath: join(multiBrain, 'brain-1'), sourceId: 'default' });
      expect(hardeningState(multiBrain).hook).toBe(true);
      expect(gitConfigAll(multiBrain, 'gbrain.sourceRoot')).toEqual(['brain-2']);
      await unhardenBrainRepo({ repoPath: join(multiBrain, 'brain-2'), sourceId: 'default' });
      expect(hardeningState(multiBrain)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
    });
  });

  test('safety: deleted nested repo, broken symlink, and relative/empty paths never unharden an unrelated enclosing repo', async () => {
    const homeDir = join(tmpRoot, 'home-safety-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // 1. Deleted nested repo /outer/inner must NEVER unharden /outer.
      const { work: outer } = makeWorkspaceRepo('outer-repo');
      await hardenBrainRepo({ repoPath: outer, sourceId: 'outer', pat: 'synthetic-pat', installCron: true, verify: false });

      const innerBare = join(tmpRoot, 'inner-bare-' + (++seq) + '.git');
      const inner = join(outer, 'inner-repo');
      mkdirSync(innerBare, { recursive: true });
      runGit(innerBare, 'init', '--bare', '-q', '-b', 'main');
      execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', innerBare, inner], { stdio: 'ignore', env: process.env });
      runGit(inner, 'config', 'user.name', 'Alice Example');
      runGit(inner, 'config', 'user.email', 'alice-example@example.invalid');
      writeFileSync(join(inner, 'a.md'), 'inner\n');
      runGit(inner, 'add', '.');
      runGit(inner, 'commit', '-q', '-m', 'init');
      runGit(inner, 'push', '-q', 'origin', 'main');
      await hardenBrainRepo({ repoPath: inner, sourceId: 'inner', pat: 'synthetic-pat', installCron: true, verify: false });

      rmSync(inner, { recursive: true, force: true });
      await teardownDeletedSourceDurability('inner', inner);
      // inner's own cron is removed, while outer's hook, credential wiring, and cron stay untouched.
      expect(hasScheduledJob(homeDir, 'inner')).toBe(false);
      expect(hasScheduledJob(homeDir, 'outer')).toBe(true);
      expect(hardeningState(outer).hook).toBe(true);
      expect(hardeningState(outer).managedCredential).toBe(true);

      // 2. Broken symlink inside outer must NEVER walk up and unharden outer.
      const dangling = join(outer, 'dangling-link');
      symlinkSync(join(tmpRoot, 'does-not-exist-target'), dangling);
      await unhardenBrainRepo({ repoPath: dangling, sourceId: 'outer' });
      expect(hardeningState(outer).hook).toBe(true);
      expect(hardeningState(outer).managedCredential).toBe(true);

      // 3. Relative/empty repoPath never resolves against CWD.
      const prevCwd = process.cwd();
      try {
        process.chdir(outer);
        await unhardenBrainRepo({ repoPath: '', sourceId: 'outer' });
        await unhardenBrainRepo({ repoPath: '.', sourceId: 'outer' });
        await unhardenBrainRepo({ repoPath: 'brain', sourceId: 'outer' });
      } finally {
        process.chdir(prevCwd);
      }
      expect(hardeningState(outer).hook).toBe(true);
      expect(hardeningState(outer).managedCredential).toBe(true);
    });
  });

  test('special subdir names (..x, spaces, regex chars), relative core.hooksPath, and linked git worktree subdirs tear down cleanly', async () => {
    const homeDir = join(tmpRoot, 'home-special-' + (++seq));
    mkdirSync(homeDir, { recursive: true });

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // 1. Subdirs with ..prefix, spaces, and regex metacharacters + relative core.hooksPath.
      const specialNames = ['..x', 'notes (2026) [a+b]', 'my brain'];
      const { work } = makeWorkspaceRepo('special-names', specialNames);
      runGit(work, 'config', '--local', 'core.hooksPath', '.githooks');

      await hardenBrainRepo({ repoPath: join(work, '..x'), sourceId: 'dotdot', pat: 'synthetic-pat', installCron: false, verify: false });
      await hardenBrainRepo({ repoPath: join(work, 'notes (2026) [a+b]'), sourceId: 'regex-dir', pat: 'synthetic-pat', installCron: false, verify: false });
      await hardenBrainRepo({ repoPath: join(work, 'my brain'), sourceId: 'spaced', pat: 'synthetic-pat', installCron: false, verify: false });
      expect(existsSync(join(work, '.githooks', 'post-commit'))).toBe(true);
      expect(gitConfigAll(work, 'gbrain.sourceRoot').sort()).toEqual([...specialNames].sort());

      await unhardenBrainRepo({ repoPath: join(work, 'notes (2026) [a+b]'), sourceId: 'regex-dir' });
      expect(existsSync(join(work, '.githooks', 'post-commit'))).toBe(true);
      expect(gitConfigAll(work, 'gbrain.sourceRoot').sort()).toEqual(['..x', 'my brain']);

      rmSync(join(work, '..x'), { recursive: true, force: true });
      await unhardenBrainRepo({ repoPath: join(work, '..x'), sourceId: 'dotdot' });
      expect(existsSync(join(work, '.githooks', 'post-commit'))).toBe(true);
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['my brain']);

      await unhardenBrainRepo({ repoPath: join(work, 'my brain'), sourceId: 'spaced' });
      expect(existsSync(join(work, '.githooks', 'post-commit'))).toBe(false);
      expect(hasCredentialManaged(work)).toBe(false);
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);

      // 2. Linked git worktree (.git is a file) with a subdirectory source.
      const { work: mainWt } = makeWorkspaceRepo('worktree-main', ['brain']);
      const linkedWt = join(tmpRoot, 'worktree-linked-' + (++seq));
      runGit(mainWt, 'worktree', 'add', '-q', '-b', 'wt-branch', linkedWt);
      const wtSub = join(linkedWt, 'brain');
      await hardenBrainRepo({ repoPath: wtSub, sourceId: 'wt-brain', pat: 'synthetic-pat', installCron: false, verify: false });
      expect(isDurabilityHardened(linkedWt)).toBe(true);
      expect(hasCredentialManaged(linkedWt)).toBe(true);

      rmSync(wtSub, { recursive: true, force: true });
      await teardownDeletedSourceDurability('wt-brain', wtSub);
      expect(isDurabilityHardened(linkedWt)).toBe(false);
      expect(hasCredentialManaged(linkedWt)).toBe(false);
      expect(gitConfigAll(linkedWt, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(linkedWt, 'gbrain.durability.source')).toEqual([]);
    });
  });

  test('unhardening an unhardened existing subdir in a legacy or post-fix toplevel hardened repo keeps toplevel hook, credential, and cron intact', async () => {
    const homeDir = join(tmpRoot, 'home-legacy-unhardened-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // 1. Legacy pre-fix toplevel hardened repo (neither gbrain.durability.source nor gbrain.sourceRoot).
      const { work: legacy } = makeWorkspaceRepo('legacy-unhardened-sub', ['sub', 'brain']);
      await hardenBrainRepo({ repoPath: legacy, sourceId: 'old-top', pat: 'synthetic-pat', installCron: true, verify: false });
      try { runGit(legacy, 'config', '--local', '--unset-all', 'gbrain.durability.source'); } catch { /* ignore */ }
      try { runGit(legacy, 'config', '--local', '--unset-all', 'gbrain.sourceRoot'); } catch { /* ignore */ }

      // Unhardening an unhardened existing subdir with a distinct OR colliding sourceId must be a no-op.
      await unhardenBrainRepo({ repoPath: join(legacy, 'sub'), sourceId: 'sub', verifyCronOwnership: true });
      await unhardenBrainRepo({ repoPath: join(legacy, 'brain'), sourceId: 'old-top', verifyCronOwnership: true });
      expect(hardeningState(legacy).hook).toBe(true);
      expect(hardeningState(legacy).managedCredential).toBe(true);
      expect(hasScheduledJob(homeDir, 'old-top')).toBe(true);

      // Explicit toplevel teardown still cleans up the legacy toplevel repo.
      await unhardenBrainRepo({ repoPath: legacy, sourceId: 'old-top', verifyCronOwnership: true });
      expect(hardeningState(legacy)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'old-top')).toBe(false);

      // 2. Post-fix toplevel hardened repo (default:.) must NOT be stripped by an unhardened subdir sharing sourceId='default'.
      const { work: postFix } = makeWorkspaceRepo('postfix-top-sub', ['brain']);
      await hardenBrainRepo({ repoPath: postFix, sourceId: 'default', pat: 'synthetic-pat', installCron: true, verify: false });
      await unhardenBrainRepo({ repoPath: join(postFix, 'brain'), sourceId: 'default', verifyCronOwnership: true });
      expect(hardeningState(postFix).hook).toBe(true);
      expect(hardeningState(postFix).managedCredential).toBe(true);
      expect(hasScheduledJob(homeDir, 'default')).toBe(true);

      await unhardenBrainRepo({ repoPath: postFix, sourceId: 'default', verifyCronOwnership: true });
      expect(hardeningState(postFix)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'default')).toBe(false);
    });
  });

  test('bootstrap workspace alignment: bootstrap repo <-> sources unharden/remove/purge and sources harden <-> bootstrap uninstall', async () => {
    const homeDir = join(tmpRoot, 'home-bootstrap-align-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // A. bootstrap repo (trackedRel='brain', repoPath=ws) -> sources unharden/remove/purge (repoPath=ws/brain)
      const { work: wsA } = makeWorkspaceRepo('boot-a', ['brain']);
      await hardenBrainRepo({ repoPath: wsA, sourceId: 'ws-a', trackedRel: 'brain', pat: 'synthetic-pat', installCron: true, verify: false });
      expect(gitConfigAll(wsA, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(wsA, 'gbrain.durability.source')).toEqual(['ws-a:brain']);

      await unhardenBrainRepo({ repoPath: join(wsA, 'brain'), sourceId: 'ws-a', verifyCronOwnership: true });
      expect(hardeningState(wsA)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'ws-a')).toBe(false);
      expect(gitConfigAll(wsA, 'gbrain.durability.source')).toEqual([]);

      // B. sources harden (ws/brain) -> bootstrap uninstall dual teardown (ws/brain then ws)
      const { work: wsB } = makeWorkspaceRepo('boot-b', ['brain']);
      await hardenBrainRepo({ repoPath: join(wsB, 'brain'), sourceId: 'ws-b', pat: 'synthetic-pat', installCron: true, verify: false });
      await unhardenBrainRepo({ repoPath: join(wsB, 'brain'), sourceId: 'ws-b' });
      await unhardenBrainRepo({ repoPath: wsB, sourceId: 'ws-b' });
      expect(hardeningState(wsB)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'ws-b')).toBe(false);
      expect(gitConfigAll(wsB, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(wsB, 'gbrain.durability.source')).toEqual([]);

      // C. bootstrap repo + sources harden together -> single sources unharden cleans completely
      const { work: wsC } = makeWorkspaceRepo('boot-c', ['brain']);
      await hardenBrainRepo({ repoPath: wsC, sourceId: 'ws-c', trackedRel: 'brain', pat: 'synthetic-pat', installCron: true, verify: false });
      await hardenBrainRepo({ repoPath: join(wsC, 'brain'), sourceId: 'ws-c', pat: 'synthetic-pat', installCron: true, verify: false });
      expect(gitConfigAll(wsC, 'gbrain.durability.source')).toEqual(['ws-c:brain']);
      expect(gitConfigAll(wsC, 'gbrain.sourceRoot')).toEqual(['brain']);
      await unhardenBrainRepo({ repoPath: join(wsC, 'brain'), sourceId: 'ws-c', verifyCronOwnership: true });
      expect(hardeningState(wsC)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'ws-c')).toBe(false);
      expect(gitConfigAll(wsC, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(wsC, 'gbrain.durability.source')).toEqual([]);

      // D. bootstrap repo + sibling hardened source in same repo -> tearing down workspace keeps sibling intact
      const { work: wsD } = makeWorkspaceRepo('boot-d', ['brain', 'notes']);
      await hardenBrainRepo({ repoPath: wsD, sourceId: 'ws-d', trackedRel: 'brain', pat: 'synthetic-pat', installCron: false, verify: false });
      await hardenBrainRepo({ repoPath: join(wsD, 'notes'), sourceId: 'notes-src', pat: 'synthetic-pat', installCron: false, verify: false });
      expect(gitConfigAll(wsD, 'gbrain.sourceRoot').sort()).toEqual(['brain', 'notes']);

      await unhardenBrainRepo({ repoPath: join(wsD, 'brain'), sourceId: 'ws-d' });
      await unhardenBrainRepo({ repoPath: wsD, sourceId: 'ws-d' });
      expect(hardeningState(wsD).hook).toBe(true);
      expect(hardeningState(wsD).managedCredential).toBe(true);
      expect(gitConfigAll(wsD, 'gbrain.sourceRoot')).toEqual(['notes']);

      await unhardenBrainRepo({ repoPath: join(wsD, 'notes'), sourceId: 'notes-src' });
      expect(hardeningState(wsD)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(gitConfigAll(wsD, 'gbrain.sourceRoot')).toEqual([]);
      expect(gitConfigAll(wsD, 'gbrain.durability.source')).toEqual([]);
    });
  });

  test('fail-closed git config read/write: corrupt config never strips shared repo; locked config preserves existing entries and fails loudly', async () => {
    const homeDir = join(tmpRoot, 'home-gitcfg-fail-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // 1. Held .git/config.lock during additive harden must NEVER wipe existing gbrain.sourceRoot or gbrain.durability.source.
      const { work } = makeWorkspaceRepo('locked-cfg', ['projects', 'archive']);
      await hardenBrainRepo({ repoPath: join(work, 'projects'), sourceId: 'projects', pat: 'synthetic-pat', installCron: true, verify: false });
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['projects']);
      expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual(['projects:projects']);

      const lockPath = join(work, '.git', 'config.lock');
      writeFileSync(lockPath, 'held-lock\n');
      try {
        const report = await hardenBrainRepo({ repoPath: join(work, 'archive'), sourceId: 'archive', installCron: false, verify: false });
        expect(report.needs_attention.some(m => m.includes('durability root tracking failed'))).toBe(true);
      } finally {
        rmSync(lockPath, { force: true });
      }
      // Existing tracking and confinement stayed intact (no --unset-all wipe).
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['projects']);
      expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual(['projects:projects']);

      // Now harden archive cleanly and test shared teardown under held .git/config.lock.
      await hardenBrainRepo({ repoPath: join(work, 'archive'), sourceId: 'archive', installCron: false, verify: false });
      expect(gitConfigAll(work, 'gbrain.sourceRoot').sort()).toEqual(['archive', 'projects']);

      writeFileSync(lockPath, 'held-lock\n');
      try {
        await expect(
          unhardenBrainRepo({ repoPath: join(work, 'archive'), sourceId: 'archive' }),
        ).rejects.toThrow();
      } finally {
        rmSync(lockPath, { force: true });
      }
      // Retry after lock clears succeeds and allows final source to clean up.
      await unhardenBrainRepo({ repoPath: join(work, 'archive'), sourceId: 'archive' });
      expect(hardeningState(work).hook).toBe(true);
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['projects']);

      // 2. Corrupt .git/config fails closed on teardown: throws and never tears down hook, credential, or cron.
      const cfgPath = join(work, '.git', 'config');
      const goodCfg = readFileSync(cfgPath, 'utf8');
      writeFileSync(cfgPath, goodCfg + '\n[broken section\n');
      try {
        await expect(
          unhardenBrainRepo({ repoPath: join(work, 'projects'), sourceId: 'projects', verifyCronOwnership: true }),
        ).rejects.toThrow();
        expect(isDurabilityHardened(work)).toBe(true);
        expect(hasScheduledJob(homeDir, 'projects')).toBe(true);
      } finally {
        writeFileSync(cfgPath, goodCfg);
      }
      await unhardenBrainRepo({ repoPath: join(work, 'projects'), sourceId: 'projects', verifyCronOwnership: true });
      expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
      expect(hasScheduledJob(homeDir, 'projects')).toBe(false);
    });
  });

  test('preserves gbrain.durability.source and gbrain.sourceRoot when hook or credential teardown fails so retry can still clean up', async () => {
    const homeDir = join(tmpRoot, 'home-teardown-retry-' + (++seq));
    mkdirSync(homeDir, { recursive: true });

    await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // 1. Unit verification of executeDurabilityTeardown (runs identically under root and non-root).
      const unsetCalls: Array<[string, string]> = [];
      const mockFs = {
        pathExistsRaw: () => 'exists' as const,
        isDirectory: () => true,
        realpath: (p: string) => p,
        canonicalPath: (p: string) => p,
        resolveRepoRoot: () => '/repo',
        readConfigAll: (_top: string, key: string) =>
          key === 'gbrain.durability.source' ? ['wiki:brain'] : ['brain'],
        addConfigValue: () => {},
        unsetConfigValue: (_top: string, key: string, value: string) => { unsetCalls.push([key, value]); },
        isWired: () => true,
        workspaceSourceId: () => null,
        withLock: <T>(_top: string, fn: () => T): T => fn(),
      };
      const hookFail = executeDurabilityTeardown({
        fs: mockFs,
        repoPath: '/repo/brain',
        sourceId: 'wiki',
        dryRun: false,
        removeCron: () => false,
        removeHook: () => { throw new Error('EACCES removing post-commit'); },
        removeCredential: () => true,
      });
      expect(hookFail.failures.map(e => e.message)).toEqual(['EACCES removing post-commit']);
      expect(unsetCalls).toEqual([]);

      const credFail = executeDurabilityTeardown({
        fs: mockFs,
        repoPath: '/repo/brain',
        sourceId: 'wiki',
        dryRun: false,
        removeCron: () => false,
        removeHook: () => true,
        removeCredential: () => { throw new Error('EACCES removing cred helper'); },
      });
      expect(credFail.failures.map(e => e.message)).toEqual(['EACCES removing cred helper']);
      expect(unsetCalls).toEqual([]);

      // 2. Real-repo failure + retry (when running non-root so chmod 0o500 blocks unlink).
      if (process.getuid?.() !== 0) {
        const { work } = makeWorkspaceRepo('hook-fail-retry', ['brain']);
        const sub = join(work, 'brain');
        await hardenBrainRepo({ repoPath: sub, sourceId: 'retry-wiki', pat: 'synthetic-pat', installCron: false, verify: false });
        const hooksDir = join(work, '.git', 'hooks');
        chmodSync(hooksDir, 0o500);
        try {
          await expect(unhardenBrainRepo({ repoPath: sub, sourceId: 'retry-wiki' })).rejects.toThrow();
        } finally {
          chmodSync(hooksDir, 0o755);
        }
        // Tracking config stayed intact so deleting the subdir and retrying still cleans up the enclosing repo!
        expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual(['retry-wiki:brain']);
        expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['brain']);
        expect(isDurabilityHardened(work)).toBe(true);

        rmSync(sub, { recursive: true, force: true });
        await unhardenBrainRepo({ repoPath: sub, sourceId: 'retry-wiki' });
        expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
        expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual([]);
        expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual([]);
      }
    });
  });

  test('bare and non-Git source paths are skipped in any locale, and a symlinked parent with an absolute root still tears down', async () => {
    await withDurabilityEnv('paths', async (homeDir) => {
      const { work, bare } = makeWorkspaceRepo('paths', ['brain']);
      const plain = join(tmpRoot, 'plain-' + (++seq));
      mkdirSync(plain);
      const localized = gitShim(homeDir, [
        'if [[ "$*" == *"--show-toplevel"* && "${LC_ALL:-}" != C ]]; then echo "fatal : ni ceci ni aucun de ses parents" >&2; exit 128; fi',
      ]);
      await withEnv({ PATH: localized, LC_ALL: 'fr_FR.UTF-8' }, async () => {
        for (const repoPath of [bare, plain]) {
          const steps = await unhardenBrainRepo({ repoPath, sourceId: 'none' });
          expect(steps.map((s) => s.status)).toEqual(['skipped', 'skipped', 'skipped']);
        }
      });

      const link = join(tmpRoot, 'link-' + (++seq));
      symlinkSync(work, link);
      await hardenLocal(join(work, 'brain'), 'linked');
      runGit(work, 'config', '--local', '--unset-all', 'gbrain.durability.source');
      runGit(work, 'config', '--local', '--replace-all', 'gbrain.sourceRoot', join(link, 'brain'));
      rmSync(join(work, 'brain'), { recursive: true, force: true });
      await unhardenBrainRepo({ repoPath: join(link, 'brain'), sourceId: 'linked' });
      expectUnwired(work);
    });
  }, 60_000);

  test('a first harden that cannot record its owner turns nothing on, and a retry scopes the hook to its own folder', async () => {
    await withDurabilityEnv('first-record', async (homeDir) => {
      const { work } = makeWorkspaceRepo('first-record', ['brain']);
      const sub = join(work, 'brain');
      for (const key of ['gbrain.sourceRoot', 'gbrain.durability.source']) {
        const locked = gitShim(homeDir, ['if [[ "$*" == *"--add ' + key + '"* ]]; then echo "error: could not lock config file" >&2; exit 255; fi']);
        await withEnv({ PATH: locked }, async () => {
          const report = await hardenLocal(sub, 'first', { installCron: true });
          expect(report.needs_attention.some((m) => m.includes('durability root tracking failed'))).toBe(true);
        });
        expect(hardeningState(work)).toEqual({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
        expect(hasScheduledJob(homeDir, 'first')).toBe(false);
      }

      await hardenLocal(sub, 'first');
      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['brain']);
      await unhardenBrainRepo({ repoPath: sub, sourceId: 'first' });
      expectUnwired(work);
    });
  }, 60_000);

  test('a removal that finds nothing to do leaves a hook a sibling installs at that moment', async () => {
    await withDurabilityEnv('idle-removal', async (homeDir) => {
      const { work } = makeWorkspaceRepo('idle-removal', ['b']);
      const reads = join(homeDir, 'reads');
      const child = durabilityCommand('hardenBrainRepo', { repoPath: join(work, 'b'), sourceId: 'b', pat: 'synthetic-pat', installCron: false, verify: false });
      const childFile = join(homeDir, 'child.ts');
      writeFileSync(childFile, child[2]!);
      // Harden the sibling right after each plan's last config read, so whichever plan the removal acts on is already stale.
      const shim = gitShim(homeDir, [
        'if [[ "$*" == *"--get-all gbrain.sourceRoot"* && -z "${INNER:-}" ]]; then',
        '  out="$("' + Bun.which('git') + '" "$@")"; rc=$?; echo x >> "' + reads + '"',
        '  if [ "$(wc -l < "' + reads + '")" -eq "$HARDEN_AT" ]; then INNER=1 "' + process.execPath + '" "' + childFile + '" >/dev/null 2>&1; fi',
        '  [ -n "$out" ] && echo "$out"; exit $rc',
        'fi',
      ]);
      for (const at of ['1', '2']) {
        rmSync(reads, { force: true });
        await withEnv({ PATH: shim, HARDEN_AT: at }, () => unhardenBrainRepo({ repoPath: work, sourceId: 'top' }));
        if (at === '2' && gitConfigAll(work, 'gbrain.durability.source').length === 0) break;
        expect(hardeningState(work)).toMatchObject({ hook: true, managedCredential: true });
        await unhardenBrainRepo({ repoPath: join(work, 'b'), sourceId: 'b' });
        expectUnwired(work);
      }
    });
  }, 120_000);

  test('removing the last source clears the hook in every linked worktree when core.hooksPath is relative', async () => {
    await withDurabilityEnv('worktree-hooks', async () => {
      for (const paths of [['a', 'b'], ['', '']]) {
        const { work } = makeWorkspaceRepo('worktree-hooks', ['a', 'b']);
        runGit(work, 'config', '--local', 'core.hooksPath', '.githooks');
        const linked = join(tmpRoot, 'worktree-hooks-linked-' + (++seq));
        runGit(work, 'worktree', 'add', '-q', '-b', 'linked-' + seq, linked);
        await hardenLocal(join(work, paths[0]!), 'main-tree');
        await hardenLocal(join(linked, paths[1]!), 'linked-tree');
        await unhardenBrainRepo({ repoPath: join(work, paths[0]!), sourceId: 'main-tree' });
        expect(isDurabilityHardened(linked)).toBe(true);
        await unhardenBrainRepo({ repoPath: join(linked, paths[1]!), sourceId: 'linked-tree' });
        expect(existsSync(join(work, '.githooks', 'post-commit'))).toBe(false);
        expect(existsSync(join(linked, '.githooks', 'post-commit'))).toBe(false);
        expectUnwired(work);
      }
    });
  }, 60_000);

  test('a failed read stops teardown with an error and keeps the ownership record, so a retry finishes', async () => {
    await withDurabilityEnv('failed-reads', async (homeDir) => {
      for (const failing of ['--get gbrain.durability.managedcredential', '--get core.hooksPath', '--show-toplevel']) {
        const { work } = makeWorkspaceRepo('failed-reads', ['brain']);
        const sub = join(work, 'brain');
        await hardenLocal(sub, 'reader');
        const broken = gitShim(homeDir, ['if [[ "$*" == *"' + failing + '"* ]]; then echo "fatal: interrupted" >&2; exit 128; fi']);
        await withEnv({ PATH: broken }, async () => {
          await expect(unhardenBrainRepo({ repoPath: sub, sourceId: 'reader' })).rejects.toThrow();
        });
        expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual(['reader:brain']);
        rmSync(sub, { recursive: true, force: true });
        await unhardenBrainRepo({ repoPath: sub, sourceId: 'reader' });
        expectUnwired(work);
      }
    });
  }, 60_000);

  test.skipIf(process.platform === 'darwin')('the crontab is written only after a successful read, and only our own line changes', async () => {
    await withDurabilityEnv('crontab-read', async (homeDir) => {
      const { work } = makeWorkspaceRepo('crontab-read', ['brain']);
      const sub = join(work, 'brain');
      const userLines = 'MAILTO=""\n\n# nightly\n0 9 * * * /usr/bin/true\n';
      writeFileSync(cronStore, userLines, 'utf8');
      const unreadable = join(homeDir, 'unreadable-bin');
      mkdirSync(unreadable);
      writeFileSync(join(unreadable, 'crontab'), [
        '#!/usr/bin/env bash',
        'if [ "${1:-}" = "-l" ]; then ' + '[ -n "${CRON_ERR:-}" ] && echo "$CRON_ERR" >&2; exit "$CRON_EXIT"; fi',
        'exec "' + join(binDir, 'crontab') + '" "$@"', '',
      ].join('\n'), { mode: 0o755 });
      const failures = [{ CRON_EXIT: '143' }, { CRON_EXIT: '1' }, { CRON_EXIT: '1', CRON_ERR: 'crontab: permission denied' }];

      for (const failure of failures) {
        await withEnv({ PATH: unreadable + ':' + process.env.PATH, CRON_ERR: undefined, ...failure }, async () => {
          const report = await hardenLocal(sub, 'cron-read', { installCron: true });
          expect(report.needs_attention.some((m) => m.startsWith('cron: crontab -l failed'))).toBe(true);
        });
        expect(readFileSync(cronStore, 'utf8')).toBe(userLines);
        expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-cron-read.sh'))).toBe(false);
      }

      await hardenLocal(sub, 'cron-read', { installCron: true });
      const installed = readFileSync(cronStore, 'utf8');
      expect(installed.startsWith(userLines)).toBe(true);
      expect(hasScheduledJob(homeDir, 'cron-read')).toBe(true);

      for (const failure of failures) {
        await withEnv({ PATH: unreadable + ':' + process.env.PATH, CRON_ERR: undefined, ...failure }, async () => {
          await expect(unhardenBrainRepo({ repoPath: sub, sourceId: 'cron-read', verifyCronOwnership: true })).rejects.toThrow('crontab -l failed');
        });
        expect(readFileSync(cronStore, 'utf8')).toBe(installed);
        expect(gitConfigAll(work, 'gbrain.durability.source')).toEqual(['cron-read:brain']);
      }

      await unhardenBrainRepo({ repoPath: sub, sourceId: 'cron-read', verifyCronOwnership: true });
      expect(readFileSync(cronStore, 'utf8')).toBe(userLines);
      expectUnwired(work);
    });
  }, 60_000);
});
