/**
 * #12397: All permanent source-deletion paths on classic brains run best-effort
 * durability teardown (`unhardenBrainRepo`) post-commit so cron jobs, post-commit
 * hooks, and repo-local credential wiring are never orphaned.
 *
 * 1. Protects: `sources remove <id>`, `sources purge <id> --confirm-destructive`,
 *    `purgeExpiredSources(engine)` (72h archive expiry), and `removeSource`
 *    (`sources_remove` op) all remove the cron entry, pull wrapper script,
 *    `.git/hooks/post-commit` hook, and managed git credential wiring. Also protects
 *    cron-label prefix isolation (`demo` never removes `demo-2`) and empty/relative
 *    `local_path` isolation (never touches CWD's `.git`).
 * 2. Fails when: any deletion path leaves cron lines, wrapper scripts, hooks, or
 *    credential wiring behind, clobbers a sibling prefix cron line, or touches CWD.
 * 3. Runs against BOTH PGLite and isolated Docker Postgres (when DATABASE_URL is set)
 *    with real git repos, bare origins, and a PATH-shimmed crontab stand-in.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSources } from '../src/commands/sources.ts';
import { purgeExpiredSources } from '../src/core/destructive-guard.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { durabilityJobStatus, hardenBrainRepo, installDurabilityCron, isDurabilityHardened, plistMatchesWrapper, removeDurabilityCron, teardownDeletedSourceDurability } from '../src/core/brain-repo-durability.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { fakeAccountHome } from './helpers/fake-account.ts';
import { withEnv } from './helpers/with-env.ts';

const tmpRoot = mkdtempSync(join(tmpdir(), 'gbrain-purge-teardown-12397-'));
const binDir = join(tmpRoot, 'bin');
const cronStore = join(tmpRoot, 'fake-crontab.txt');
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
let seq = 0;

function runGit(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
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

function makeHardenedSourceRepo(name: string): { work: string; bare: string } {
  const bare = join(tmpRoot, name + '-bare-' + (++seq) + '.git');
  const work = join(tmpRoot, name + '-work-' + seq);
  mkdirSync(bare, { recursive: true });
  mkdirSync(work, { recursive: true });
  runGit(bare, 'init', '--bare', '-q');
  runGit(work, 'init', '-q', '-b', 'main');
  runGit(work, 'config', 'user.name', 'Alice Example');
  runGit(work, 'config', 'user.email', 'alice-example@example.invalid');
  writeFileSync(join(work, 'note.md'), '# Synthetic note\n\nBody.\n');
  runGit(work, 'add', '-A');
  runGit(work, 'commit', '-q', '-m', 'init');
  runGit(work, 'remote', 'add', 'origin', bare);
  runGit(work, 'push', '-q', '-u', 'origin', 'main');
  return { work, bare };
}

function hasCredentialManaged(repoPath: string): boolean {
  try {
    return runGit(repoPath, 'config', '--local', '--get', 'gbrain.durability.managedcredential') === 'true';
  } catch {
    return false;
  }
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
  fakeAccountHome(binDir, tmpRoot);
  const fakeLaunchctl = join(binDir, 'launchctl');
  writeFileSync(fakeLaunchctl, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
  chmodSync(fakeLaunchctl, 0o755);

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

  describe('[' + backend + '] #12397 durability teardown on all permanent source-deletion paths', () => {
    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'sources remove, sources purge <id>, purgeExpiredSources, and removeSource all remove cron, wrapper, hook, and credential wiring',
      async () => {
        const engine = engineOf();
        const homeDir = join(tmpRoot, 'home-' + backend + '-' + (++seq));
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(cronStore, '', 'utf8');

        const env = {
          HOME: homeDir,
          GBRAIN_HOME: homeDir,
          PATH: binDir + ':' + (process.env.PATH ?? ''),
        };

        await withEnv(env, async () => {
          const ids = {
            remove: 'td-rm-' + backend + '-' + (++seq),
            purge: 'td-pg-' + backend + '-' + (++seq),
            sweep: 'td-sw-' + backend + '-' + (++seq),
            op: 'td-op-' + backend + '-' + (++seq),
          };
          const repos: Record<string, string> = {};

          for (const [label, id] of Object.entries(ids)) {
            const { work } = makeHardenedSourceRepo(backend + '-' + label);
            repos[id] = work;
            await engine.executeRaw(
              "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)",
              [id, work],
            );
            await hardenBrainRepo({
              repoPath: work,
              sourceId: id,
              pat: 'synthetic-pat-fixture-value',
              installCron: true,
              verify: false,
            });
            expect(isDurabilityHardened(work)).toBe(true);
            expect(hasCredentialManaged(work)).toBe(true);
            expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + id + '.sh'))).toBe(true);
            expect(hasScheduledJob(homeDir, id)).toBe(true);
          }

          // 1. Control: sources remove <id>
          const rRm = await captureRun(() => runSources(engine, ['remove', ids.remove, '--confirm-destructive']));
          expect(rRm.exit).toBeNull();

          // 2. sources purge <id> --confirm-destructive
          await engine.executeRaw(
            "UPDATE sources SET archived = true, archived_at = now() - interval '1 hour', archive_expires_at = now() + interval '71 hours' WHERE id = $1",
            [ids.purge],
          );
          const rPg = await captureRun(() => runSources(engine, ['purge', ids.purge, '--confirm-destructive']));
          expect(rPg.exit).toBeNull();

          // 3. Expired archive sweep: purgeExpiredSources(engine)
          await engine.executeRaw(
            "UPDATE sources SET archived = true, archived_at = now() - interval '96 hours', archive_expires_at = now() - interval '24 hours' WHERE id = $1",
            [ids.sweep],
          );
          const sweepRes = await purgeExpiredSources(engine);
          expect(sweepRes.purged).toContain(ids.sweep);

          // 4. sources_remove operation (trusted local CLI: remote=false)
          const sourcesRemoveOp = operations.find((o) => o.name === 'sources_remove')!;
          const localCtx: OperationContext = {
            engine,
            sourceId: ids.op,
            remote: false,
            dryRun: false,
            config: { engine: engine.kind },
            logger: { info() {}, warn() {}, error() {} },
          } as OperationContext;
          const opRes = (await sourcesRemoveOp.handler(localCtx, { id: ids.op, confirm_destructive: true })) as { dryRun: boolean };
          expect(opRes.dryRun).toBe(false);

          for (const id of Object.values(ids)) {
            const dbRows = await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id = $1', [id]);
            expect(dbRows).toEqual([]);
            expect(hasScheduledJob(homeDir, id)).toBe(false);
            expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + id + '.sh'))).toBe(false);
            expect(isDurabilityHardened(repos[id])).toBe(false);
            expect(hasCredentialManaged(repos[id])).toBe(false);
          }
        });
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'cron teardown matches exact source label (prefix sibling stays intact) and null local_path never touches CWD repo',
      async () => {
        const engine = engineOf();
        const homeDir = join(tmpRoot, 'home-edge-' + backend + '-' + (++seq));
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(cronStore, '', 'utf8');

        const env = {
          HOME: homeDir,
          GBRAIN_HOME: homeDir,
          PATH: binDir + ':' + (process.env.PATH ?? ''),
        };

        await withEnv(env, async () => {
          const shortId = 'pfx-' + backend + '-' + (++seq);
          const longerId = shortId + '-extra';
          const nullPathId = 'nullp-' + backend + '-' + (++seq);

          const { work: shortRepo } = makeHardenedSourceRepo('short-' + backend);
          const { work: longerRepo } = makeHardenedSourceRepo('longer-' + backend);
          const { work: cwdRepo } = makeHardenedSourceRepo('cwd-' + backend);

          await engine.executeRaw(
            "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb), ($3, $3, $4, '{}'::jsonb), ($5, $5, NULL, '{}'::jsonb)",
            [shortId, shortRepo, longerId, longerRepo, nullPathId],
          );

          await hardenBrainRepo({ repoPath: shortRepo, sourceId: shortId, installCron: true, verify: false });
          await hardenBrainRepo({ repoPath: longerRepo, sourceId: longerId, installCron: true, verify: false });
          await hardenBrainRepo({ repoPath: cwdRepo, sourceId: 'cwd-owner-' + seq, installCron: false, verify: false });

          const rShort = await captureRun(() => runSources(engine, ['purge', shortId, '--confirm-destructive']));
          expect(rShort.exit).toBeNull();
          expect(hasScheduledJob(homeDir, shortId)).toBe(false);
          expect(hasScheduledJob(homeDir, longerId)).toBe(true);
          expect(durabilityJobStatus(shortId).live).toBeUndefined();
          expect(durabilityJobStatus(longerId).live).toBe(true);

          const prevCwd = process.cwd();
          try {
            process.chdir(cwdRepo);
            const rNull = await captureRun(() => runSources(engine, ['purge', nullPathId, '--confirm-destructive']));
            expect(rNull.exit).toBeNull();
            expect(isDurabilityHardened(cwdRepo)).toBe(true);
          } finally {
            process.chdir(prevCwd);
          }
        });
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'remote=true sources_remove (and omitted remote) fail closed and never invoke host cron or git-hook teardown',
      async () => {
        const engine = engineOf();
        const homeDir = join(tmpRoot, 'home-remote-' + backend + '-' + (++seq));
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(cronStore, '', 'utf8');

        const env = {
          HOME: homeDir,
          GBRAIN_HOME: homeDir,
          PATH: binDir + ':' + (process.env.PATH ?? ''),
        };

        await withEnv(env, async () => {
          const remoteId = 'rem-' + backend + '-' + (++seq);
          const omittedId = 'omit-' + backend + '-' + (++seq);
          const { work: remoteRepo } = makeHardenedSourceRepo('remote-' + backend);
          const { work: omittedRepo } = makeHardenedSourceRepo('omitted-' + backend);

          await engine.executeRaw(
            "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb), ($3, $3, $4, '{}'::jsonb)",
            [remoteId, remoteRepo, omittedId, omittedRepo],
          );
          await hardenBrainRepo({ repoPath: remoteRepo, sourceId: remoteId, installCron: true, verify: false });
          await hardenBrainRepo({ repoPath: omittedRepo, sourceId: omittedId, installCron: true, verify: false });

          const sourcesRemoveOp = operations.find((o) => o.name === 'sources_remove')!;
          const remoteCtx: OperationContext = {
            engine,
            sourceId: remoteId,
            remote: true,
            dryRun: false,
            config: { engine: engine.kind },
            logger: { info() {}, warn() {}, error() {} },
          } as OperationContext;
          const resRemote = (await sourcesRemoveOp.handler(remoteCtx, { id: remoteId, confirm_destructive: true })) as { dryRun: boolean };
          expect(resRemote.dryRun).toBe(false);

          // Fail-closed: omitted remote defaults to untrusted and must not touch host cron or hooks
          const resOmitted = await removeSource(engine, { id: omittedId, confirmDestructive: true });
          expect(resOmitted.dryRun).toBe(false);

          for (const [id, repo] of [[remoteId, remoteRepo], [omittedId, omittedRepo]] as const) {
            expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', [id])).toEqual([]);
            expect(hasScheduledJob(homeDir, id)).toBe(true);
            expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + id + '.sh'))).toBe(true);
            expect(isDurabilityHardened(repo)).toBe(true);
          }
        });
      },
    );
  });
}

describe('#12397 crontab write-failure safety', () => {
  test.skipIf(process.platform === 'darwin')(
    'crontab write failure during teardown warns loudly, defangs wrapper, and still cleans hook and credential wiring',
    async () => {
      const homeDir = join(tmpRoot, 'home-failcron-' + (++seq));
      const failBin = join(tmpRoot, 'fail-bin-' + seq);
      const failStore = join(tmpRoot, 'fail-crontab-' + seq + '.txt');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(failBin, { recursive: true });
      const { work } = makeHardenedSourceRepo('failcron');
      const sourceId = 'failcron-' + seq;
      const marker = '# com.gbrain.brain-pull.' + sourceId;

      writeFileSync(failStore, '', 'utf8');
      await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? '') }, async () => {
        await hardenBrainRepo({ repoPath: work, sourceId, pat: 'synthetic-pat-fixture-value', installCron: true, verify: false });
      });
      expect(isDurabilityHardened(work)).toBe(true);
      expect(hasCredentialManaged(work)).toBe(true);

      writeFileSync(failStore, readCronTable(), 'utf8');
      const failingCrontab = join(failBin, 'crontab');
      writeFileSync(
        failingCrontab,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'if [ "${1:-}" = "-l" ]; then cat "' + failStore + '"; exit 0; fi',
          'echo "simulated crontab write failure" >&2',
          'exit 1',
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(failingCrontab, 0o755);

      const errs: string[] = [];
      const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
      try {
        await withEnv({ HOME: homeDir, GBRAIN_HOME: homeDir, PATH: failBin + ':' + (process.env.PATH ?? '') }, async () => {
          await teardownDeletedSourceDurability(sourceId, work);
        });
      } finally {
        errSpy.mockRestore();
      }
      expect(errs.some((w) => w.includes('durability teardown failed'))).toBe(true);
      expect(existsSync(join(homeDir, '.gbrain', 'brain-pull-' + sourceId + '.sh'))).toBe(false);
      expect(isDurabilityHardened(work)).toBe(false);
      expect(hasCredentialManaged(work)).toBe(false);
      expect(readFileSync(failStore, 'utf8')).toContain(marker);
    },
  );
});

describe('#12397 cross-brain cron job ownership isolation', () => {
  test('purging a same-id source from another brain (null or different local_path) preserves the host brain job, while owning purge removes it even after checkout deletion', async () => {
    const homeDir = join(tmpRoot, 'home-ownership-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');

    const { work: hostRepo } = makeHardenedSourceRepo('host-owner');
    const { work: otherRepo } = makeHardenedSourceRepo('other-brain');
    const sharedSourceId = 'wiki-shared-' + seq;

    const env = {
      HOME: homeDir,
      GBRAIN_HOME: homeDir,
      PATH: binDir + ':' + (process.env.PATH ?? ''),
    };

    await withEnv(env, async () => {
      await hardenBrainRepo({ repoPath: hostRepo, sourceId: sharedSourceId, installCron: true, verify: false });
      const wrapperPath = join(homeDir, '.gbrain', 'brain-pull-' + sharedSourceId + '.sh');
      expect(hasScheduledJob(homeDir, sharedSourceId)).toBe(true);
      expect(existsSync(wrapperPath)).toBe(true);

      // Mounted brain expired source with local_path = NULL must never touch host job
      await teardownDeletedSourceDurability(sharedSourceId, null);
      expect(hasScheduledJob(homeDir, sharedSourceId)).toBe(true);
      expect(existsSync(wrapperPath)).toBe(true);
      expect(isDurabilityHardened(hostRepo)).toBe(true);

      // Mounted brain expired source with a different local_path must never touch host job
      await teardownDeletedSourceDurability(sharedSourceId, otherRepo);
      expect(hasScheduledJob(homeDir, sharedSourceId)).toBe(true);
      expect(existsSync(wrapperPath)).toBe(true);
      expect(isDurabilityHardened(hostRepo)).toBe(true);

      // Mounted brain sources remove (different local_path) must also preserve host job
      const otherBrain = engines[0]!;
      await otherBrain.executeRaw(
        "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)",
        [sharedSourceId, otherRepo],
      );
      const rOther = await captureRun(() => runSources(otherBrain, ['remove', sharedSourceId, '--confirm-destructive']));
      expect(rOther.exit).toBeNull();
      expect(hasScheduledJob(homeDir, sharedSourceId)).toBe(true);
      expect(existsSync(wrapperPath)).toBe(true);
      expect(isDurabilityHardened(hostRepo)).toBe(true);

      // Owning brain purge still removes cron + wrapper even if its checkout directory was already deleted
      rmSync(hostRepo, { recursive: true, force: true });
      await teardownDeletedSourceDurability(sharedSourceId, hostRepo);
      expect(hasScheduledJob(homeDir, sharedSourceId)).toBe(false);
      expect(existsSync(wrapperPath)).toBe(false);
    });
  });

  test('macOS launchd plist ownership check preserves another GBRAIN_HOME plist sharing HOME and sourceId', async () => {
    const sharedHome = join(tmpRoot, 'home-darwin-shared-' + (++seq));
    const brainAHome = join(tmpRoot, 'brain-a-home-' + seq);
    const brainBHome = join(tmpRoot, 'brain-b-home-' + seq);
    mkdirSync(sharedHome, { recursive: true });
    mkdirSync(brainAHome, { recursive: true });
    mkdirSync(brainBHome, { recursive: true });
    const { work: repoA } = makeHardenedSourceRepo('darwin-a');
    const { work: repoB } = makeHardenedSourceRepo('darwin-b');
    const sharedId = 'darwin-shared-' + seq;
    const plistPath = join(sharedHome, 'Library', 'LaunchAgents', 'com.gbrain.brain-pull.' + sharedId + '.plist');

    // Brain A installs the shared LaunchAgent plist pointing to Brain A's wrapper
    await withEnv({ HOME: sharedHome, GBRAIN_HOME: brainAHome, PATH: binDir + ':' + (process.env.PATH ?? '') }, async () => {
      const res = installDurabilityCron(sharedId, repoA, 'main', 900, false, 'darwin');
      expect(res.status).toBe('fixed');
    });
    expect(existsSync(plistPath)).toBe(true);
    const wrapperA = join(brainAHome, '.gbrain', 'brain-pull-' + sharedId + '.sh');
    const wrapperB = join(brainBHome, '.gbrain', 'brain-pull-' + sharedId + '.sh');
    const plistBody = readFileSync(plistPath, 'utf-8');
    expect(plistMatchesWrapper(plistBody, wrapperA)).toBe(true);
    expect(plistMatchesWrapper(plistBody, wrapperB)).toBe(false);

    // Brain B creates its own wrapper in brainBHome; verified teardown removes Brain B's wrapper but preserves Brain A's LaunchAgent plist
    await withEnv({ HOME: sharedHome, GBRAIN_HOME: brainBHome, PATH: binDir + ':' + (process.env.PATH ?? '') }, async () => {
      mkdirSync(join(brainBHome, '.gbrain'), { recursive: true });
      writeFileSync(wrapperB, '#!/bin/sh\nexec \'gbrain\' sources pull --path \'' + repoB + '\' --branch \'main\'\n', { mode: 0o755 });
      const removed = removeDurabilityCron(sharedId, false, repoB, 'darwin');
      expect(removed).toBe(true);
      expect(existsSync(wrapperB)).toBe(false);
    });
    expect(existsSync(plistPath)).toBe(true);
    expect(existsSync(wrapperA)).toBe(true);

    // Brain A's own verified teardown removes both the plist and Brain A's wrapper
    await withEnv({ HOME: sharedHome, GBRAIN_HOME: brainAHome, PATH: binDir + ':' + (process.env.PATH ?? '') }, async () => {
      const removed = removeDurabilityCron(sharedId, false, repoA, 'darwin');
      expect(removed).toBe(true);
    });
    expect(existsSync(plistPath)).toBe(false);
    expect(existsSync(wrapperA)).toBe(false);
  });
});
