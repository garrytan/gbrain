/**
 * #14041: after a large move an older version left the old pages next to the new ones, their deletion withheld by a limit.
 * Once fewer of them were left than the limit, because the repair joined the others, the next sync deleted the rest with
 * their links and said nothing.
 *   - while a withheld record stands, a sync keeps the old pages of files that moved, names them and the repair that joins them;
 *   - an ordinary deletion made in the meantime goes through, and so do old pages whose file was only deleted;
 *   - a file renamed twice still counts as moved;
 *   - a remote caller's sync keeps them as well, and so does one over a narrower selection;
 *   - a page goes only when Git shows a plain deletion: not when the move is uncommitted, its history is gone, a read fails,
 *     a write is open on the page, the file moved on through another old page, or a common file name leaves it open;
 *   - the limits count newer pages again, although the record stands, and one old page can be deleted by hand;
 *   - the pages go when the owner lets them, and the record goes when none is left;
 *   - a brain without such a record deletes as before.
 * Real PGLite (and Postgres when DATABASE_URL is set), a managed worktree with real Git commits.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import { deletesWithheldLine } from '../src/commands/sync-diagnostics.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __resetHistoryIndexesForTest } from '../src/core/persistence/sync-origin-evidence.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { dryRunConvergence } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SYNC = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const DRY = { sourceId: 'default', full: false, redactPaths: false, noEmbed: true, noExtract: true, noSchemaPack: true };
const logger = { info() {}, warn() {}, error() {} };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const NAMES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
const note = (name: string) => `---\ntitle: ${name}\n---\n\nThe ${name} note of acme-example.\nIt keeps several lines, so that Git still knows it.\n${[1, 2, 3, 4, 5, 6].map(line => `${name} ${line} ${name.repeat(3)}`).join('\n')}\nThird line about ${name}.\n`;
const setup = ({ root }: { root: string }) => {
  git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid'); git(root, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(root, 'notes'));
  for (const name of [...NAMES, 'plain', 'stays', 'other']) writeFileSync(join(root, `notes/${name}.md`), note(name));
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'first');
};
const opts = (backend: string) => ({ ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), setup });
const cli = async <T>(engine: BrainEngine, run: () => Promise<T>) => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), run);
const live = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='default' AND deleted_at IS NULL AND slug LIKE 'notes/%' ORDER BY slug")).map(row => row.slug.slice(6));
const records = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM op_checkpoints WHERE op='sync-deletes-withheld'"))[0]!.n);
const sync = (engine: BrainEngine) => performManagedSync(engine, SYNC);
const write = (root: string, path: string, text: string) => writeFileSync(join(root, path), text);
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };

/**
 * The state an older version left: the old pages and the pages of the moved files are both there, the limit withholds the old
 * pages' deletion, and Git shows one commit that renamed and edited each file.
 */
async function leftTwice(engine: BrainEngine, root: string): Promise<void> {
  await registerLocalWriter(engine, 'cli');
  expect((await sync(engine)).status).toBe('first_sync');
  const first = git(root, 'rev-parse', 'HEAD'), branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
  for (const name of NAMES) write(root, `notes/moved-${name}.md`, `${note(name)}One more line.\n`);
  commit(root, 'copies'); await sync(engine);
  const copies = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', '-b', 'rename', first);
  for (const name of NAMES) { git(root, 'mv', `notes/${name}.md`, `notes/moved-${name}.md`); write(root, `notes/moved-${name}.md`, `${note(name)}One more line.\n`); }
  commit(root, 'rename and edit');
  git(root, 'merge', '-q', '-s', 'ours', '-m', 'merge', copies);
  git(root, 'branch', '-f', branch, 'HEAD'); git(root, 'checkout', '-q', branch);
  await engine.setConfig('sync.max_deletes', '3');
  const held = await sync(engine);
  expect(held.deletes_withheld).toMatchObject({ count: 5, trip: 'max_deletes', moved: 5 });
  expect(deletesWithheldLine(held.deletes_withheld!)).toContain('gbrain repair moved-pages --source default');
  expect(await live(engine)).toEqual([...NAMES, ...NAMES.map(name => `moved-${name}`), 'plain', 'stays', 'other'].sort());
}

