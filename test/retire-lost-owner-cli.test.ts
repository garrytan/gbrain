/**
 * #12976 against the real CLI: a PGLite brain copied to another machine names the old machine as its owner, so every
 * write waits forever. `gbrain sources writer deactivate --retire-lost-owner` ends that: a preview that changes
 * nothing, then ownership for the new machine, the old machine's id refused by the database and at connect, and the
 * waiting writes listed and resubmitted by `gbrain repair failed-writes`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { atTerminal, beforeFence, confirmRetirement, databaseState, doctorChecks, expectNothingBeforeConfirmation, gitCheckout, machineCli as cli, machineFiles, machineOk as ok, movedBrainEngine, startMachineCli } from './helpers/moved-brain.ts';
import { withEnv } from './helpers/with-env.ts';

const RETIRE = ['sources', 'writer', 'deactivate', '--retire-lost-owner'];
const page = (body: string) => `---\ntitle: Example\ntype: note\n---\n\n${body}\n`;
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

const database = (home: string) => join(home, 'db');
async function db<T>(home: string, use: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host' }, async () => {
    const engine = await movedBrainEngine(database(home));
    try { return await use(engine); } finally { await engine.disconnect(); }
  });
}
const pointAt = (home: string, target = home) => writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: database(target) }));
function newHome(): string { const home = mkdtempSync(join(tmpdir(), 'gb-retire-')); homes.push(home); return home; }

/** Machine A with a brain, its checkout and two published pages. */
async function machineA(git = false): Promise<string> {
  const home = newHome();
  mkdirSync(join(home, '.gbrain')); mkdirSync(join(home, 'brain')); pointAt(home);
  if (git) gitCheckout(home);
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
const applyArgs = (command: string) => command.split(' ').slice(1);
/** The printed retirement command, confirmed at a terminal by typing the id the preview named. */
const retire = (home: string, preview: any) => confirmRetirement(home, preview.apply_command, preview.retirement.owners[0].host_id);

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
    expect(preview.retirement.limit).toContain('cannot stop a computer it cannot reach');
    expect(preview.retirement.limit).toContain('Update gbrain on the old computer, or shut that computer down, before you move the brain');

    // Only a person at a terminal confirms: no terminal, a pipe that types the id, --yes, an agent's terminal and a wrong id all change nothing.
    const token = hostId(a).slice(0, 8);
    for (const stdin of [undefined, `${token}\n`]) {
      const unconfirmed = await cli(b, [...applyArgs(preview.apply_command), '--json'], stdin);
      expect(unconfirmed.code).toBe(3);
      expect(JSON.parse(unconfirmed.stdout)).toMatchObject({ code: 'confirmation_required', fix: { next: 'tell_user_to_run', command: expect.stringContaining(preview.apply_command), user_message: expect.stringContaining('cannot stop a computer') } });
    }
    expect((await cli(b, [...applyArgs(preview.apply_command), '--yes'], `${token}\n`)).code).not.toBe(0);
    expect((await atTerminal(b, preview.apply_command, token, { CLAUDECODE: '1' })).code).toBe(3);
    const wrong = await atTerminal(b, preview.apply_command, 'yes');
    expect(wrong).toMatchObject({ code: 3, screen: expect.stringContaining('cannot stop a computer it cannot reach') });
    expect((await db(b, engine => engine.executeRaw("SELECT 1 FROM persistence_brain WHERE retired_hosts<>'{}'")))).toEqual([]);
    expect(await retire(b, preview)).toContain('cannot stop a computer it cannot reach');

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
    // Nor any command that changes the brain without a save: a source it archives or removes, or a fact it withdraws.
    await db(b, engine => engine.executeRaw("INSERT INTO sources(id,name) VALUES('extra','extra')"));
    for (const args of [['sources', 'archive', 'extra'], ['sources', 'remove', 'extra', '--confirm-destructive'], ['sources', 'purge', 'extra', '--confirm-destructive'], ['forget', '1'], ['delete', 'notes/seed', '--purge'], ['sync', '--no-pull'], ['sources', 'writer', 'transfer', 'cancel', 'default', '--expected-epoch', '1']]) {
      const run = await cli(old, [...args, '--json']);
      expect({ args, refused: run.code !== 0 && (run.stdout + run.stderr).includes('owner_retired') }).toEqual({ args, refused: true });
    }
    expect(await db(b, engine => engine.executeRaw("DELETE FROM sources WHERE id='extra' RETURNING archived"))).toEqual([{ archived: false }]);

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

  for (const [name, older, copied] of [['a current brain', false, false], ['a brain older than the fence', true, false], ['a machine cloned with the old id', false, true]] as const)
    test(`until a person confirms, nothing changes in the database, Git or the owner record: ${name}`, async () => {
      const a = await machineA(true), b = moveTo(a, copied);
      expect((await cli(b, ['put', 'notes/waiting', '--wait', '0', '--json'], page('Waiting.'))).code).toBe(10);
      if (older) await db(b, beforeFence);
      const preview = await ok(b, [...RETIRE, ...copied ? ['--copied-identity'] : [], '--dry-run', '--json']);
      const state = async () => ({ files: machineFiles(b), database: await db(b, databaseState) });
      await expectNothingBeforeConfirmation(b, preview.apply_command, hostId(a), state);
      const before = await state();
      await retire(b, preview);
      expect(await state()).not.toEqual(before);
    }, 300_000);

  test('gbrain doctor names the owner and the next step before, during and after the move', async () => {
    const a = await machineA();
    const own = await doctorChecks(a);
    for (const name of ['owner_host_stale', 'lost_caller_writes', 'connection']) expect({ name, status: own[name].status }).toEqual({ name, status: 'ok' });
    const b = moveTo(a);
    expect((await doctorChecks(b)).host_identity_mismatch).toMatchObject({ status: 'warn', message: expect.stringContaining('--retire-lost-owner --dry-run previews taking it over') });

    expect((await cli(b, ['put', 'notes/moved', '--wait', '0', '--json'], page('Waiting.'))).code).toBe(10);
    expect((await cli(b, ['tag', 'notes/seed', 'kept-tag', '--wait', '0', '--json'])).code).toBe(10);
    const during = (await doctorChecks(b)).owner_host_stale;
    expect(during).toMatchObject({ status: 'warn', details: { count: 1, stale: [{ owner_host_id: hostId(a), open_writes: 2 }] } });
    expect(during.message).toContain('gbrain sources writer deactivate --retire-lost-owner --dry-run');
    expect(during.message).not.toContain('quiet for over');

    await retire(b, await ok(b, [...RETIRE, '--dry-run', '--json']));
    const after = await doctorChecks(b);
    expect(after.owner_host_stale.status).toBe('ok');
    expect(after.lost_caller_writes).toMatchObject({ status: 'warn', details: { count: 1, retired_review: 1 }, fix: { argv: expect.arrayContaining(['repair', 'failed-writes']) } });
    expect(after.lost_caller_writes.message).toContain('0 refused by the managed writer guard, 1 waiting for a machine that was retired');
    expect(after.lost_caller_writes.message).toContain('they are kept here');
    expect(after.lost_caller_writes.message).toContain('1 more write(s) a retired machine left are never resubmitted');

    // The old machine on this database: told that it was retired, and never sent to repair a healthy store.
    const old = newHome();
    cpSync(join(a, '.gbrain'), join(old, '.gbrain'), { recursive: true }); pointAt(old, b);
    const refused = await doctorChecks(old);
    expect(refused.connection).toMatchObject({ status: 'fail', details: { reason: 'owner_retired' }, message: expect.stringContaining('no longer owns this brain'), fix: { argv: expect.arrayContaining(['--retire-lost-owner', '--dry-run']) } });
    expect(Object.keys(refused).filter(name => name.startsWith('pglite_') && refused[name].status !== 'ok')).toEqual([]);

    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    const listed = await ok(b, ['repair', 'failed-writes', '--json']);
    await ok(b, applyArgs((listed.results?.[0] ?? listed).apply_command));
    const done = await doctorChecks(b);
    expect(done.lost_caller_writes).toMatchObject({ status: 'ok', details: { count: 0, retired_review: 1 }, message: expect.stringContaining('gbrain repair failed-writes lists each with its content') });
    expect(done.owner_host_stale.status).toBe('ok');
  }, 300_000);

  test('a brain older than the fence is previewed as it is, and the state it printed still applies', async () => {
    const b = moveTo(await machineA());
    const column = "SELECT 1 FROM information_schema.columns WHERE table_name='persistence_brain' AND column_name='retired_hosts'";
    await db(b, beforeFence);
    const preview = await ok(b, [...RETIRE, '--dry-run', '--json']);
    // Neither the preview nor a run nobody confirms brings the database to the new version.
    expect((await cli(b, [...applyArgs(preview.apply_command), '--json'], `${preview.retirement.owners[0].host_id.slice(0, 8)}\n`)).code).toBe(3);
    expect((await atTerminal(b, preview.apply_command, 'no')).code).toBe(3);
    expect(await db(b, async engine => [await engine.executeRaw(column), await engine.getConfig('version')])).toEqual([[], '360']);
    await retire(b, preview);
    expect(await db(b, engine => engine.executeRaw('SELECT cardinality(retired_hosts)::int AS n FROM persistence_brain'))).toEqual([{ n: 2 }]); // the old machine, and the mark that keeps an older gbrain out
  }, 180_000);

  test('a copied machine id is refused by name, and --copied-identity gives this machine its own', async () => {
    const a = await machineA();
    const b = moveTo(a, true);
    const same = await cli(b, [...RETIRE, '--dry-run', '--json']);
    expect(same.code).not.toBe(0);
    expect(same.stdout + same.stderr).toContain('--copied-identity');
    const preview = await ok(b, [...RETIRE, '--copied-identity', '--dry-run', '--json']);
    expect(hostId(b)).toBe(hostId(a));
    await retire(b, preview);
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
    await retire(b, await ok(b, [...RETIRE, '--dry-run', '--json']));
    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    await ok(b, ['put', 'notes/on-b', '--json'], page('On B.'));
    await ok(b, ['sources', 'writer', 'lock', '--json']);
    const back = newHome();
    cpSync(b, back, { recursive: true }); pointAt(back);
    cpSync(join(a, '.gbrain', 'persistence', 'host.json'), join(back, '.gbrain', 'persistence', 'host.json'));
    expect((await cli(back, ['put', 'notes/back', '--json'], page('Back.'))).stderr).toContain('--retire-lost-owner');
    // The retired machine can lift a lock the other one had set, as the takeover asks; it stays refused otherwise.
    expect((await ok(back, [...RETIRE, '--dry-run', '--json'])).blockers).toMatchObject([{ kind: 'writer_admin_lock', exit: 'gbrain sources writer unlock' }]);
    expect((await cli(back, ['sources', 'writer', 'lock', '--json'])).stderr).toContain('--retire-lost-owner');
    expect(await ok(back, ['sources', 'writer', 'unlock', '--json'])).toMatchObject({ changed: true });
    await retire(back, await ok(back, [...RETIRE, '--dry-run', '--json']));
    await ok(back, ['sources', 'set-path', 'default', join(back, 'brain')]);
    await ok(back, ['put', 'notes/back', '--json'], page('Back.'));
    expect(existsSync(join(back, 'brain', 'notes', 'back.md'))).toBe(true);
  }, 240_000);

  test('a crash before the old markers are cleaned up, and one in the middle of the resubmission, both rerun safely', async () => {
    const a = await machineA();
    const b = moveTo(a);
    const slugs = Array.from({ length: 5 }, (_, n) => `notes/r${n}`);
    for (const slug of slugs) expect((await cli(b, ['put', slug, '--wait', '0', '--json'], page(`Body of ${slug}.`))).code).toBe(10);
    const markers = readdirSync(join(b, 'brain')).filter(name => name.startsWith('.gbrain-owner')).map(name => join(b, 'brain', name));
    expect(markers.length).toBeGreaterThan(0);
    const bytes = markers.map(path => readFileSync(path));
    await retire(b, await ok(b, [...RETIRE, '--dry-run', '--json']));
    // The state a machine that died right after the database committed leaves: the old owner's markers still in the folder.
    markers.forEach((path, n) => writeFileSync(path, bytes[n]));
    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);

    const listed = await ok(b, ['repair', 'failed-writes', '--json']);
    const apply = applyArgs((listed.results?.[0] ?? listed).apply_command);
    const crashed = startMachineCli(b, apply, undefined, { point: 'publication:after_commit', signal: 'SIGKILL', nth: 3 });
    await crashed.done;
    const landed = await db(b, engine => engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'notes/r%'"));
    expect(landed[0].n).toBeGreaterThan(0);
    expect(landed[0].n).toBeLessThan(5);
    const again = await ok(b, ['repair', 'failed-writes', '--json']);
    await ok(b, applyArgs((again.results?.[0] ?? again).apply_command));
    for (const slug of slugs) expect(readFileSync(join(b, 'brain', `${slug}.md`), 'utf8')).toContain(`Body of ${slug}.`);
    expect(await db(b, engine => engine.executeRaw("SELECT slug, count(*)::int AS n FROM persistence_requests WHERE state='committed' AND slug LIKE 'notes/r%' GROUP BY slug ORDER BY slug")))
      .toEqual(slugs.map(slug => ({ slug, n: 1 })));
    expect(((await ok(b, ['repair', 'failed-writes', '--json'])).results?.[0]?.listing ?? []).filter((entry: any) => entry.class === 'replay')).toEqual([]);
  }, 300_000);

  test('a machine killed right after the retirement committed leaves the old markers, and the next commands finish the takeover', async () => {
    const a = await machineA();
    const b = moveTo(a);
    expect((await cli(b, ['put', 'notes/waiting', '--wait', '0', '--json'], page('Waiting body.'))).code).toBe(10);
    const preview = await ok(b, [...RETIRE, '--dry-run', '--json']);
    const markers = () => readdirSync(join(b, 'brain')).filter(name => name.startsWith('.gbrain-owner'));
    expect(markers()).not.toEqual([]);
    const killed = await atTerminal(b, preview.apply_command, hostId(a).slice(0, 8), {}, { point: 'deactivate:committed', signal: 'SIGKILL' });
    expect(killed.code).not.toBe(0);
    // Killed for real, between the two: the brain has retired the old machine and its markers are still in the folder.
    expect(markers()).not.toEqual([]);
    const after = await db(b, async engine => ({ hosts: await engine.executeRaw('SELECT retired_hosts::text[] AS hosts FROM persistence_brain'),
      write: await engine.executeRaw("SELECT state, error_code FROM persistence_requests WHERE slug='notes/waiting'") }));
    expect(after).toEqual({ hosts: [{ hosts: ['00000000-0000-0000-0000-000000000000', hostId(a)] }], write: [{ state: 'failed', error_code: 'owner_retired' }] });

    const again = await atTerminal(b, preview.apply_command, hostId(a).slice(0, 8));
    expect(again.code).not.toBe(0);
    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    expect(markers()).toEqual([]);
    const listed = await ok(b, ['repair', 'failed-writes', '--json']);
    await ok(b, applyArgs((listed.results?.[0] ?? listed).apply_command));
    expect(readFileSync(join(b, 'brain', 'notes', 'waiting.md'), 'utf8')).toContain('Waiting body.');
    expect(await db(b, engine => engine.executeRaw("SELECT count(*)::int AS n FROM persistence_requests WHERE slug='notes/waiting' AND state='committed'"))).toEqual([{ n: 1 }]);
    await ok(b, ['put', 'notes/later', '--json'], page('Later body.'));
  }, 300_000);

  test('a source in a subfolder of a copied Git checkout is writable once its path is set', async () => {
    const a = newHome();
    for (const dir of ['.gbrain', 'repo/notes']) mkdirSync(join(a, dir), { recursive: true });
    pointAt(a);
    writeFileSync(join(a, 'repo', 'notes', 'first.md'), page('First.'));
    const git = (...args: string[]) => execFileSync('git', ['-C', join(a, 'repo'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'first');
    await db(a, async engine => { await engine.initSchema(); await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [join(a, 'repo', 'notes')]); });
    await ok(a, ['put', 'seed', '--json'], page('Seed.'));
    const b = moveTo(a);
    await retire(b, await ok(b, [...RETIRE, '--dry-run', '--json']));
    await ok(b, ['sources', 'set-path', 'default', join(b, 'repo', 'notes')]);
    await ok(b, ['put', 'later', '--json'], page('Later.'));
    expect(readFileSync(join(b, 'repo', 'notes', 'later.md'), 'utf8')).toContain('Later.');
  }, 180_000);

  test.skipIf(process.getuid?.() === 0)('old markers in a folder that cannot be changed are reported, and cleared once it can', async () => {
    const a = await machineA();
    const b = moveTo(a);
    expect((await cli(b, ['put', 'notes/waiting', '--wait', '0', '--json'], page('Waiting body.'))).code).toBe(10);
    const folder = join(b, 'brain');
    const markers = () => readdirSync(folder).filter(name => name.startsWith('.gbrain-owner'));
    const before = markers();
    expect(before).not.toEqual([]);
    await retire(b, await ok(b, [...RETIRE, '--dry-run', '--json']));
    chmodSync(folder, 0o555);
    try {
      const moved = await cli(b, ['sources', 'set-path', 'default', folder]);
      expect({ code: moved.code, markers: markers() }).toEqual({ code: 0, markers: before });
      for (const name of before) expect(moved.stderr).toContain(join(folder, name));
      expect(moved.stderr).toContain('run this command again');
      expect((await cli(b, ['put', 'notes/later', '--json'], page('Later body.'))).stdout).toContain('recovery_required');
      expect(await db(b, engine => engine.executeRaw("SELECT state, error_code FROM persistence_requests WHERE slug='notes/waiting'"))).toEqual([{ state: 'failed', error_code: 'owner_retired' }]);
    } finally { chmodSync(folder, 0o755); }
    const again = await cli(b, ['sources', 'set-path', 'default', folder]);
    expect({ code: again.code, warned: again.stderr.includes('ownership marker') }).toEqual({ code: 0, warned: false });
    expect(markers()).toEqual([]);
    const listed = await ok(b, ['repair', 'failed-writes', '--json']);
    await ok(b, applyArgs((listed.results?.[0] ?? listed).apply_command));
    expect(readFileSync(join(folder, 'notes', 'waiting.md'), 'utf8')).toContain('Waiting body.');
    await ok(b, ['put', 'notes/later', '--json'], page('Later body.'));
    expect(await db(b, engine => engine.executeRaw("SELECT count(*)::int AS n FROM persistence_requests WHERE slug='notes/waiting' AND state='committed'"))).toEqual([{ n: 1 }]);
  }, 300_000);

  test('gbrain serve on the new machine saves pages after the retirement, and refuses to start for the old machine', async () => {
    const a = await machineA();
    const b = moveTo(a);
    const doctor = await cli(b, ['doctor', '--only', 'owner_host_stale', '--json']);
    expect(doctor.code).toBeLessThan(2);
    await cli(b, ['put', 'notes/early', '--wait', '0', '--json'], page('Early.'));
    expect((await cli(b, ['doctor', '--only', 'owner_host_stale', '--json'])).stdout).toContain('--retire-lost-owner --dry-run');
    await retire(b, await ok(b, [...RETIRE, '--dry-run', '--json']));
    await ok(b, ['sources', 'set-path', 'default', join(b, 'brain')]);
    const calls = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }, { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'put_page', arguments: { slug: 'notes/served', content: page('Served.'), wait_ms: 20000 } } }].map(call => `${JSON.stringify(call)}\n`).join('');
    const old = newHome();
    cpSync(join(a, '.gbrain'), join(old, '.gbrain'), { recursive: true }); pointAt(old, b);
    const refused = await cli(old, ['serve'], calls);
    expect(refused.stdout + refused.stderr).toContain('owner_retired');
    expect(existsSync(join(b, 'brain', 'notes', 'served.md'))).toBe(false);
    const served = await cli(b, ['serve'], calls);
    expect(served.stdout).toContain('"id":2');
    expect(readFileSync(join(b, 'brain', 'notes', 'served.md'), 'utf8')).toContain('Served.');
  }, 300_000);
});
