/**
 * #12976 against the real CLI: a PGLite brain copied to another machine names the old machine as its owner, so every
 * write waits forever. `gbrain sources writer deactivate --retire-lost-owner` ends that: a preview that changes
 * nothing, then ownership for the new machine, the old machine's id refused by the database and at connect, and the
 * waiting writes listed and resubmitted by `gbrain repair failed-writes`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { suppressConnectRootRefresh } from '../src/core/persistence/filesystem-guard.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '../src/cli.ts');
const RETIRE = ['sources', 'writer', 'deactivate', '--retire-lost-owner'];
const page = (body: string) => `---\ntitle: Example\ntype: note\n---\n\n${body}\n`;
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

async function cli(home: string, args: string[], stdin?: string) {
  const env: Record<string, string | undefined> = { ...process.env, GBRAIN_HOME: home, HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_ACCEPT_PENDING', 'GBRAIN_WRITE_WAIT_MS', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'GEMINI_API_KEY']) delete env[name];
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: home, env, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 90_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  } finally { clearTimeout(watchdog); }
}
async function ok(home: string, args: string[], stdin?: string): Promise<any> {
  const run = await cli(home, args, stdin);
  expect({ args, code: run.code, stderr: run.code ? run.stderr + run.stdout : '' }).toEqual({ args, code: 0, stderr: '' });
  try { return JSON.parse(run.stdout); } catch { return run.stdout; }
}
const database = (home: string) => join(home, 'db');
async function db<T>(home: string, use: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host' }, async () => {
    const engine = new PGLiteEngine();
    suppressConnectRootRefresh(engine);
    await engine.connect({ engine: 'pglite', database_path: database(home) });
    try { return await use(engine); } finally { await engine.disconnect(); }
  });
}
const pointAt = (home: string, target = home) => writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: database(target) }));
function newHome(): string { const home = mkdtempSync(join(tmpdir(), 'gb-retire-')); homes.push(home); return home; }

/** Machine A with a brain, its checkout and two published pages. */
async function machineA(): Promise<string> {
  const home = newHome();
  mkdirSync(join(home, '.gbrain')); mkdirSync(join(home, 'brain')); pointAt(home);
  await db(home, async engine => { await engine.initSchema(); await engine.setConfig('sync.repo_path', join(home, 'brain')); });
  await ok(home, ['put', 'notes/seed', '--json'], page('Seed body.'));
  await ok(home, ['put', 'notes/changed', '--json'], page('First body.'));
  return home;
}
/** The brain copied to a new machine; its host identity does not come along unless `identity`. */
function moveTo(from: string, identity = false): string {
  const home = newHome();
  cpSync(from, home, { recursive: true });
  if (!identity) rmSync(join(home, '.gbrain', 'persistence', 'host.json'));
  pointAt(home);
  return home;
}
const hostId = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', 'host.json'), 'utf8')).id as string;
function files(root: string, at = root): Record<string, string> {
  return Object.assign({}, ...readdirSync(at, { withFileTypes: true }).map(entry => entry.isDirectory() ? files(root, join(at, entry.name))
    : { [relative(root, join(at, entry.name))]: `${statSync(join(at, entry.name)).size}` }));
}
/** The printed command, with the owner's confirmation added when it retires a machine. */
const applyArgs = (command: string) => [...command.split(' ').slice(1), ...(command.includes('--retire-lost-owner') ? ['--confirm-owner-stopped'] : [])];

