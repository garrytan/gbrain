/**
 * #14386: a real `gbrain autopilot` daemon that runs its cycle in its own process (PGLite, or Postgres with --inline) writes
 * regular progress lines to stdout, the stream launchd, systemd and cron store as autopilot.log. Before this they went
 * only to stderr, so a first import of many files looked like a daemon that did nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAutopilotHeartbeat } from '../../src/core/autopilot-heartbeat.ts';
import { runCli } from '../helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import { pathologicalArms } from './harness.ts';

const CLI = join(import.meta.dir, '..', '..', 'src', 'cli.ts');
const FILES = 400;

const BRAINS = [
  { managed: false, step: 'import\\.files' },
  { managed: true, step: 'cycle\\.sync' },
];

for (const { backend, databaseUrl, managed, step } of pathologicalArms().flatMap(arm => BRAINS.map(brain => ({ ...arm, ...brain })))) {
  describe(`autopilot progress in its log (${backend}, ${managed ? 'managed writes, as gbrain init sets up' : 'no managed writes'})`, () => {
    let db: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | null = null;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-log-'));
    const notes = join(home, 'notes');

    beforeAll(async () => {
      db = databaseUrl ? await isolatedPersistencePostgres(databaseUrl) : null;
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      if (!managed) {
        const target = db ? { engine: 'postgres', database_url: db.databaseUrl } : { engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') };
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...target, embedding_disabled: true, self_upgrade: { mode: 'off' } }));
      }
      if (managed) {
        // An empty database: init sets up managed writes only on a new brain.
        for (const sql of db ? ['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public'] : []) await db!.engine.executeRaw(sql);
        const init = await runCli(['init', ...(db ? ['--url', db.databaseUrl] : ['--pglite']), '--no-embedding', '--non-interactive'], { home, timeoutMs: 120_000 });
        expect(init.exitCode, init.stderr).toBe(0);
      }
      mkdirSync(notes);
      for (let i = 0; i < FILES; i++) writeFileSync(join(notes, `note-${i}.md`), `---\ntitle: Note ${i}\ntype: note\n---\n\n# Note ${i}\n\nMade-up text ${i}.\n`);
      execFileSync('git', ['-C', notes, 'init', '-q']);
      execFileSync('git', ['-C', notes, 'add', '-A']);
      execFileSync('git', ['-C', notes, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'notes']);
      const added = await runCli(['sources', 'add', 'notes', '--path', notes], { home, timeoutMs: 120_000 });
      expect(added.exitCode, added.stderr).toBe(0);
    }, 180_000);
    afterAll(async () => { await db?.close(); rmSync(home, { recursive: true, force: true }); });

    test(`a first import of ${FILES} files is reported in the log, count and all`, async () => {
      // Keyless: the e2e lanes keep real provider keys, and with them this cycle runs paid model phases over every file.
      const env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_BANNER: '1', GBRAIN_TEST_AUTOPILOT_REPORT_MS: '100' });
      const daemon = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'autopilot', '--inline', '--repo', notes], env, stdin: 'ignore', stdout: Bun.file(join(home, 'autopilot.log')), stderr: Bun.file(join(home, 'autopilot.err')) });
      const read = (name: string) => readFileSync(join(home, name), 'utf8');
      try {
        const beats = new Set<string>();
        for (let i = 0; i < 2_400 && daemon.exitCode === null && !read('autopilot.log').includes('[cycle-inline'); i++) {
          const beat = readAutopilotHeartbeat(join(home, '.gbrain', 'autopilot.heartbeat.json'));
          if (beat?.pid === daemon.pid && beat.phase === 'cycle') beats.add(beat.written_at);
          await Bun.sleep(50);
        }
        const log = read('autopilot.log');
        expect(log, read('autopilot.err').slice(-3_000)).toContain('[cycle-inline');
        const counts = [...log.matchAll(new RegExp(`Z \\[autopilot\\] working: ${step} (\\d+)/${FILES} \\(\\d+%\\)`, 'g'))].map(m => Number(m[1]));
        expect(counts.length, log).toBeGreaterThanOrEqual(3);
        expect(counts.at(-1)!).toBeGreaterThan(counts[0]!);
        expect(beats.size, 'the heartbeat --status reads is refreshed while the cycle works').toBeGreaterThanOrEqual(3);
      } finally {
        daemon.kill('SIGTERM');
        const killer = setTimeout(() => daemon.kill('SIGKILL'), 60_000);
        await daemon.exited; clearTimeout(killer);
      }
    }, 240_000);
  });
}