/** Rewrites a line of the moved files, so the repair can't prove those pairs, and joins the others. */
async function joinTheRest(engine: BrainEngine, root: string, changed: string[]): Promise<void> {
  for (const name of changed) write(root, `notes/moved-${name}.md`, readFileSync(join(root, `notes/moved-${name}.md`), 'utf8').replace('Third line', 'Another line'));
  commit(root, 'change lines'); await sync(engine);
  const run = (options: Record<string, unknown>) => cli(engine, async () => (await repairRunner(engine, { apply: options.expect !== undefined, logger })).run('moved-pages', await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default', ...options }));
  const preview = await run({});
  expect(preview.affected).toBe(NAMES.length - changed.length);
  await run({ expect: preview.preview_hash });
}

/** Adds thirty notes, then syncs a checkout that lacks them and holds sixty others; returns how many of the thirty are left. */
async function wrongCheckout(engine: BrainEngine, root: string, run: () => ReturnType<typeof sync>): Promise<number> {
  for (let i = 0; i < 30; i++) write(root, `notes/new-${i}.md`, note(`new${i}`));
  commit(root, 'thirty notes'); await run();
  for (let i = 0; i < 30; i++) git(root, 'rm', '-q', `notes/new-${i}.md`);
  for (let i = 0; i < 60; i++) write(root, `notes/unrelated-${i}.md`, `---\ntitle: Something ${i}\n---\n\n${`widget-co ${i * 7} `.repeat(12)}\n`);
  commit(root, 'a wrong checkout');
  expect((await run()).deletes_withheld).toMatchObject({ trip: 'mass_ratio' });
  return (await live(engine)).filter(slug => slug.startsWith('new-')).length;
}

for (const backend of testBackends()) {
  test(`${backend}: old pages the repair couldn't join stay after it, with their links, and sync names them`, () => managedBrain(async ({ engine, ctx, root }) => {
    await leftTwice(engine, root);
    await cli(engine, () => operationsByName.add_link!.handler(ctx, { from: 'notes/other', to: 'notes/beta', link_type: 'advises', request_id: randomUUID() }));
    await joinTheRest(engine, root, ['beta', 'delta']);

    git(root, 'rm', '-q', 'notes/plain.md'); git(root, 'commit', '-qm', 'delete one');
    const next = await sync(engine);
    expect(await live(engine)).toEqual([...NAMES.map(name => `moved-${name}`), 'beta', 'delta', 'other', 'stays'].sort());
    expect(next.deletes_withheld).toMatchObject({ count: 2, trip: 'moved_files', moved: 2, samples: ['notes/beta.md', 'notes/delta.md'] });
    const line = deletesWithheldLine(next.deletes_withheld!);
    expect(line).toContain('notes/beta.md, notes/delta.md');
    expect(line).toContain('gbrain repair moved-pages --source default');
    expect(await engine.executeRaw("SELECT p.slug FROM links l JOIN pages p ON p.id=l.to_page_id WHERE l.link_type='advises' AND p.deleted_at IS NULL")).toEqual([{ slug: 'notes/beta' }]);
    git(root, 'rm', '-q', 'notes/other.md'); git(root, 'commit', '-qm', 'delete another');
    expect(await dryRunConvergence(engine, DRY)).toMatchObject({ deletes: { count: 1, verdict: 'apply', samples: ['notes/other.md'] }, deletes_withheld: { count: 2, trip: 'moved_files' } });
    git(root, 'revert', '--no-edit', 'HEAD');
    const status = await readSyncStatus(engine, 'default');
    expect(status.reason).toBe('deletes_withheld');
    expect(status.convergence).toMatchObject({ deletes_withheld: { count: 2, trip: 'moved_files' } });

    expect(line).toContain('None of them was deleted');
    expect(await dryRunConvergence(engine, DRY)).toMatchObject({ deletes_withheld: { count: 2, trip: 'moved_files' } });

    // Later syncs keep them too, a full one included, and still follow a file that moves with an edit.
    const [before] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='notes/stays'");
    git(root, 'mv', 'notes/stays.md', 'notes/went.md'); write(root, 'notes/went.md', `${note('stays')}Edited.\n`); commit(root, 'move and edit');
    await sync(engine);
    expect(await engine.executeRaw("SELECT id FROM pages WHERE slug='notes/went' AND deleted_at IS NULL")).toEqual([before!]);
    await performManagedSync(engine, { ...SYNC, full: true });
    expect(await live(engine)).toEqual([...NAMES.map(name => `moved-${name}`), 'beta', 'delta', 'other', 'went'].sort());

    // The owner lets them go.
    await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => sync(engine));
    expect(await live(engine)).toEqual([...NAMES.map(name => `moved-${name}`), 'other', 'went'].sort());
    expect(await records(engine)).toBe(0);
  }, opts(backend)), 240_000);

  test(`${backend}: a file renamed twice counts as moved, and one only deleted does not`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    git(root, 'mv', 'notes/moved-beta.md', 'notes/again-beta.md');
    git(root, 'rm', '-q', 'notes/moved-delta.md'); commit(root, 'rename one again and delete one');
    await engine.setConfig('sync.max_deletes', '500');
    const next = await sync(engine);
    expect(await live(engine)).toEqual([...NAMES.filter(name => name !== 'delta'), 'again-beta', 'moved-alpha', 'moved-gamma', 'moved-epsilon', 'plain', 'stays', 'other'].sort());
    expect(next.deletes_withheld).toMatchObject({ count: 4, trip: 'moved_files' });
  }, opts(backend)), 240_000);

  test(`${backend}: a remote caller's sync keeps them too`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    await joinTheRest(engine, root, ['beta', 'delta']);
    const clientId = 'sync-client-example';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id,allowed_operations) VALUES($1,'example-client','test-only','admin','default',ARRAY['submit_job'])`, [clientId]);
    const ctx = { engine, remote: true, sourceId: 'default', auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: 'default', allowedOperations: ['submit_job'] } } as unknown as OperationContext;
    git(root, 'rm', '-q', 'notes/plain.md'); git(root, 'commit', '-qm', 'delete one');
    for (let run = 0; run < 2; run++) {
      const accepted = await prepareRemoteJob(ctx, 'sync', { noPull: true });
      await withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...accepted.data, noEmbed: true, noExtract: true }));
      expect(await live(engine)).toEqual([...NAMES.map(name => `moved-${name}`), 'beta', 'delta', 'other', 'stays'].sort());
    }
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 2, trip: 'moved_files' });
  }, opts(backend)), 240_000);

  test(`${backend}: a sync over a narrower selection keeps an old page whose new file it leaves out`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    await joinTheRest(engine, root, ['beta', 'delta']);
    const narrow = await performManagedSync(engine, { ...SYNC, exclude: ['notes/moved-*'] });
    expect(await live(engine)).toEqual(expect.arrayContaining(['beta', 'delta']));
    expect(deletesWithheldLine(narrow.deletes_withheld!)).not.toContain('Nothing was deleted');
    expect((await sync(engine)).deletes_withheld ?? { count: 2 }).toMatchObject({ count: 2 });
    expect(await live(engine)).toEqual(expect.arrayContaining(['beta', 'delta']));
  }, opts(backend)), 240_000);

  test(`${backend}: the limits count pages that came after the record`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    await engine.setConfig('sync.max_deletes', '500');
    for (let i = 0; i < 30; i++) write(root, `notes/new-${i}.md`, note(`new${i}`));
    commit(root, 'thirty notes');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 5, trip: 'moved_files' });
    for (let i = 0; i < 30; i++) git(root, 'rm', '-q', `notes/new-${i}.md`);
    for (let i = 0; i < 60; i++) write(root, `notes/unrelated-${i}.md`, `---\ntitle: Something ${i}\n---\n\n${`widget-co ${i * 7} `.repeat(12)}\n`);
    commit(root, 'a wrong checkout');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 35, trip: 'mass_ratio' });
    expect((await live(engine)).filter(slug => slug.startsWith('new-'))).toHaveLength(30);
  }, opts(backend)), 240_000);

  test(`${backend}: an old page with a write open on it stays once the write ends`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    await joinTheRest(engine, root, ['beta']);
    const requestId = randomUUID();
    const asProtocol2 = (sql: string) => engine.transaction(async tx => { await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)"); await tx.executeRaw(sql, [requestId]); });
    await asProtocol2(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,page_id,slug,digest,authority,intent,intent_bytes,terminal_reservation,
        state,execution_token,claim_expires_at)
      SELECT 'local_cli','cli:example',$1::uuid,'submit_job','default',s.incarnation,p.id,p.slug,'d','{}'::jsonb,'{"kind":"managed_maintenance_adopt_fact_fence"}'::jsonb,1,16384,'running',gen_random_uuid(),now()+interval '1 hour'
      FROM sources s JOIN pages p ON p.source_id=s.id WHERE s.id='default' AND p.slug='notes/beta'`);
    write(root, 'notes/other.md', `${note('other')}Edited.\n`); commit(root, 'edit');
    await sync(engine);
    expect(await records(engine)).toBe(1);
    await asProtocol2("UPDATE persistence_requests SET state='committed',execution_token=NULL,claim_expires_at=NULL,completed_at=now() WHERE request_id=$1::uuid");
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 1, trip: 'moved_files' });
    expect(await live(engine)).toContain('beta');
  }, opts(backend)), 240_000);

  test(`${backend}: old pages stay when the history of the move is gone`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    await engine.setConfig('sync.max_deletes', '500');
    git(root, 'checkout', '-q', '--orphan', 'fresh'); git(root, 'commit', '-qm', 'one new first commit');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 5, trip: 'moved_files' });
    expect(await live(engine)).toEqual(expect.arrayContaining(NAMES));
  }, opts(backend)), 240_000);

  test(`${backend}: old pages stay when the history comes back and they are tried again`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    await engine.setConfig('sync.max_deletes', '500');
    const shallow = join(git(root, 'rev-parse', '--absolute-git-dir'), 'shallow');
    writeFileSync(shallow, `${git(root, 'rev-parse', 'HEAD')}\n`);
    // Each sync of the command line is a new process, which remembers no history.
    const freshSync = () => { __resetHistoryIndexesForTest(); return sync(engine); };
    await freshSync();
    for (const text of ['Edited.', 'Edited again.']) { write(root, 'notes/other.md', `${note('other')}${text}\n`); commit(root, text); await freshSync(); }
    expect(await records(engine)).toBe(1);
    rmSync(shallow);
    await cli(engine, () => retryHeld(engine, 'default'));
    write(root, 'notes/other.md', `${note('other')}Once more.\n`); commit(root, 'once more');
    expect((await freshSync()).deletes_withheld).toMatchObject({ count: 5, trip: 'moved_files' });
    expect(await live(engine)).toEqual(expect.arrayContaining(NAMES));
  }, opts(backend)), 240_000);

  test(`${backend}: a page held for another reason doesn't keep the record, so newer pages count for the limits`, () => managedBrain(async ({ engine, ctx, root }) => {
    await leftTwice(engine, root);
    await engine.setConfig('sync.write_through', 'false');
    await cli(engine, () => operationsByName.add_tag!.handler(ctx, { slug: 'notes/plain', tag: 'kept', request_id: randomUUID() }));
    await engine.setConfig('sync.write_through', 'true');
    git(root, 'rm', '-q', 'notes/plain.md'); git(root, 'commit', '-qm', 'delete one');
    await sync(engine);
    await engine.setConfig('sync.max_deletes', '500');
    write(root, 'notes/other.md', `${note('other')}Edited.\n`);
    await joinTheRest(engine, root, []);
    write(root, 'notes/other.md', `${note('other')}Edited again.\n`); commit(root, 'edit');
    expect((await sync(engine)).deletes_withheld).toBeUndefined();
    expect(await records(engine)).toBe(0);
    expect(await live(engine)).toContain('plain');
    expect(await wrongCheckout(engine, root, () => sync(engine))).toBe(30);
  }, opts(backend)), 240_000);

  test(`${backend}: old pages held without history don't switch the limits off for newer pages`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    writeFileSync(join(git(root, 'rev-parse', '--absolute-git-dir'), 'shallow'), `${git(root, 'rev-parse', 'HEAD')}\n`);
    const freshSync = () => { __resetHistoryIndexesForTest(); return sync(engine); };
    for (const text of ['Edited.', 'Edited again.']) { write(root, 'notes/other.md', `${note('other')}${text}\n`); commit(root, text); await freshSync(); }
    await engine.setConfig('sync.max_deletes', '500');
    expect(await wrongCheckout(engine, root, freshSync)).toBe(30);
    expect(await live(engine)).toEqual(expect.arrayContaining(NAMES));
  }, opts(backend)), 240_000);

  test(`${backend}: old pages stay while the move is not committed`, () => managedBrain(async ({ engine, root }) => {
    await registerLocalWriter(engine, 'cli');
    await engine.setConfig('sync.include_working_tree', 'true');
    await sync(engine);
    for (const name of NAMES) write(root, `notes/moved-${name}.md`, `${note(name)}One more line.\n`);
    await sync(engine);
    await engine.setConfig('sync.max_deletes', '3');
    for (const name of NAMES) git(root, 'rm', '-q', `notes/${name}.md`);
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 5, trip: 'max_deletes' });
    await engine.setConfig('sync.max_deletes', '500');
    write(root, 'notes/other.md', `${note('other')}Edited.\n`);
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 5, trip: 'moved_files' });
    expect(await live(engine)).toEqual(expect.arrayContaining(NAMES));
  }, opts(backend)), 240_000);

  test(`${backend}: a file that moved on through another old page, or whose second move Git can't read, keeps both`, () => managedBrain(async ({ engine, root }) => {
    await leftTwice(engine, root);
    const text = `${note('beta')}One more line.\n`, base = git(root, 'rev-parse', 'HEAD'), branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
    write(root, 'notes/final-beta.md', `${text}And another.\n`); commit(root, 'copy'); await sync(engine);
    const copy = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', '-q', '-b', 'second', base);
    git(root, 'mv', 'notes/moved-beta.md', 'notes/between-beta.md'); write(root, 'notes/between-beta.md', `${text}And another.\n`); commit(root, 'move again');
    const again = git(root, 'rev-parse', 'HEAD');
    git(root, 'mv', 'notes/between-beta.md', 'notes/final-beta.md'); commit(root, 'and again');
    git(root, 'merge', '-q', '-s', 'ours', '-m', 'merge', copy); git(root, 'branch', '-f', branch, 'HEAD'); git(root, 'checkout', '-q', branch);
    await sync(engine);
    await engine.setConfig('sync.max_deletes', '500');
    // Git can't answer for the second move only.
    const bin = join(root, '..', 'bin'); mkdirSync(bin);
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *diff-tree*-M*"${again}^"*) exit 1;; esac\nPATH="${process.env.PATH}" exec "${real}" "$@"\n`, { mode: 0o755 });
    write(root, 'notes/other.md', `${note('other')}Edited.\n`); commit(root, 'edit');
    const unread = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => sync(engine));
    expect(unread.deletes_withheld).toMatchObject({ count: 6, trip: 'moved_files', moved: 4 });
    write(root, 'notes/other.md', `${note('other')}Edited again.\n`); commit(root, 'edit again');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 6, trip: 'moved_files', moved: 6 });
    expect(await live(engine)).toEqual(expect.arrayContaining(['beta', 'moved-beta', 'final-beta']));
  }, opts(backend)), 240_000);

  test(`${backend}: a common file name leaves the move open, so the old page stays`, () => managedBrain(async ({ engine, root }) => {
    for (let i = 0; i < 7; i++) { mkdirSync(join(root, `notes/p${i}`)); write(root, `notes/p${i}/profile.md`, note(`person${i}`)); }
    commit(root, 'profiles');
    await registerLocalWriter(engine, 'cli');
    await sync(engine);
    await engine.setConfig('sync.max_deletes', '0');
    mkdirSync(join(root, 'notes/q0')); git(root, 'mv', 'notes/p0/profile.md', 'notes/q0/profile.md');
    write(root, 'notes/q0/profile.md', '---\ntitle: Rewritten\n---\n\nNothing of the old text is left here.\n'); commit(root, 'move and rewrite');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 1 });
    await engine.setConfig('sync.max_deletes', '500');
    write(root, 'notes/other.md', `${note('other')}Edited.\n`); commit(root, 'edit');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 1, trip: 'moved_files' });
    expect(await live(engine)).toContain('p0/profile');
  }, opts(backend)), 240_000);

  test(`${backend}: one old page can be deleted by hand, the others stay`, () => managedBrain(async ({ engine, ctx, root }) => {
    await leftTwice(engine, root);
    await joinTheRest(engine, root, ['beta', 'delta']);
    const [page] = await engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE slug='notes/beta'");
    await cli(engine, () => operationsByName.delete_page!.handler(ctx, { slug: 'notes/beta', expected_revision: page!.revision, request_id: randomUUID() }));
    write(root, 'notes/other.md', `${note('other')}Edited.\n`); commit(root, 'edit');
    expect((await sync(engine)).deletes_withheld).toMatchObject({ count: 1, samples: ['notes/delta.md'] });
    const pages = await live(engine);
    expect(pages).not.toContain('beta');
    expect(pages).toEqual(expect.arrayContaining(['delta', 'moved-beta']));
    // A file only the working tree lost is still refused: HEAD holds it.
    execFileSync('rm', [join(root, 'notes/stays.md')]);
    const [stays] = await engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE slug='notes/stays'");
    await expect(cli(engine, () => operationsByName.delete_page!.handler(ctx, { slug: 'notes/stays', expected_revision: stays!.revision, request_id: randomUUID() }))).rejects.toThrow('removed outside coordinated publication');
    git(root, 'checkout', '-q', '--', 'notes/stays.md');
    // So is one whose file a commit moved before a sync has seen it: the next sync carries the page along.
    git(root, 'mv', 'notes/stays.md', 'notes/went.md'); commit(root, 'move one');
    await expect(cli(engine, () => operationsByName.delete_page!.handler(ctx, { slug: 'notes/stays', expected_revision: stays!.revision, request_id: randomUUID() }))).rejects.toThrow('removed outside coordinated publication');
  }, opts(backend)), 240_000);

  test(`${backend}: without a withheld record a sync deletes as before`, () => managedBrain(async ({ engine, root }) => {
    await registerLocalWriter(engine, 'cli');
    await sync(engine);
    for (const name of ['alpha', 'beta']) git(root, 'rm', '-q', `notes/${name}.md`);
    git(root, 'commit', '-qm', 'delete two');
    expect((await sync(engine)).deletes_withheld).toBeUndefined();
    const pages = await live(engine);
    expect(pages).not.toContain('alpha');
    expect(pages).not.toContain('beta');
  }, opts(backend)), 240_000);
}
