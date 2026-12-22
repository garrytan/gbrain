/**
 * #12976 with several machines on one Postgres brain, each a home of its own running the real CLI: the lost owner is
 * retired by a person at a terminal, only its checkout is released, the database refuses it from then on, this machine
 * claims the source and recovers the waiting writes, and a transfer from the current owner lets the old machine back in.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { atTerminal, beforeFence, confirmRetirement, databaseState, doctorChecks, expectNothingBeforeConfirmation, gitCheckout, machineCli as cli, machineFiles, machineOk as ok, startMachineCli } from '../helpers/moved-brain.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const RETIRE = ['sources', 'writer', 'deactivate', '--retire-lost-owner'];
const page = (body: string) => `---\ntitle: Example\ntype: note\n---\n\n${body}\n`;
const homes: string[] = [];
let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>>, engine: PostgresEngine;

function machine(name: string): string {
  const home = mkdtempSync(join(tmpdir(), `gb-pgm-${name}-`)); homes.push(home);
  mkdirSync(join(home, '.gbrain')); mkdirSync(join(home, 'brain'));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: brain.databaseUrl, embedding_disabled: true }));
  return home;
}
const hostId = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', 'host.json'), 'utf8')).id as string;
const put = (home: string, slug: string, body: string, source = 'default', wait = '20') => cli(home, ['put', slug, '--source', source, '--wait', wait, '--json'], page(body));
/** A writer administration command, with the state its status reads. */
async function admin(home: string, intent: string, args: string[]): Promise<any> {
  const { admin_state } = await ok(home, ['sources', 'writer', 'status', '--json']);
  return ok(home, ['sources', 'writer', ...args, '--admin-intent', intent, '--expected-state', admin_state, '--json']);
}
const claim = (home: string, source: string) => admin(home, 'writer_claim', ['claim', source, '--path', join(home, 'brain')]);
const page_ = async (slug: string) => (await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE slug=$1 AND deleted_at IS NULL", [slug])).map(row => row.body.trim());

/** Ends every connection of a frozen process that has a transaction open: idle in it, or waiting for a lock another of them holds. */
async function dropOpenTransactions(pid: number) {
  while ((await engine.executeRaw(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database()
    AND application_name LIKE $1 AND xact_start IS NOT NULL`, [`gbrain %:${pid}:%`])).length) await Bun.sleep(50);
}

/** Machine A owns `default` and machine C owns `other`, on one managed brain. */
async function twoOwners(git = false) {
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES('other','other')");
  const a = machine('a'), b = machine('b'), c = machine('c');
  if (git) for (const home of [a, b]) gitCheckout(home);
  await claim(a, 'default'); await claim(c, 'other');
  await admin(a, 'writer_activate', ['activate', '--confirm-quiesced']);
  expect((await put(a, 'notes/seed', 'Seed.')).code).toBe(0);
  return { a, b, c };
}

describe.skipIf(!testBackends().includes('postgres'))('#12976 machines sharing one Postgres brain', () => {
  beforeEach(async () => { brain = await isolatedPersistencePostgres(requirePostgresTestDatabase()); engine = brain.engine; }, 120_000);
  afterEach(async () => { await brain?.close(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

  test('a lost owner is retired, its source is claimed here, its writes recovered, and a transfer lets it back in', async () => {
    const { a, b, c } = await twoOwners();
    expect((await put(b, 'notes/early', 'Early.', 'default', '0')).code).toBe(10);

    const several = await cli(b, [...RETIRE, '--dry-run', '--json']);
    expect(several.code).not.toBe(0);
    for (const home of [a, c]) expect(several.stdout).toContain(hostId(home));
    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    expect(preview).toMatchObject({ dry_run: true, mode: 'managed', retirement: { owners: [{ host_id: hostId(a), source_ids: ['default'] }], writes: { waiting: 1 }, limit: expect.stringContaining('writer transfer prepare') } });
    await ok(b, ['sources', 'writer', 'lock']);
    const locked = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    expect(locked).toMatchObject({ blockers: [{ kind: 'writer_admin_lock', exit: 'gbrain sources writer unlock' }] });
    expect(locked.apply_command).toBeUndefined();
    await ok(b, ['sources', 'writer', 'unlock']);
    const piped = await cli(b, [...preview.apply_command.split(' ').slice(1), '--json'], `${hostId(a).slice(0, 8)}\n`);
    expect(piped.code).toBe(3);
    expect((await atTerminal(b, preview.apply_command, 'yes')).code).toBe(3);
    // Nothing changed: the owner still works, and publishes what waited for it.
    expect((await put(a, 'notes/still-owner', 'Still.')).code).toBe(0);
    expect(await page_('notes/early')).toEqual(['Early.']);
    expect((await put(b, 'notes/waiting', 'Waiting.', 'default', '0')).code).toBe(10);

    const screen = await confirmRetirement(b, (await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json'])).apply_command, hostId(a));
    expect(screen).toContain('gbrain sources writer transfer prepare');
    expect(screen).toContain('an agent that controls this terminal');

    const refused = async (slug: string, source: string) => {
      const run = await put(a, slug, 'Stale.', source, '5');
      expect(run.code).not.toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({ code: 'owner_retired', suggestion: expect.stringContaining('gbrain sources writer transfer prepare') });
      expect(await page_(slug)).toEqual([]);
      expect(existsSync(join(a, 'brain', `${slug}.md`))).toBe(false);
    };
    await refused('notes/gap', 'default');
    // The retired machine cannot take itself off the list, by a preview or at its own terminal, nor retire another owner.
    const cannotEndOwnership = async () => {
      const owners = "SELECT b.enabled, b.retired_hosts::text[] AS hosts, w.id::text AS worktree, w.state, w.owner_host_id::text AS owner FROM persistence_brain b, persistence_worktrees w WHERE w.state<>'retired' ORDER BY w.id";
      const before = await engine.executeRaw<{ enabled: boolean; hosts: string[] }>(owners);
      expect(before[0]).toMatchObject({ enabled: true, hosts: [hostId(a)] });
      for (const args of [[], ...[a, b, c].map(home => ['--owner-host', hostId(home)])]) {
        expect(JSON.parse((await cli(a, [...RETIRE, ...args, '--dry-run', '--json'])).stdout)).toMatchObject({ code: 'owner_retired' });
      }
      const { admin_state } = await ok(a, ['sources', 'writer', 'status', '--json']);
      for (const [args, answer] of [['', 'retire'], [` --owner-host ${hostId(c)}`, hostId(c).slice(0, 8)]])
        expect((await atTerminal(a, `gbrain ${RETIRE.join(' ')}${args} --admin-intent writer_deactivate --expected-state ${admin_state}`, answer)).code).not.toBe(0);
      expect(JSON.parse((await cli(a, ['sources', 'writer', 'deactivate', '--admin-intent', 'writer_deactivate', '--expected-state', admin_state, '--json'])).stdout)).toMatchObject({ code: 'owner_retired' });
      expect(await engine.executeRaw(owners)).toEqual(before);
    };
    await cannotEndOwnership();
    await refused('notes/elsewhere', 'other');
    expect((await put(c, 'notes/third', 'Third.', 'other')).code).toBe(0);
    // Nothing owns the source until this machine claims it, and a rerun is safe and says so.
    const unowned = await put(b, 'notes/unowned', 'Unowned.', 'default', '5');
    expect(JSON.parse(unowned.stdout)).toMatchObject({ code: 'owner_unavailable', detail: 'unbound_source' });
    expect(await page_('notes/unowned')).toEqual([]);
    const rerun = await cli(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    expect(rerun.stdout + rerun.stderr).toContain('gbrain sources writer claim');

    await claim(b, 'default');
    const listed = await ok(b, ['repair', 'failed-writes', '--source', 'default', '--json']);
    const result = listed.results?.[0] ?? listed;
    expect(result.listing.map((entry: any) => entry.class)).toEqual(['replay']);
    await ok(b, result.apply_command.split(' ').slice(1));
    expect(await page_('notes/waiting')).toEqual(['Waiting.']);
    expect(readFileSync(join(b, 'brain', 'notes', 'waiting.md'), 'utf8')).toContain('Waiting.');
    await refused('notes/after-claim', 'default');

    const prepared = await admin(b, 'writer_transfer_prepare', ['transfer', 'prepare', 'default']);
    // A transfer that waits to be accepted opens only its own acceptance to a retired machine.
    await cannotEndOwnership();
    rmSync(join(a, 'brain', 'notes'), { recursive: true }); cpSync(join(b, 'brain', 'notes'), join(a, 'brain', 'notes'), { recursive: true });
    await admin(a, 'writer_transfer_accept', ['transfer', 'accept', 'default', '--path', join(a, 'brain'), '--expected-epoch', String(prepared.owner_epoch), '--manifest', prepared.manifest.digest]);
    expect((await put(a, 'notes/back', 'Back.')).code).toBe(0);
    expect(await page_('notes/back')).toEqual(['Back.']);
    // Back in, it still cannot name a machine that owns nothing and end another one's ownership instead.
    expect(JSON.parse((await cli(a, [...RETIRE, '--owner-host', hostId(b), '--dry-run', '--json'])).stdout)).toMatchObject({ code: 'invalid_params' });
  }, 600_000);

  for (const older of [false, true]) test(`until a person confirms, nothing changes in the database, Git or the owner record${older ? ', on a brain older than the fence' : ''}`, async () => {
    const { a, b } = await twoOwners(true);
    expect((await put(b, 'notes/waiting', 'Waiting.', 'default', '0')).code).toBe(10);
    if (older) await beforeFence(engine);
    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    const state = async () => ({ here: machineFiles(b), lost: machineFiles(a), database: await databaseState(engine) });
    await expectNothingBeforeConfirmation(b, preview.apply_command, hostId(a), state);
    const before = await state();
    await confirmRetirement(b, preview.apply_command, hostId(a));
    expect(await state()).not.toEqual(before);
  }, 300_000);

  test('gbrain doctor names the lost machine before the takeover, the waiting writes after it, and tells the retired machine so', async () => {
    const { a, b } = await twoOwners();
    for (const home of [a, b]) expect((await doctorChecks(home)).owner_host_stale.status).toBe('ok');
    expect((await put(b, 'notes/waiting', 'Waiting.', 'default', '0')).code).toBe(10);
    await engine.executeRaw("DELETE FROM persistence_consumers WHERE host_id=$1::uuid", [hostId(a)]);
    await engine.executeRaw("UPDATE persistence_worktrees SET heartbeat_at=now()-interval '2 days' WHERE owner_host_id=$1::uuid", [hostId(a)]);
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
      await tx.executeRaw("UPDATE persistence_requests SET completed_at=completed_at-interval '2 days', published_at=published_at-interval '2 days' WHERE state='committed'");
    });
    expect((await doctorChecks(b)).owner_host_stale).toMatchObject({ status: 'warn', message: expect.stringContaining(`--retire-lost-owner --owner-host ${hostId(a)} --dry-run`) });

    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    await confirmRetirement(b, preview.apply_command, hostId(a));
    const here = await doctorChecks(b);
    expect(here.owner_host_stale.status).toBe('ok');
    expect(here.lost_caller_writes).toMatchObject({ status: 'warn', details: { count: 1 }, message: expect.stringContaining('1 waiting for a machine that was retired') });
    expect((await doctorChecks(a)).owner_host_stale).toMatchObject({ status: 'warn', details: { retired: true }, message: expect.stringContaining('gbrain sources writer transfer prepare') });

    await claim(b, 'default');
    const listed = await ok(b, ['repair', 'failed-writes', '--source', 'default', '--json']);
    await ok(b, (listed.results?.[0] ?? listed).apply_command.split(' ').slice(1));
    expect((await doctorChecks(b)).lost_caller_writes).toMatchObject({ status: 'ok', details: { count: 0 } });
    expect(await page_('notes/waiting')).toEqual(['Waiting.']);
  }, 300_000);

  test('a clone that lacks pages only the lost machine had keeps them in the brain when it claims and syncs', async () => {
    await engine.executeRaw("INSERT INTO sources(id,name) VALUES('cloned','cloned')");
    const a = machine('ga'), b = machine('gb'), remote = join(machine('remote'), 'remote.git');
    const git = (home: string, ...args: string[]) => execFileSync('git', ['-C', join(home, 'brain'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    writeFileSync(join(a, 'brain', 'pushed.md'), page('Pushed.'));
    git(a, 'init', '-q', '-b', 'main'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'one');
    git(a, 'remote', 'add', 'origin', remote); git(a, 'push', '-q', '-u', 'origin', 'main');
    await claim(a, 'cloned');
    await admin(a, 'writer_activate', ['activate', '--confirm-quiesced']);
    await ok(a, ['sync', '--source', 'cloned', '--no-pull', '--json']);
    git(a, 'remote', 'set-url', '--push', 'origin', '/nonexistent');
    expect((await put(a, 'unpushed', 'Unpushed.', 'cloned')).code).toBe(0);
    rmSync(join(b, 'brain'), { recursive: true }); execFileSync('git', ['clone', '-q', remote, join(b, 'brain')]);
    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    expect(preview.retirement.effects).toContainEqual(expect.objectContaining({ kind: 'git', pages: ['unpushed'], next: expect.stringContaining('still in the brain') }));
    await confirmRetirement(b, preview.apply_command, hostId(a));
    await claim(b, 'cloned');
    await ok(b, ['sync', '--source', 'cloned', '--no-pull', '--json']);
    const full = await cli(b, ['sync', '--source', 'cloned', '--no-pull', '--full', '--json']);
    expect(full.stdout).toContain('"held_files":1');
    expect(await page_('unpushed')).toEqual(['Unpushed.']);
  }, 300_000);

  test('a page write still open on another machine does not hold up the takeover', async () => {
    const { a, b } = await twoOwners();
    await engine.executeRaw("UPDATE persistence_consumers SET renewed_at=now()-interval '1 day' WHERE host_id=$1::uuid", [hostId(a)]);
    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    await engine.transaction(async tx => {
      await tx.executeRaw('LOCK TABLE pages IN ROW EXCLUSIVE MODE');
      await confirmRetirement(b, preview.apply_command, hostId(a));
    });
  }, 300_000);

  for (const point of ['consumer:prepared', 'publication:before_publication', 'publication:after_publication']) test(`an owner that falls asleep at ${point} is retired, and when it wakes nothing it was writing lands`, async () => {
    const { a, b } = await twoOwners();
    const asleep = startMachineCli(a, ['put', 'notes/asleep', '--wait', '60', '--json'], page('Asleep.'), { point, signal: 'SIGSTOP' });
    await asleep.reached();
    const live = await cli(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    expect(live.stdout).toContain('still running against this database');
    // The server drops a sleeping machine's connections and its heartbeat lapses.
    await dropOpenTransactions(asleep.child.pid);
    await engine.executeRaw("UPDATE persistence_consumers SET renewed_at=now()-interval '1 day' WHERE host_id=$1::uuid", [hostId(a)]);
    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    const started = point !== 'consumer:prepared';
    expect(preview.retirement.writes).toMatchObject({ waiting: 1, half_finished: started ? 1 : 0 });
    await confirmRetirement(b, preview.apply_command, hostId(a));
    asleep.child.kill('SIGCONT');
    const woke = await asleep.done;
    expect(woke.code).not.toBe(0);
    expect(JSON.parse(woke.stdout)).toMatchObject({ code: 'owner_retired' });
    expect(await page_('notes/asleep')).toEqual([]);
    const [kept] = await engine.executeRaw<any>("SELECT state, error_code, error_detail, intent->>'content' AS content FROM persistence_requests WHERE slug='notes/asleep'");
    expect(kept).toMatchObject({ state: 'failed', error_code: 'owner_retired', error_detail: { half_finished: started }, content: page('Asleep.') });
    await claim(b, 'default');
    const listed = await ok(b, ['repair', 'failed-writes', '--source', 'default', '--json']);
    expect((listed.results?.[0] ?? listed).listing).toMatchObject([started ? { class: 'review', write: { content: { content: page('Asleep.') } } } : { class: 'replay' }]);
  }, 300_000);

  test('a machine killed right after the retirement committed, and again partway through the replay, ends with each write applied once', async () => {
    const { a, b } = await twoOwners();
    const slugs = Array.from({ length: 5 }, (_, n) => `notes/r${n}`);
    for (const slug of slugs) expect((await put(b, slug, `Body of ${slug}.`, 'default', '0')).code).toBe(10);
    // The new machine works from a copy of the lost one's folder, with the lost owner's markers in it.
    cpSync(join(a, 'brain'), join(b, 'brain'), { recursive: true });
    const markers = () => readdirSync(join(b, 'brain')).filter(name => name.startsWith('.gbrain-owner'));
    expect(markers()).not.toEqual([]);
    const preview = await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    const killed = await atTerminal(b, preview.apply_command, hostId(a).slice(0, 8), {}, { point: 'deactivate:committed', signal: 'SIGKILL' });
    expect(killed.code).not.toBe(0);
    expect(markers()).not.toEqual([]);
    expect(await engine.executeRaw('SELECT retired_hosts::text[] AS hosts FROM persistence_brain')).toEqual([{ hosts: [hostId(a)] }]);
    expect(await engine.executeRaw("SELECT DISTINCT state, error_code FROM persistence_requests WHERE slug LIKE 'notes/r%'")).toEqual([{ state: 'failed', error_code: 'owner_retired' }]);
    expect((await put(a, 'notes/stale', 'Stale.', 'default', '5')).code).not.toBe(0);
    expect((await atTerminal(b, preview.apply_command, hostId(a).slice(0, 8))).code).not.toBe(0);
    expect(await engine.executeRaw('SELECT cardinality(retired_hosts)::int AS n FROM persistence_brain')).toEqual([{ n: 1 }]);
    await claim(b, 'default');

    const replayable = async () => { const listed = await ok(b, ['repair', 'failed-writes', '--source', 'default', '--json']); return listed.results?.[0] ?? listed; };
    const crashed = startMachineCli(b, (await replayable()).apply_command.split(' ').slice(1), undefined, { point: 'publication:after_commit', signal: 'SIGKILL', nth: 3 });
    await crashed.reached();
    await crashed.done;
    const [landed] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'notes/r%' AND deleted_at IS NULL");
    expect(landed.n).toBeGreaterThan(0);
    expect(landed.n).toBeLessThan(5);
    await ok(b, (await replayable()).apply_command.split(' ').slice(1));
    for (const slug of slugs) {
      expect(await page_(slug)).toEqual([`Body of ${slug}.`]);
      expect(readFileSync(join(b, 'brain', `${slug}.md`), 'utf8')).toContain(`Body of ${slug}.`);
    }
    expect(await engine.executeRaw("SELECT slug, count(*)::int AS n FROM persistence_requests WHERE state='committed' AND slug LIKE 'notes/r%' GROUP BY slug ORDER BY slug")).toEqual(slugs.map(slug => ({ slug, n: 1 })));
    expect(((await replayable()).listing ?? []).filter((entry: any) => entry.class === 'replay')).toEqual([]);
    expect(await page_('notes/stale')).toEqual([]);
  }, 600_000);

  test('a machine cloned with the lost owner\'s id is refused by name, and --copied-identity retires only the old id', async () => {
    const { a, c } = await twoOwners();
    const clone = machine('clone');
    cpSync(join(a, '.gbrain', 'persistence'), join(clone, '.gbrain', 'persistence'), { recursive: true });
    const same = await cli(clone, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json']);
    expect(same.code).not.toBe(0);
    const old = hostId(a);
    const preview = await ok(clone, [...RETIRE, '--copied-identity', '--owner-host', old, '--dry-run', '--json']);
    expect(hostId(clone)).toBe(old);
    await confirmRetirement(clone, preview.apply_command, old);
    expect(hostId(clone)).not.toBe(old);
    await claim(clone, 'default');
    expect((await put(clone, 'notes/clone', 'Clone.')).code).toBe(0);
    const stale = await put(a, 'notes/second', 'Second.', 'default', '5');
    expect(stale.code).not.toBe(0);
    expect(JSON.parse(stale.stdout)).toMatchObject({ code: 'owner_retired' });
    expect(await page_('notes/second')).toEqual([]);
    expect((await put(c, 'notes/third', 'Third.', 'other')).code).toBe(0);
  }, 300_000);

  test('two machines that take over at the same moment end with one owner', async () => {
    const { a, b, c } = await twoOwners();
    const apply = (await ok(b, [...RETIRE, '--owner-host', hostId(a), '--dry-run', '--json'])).apply_command;
    const token = hostId(a).slice(0, 8);
    const retired = await Promise.all([b, c].map(home => atTerminal(home, apply, token)));
    expect(retired.map(run => run.code === 0).sort()).toEqual([false, true]);
    expect(await engine.executeRaw('SELECT cardinality(retired_hosts)::int AS n FROM persistence_brain')).toEqual([{ n: 1 }]);
    const { admin_state } = await ok(b, ['sources', 'writer', 'status', '--json']);
    const claims = await Promise.all([b, c].map(home => { mkdirSync(join(home, 'taken')); return cli(home, ['sources', 'writer', 'claim', 'default', '--path', join(home, 'taken'), '--admin-intent', 'writer_claim', '--expected-state', admin_state, '--json']); }));
    expect(claims.map(run => run.code === 0).sort()).toEqual([false, true]);
    expect(await engine.executeRaw("SELECT count(*)::int AS n, count(DISTINCT w.owner_host_id)::int AS owners FROM persistence_source_bindings s JOIN persistence_worktrees w ON w.id=s.worktree_id WHERE s.source_id='default' AND w.state='active'")).toEqual([{ n: 1, owners: 1 }]);
    const winner = claims[0].code === 0 ? b : c;
    expect((await put(winner, 'notes/winner', 'Winner.')).code).toBe(0);
    expect(readFileSync(join(winner, 'taken', 'notes', 'winner.md'), 'utf8')).toContain('Winner.');
  }, 300_000);

  test('a source moved with an ordinary transfer refuses the machine that handed it over at once', async () => {
    const { a, b } = await twoOwners();
    const prepared = await admin(a, 'writer_transfer_prepare', ['transfer', 'prepare', 'default']);
    cpSync(join(a, 'brain', 'notes'), join(b, 'brain', 'notes'), { recursive: true });
    await admin(b, 'writer_transfer_accept', ['transfer', 'accept', 'default', '--path', join(b, 'brain'), '--expected-epoch', String(prepared.owner_epoch), '--manifest', prepared.manifest.digest]);
    expect((await put(a, 'notes/handed-over', 'Old owner.', 'default', '0')).code).toBe(10);
    expect(existsSync(join(a, 'brain', 'notes', 'handed-over.md'))).toBe(false);
    expect((await put(b, 'notes/new', 'New owner.')).code).toBe(0);
    expect(await page_('notes/handed-over')).toEqual(['Old owner.']);
    expect(existsSync(join(b, 'brain', 'notes', 'handed-over.md'))).toBe(true);
    expect(existsSync(join(a, 'brain', 'notes', 'handed-over.md'))).toBe(false);
  }, 300_000);
});
