/**
 * #14386: a real `gbrain autopilot` daemon that freezes in its own process (PGLite, or Postgres with --inline) ends itself,
 * so launchd or systemd starts it again. After three freezes at the same step the next start stays off, says so in
 * `gbrain autopilot --status` and `gbrain doctor` (which it lets open a PGLite brain), and after `gbrain autopilot resume` it ends for a fresh start.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import { pathologicalArms } from './harness.ts';

const ROOT = join(import.meta.dir, '..', '..');
const FILES = 400;

for (const { backend, databaseUrl } of pathologicalArms()) {
  describe(`autopilot that freezes (${backend})`, () => {
    let db: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | null = null;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-stop-'));
    const notes = join(home, 'notes');
    const read = (name: string) => readFileSync(join(home, name), 'utf8');

    beforeAll(async () => {
      db = databaseUrl ? await isolatedPersistencePostgres(databaseUrl) : null;
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      const target = db ? { engine: 'postgres', database_url: db.databaseUrl } : { engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') };
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...target, embedding_disabled: true, self_upgrade: { mode: 'off' } }));
      mkdirSync(notes);
      for (let i = 0; i < FILES; i++) writeFileSync(join(notes, `note-${i}.md`), `---\ntitle: Note ${i}\ntype: note\n---\n\n# Note ${i}\n\nMade-up text ${i}.\n`);
      execFileSync('git', ['-C', notes, 'init', '-q']);
      execFileSync('git', ['-C', notes, 'add', '-A']);
      execFileSync('git', ['-C', notes, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'notes']);
      const added = await runCli(['sources', 'add', 'notes', '--path', notes], { home, timeoutMs: 120_000 });
      expect(added.exitCode, added.stderr).toBe(0);
    }, 180_000);
    afterAll(async () => { await db?.close(); rmSync(home, { recursive: true, force: true }); });

    function start(log: string, freezeAfter: number) {
      // Keyless: the e2e lanes keep real provider keys, and with them this cycle runs paid model phases over every file.
      const env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_BANNER: '1', GBRAIN_TEST_AUTOPILOT_REPORT_MS: '100', TEST_FREEZE_AFTER: String(freezeAfter) });
      return Bun.spawn({ cmd: [process.execPath, '--no-env-file', '--preload', join(ROOT, 'test', 'fixtures', 'autopilot-freeze-preload.ts'), join(ROOT, 'src', 'cli.ts'), 'autopilot', '--inline', '--interval', '2', '--repo', notes],
        env, stdin: 'ignore', stdout: Bun.file(join(home, log)), stderr: Bun.file(join(home, 'autopilot.err')) });
    }
    async function ended(daemon: Bun.Subprocess, orElse: 'SIGTERM' | 'SIGKILL'): Promise<void> {
      const killer = setTimeout(() => daemon.kill(orElse), 60_000);
      await daemon.exited; clearTimeout(killer);
    }
    async function until(log: string, text: string, daemon: Bun.Subprocess): Promise<void> {
      for (let i = 0; i < 2_400 && daemon.exitCode === null && !read(log).includes(text); i++) await Bun.sleep(50);
      expect(read(log), read('autopilot.err').slice(-3_000)).toContain(text);
    }

    test('is ended each time, stays off after the third, says so, and finishes the import once resumed', async () => {
      for (let run = 1; run <= 3; run++) {
        const daemon = start(`run-${run}.log`, 60);
        await ended(daemon, 'SIGTERM');
        expect(daemon.signalCode, read(`run-${run}.log`) + read('autopilot.err').slice(-3_000)).toBe('SIGKILL');
        expect(read(`run-${run}.log`)).toMatch(/\[autopilot\] frozen at import\.files \d+\/\d+ .*Ending this process/);
        if (!db) continue;
        // The ended process still holds its cycle lock on Postgres, so the next start skips its first cycles. They must not clear the count.
        // After the third freeze the next start stays off instead; that is checked below.
        if (run < 3) {
          const waiting = start(`waiting-${run}.log`, 0);
          try { await until(`waiting-${run}.log`, '[cycle-inline skipped]', waiting); } finally { waiting.kill('SIGTERM'); await ended(waiting, 'SIGKILL'); }
        }
        await db.engine.executeRaw('DELETE FROM gbrain_cycle_locks');
      }
      const daemon = start('off.log', 0);
      try {
        await until('off.log', '[autopilot] off: autopilot turned itself off', daemon);
        const status = await runCli(['autopilot', '--status'], { home, timeoutMs: 60_000 });
        expect(status.stdout).toContain('froze 3 times in a row at the step import.files');
        expect(status.stdout).toContain('gbrain autopilot resume');
        const doctor = await runCli(['doctor', '--only', 'unattended_maintenance', '--json'], { home, timeoutMs: 120_000 });
        const check = JSON.parse(doctor.stdout).checks.find((c: { name: string }) => c.name === 'unattended_maintenance');
        expect(check, doctor.stderr).toMatchObject({ status: 'warn', details: { state: 'autopilot_stopped' }, fix: { next: 'run' } });
        expect(check.fix.argv.slice(0, 3)).toEqual(['gbrain', 'autopilot', 'resume']);
        expect(check.message).toContain('froze 3 times in a row at the step import.files');
        expect(read('off.log')).not.toContain('working:');

        const resumed = await runCli(check.fix.argv.slice(1), { home, timeoutMs: 60_000 });
        expect(resumed.exitCode, resumed.stderr).toBe(0);
        await ended(daemon, 'SIGKILL');
        expect(daemon.exitCode, read('off.log')).toBe(0);
        expect(read('off.log')).toContain('[autopilot] resumed: this process ends now');
        const fresh = start('fresh.log', 0);
        try { await until('fresh.log', '[cycle-inline', fresh); } finally { fresh.kill('SIGTERM'); await ended(fresh, 'SIGKILL'); }
      } finally {
        daemon.kill('SIGKILL');
        await daemon.exited;
      }
      const listed = await runCli(['list', '--limit', String(FILES + 100), '--source', 'notes', '--json'], { home, timeoutMs: 60_000 });
      expect(listed.stdout.match(/note-\d+"/g)?.length, listed.stdout.slice(0, 500) + listed.stderr).toBeGreaterThanOrEqual(FILES);
    }, 420_000);
  });
}
