/**
 * #12712: Ctrl-C on `gbrain sync` stopped it cleanly but exited 0, so `gbrain sync && gbrain embed --stale` went on to
 * the paid command. A shell stops its script only when the child died by SIGINT, so the CLI now ends by that signal
 * after the summary, wherever in the run Ctrl-C landed.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSync } from '../src/commands/sync.ts';
import * as forceExit from '../src/core/cli-force-exit.ts';
import * as identityDecisions from '../src/core/entities/identity-decisions.ts';
import * as embedPreflight from '../src/core/embed-preflight.ts';
import * as embedPlan from '../src/core/sync-embed-backfill.ts';
import * as importFiles from '../src/core/import-file.ts';
import { embedBackfillWorkerSurface } from '../src/core/minions/embed-backfill-admission.ts';
import { withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { throwIfRequestAborted } from '../src/core/request-signal.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => { forceExit._resetCliExitVerdictForTests(); process.exitCode = 0; });

test.skipIf(process.platform === 'win32')('Ctrl-C to a script stops the script after the command printed its summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-sigint-chain-'));
  try {
    writeFileSync(join(dir, 'child.ts'), `
      const { flushThenExit, setCliExitSignal } = await import(${JSON.stringify(join(import.meta.dir, '../src/core/cli-force-exit.ts'))});
      process.on('SIGINT', () => { process.stdout.write('summary\\n'); setCliExitSignal('SIGINT'); flushThenExit(130); });
      process.stdout.write('ready\\n');
      setInterval(() => {}, 1000);`);
    const shell = spawn('bash', ['-c', `'${process.execPath}' child.ts && echo NEXT; echo STILL-RUNNING`], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    shell.stdout.on('data', chunk => {
      if (!out.includes('ready') && String(chunk).includes('ready')) process.kill(-shell.pid!, 'SIGINT');
      out += chunk;
    });
    const signal = await new Promise(resolve => shell.on('close', (_code, by) => resolve(by)));
    expect({ out, signal }).toEqual({ out: 'ready\nsummary\n', signal: 'SIGINT' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`gbrain sync stopped by Ctrl-C [${backend}]`, () => {
    const syncing = (body: (sync: (args?: string[]) => Promise<void>, backfills: () => Promise<number>) => Promise<void>) => async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-sigint-sync-'));
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        const quiet = [spyOn(process.stdout, 'write').mockImplementation((() => true) as never), spyOn(console, 'log').mockImplementation(() => {})];
        try {
          const repo = join(home, 'notes');
          mkdirSync(repo);
          for (let i = 0; i < 8; i++) writeFileSync(join(repo, `note-${i}.md`), `---\ntype: note\ntitle: Note ${i}\n---\n\nSynthetic note ${i}.\n`);
          for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'notes']]) {
            execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
          }
          await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [repo]);
          await body(
            (args = ['--no-embed']) => runSync(engine, [...(args.includes('--all') ? [] : ['--source', 'default']), ...args, '--no-pull'], { ownSignals: true }),
            async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'embed-backfill'"))[0]!.n,
          );
        } finally { quiet.forEach(spy => spy.mockRestore()); await close(); }
      });
      rmSync(home, { recursive: true, force: true });
    };
    const ending = () => ({ code: forceExit.currentExitCode(), signal: forceExit.currentExitSignal() });

    for (const args of [['--no-embed'], ['--all', '--no-embed']]) {
      test(`between files ${args.join('')}: ends by SIGINT, and the next sync finishes with exit 0`, syncing(async sync => {
        const original = importFiles.importFile;
        const spy = spyOn(importFiles, 'importFile').mockImplementation(async (...a) => {
          const result = await original(...a);
          process.emit('SIGINT' as never);
          return result;
        });
        try { await sync(args); } finally { spy.mockRestore(); }
        expect(ending()).toEqual({ code: 130, signal: 'SIGINT' });
        forceExit._resetCliExitVerdictForTests();
        await sync(args);
        expect(ending()).toEqual({ code: 0, signal: null });
      }), 120_000);
    }

    for (const args of [[], ['--all', '--no-embed']]) {
      test(`after the last file ${args.join(' ')}: the finished sync is reported, not an internal error, and queues no paid embedding`, syncing(async (sync, backfills) => {
        const credentials = spyOn(embedPreflight, 'validateEmbeddingCreds').mockImplementation(() => {});
        const plan = spyOn(embedPlan, 'resolveSingleSyncEmbedPlan').mockImplementation(async engine => ({
          stop: false, workerSurface: embedBackfillWorkerSurface(engine), autoDeferEmbeds: true,
        }));
        const tail = spyOn(identityDecisions, 'syncIdentityDecisions').mockImplementation(async () => {
          process.emit('SIGINT' as never);
          throwIfRequestAborted();
          throw new Error('the stop did not reach the running query');
        });
        try { await sync(args); } finally { tail.mockRestore(); plan.mockRestore(); credentials.mockRestore(); }
        expect(ending()).toEqual({ code: 130, signal: 'SIGINT' });
        expect(await backfills()).toBe(0);
      }), 120_000);
    }

    test('after the last file: a failure the stop did not cause still surfaces', syncing(async sync => {
      const tail = spyOn(identityDecisions, 'syncIdentityDecisions').mockImplementation(async () => {
        process.emit('SIGINT' as never);
        throw new Error('synthetic identity failure');
      });
      try { await expect(sync()).rejects.toThrow('synthetic identity failure'); } finally { tail.mockRestore(); }
    }), 120_000);

    test("a worker's sync job leaves the worker's exit alone", syncing(async sync => {
      const original = importFiles.importFile;
      const spy = spyOn(importFiles, 'importFile').mockImplementation(async (...a) => {
        process.emit('SIGINT' as never);
        return original(...a);
      });
      try { await withSubmissionAuthority({ version: 1, kind: 'application' } as never, () => sync(), new AbortController().signal); } finally { spy.mockRestore(); }
      expect(forceExit.currentExitSignal()).toBeNull();
    }), 120_000);
  });
}
