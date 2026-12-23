/**
 * #14041: after a large move an older version left the old pages next to the new ones, their deletion withheld by a limit.
 * Once fewer of them were left than the limit, because the repair joined the others, the next sync deleted the rest with
 * their links and said nothing.
 *   - while a withheld record stands, a sync keeps the old pages of files that moved, names them and the repair that joins them;
 *   - an ordinary deletion made in the meantime goes through, and so do old pages whose file was only deleted;
 *   - a file renamed twice still counts as moved;
 *   - a remote caller's sync keeps them as well;
 *   - the pages go when the owner lets them, and the record goes when none is left;
 *   - a brain without such a record deletes as before.
 * Real PGLite (and Postgres when DATABASE_URL is set), a managed worktree with real Git commits.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deletesWithheldLine } from '../src/commands/sync-diagnostics.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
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
    const status = await readSyncStatus(engine, 'default');
    expect(status.reason).toBe('deletes_withheld');
    expect(status.convergence).toMatchObject({ deletes_withheld: { count: 2, trip: 'moved_files' } });

    expect(await dryRunConvergence(engine, { sourceId: 'default', full: false, redactPaths: false, noEmbed: true, noExtract: true, noSchemaPack: true })).toMatchObject({ deletes_withheld: { count: 2, trip: 'moved_files' } });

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
