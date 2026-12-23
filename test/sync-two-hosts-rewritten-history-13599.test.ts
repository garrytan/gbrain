/**
 * #13599: Two hosts sync one classic source into one shared brain, and its
 * published history is rewritten (amend + force-push, or another host's
 * force-push followed by `gbrain sources reset-upstream`).
 *
 * Fail-closed contract (#13100 + #13599):
 * - Rows 1-3: a non-last-syncer host whose HEAD does not contain the shared
 *   bookmark stays strictly refused (`behind_other_host`, nothing changed) with
 *   a clear message naming rewritten history and `gbrain sync --full` to adopt
 *   an intentional rewrite/reset. Explicit `gbrain sync --full` adopts it.
 * - Rows 4-5: a host that IS refused with `behind_other_host` after a failed
 *   pull still prints its own local pull-failure diagnosis
 *   (`[upstream_rewritten]` with `reset-upstream` and "This checkout syncs
 *   nothing", without reading/writing shared DB baseline/divergence; and
 *   `pull_blocked_local_changes` / `gbrain repair url-clone-fences` + dream
 *   cycle `pull_blocked` for an owned URL clone with dirty tracked files).
 * - Rows 6-9, 11-14, 16-17: all #13100 and multi-branch/fork/rollback bypass
 *   variants stay refused fail-closed with zero deletions.
 * - Row 10: the host that DOES sync the source keeps its existing
 *   `[upstream_rewritten]` report ("keeps syncing") and DB observation.
 * - Row 15: dream cycle propagates actual pull outcome so `pull_blocked` and
 *   `upstream_refresh` reflect whether the pull actually failed.
 *
 * Dual-backend: PGLite always, plus Postgres 16 when DATABASE_URL is set
 * (registered in test/postgres-unit-arms.txt). Synthetic fixtures only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resetUpstream } from '../src/commands/sources-reset-upstream.ts';
import { performSync, type SyncResult } from '../src/commands/sync.ts';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { setEngineHostId } from '../src/core/persistence/identity.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readUpstreamBaseline, readUpstreamDivergences } from '../src/core/sync-upstream-rewrite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOST_IDS = {
  hostA: '00000000-0000-4000-8000-00000000010a',
  hostB: '00000000-0000-4000-8000-00000000010b',
} as const;
type HostKey = keyof typeof HOST_IDS;

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeNote(root: string, rel: string, body: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `---\ntitle: ${rel}\ntype: note\n---\n\n${body}\n`);
}

function commitAll(root: string, extraArgs: string[] = []): string {
  runGit(root, 'add', '-A');
  runGit(
    root,
    '-c', 'user.name=Example User',
    '-c', 'user.email=example@example.invalid',
    'commit', '-qm', 'update note',
    ...extraArgs,
  );
  return runGit(root, 'rev-parse', 'HEAD');
}

for (const backend of testBackends()) {
  describe(`[${backend}] #13599: two-host classic sync with rewritten published history`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13599-')));
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    }, 120_000);

    afterAll(async () => {
      await close?.();
      rmSync(home, { recursive: true, force: true });
    }, 60_000);

    async function setupTwoHosts(opts: { ownedClone?: boolean; shallow?: boolean } = {}) {
      const base = mkdtempSync(join(home, 'scenario-'));
      const sourceId = `notes-${randomUUID().slice(0, 8)}`;
      const seed = join(base, 'seed');
      mkdirSync(seed, { recursive: true });
      runGit(seed, 'init', '-q', '-b', 'main');
      writeNote(seed, 'notes/alpha.md', 'Alpha initial.');
      commitAll(seed);
      writeNote(seed, 'notes/alpha.md', 'Alpha baseline.');
      const baseCommit = commitAll(seed);

      const origin = join(base, 'origin.git');
      execFileSync('git', ['clone', '-q', '--bare', seed, origin]);

      const activeCheckout = opts.ownedClone
        ? join(home, '.gbrain', 'clones', sourceId)
        : join(base, 'checkout');
      mkdirSync(dirname(activeCheckout), { recursive: true });

      const cloneArgs = opts.shallow ? ['clone', '-q', '--depth=1', `file://${origin}`] : ['clone', '-q', origin];
      for (const h of ['hostA', 'hostB'] as const) {
        execFileSync('git', [...cloneArgs, join(base, h)]);
      }

      await engine.executeRaw(
        'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
        [
          sourceId,
          activeCheckout,
          JSON.stringify(opts.ownedClone ? { managed_clone: true, url_clone: true } : {}),
        ],
      );

      let mounted: HostKey | null = null;
      const mountHost = (host: HostKey): string => {
        if (mounted !== host) {
          if (mounted) renameSync(activeCheckout, join(base, mounted));
          renameSync(join(base, host), activeCheckout);
          mounted = host;
        }
        setEngineHostId(engine, HOST_IDS[host]);
        return activeCheckout;
      };

      const captureStderr = async <T>(fn: () => Promise<T>): Promise<{ value: T; stderr: string }> => {
        const chunks: string[] = [];
        const spies = [
          spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            chunks.push(args.map(String).join(' '));
          }),
          spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
            chunks.push(String(chunk));
            return true;
          }) as never),
        ];
        try {
          const value = await withEnv(
            {
              GBRAIN_HOME: home,
              GBRAIN_SYNC_FAILURES_DIR: base,
              GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
            },
            fn,
          );
          return { value, stderr: chunks.join('\n') };
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      };

      const syncHost = async (
        host: HostKey,
        extra: { noPull?: boolean; dryRun?: boolean; full?: boolean } = {},
      ): Promise<SyncResult & { stderr: string }> => {
        const repoPath = mountHost(host);
        const { value, stderr } = await captureStderr(() =>
          performSync(engine, {
            repoPath,
            sourceId,
            noEmbed: true,
            noExtract: true,
            concurrency: 1,
            ...extra,
          } as never),
        );
        return { ...value, stderr };
      };

      const cycleHost = async (host: HostKey, extra: { dryRun?: boolean } = {}) => {
        const brainDir = mountHost(host);
        const { value, stderr } = await captureStderr(() =>
          runCycle(engine, { brainDir, sourceId, pull: true, phases: ['sync'], ...extra } as never),
        );
        const phases = (value as unknown as {
          phases: Array<{ phase: string; status: string; summary: string; details: Record<string, unknown> }>;
        }).phases;
        return { syncPhase: phases.find(p => p.phase === 'sync')!, stderr };
      };

      const forcePublish = (cloneDir: string, branch = 'main') => {
        runGit(origin, 'fetch', '-q', cloneDir, `+HEAD:refs/heads/${branch}`);
        runGit(cloneDir, 'fetch', '-q', 'origin');
      };

      const forcePushExternalRewrite = (body = 'Beta rewritten externally.'): string => {
        const other = mkdtempSync(join(base, 'rewriter-'));
        execFileSync('git', ['clone', '-q', origin, other]);
        writeNote(other, 'notes/beta.md', body);
        const rewritten = commitAll(other, ['--amend']);
        forcePublish(other);
        return rewritten;
      };

      const pagesBySlug = async (): Promise<Record<string, string>> => {
        const rows = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
          'SELECT slug, compiled_truth FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug',
          [sourceId],
        );
        return Object.fromEntries(rows.map(r => [r.slug, r.compiled_truth.trim()]));
      };

      /** Sync baseline, push beta.md from firstHost, and let lastSyncer record the bookmark. */
      const syncBetaOn = async (lastSyncer: HostKey): Promise<string> => {
        const writer: HostKey = lastSyncer === 'hostA' ? 'hostB' : 'hostA';
        expect((await syncHost(writer)).status).toBe('first_sync');
        const writerDir = mountHost(writer);
        writeNote(writerDir, 'notes/beta.md', 'Beta one.');
        const c1 = commitAll(writerDir);
        runGit(writerDir, 'push', '-q', 'origin', 'HEAD');
        expect((await syncHost(lastSyncer)).status).toBe('synced');
        return c1;
      };

      const whileOffline = async (fn: () => Promise<void>) => {
        renameSync(origin, `${origin}.offline`);
        try {
          await fn();
        } finally {
          renameSync(`${origin}.offline`, origin);
        }
      };

      return {
        base,
        origin,
        sourceId,
        baseCommit,
        mountHost,
        syncHost,
        cycleHost,
        forcePublish,
        forcePushExternalRewrite,
        pagesBySlug,
        syncBetaOn,
        whileOffline,
        captureStderr,
      };
    }

    test('row 1a: non-last-syncer host amends and force-pushes -> stays fail-closed with clear message until explicit --full', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta amended.');
      const c2 = commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);

      // Dry-run stays fail-closed and makes no writes
      const preview = await ctx.syncHost('hostA', { dryRun: true });
      expect(preview.status).toBe('partial');
      expect(preview.reason).toBe('behind_other_host');
      expect(preview.stderr).toContain('branch history was rewritten');
      expect(preview.stderr).toContain(`gbrain sync --full --source ${ctx.sourceId}`);
      expect(preview.stderr).toContain('only on the checkout that already has the new history');
      expect(preview.stderr).toContain('Nothing was changed.');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      // Normal live sync stays fail-closed and changes nothing
      const liveRefused = await ctx.syncHost('hostA');
      expect(liveRefused.status).toBe('partial');
      expect(liveRefused.reason).toBe('behind_other_host');
      expect(liveRefused.stderr).toContain(`gbrain sync --full --source ${ctx.sourceId}`);
      expect(liveRefused.stderr).toContain('only on the checkout that already has the new history');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      // Explicit gbrain sync --full adopts the rewritten history cleanly
      const adopted = await ctx.syncHost('hostA', { full: true });
      expect(adopted.status).toBe('first_sync');
      expect(adopted.toCommit).toBe(c2);
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta amended.');
    }, 60_000);

    test('row 1b: non-last-syncer host amends, force-pushes, and adds a commit on top -> stays fail-closed until --full', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta amended.');
      commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);
      writeNote(dirA, 'notes/gamma.md', 'Gamma on top.');
      const c3 = commitAll(dirA);

      const refused = await ctx.syncHost('hostA');
      expect(refused.status).toBe('partial');
      expect(refused.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');
      expect((await ctx.pagesBySlug())['notes/gamma']).toBeUndefined();

      const adopted = await ctx.syncHost('hostA', { full: true });
      expect(adopted.status).toBe('first_sync');
      expect(adopted.toCommit).toBe(c3);
      const pages = await ctx.pagesBySlug();
      expect(pages['notes/beta']).toBe('Beta amended.');
      expect(pages['notes/gamma']).toBe('Gamma on top.');
    }, 60_000);

    test('row 1c: shallow (--depth=1) clone on non-last-syncer host amends and force-pushes -> stays fail-closed with --full hint', async () => {
      const ctx = await setupTwoHosts({ shallow: true });
      await ctx.syncBetaOn('hostB');

      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta shallow rewrite.');
      const c2 = commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);

      const refused = await ctx.syncHost('hostA');
      expect(refused.status).toBe('partial');
      expect(refused.reason).toBe('behind_other_host');
      expect(refused.stderr).toContain('gbrain sync --full');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      const adopted = await ctx.syncHost('hostA', { full: true });
      expect(adopted.status).toBe('first_sync');
      expect(adopted.toCommit).toBe(c2);
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta shallow rewrite.');
    }, 60_000);

    test('row 2: after someone force-pushes, reset-upstream on non-last-syncer host still requires explicit --full to overwrite bookmark', async () => {
      const ctx = await setupTwoHosts();
      const c1 = await ctx.syncBetaOn('hostB');
      const c2 = ctx.forcePushExternalRewrite('Beta via reset-upstream.');

      // Host A is at c1 (same as bookmark c1), pull fails and detects upstream_rewritten
      const pullFail = await ctx.syncHost('hostA');
      expect(pullFail.status).toBe('partial');
      expect(pullFail.reason).toBe('pull_failed');
      expect(pullFail.stderr).toContain('[upstream_rewritten]');

      ctx.mountHost('hostA');
      const { value: receipt } = await ctx.captureStderr(() =>
        resetUpstream(engine, { sourceId: ctx.sourceId, expectLocal: c1, expectUpstream: c2 }),
      );
      expect(receipt.status).toBe('reset');

      // Incremental sync stays fail-closed (clear message naming --full); explicit --full adopts c2
      const afterReset = await ctx.syncHost('hostA');
      expect(afterReset.status).toBe('partial');
      expect(afterReset.reason).toBe('behind_other_host');
      expect(afterReset.stderr).toContain('gbrain sync --full');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      const adopted = await ctx.syncHost('hostA', { full: true });
      expect(adopted.status).toBe('first_sync');
      expect(adopted.toCommit).toBe(c2);
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta via reset-upstream.');
    }, 60_000);

    test('row 3: behind host that fast-forwards onto an external rewrite stays fail-closed until --full', async () => {
      const ctx = await setupTwoHosts();
      expect((await ctx.syncHost('hostA')).status).toBe('first_sync');

      // Host B commits beta.md, pushes, and syncs (recordedSyncer = hostB, last_commit = c1)
      const dirB = ctx.mountHost('hostB');
      writeNote(dirB, 'notes/beta.md', 'Beta old commit.');
      commitAll(dirB);
      runGit(dirB, 'push', '-q', 'origin', 'HEAD');
      expect((await ctx.syncHost('hostB')).status).toBe('synced');

      // Host A only fetches c1 (HEAD remains at baseCommit)
      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'fetch', '-q', 'origin');

      // Someone rewrites c1 -> c2 on origin/main (same parent baseCommit, so Host A can ff)
      const c2 = ctx.forcePushExternalRewrite('Beta rewritten before pull.');

      const refused = await ctx.syncHost('hostA');
      expect(refused.status).toBe('partial');
      expect(refused.reason).toBe('behind_other_host');
      expect(refused.stderr).toContain('gbrain sync --full');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta old commit.');

      const adopted = await ctx.syncHost('hostA', { full: true });
      expect(adopted.status).toBe('first_sync');
      expect(adopted.toCommit).toBe(c2);
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta rewritten before pull.');
    }, 60_000);

    test('row 4: host left on old replaced history is refused and prints [upstream_rewritten] reset command on every run without touching shared DB state', async () => {
      const ctx = await setupTwoHosts();
      const c1 = await ctx.syncBetaOn('hostB');

      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta new truth.');
      const c2 = commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);
      // Host A adopts the rewrite explicitly via --full (now recordedSyncer = hostA, last_commit = c2)
      expect((await ctx.syncHost('hostA', { full: true })).status).toBe('first_sync');

      const baselineBefore = await readUpstreamBaseline(engine, ctx.sourceId);
      expect(baselineBefore?.sha).toBe(c2);
      expect(await readUpstreamDivergences(engine, [ctx.sourceId])).toEqual([]);

      // Run TWICE on Host B (still at c1): must refuse AND print [upstream_rewritten] + exact reset command BOTH times
      for (const runIdx of [1, 2]) {
        const res = await ctx.syncHost('hostB');
        expect({ runIdx, status: res.status, reason: res.reason }).toEqual({
          runIdx,
          status: 'partial',
          reason: 'behind_other_host',
        });
        expect(res.pullFailed).toBe(true);
        expect(res.stderr).not.toContain('gbrain sync --full');
        expect(res.stderr).toContain('Warning [upstream_rewritten]:');
        expect(res.stderr).toContain('This checkout syncs nothing until this is resolved.');
        expect(res.stderr).not.toContain('keeps syncing');
        expect(res.stderr).toContain(
          `gbrain sources reset-upstream ${ctx.sourceId} --expect-local ${c1} --expect-upstream ${c2}`,
        );
        // Human CLI summary also omits --full when pullFailed is true, and scopes --full otherwise
        const bufFail: string[] = [];
        printSyncResult(res, { write: (s: string) => { bufFail.push(s); return true; } } as unknown as NodeJS.WriteStream);
        expect(bufFail.join('')).not.toContain('gbrain sync --full');
        expect(bufFail.join('')).toContain('Fix the pull failure shown above');
        const bufOk: string[] = [];
        printSyncResult({ ...res, pullFailed: false }, { write: (s: string) => { bufOk.push(s); return true; } } as unknown as NodeJS.WriteStream);
        expect(bufOk.join('')).toContain('only on the checkout that already has the new history');
        // Shared DB baseline & divergence belong to the syncing host and stay untouched
        expect((await readUpstreamBaseline(engine, ctx.sourceId))?.sha).toBe(c2);
        expect(await readUpstreamDivergences(engine, [ctx.sourceId])).toEqual([]);
        expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta new truth.');
      }
    }, 60_000);

    test('row 5: owned URL clone with dirty local changes prints url-clone-fences repair on refusal and dream cycle reports pull_blocked', async () => {
      const ctx = await setupTwoHosts({ ownedClone: true });
      await ctx.syncBetaOn('hostB');

      // Host A pushes and syncs a newer commit touching notes/beta.md
      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta updated by hostA.');
      commitAll(dirA);
      runGit(dirA, 'push', '-q', 'origin', 'HEAD');
      expect((await ctx.syncHost('hostA')).status).toBe('synced');

      // Host B's owned clone has a local tracked edit blocking git pull --ff-only
      const dirB = ctx.mountHost('hostB');
      writeNote(dirB, 'notes/beta.md', 'Beta local fence dirt.');

      const res = await ctx.syncHost('hostB');
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('behind_other_host');
      expect(res.pullFailed).toBe(true);
      expect(res.stderr).not.toContain('gbrain sync --full');
      expect(res.stderr).toContain('pull_blocked_local_changes');
      expect(res.stderr).toContain(`gbrain repair url-clone-fences --source ${ctx.sourceId}`);
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta updated by hostA.');

      const { syncPhase } = await ctx.cycleHost('hostB');
      expect(syncPhase.status).toBe('warn');
      expect(syncPhase.summary).toContain('pull_blocked_local_changes');
      expect(syncPhase.summary).toContain(`gbrain repair url-clone-fences --source ${ctx.sourceId}`);
      expect(syncPhase.details.pull_blocked).toMatchObject({
        code: 'pull_blocked_local_changes',
        paths: ['notes/beta.md'],
      });
    }, 60_000);

    test('row 6 (control #13100): checkout that went back or rewrote locally without publishing stays refused', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      // 6a: local amend WITHOUT force-pushing
      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Unpublished local amend.');
      commitAll(dirA, ['--amend']);

      const unpublishedLive = await ctx.syncHost('hostA');
      expect(unpublishedLive.status).toBe('partial');
      expect(unpublishedLive.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      const unpublishedDry = await ctx.syncHost('hostA', { dryRun: true });
      expect(unpublishedDry.status).toBe('partial');
      expect(unpublishedDry.reason).toBe('behind_other_host');

      // 6b: reset back to parent commit with --no-pull
      runGit(dirA, 'reset', '--hard', ctx.baseCommit);
      const wentBack = await ctx.syncHost('hostA', { noPull: true });
      expect(wentBack.status).toBe('partial');
      expect(wentBack.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');
    }, 60_000);

    test('row 7 (control #13100): checkout moved to another published branch stays refused and never deletes notes', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      // Create another published branch from baseCommit (without notes/beta.md)
      const branchMaker = mkdtempSync(join(ctx.base, 'branch-maker-'));
      execFileSync('git', ['clone', '-q', ctx.origin, branchMaker]);
      runGit(branchMaker, 'checkout', '-q', '-b', 'other', ctx.baseCommit);
      writeNote(branchMaker, 'notes/other.md', 'Other branch note.');
      commitAll(branchMaker);
      runGit(branchMaker, 'push', '-q', 'origin', 'other');

      // Host A switches to 'other' tracking origin/other (HEAD reflog saw c1, origin/main reflog saw c1, origin/other did NOT)
      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'fetch', '-q', 'origin');
      runGit(dirA, 'checkout', '-q', '-b', 'other', '--track', 'origin/other');

      const res = await ctx.syncHost('hostA');
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('behind_other_host');
      const pages = await ctx.pagesBySlug();
      expect(pages['notes/beta']).toBe('Beta one.');
      expect(pages['notes/other']).toBeUndefined();
    }, 60_000);

    test('row 8 (control #13100): checkout still behind the rewrite or on replaced history stays refused', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostA');

      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta rewritten.');
      commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);
      expect((await ctx.syncHost('hostA')).status).toBe('synced');

      // Host B on replaced history c1
      const onReplaced = await ctx.syncHost('hostB');
      expect(onReplaced.status).toBe('partial');
      expect(onReplaced.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta rewritten.');

      // Host B reset behind the rewrite (baseCommit) with --no-pull
      const dirB = ctx.mountHost('hostB');
      runGit(dirB, 'reset', '--hard', ctx.baseCommit);
      const behindNoPull = await ctx.syncHost('hostB', { noPull: true });
      expect(behindNoPull.status).toBe('partial');
      expect(behindNoPull.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta rewritten.');
    }, 60_000);

    test('row 9 (control #13100): failed pull or --no-pull when the rewrite this host took was undone stays refused', async () => {
      const ctx = await setupTwoHosts();
      const c1 = await ctx.syncBetaOn('hostB');

      // Host A amends c1 -> c2, force-pushes, and adopts with --full
      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta temporary rewrite.');
      commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);
      expect((await ctx.syncHost('hostA', { full: true })).status).toBe('first_sync');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta temporary rewrite.');

      // Rewrite is undone on origin (c1 restored) and Host B adopts c1 via --full
      const dirB = ctx.mountHost('hostB');
      runGit(dirB, 'fetch', '-q', 'origin');
      ctx.forcePublish(dirB);
      expect((await ctx.syncHost('hostB', { full: true })).status).toBe('first_sync');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      // Host A still has HEAD=c2 and STALE refs/remotes/origin/main=c2 (whose reflog holds c1 -> c2!)
      // 9a: --no-pull MUST stay refused
      const noPullRes = await ctx.syncHost('hostA', { noPull: true });
      expect(noPullRes.status).toBe('partial');
      expect(noPullRes.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      // 9b: failed pull (origin offline) MUST stay refused
      await ctx.whileOffline(async () => {
        const offlineRes = await ctx.syncHost('hostA');
        expect(offlineRes.status).toBe('partial');
        expect(offlineRes.reason).toBe('behind_other_host');
      });
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');
      expect(c1.length).toBeGreaterThanOrEqual(40);
    }, 60_000);

    test('row 10 (control): the host that does sync the source still reports [upstream_rewritten] and keeps syncing local commits', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostA'); // recordedSyncer = hostA

      ctx.forcePushExternalRewrite('Beta external force-push.');

      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/local-only.md', 'Local work on syncing host.');
      commitAll(dirA);

      const res = await ctx.syncHost('hostA');
      expect(res.status).toBe('synced');
      expect(res.stderr).toContain('Warning [upstream_rewritten]:');
      expect(res.stderr).toContain('keeps syncing');
      expect(res.stderr).not.toContain('This checkout syncs nothing');

      const divs = await readUpstreamDivergences(engine, [ctx.sourceId]);
      expect(divs).toHaveLength(1);
      expect(divs[0]!.code).toBe('upstream_rewritten');
      expect(divs[0]!.message).toContain('keeps syncing');

      const pages = await ctx.pagesBySlug();
      expect(pages['notes/local-only']).toBe('Local work on syncing host.');
    }, 60_000);
    test('row 11 (red-team #1): rollback to ancestor of stale intermediate HEAD stays refused; reset to published tip stays refused until --full', async () => {
      const ctx = await setupTwoHosts();
      expect((await ctx.syncHost('hostA')).status).toBe('first_sync');

      // Remote advances baseCommit -> c1 -> c2; Host B syncs c2
      const dirB = ctx.mountHost('hostB');
      writeNote(dirB, 'notes/mid.md', 'Intermediate discarded note.');
      const c1 = commitAll(dirB);
      runGit(dirB, 'push', '-q', 'origin', 'HEAD');

      // Host A pulls c1 so Host A HEAD = c1
      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'pull', '-q', '--ff-only', 'origin', 'main');
      expect(runGit(dirA, 'rev-parse', 'HEAD')).toBe(c1);

      // Host B commits c2 (removes mid.md, adds beta.md), pushes, and syncs c2
      ctx.mountHost('hostB');
      rmSync(join(dirB, 'notes', 'mid.md'));
      writeNote(dirB, 'notes/beta.md', 'Beta kept at c2.');
      const c2 = commitAll(dirB);
      runGit(dirB, 'push', '-q', 'origin', 'HEAD');
      expect((await ctx.syncHost('hostB')).status).toBe('synced');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta kept at c2.');

      // Host A fetches c2 without merging (origin/main reflog now holds c2; HEAD is still c1)
      ctx.mountHost('hostA');
      runGit(dirA, 'fetch', '-q', 'origin');

      // Origin rolls back main -> baseCommit (strict ancestor of c1 and c2!)
      const rewinder = mkdtempSync(join(ctx.base, 'rewinder-'));
      execFileSync('git', ['clone', '-q', ctx.origin, rewinder]);
      runGit(rewinder, 'reset', '--hard', ctx.baseCommit);
      runGit(rewinder, 'push', '-q', '--force', 'origin', 'HEAD:main');

      // Host A syncs: git merge --ff-only reports up-to-date because c1 contains baseCommit,
      // but HEAD=c1 is a stale discarded intermediate commit — MUST be refused!
      const staleRes = await ctx.syncHost('hostA');
      expect(staleRes.status).toBe('partial');
      expect(staleRes.reason).toBe('behind_other_host');
      const pagesAfterRefuse = await ctx.pagesBySlug();
      expect(pagesAfterRefuse['notes/beta']).toBe('Beta kept at c2.');
      expect(pagesAfterRefuse['notes/mid']).toBeUndefined();

      // Even after Host A resets HEAD to the published rollback tip (baseCommit), normal sync stays fail-closed until --full
      ctx.mountHost('hostA');
      runGit(dirA, 'reset', '--hard', 'origin/main');
      expect(runGit(dirA, 'rev-parse', 'HEAD')).toBe(ctx.baseCommit);
      const afterReset = await ctx.syncHost('hostA');
      expect(afterReset.status).toBe('partial');
      expect(afterReset.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta kept at c2.');
    }, 60_000);

    test('row 12 (outside-voice #1 & red-team #2): another published branch that previously held bookmark stays refused', async () => {
      const ctx = await setupTwoHosts();
      const c1 = await ctx.syncBetaOn('hostB');

      // Create origin/dev at c1, then check out dev on Host A (so origin/dev reflog contains c1)
      const maker = mkdtempSync(join(ctx.base, 'dev-maker-'));
      execFileSync('git', ['clone', '-q', ctx.origin, maker]);
      runGit(maker, 'checkout', '-q', '-b', 'dev', c1);
      runGit(maker, 'push', '-q', 'origin', 'dev');

      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'fetch', '-q', 'origin');
      runGit(dirA, 'checkout', '-q', '-b', 'dev', '--track', 'origin/dev');

      // Force-push origin/dev back to baseCommit (dropping notes/beta.md) while origin/main STILL has c1
      runGit(maker, 'reset', '--hard', ctx.baseCommit);
      runGit(maker, 'push', '-q', '--force', 'origin', 'HEAD:dev');
      runGit(dirA, 'fetch', '-q', 'origin');
      runGit(dirA, 'reset', '--hard', 'origin/dev');

      // 12a: with origin/main still fetched locally -> MUST stay refused
      const refusedWithMain = await ctx.syncHost('hostA');
      expect(refusedWithMain.status).toBe('partial');
      expect(refusedWithMain.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      // 12b: even if Host A is a single-branch clone lacking refs/remotes/origin/main -> MUST stay refused
      runGit(dirA, 'update-ref', '-d', 'refs/remotes/origin/main');
      const refusedSingleBranch = await ctx.syncHost('hostA');
      expect(refusedSingleBranch.status).toBe('partial');
      expect(refusedSingleBranch.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');
    }, 60_000);

    test('row 13 (outside-voice #2): local branch tracking a local refs/heads/* branch stays refused after unpublished local reset', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      // Host A creates topic tracking local main (refs/heads/main, NOT refs/remotes/*)
      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'checkout', '-q', '-b', 'topic', '--track', 'main');
      // Move local main and topic back to baseCommit without pushing anything to origin
      runGit(dirA, 'branch', '-f', 'main', ctx.baseCommit);
      runGit(dirA, 'reset', '--hard', ctx.baseCommit);

      const res = await ctx.syncHost('hostA');
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');
    }, 60_000);

    test('row 14 (outside-voice #3): deleted/renamed remote branch with stale tracking ref stays refused', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      // Host A rewrites c1 -> c2, publishes, and adopts with --full
      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/beta.md', 'Beta temp rewrite.');
      commitAll(dirA, ['--amend']);
      ctx.forcePublish(dirA);
      expect((await ctx.syncHost('hostA', { full: true })).status).toBe('first_sync');

      // Rewrite is undone on origin (Host B restores c1 and adopts with --full)
      const dirB = ctx.mountHost('hostB');
      runGit(dirB, 'fetch', '-q', 'origin');
      ctx.forcePublish(dirB);
      expect((await ctx.syncHost('hostB', { full: true })).status).toBe('first_sync');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');

      // Remote renames main -> trunk (points origin HEAD at trunk, then deletes refs/heads/main)
      runGit(dirB, 'push', '-q', 'origin', 'HEAD:refs/heads/trunk');
      runGit(ctx.origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
      runGit(dirB, 'push', '-q', 'origin', ':refs/heads/main');

      // Host A still has stale origin/main = c2; fetch exits 0 without pruning it — MUST stay refused!
      const res = await ctx.syncHost('hostA');
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('behind_other_host');
      expect((await ctx.pagesBySlug())['notes/beta']).toBe('Beta one.');
    }, 60_000);

    test('row 15 (outside-voice #4 & red-team #3): dream cycle uses actual pull outcome for pull_blocked and upstream_refresh', async () => {
      const ctx = await setupTwoHosts({ ownedClone: true });
      await ctx.syncBetaOn('hostB');

      // Host A commits and syncs locally WITHOUT pushing to origin (origin/main stays at c1)
      const dirA = ctx.mountHost('hostA');
      writeNote(dirA, 'notes/unpublished.md', 'Unpushed note from hostA.');
      commitAll(dirA);
      expect((await ctx.syncHost('hostA', { noPull: true })).status).toBe('synced');

      // Host B's owned clone has an unrelated tracked edit; pull SUCCEEDS (already up to date),
      // while guard refuses behind_other_host.
      const dirB = ctx.mountHost('hostB');
      writeNote(dirB, 'notes/alpha.md', 'Local dirty edit on unrelated file.');

      const syncRes = await ctx.syncHost('hostB');
      expect(syncRes.status).toBe('partial');
      expect(syncRes.reason).toBe('behind_other_host');
      expect(syncRes.stderr).not.toContain('pull_blocked_local_changes');

      // Live dream cycle: pull succeeded -> NOT pull_blocked, upstream_refresh='pulled'
      const { syncPhase } = await ctx.cycleHost('hostB');
      expect(syncPhase.status).toBe('warn');
      expect(syncPhase.details.pull_blocked).toBeUndefined();
      expect(syncPhase.details.upstream_refresh).toBe('pulled');
      expect(syncPhase.summary).toContain('another host synced this source ahead of this checkout');
      expect(syncPhase.summary).not.toContain('pull_blocked_local_changes');

      // Dry-run dream cycle: pull never ran -> NOT pull_blocked
      const { syncPhase: dryPhase } = await ctx.cycleHost('hostB', { dryRun: true });
      expect(dryPhase.details.pull_blocked).toBeUndefined();

      // Clean divergent checkout where pull ACTUALLY fails -> upstream_refresh='failed'
      runGit(dirB, 'checkout', '--', 'notes/alpha.md');
      writeNote(dirB, 'notes/local-diverge.md', 'Local divergent commit.');
      commitAll(dirB);
      // Host A pushes its commit so origin/main moves ahead and Host B's ff-only pull fails
      ctx.mountHost('hostA');
      runGit(dirA, 'push', '-q', 'origin', 'HEAD');
      const { syncPhase: cleanFailPhase } = await ctx.cycleHost('hostB');
      expect(cleanFailPhase.status).toBe('warn');
      expect(cleanFailPhase.details.pull_blocked).toBeUndefined();
      expect(cleanFailPhase.details.upstream_refresh).toBe('failed');
    }, 60_000);
    test('row 16 (p2 outside-voice #1): host holding published-then-removed commit y on sibling rewrite x stays refused and preserves live notes', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      // Remote rewritten to sibling x, then bad commit y deletes notes/alpha.md, Host A gets y, then remote force-pushes back to x
      const x = ctx.forcePushExternalRewrite('Beta sibling x.');
      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'fetch', '-q', 'origin');
      runGit(dirA, 'reset', '--hard', x);
      rmSync(join(dirA, 'notes', 'alpha.md'));
      commitAll(dirA);
      runGit(dirA, 'push', '-q', 'origin', 'HEAD:main');
      // Undo y on origin back to x
      const undoing = mkdtempSync(join(ctx.base, 'undo-y-'));
      execFileSync('git', ['clone', '-q', ctx.origin, undoing]);
      runGit(undoing, 'reset', '--hard', x);
      runGit(undoing, 'push', '-q', '--force', 'origin', 'HEAD:main');

      const res = await ctx.syncHost('hostA');
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('behind_other_host');
      const pages = await ctx.pagesBySlug();
      expect(pages['notes/alpha']).toBe('Alpha baseline.');
      expect(pages['notes/beta']).toBe('Beta one.');
    }, 60_000);

    test('row 17 (p2 red-team #1 & outside-voice #2): second host whose origin is a fork tracking origin/main stays refused and preserves canonical notes', async () => {
      const ctx = await setupTwoHosts();
      await ctx.syncBetaOn('hostB');

      // Clone origin into a separate bare fork repository that initially holds c1
      const forkBare = join(ctx.base, 'fork.git');
      execFileSync('git', ['clone', '-q', '--bare', ctx.origin, forkBare]);

      // Repoint Host A's origin to the fork and force-push fork's main without notes/beta.md
      const dirA = ctx.mountHost('hostA');
      runGit(dirA, 'remote', 'set-url', 'origin', forkBare);
      runGit(dirA, 'fetch', '-q', 'origin');
      runGit(dirA, 'reset', '--hard', ctx.baseCommit);
      writeNote(dirA, 'notes/fork.md', 'Fork-only note.');
      commitAll(dirA);
      runGit(dirA, 'push', '-q', '--force', 'origin', 'HEAD:main');

      // Canonical origin/main STILL has c1; Host A MUST be refused fail-closed
      const res = await ctx.syncHost('hostA');
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('behind_other_host');
      const pages = await ctx.pagesBySlug();
      expect(pages['notes/beta']).toBe('Beta one.');
      expect(pages['notes/fork']).toBeUndefined();
    }, 60_000);
  });
}
