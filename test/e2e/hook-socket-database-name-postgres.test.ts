/**
 * A real `gbrain serve` started with GBRAIN_DATABASE_URL and a real `gbrain hook session-start` that reads the same
 * Postgres database from config.json, there with a connection option in the URL: the session gets its context.
 * The names themselves are pinned without a database in test/hook-socket-database-name.test.ts. Runs when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const CLI = ['--no-env-file', 'run', 'src/cli.ts'];

describe.skipIf(!DATABASE_URL)('the session-start hook and a serve that spell one database differently (postgres)', () => {
  let home: string;
  let env: Record<string, string>;
  let serveUrl: string;
  let hookUrl: string;
  let close: (() => Promise<void>) | undefined;
  let serve: ChildProcess | null = null;

  async function sessionStart(extra: Record<string, string> = {}): Promise<string> {
    const hook = Bun.spawn(['bun', ...CLI, 'hook', 'session-start'], {
      cwd: process.cwd(), env: { ...env, ...extra }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
    });
    hook.stdin.write(JSON.stringify({ session_id: `first-help-${Object.keys(extra).length}`, source: 'startup', cwd: home }));
    await hook.stdin.end();
    const [out, code] = await Promise.all([new Response(hook.stdout).text(), hook.exited]);
    expect(code).toBe(0);
    return out;
  }

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-hook-name-'));
    const isolated = await isolatedPersistencePostgres(DATABASE_URL!);
    close = isolated.close;
    serveUrl = isolated.databaseUrl;
    hookUrl = `${serveUrl}${serveUrl.includes('?') ? '&' : '?'}prepare=false`;
    await isolated.engine.disconnect();
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: hookUrl, embedding_disabled: true }));
    env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_ENGINE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' });
    let log = '';
    serve = spawn('bun', [...CLI, 'serve'], { cwd: process.cwd(), env: { ...env, GBRAIN_DATABASE_URL: serveUrl }, stdio: ['pipe', 'ignore', 'pipe'] });
    serve.stderr!.on('data', data => { log += String(data); });
    for (let i = 0; i < 240 && !log.includes('Starting GBrain MCP server'); i++) await Bun.sleep(250);
    expect(log).toContain('Starting GBrain MCP server');
  }, 240_000);

  afterAll(async () => {
    if (serve && serve.exitCode === null) {
      const gone = new Promise(resolve => serve!.once('exit', resolve));
      serve.kill('SIGTERM');
      const deadline = setTimeout(() => serve!.kill('SIGKILL'), 5_000);
      await gone;
      clearTimeout(deadline);
    }
    await close?.();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test('the hook with only config.json is answered like the hook that has the URL of the serve', async () => {
    expect(hookUrl).not.toBe(serveUrl);
    let same = '';
    for (let i = 0; i < 40 && !same.trim(); i++) { same = await sessionStart({ GBRAIN_DATABASE_URL: serveUrl }); if (!same.trim()) await Bun.sleep(250); }
    expect(same.trim()).not.toBe('');
    expect((await sessionStart()).trim()).toBe(same.trim());
  }, 60_000);
});