describe('#12976 --retire-lost-owner', () => {
  test('a moved brain is retired once, its waiting writes are resubmitted, and the old machine is refused', async () => {
    const a = await machineA();
    const b = moveTo(a);
    for (const args of [['put', 'notes/moved'], ['put', 'notes/changed']]) {
      const pending = await cli(b, [...args, '--wait', '0', '--json'], page(`Waiting ${args[1]}.`));
      expect(pending.code).toBe(10);
    }
    expect((await cli(b, ['tag', 'notes/seed', 'kept-tag', '--wait', '0', '--json'])).code).toBe(10);
    // The page moves on without the journal after the save was made, as a classic import would leave it.
    await db(b, engine => engine.executeRaw("UPDATE persistence_requests SET created_at=created_at-interval '1 hour' WHERE slug='notes/changed' AND state='queued'"));

    const preview = await ok(b, [...RETIRE, '--dry-run', '--json']);
    expect(preview).toMatchObject({ dry_run: true, blockers: [], retirement: { owners: [{ host_id: hostId(a), source_ids: ['default'] }], writes: { waiting: 3, half_finished: 0 } } });
    expect(preview.retirement.owners[0].last_active).toBeTruthy();
    expect(preview.retirement).toMatchObject({ limit: expect.stringContaining('cannot stop a computer it cannot reach'), confirmation: { flag: '--confirm-owner-stopped' } });
    expect(preview.apply_command).not.toContain('--confirm-owner-stopped');

    const unconfirmed = await cli(b, [...preview.apply_command.split(' ').slice(1), '--json']);
    expect(unconfirmed.code).toBe(3);
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({ code: 'confirmation_required', fix: { next: 'ask_user', user_message: expect.stringContaining('cannot stop a computer') } });
    expect((await cli(b, [...preview.apply_command.split(' ').slice(1), '--yes'])).code).not.toBe(0);
    expect((await db(b, engine => engine.executeRaw("SELECT 1 FROM persistence_brain WHERE retired_hosts<>'{}'")))).toEqual([]);
    expect((await ok(b, applyArgs(preview.apply_command))).retirement.limit).toContain('cannot stop a computer it cannot reach');

    // The old machine's identity on this database: refused in the gap before the new machine claims, and after it.
    const old = newHome();
    cpSync(join(a, '.gbrain'), join(old, '.gbrain'), { recursive: true }); pointAt(old, b);
    const refused = async (slug: string) => {
      const run = await cli(old, ['put', slug, '--wait', '5', '--json'], page('Stale.'));
      expect(run.code).not.toBe(0);
      expect(run.stdout + run.stderr).toContain('owner_retired');
      expect(existsSync(join(b, 'brain', `${slug}.md`)) || existsSync(join(a, 'brain', `${slug}.md`))).toBe(false);
    };
    await refused('notes/stale-gap');

    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    expect(await db(b, engine => engine.getConfig('sync.repo_path'))).toBe(join(b, 'brain'));
    const listed = await ok(b, ['repair', 'failed-writes', '--json']);
    const listing = (listed.results?.[0] ?? listed).listing as Array<{ item: string; class: string; write?: any }>;
    expect(listing.map(entry => `${entry.item.split(' ').slice(0, 2).join(' ')} ${entry.class}`)).toEqual([
      'default:notes/moved put_page replay', 'default:notes/changed put_page page_changed', 'default:notes/seed add_tag review']);
    expect(listing[1].write.content.content).toContain('Waiting notes/changed.');
    expect(listing[2].write).toMatchObject({ content: { tag: 'kept-tag' }, principal: { kind: 'local_cli' } });
    await ok(b, applyArgs((listed.results?.[0] ?? listed).apply_command));
    expect(readFileSync(join(b, 'brain', 'notes', 'moved.md'), 'utf8')).toContain('Waiting notes/moved.');
    expect(readFileSync(join(b, 'brain', 'notes', 'changed.md'), 'utf8')).toContain('First body.');
    await ok(b, ['put', 'notes/new-owner', '--json'], page('New owner.'));
    await refused('notes/stale-claimed');

    expect(existsSync(join(a, 'brain', 'notes', 'moved.md'))).toBe(false);
    const again = await ok(b, ['repair', 'failed-writes', '--json']);
    expect(((again.results?.[0] ?? again).listing as any[]).map(entry => entry.class)).toEqual(['already_written', 'page_changed', 'review']);
  }, 300_000);

  test('the preview leaves a fresh home, the database and the identity unchanged', async () => {
    const b = moveTo(await machineA());
    rmSync(join(b, '.gbrain', 'persistence'), { recursive: true });
    const before = files(join(b, '.gbrain'));
    const preview = await ok(b, [...RETIRE, '--dry-run', '--json']);
    expect(preview.retirement.owners).toHaveLength(1);
    expect(files(join(b, '.gbrain'))).toEqual(before);
    expect(files(join(b, 'brain'))['.gbrain-owner.json']).toBeDefined();
  }, 120_000);

  test('a brain older than the fence is previewed as it is, and the state it printed still applies', async () => {
    const b = moveTo(await machineA());
    const column = "SELECT 1 FROM information_schema.columns WHERE table_name='persistence_brain' AND column_name='retired_hosts'";
    await db(b, async engine => {
      await engine.executeRaw('DROP FUNCTION gbrain_guard_retired_owner() CASCADE');
      await engine.executeRaw('ALTER TABLE persistence_brain DROP COLUMN retired_hosts');
      await engine.setConfig('version', '359');
    });
    const preview = await ok(b, [...RETIRE, '--dry-run', '--json']);
    expect(await db(b, async engine => [await engine.executeRaw(column), await engine.getConfig('version')])).toEqual([[], '359']);
    await ok(b, applyArgs(preview.apply_command));
    expect(await db(b, engine => engine.executeRaw('SELECT cardinality(retired_hosts)::int AS n FROM persistence_brain'))).toEqual([{ n: 1 }]);
  }, 180_000);

  test('a copied machine id is refused by name, and --copied-identity gives this machine its own', async () => {
    const a = await machineA();
    const b = moveTo(a, true);
    const same = await cli(b, [...RETIRE, '--dry-run', '--json']);
    expect(same.code).not.toBe(0);
    expect(same.stdout + same.stderr).toContain('--copied-identity');
    const preview = await ok(b, [...RETIRE, '--copied-identity', '--dry-run', '--json']);
    expect(hostId(b)).toBe(hostId(a));
    await ok(b, applyArgs(preview.apply_command));
    expect(hostId(b)).not.toBe(hostId(a));
    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    await ok(b, ['put', 'notes/clone', '--json'], page('Clone.'));
    expect(existsSync(join(b, 'brain', 'notes', 'clone.md'))).toBe(true);
    const clone = newHome();
    cpSync(join(a, '.gbrain'), join(clone, '.gbrain'), { recursive: true }); pointAt(clone, b);
    const run = await cli(clone, ['put', 'notes/two-machines', '--wait', '5', '--json'], page('Second.'));
    expect(run.code).not.toBe(0);
    expect(run.stdout + run.stderr).toContain('owner_retired');
  }, 240_000);

  test('a brain moved back is taken back by the same command', async () => {
    const a = await machineA();
    const b = moveTo(a);
    await ok(b, applyArgs((await ok(b, [...RETIRE, '--dry-run', '--json'])).apply_command));
    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    await ok(b, ['put', 'notes/on-b', '--json'], page('On B.'));
    const back = newHome();
    cpSync(b, back, { recursive: true }); pointAt(back);
    cpSync(join(a, '.gbrain', 'persistence', 'host.json'), join(back, '.gbrain', 'persistence', 'host.json'));
    expect((await cli(back, ['put', 'notes/back', '--json'], page('Back.'))).stderr).toContain('--retire-lost-owner');
    await ok(back, applyArgs((await ok(back, [...RETIRE, '--dry-run', '--json'])).apply_command));
    await ok(back, ['sources', 'set-path', 'default', join(back, 'brain')]);
    await ok(back, ['put', 'notes/back', '--json'], page('Back.'));
    expect(existsSync(join(back, 'brain', 'notes', 'back.md'))).toBe(true);
  }, 240_000);
});
