/**
 * What a person writes into a page's file while an agent's save, a delete or a sync replaces it reaches the page (src/core/replace-file.ts),
 * on a managed and on a classic brain, saved by the owner's agent or by one on another machine. PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync.ts';
import { lateTextEntry } from '../src/commands/doctor/checks/late-text.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { writePageFile } from '../src/core/replace-file.ts';
import { sweepKeptFiles } from '../src/core/kept-files.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { markGitDurable } from './helpers/git-fixture.ts';
import { REPAIRED_BY_IMPORT } from './helpers/repaired-note.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes'); };
const note = (body: string) => `---\ntype: concept\ntitle: plan\n---\n\n${body}\n`;
const op = (name: string) => operations.find(entry => entry.name === name)!;
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const setup = ({ root }: { root: string }) => { mkdirSync(join(root, 'notes')); git(root, 'init', '-q'); markGitDurable(root); writeFileSync(join(root, 'notes/plan.md'), note('First.')); commit(root); };

interface Brain { engine: BrainEngine; ctx: OperationContext; root: string; sync(workingTree: boolean): Promise<unknown>; settle(): Promise<void> }
const managed = (url: string | undefined, run: (brain: Brain) => Promise<void>) => managedBrain(({ engine, ctx, root }) => run({ engine, ctx, root,
  sync: workingTree => performManagedSync(engine, { ...OPTS, workingTree } as SyncOpts), settle: () => settleManagedGitEffects(engine) }), { databaseUrl: url, setup });
async function classic(url: string | undefined, run: (brain: Brain) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'late-text-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(url);
      try {
        const root = join(home, 'content'); mkdirSync(root); setup({ root });
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        const ctx: OperationContext = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
        await run({ engine, ctx, root, sync: workingTree => performSync(engine, { ...OPTS, repoPath: root, workingTree } as SyncOpts), settle: async () => {} });
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const WAYS = {
  'a script appends a line': { flag: 'a' as const, write: (fd: number) => { writeSync(fd, 'Typed by a person.\n'); } },
  'an editor writes its text in place': { flag: 'r+' as const, write: (fd: number) => { ftruncateSync(fd, 0); writeSync(fd, note('First.\n\nTyped by a person.'), 0); } },
};
const before = process.env.DATABASE_URL;
afterAll(() => { expect(process.env.DATABASE_URL).toBe(before!); });

/** On a classic Postgres brain an agent's save is refused (persistence/unbound-source.ts), so nothing replaces the file there. */
const CASES = [['managed', managed, undefined], ['classic', classic, undefined], ...(before ? [['managed', managed, before]] as const : [])] as const;
for (const [kind, brain, url] of CASES) {
  describe(`${kind} brain on ${url ? 'Postgres' : 'PGLite'}`, () => {
    for (const remote of [false, true]) for (const [way, { flag, write }] of Object.entries(WAYS)) {
      test(`${way} into the file that a save by ${remote ? 'an agent elsewhere' : 'the local agent'} replaced`, () => brain(url, async ({ engine, ctx, root, sync, settle }) => {
        const path = join(root, 'notes/plan.md'), saved = async () => (await engine.getPage('notes/plan', { sourceId: 'default' }))!.compiled_truth;
        await sync(false);
        const fd = openSync(path, flag);
        await op('put_page').handler({ ...ctx, remote }, { slug: 'notes/plan', content: note('First.\n\nThe agent added this.'), expected_revision: (await engine.readPageSnapshot('notes/plan', { sourceId: 'default' }))!.revision });
        expect(readFileSync(path, 'utf8')).toContain('The agent added this.');
        write(fd); closeSync(fd);
        await settle();
        await sync(true);
        await sync(true);
        expect(readFileSync(path, 'utf8')).toContain('Typed by a person.');
        expect(readFileSync(path, 'utf8').split('Typed by a person.').length).toBe(2);
        expect(await saved()).toContain('Typed by a person.');
        const versions = await engine.executeRaw<{ compiled_truth: string }>('SELECT v.compiled_truth FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1', ['notes/plan']);
        expect([await saved(), ...versions.map(version => version.compiled_truth)].some(text => text.includes('The agent added this.'))).toBe(true);
        expect(git(root, 'status', '--porcelain', '--ignored').split('\n').filter(line => line && !/ (notes\/plan\.md|\.gbrain-owner\.json)$/.test(line))).toEqual([]);
        expect(readdirSync(join(process.env.GBRAIN_HOME!, '.gbrain', 'replaced')).filter(name => name !== 'lock')).toEqual([]);
      }), 120_000);
    }
    if (kind === 'managed') for (const workingTree of [false, true]) test(`a script appends a line into the file that gbrain sync${workingTree ? ' --working-tree' : ''} corrected`, () => brain(url, async ({ engine, root, sync, settle }) => {
      const path = join(root, 'notes/plan.md');
      await sync(false);
      writeFileSync(path, REPAIRED_BY_IMPORT);
      if (!workingTree) commit(root);
      const fd = openSync(path, 'a');
      await sync(workingTree);
      const corrected = readFileSync(path, 'utf8');
      expect(corrected).not.toBe(REPAIRED_BY_IMPORT);
      writeSync(fd, 'Typed by a person.\n'); closeSync(fd);
      await settle();
      await sync(true);
      expect(readFileSync(path, 'utf8')).toBe(`${corrected}Typed by a person.\n`);
      expect(JSON.stringify(await engine.getPage('notes/plan', { sourceId: 'default' }))).toContain('Typed by a person.');
    }), 120_000);
    test('a page deleted while a script writes into its file comes back with the text', () => brain(url, async ({ engine, ctx, root, sync, settle }) => {
      const path = join(root, 'notes/plan.md');
      await sync(false);
      const fd = openSync(path, 'a');
      await op('delete_page').handler(ctx, { slug: 'notes/plan', expected_revision: (await engine.readPageSnapshot('notes/plan', { sourceId: 'default' }))!.revision });
      expect(existsSync(path)).toBe(false);
      writeSync(fd, 'Typed by a person.\n'); closeSync(fd);
      await settle();
      const synced = await sync(true);
      expect(readFileSync(path, 'utf8')).toBe(`${note('First.')}Typed by a person.\n`);
      if (kind === 'managed') expect(synced).toMatchObject({ held: [{ path: 'notes/plan.md', code: 'file_drift', state: 'tombstone_edited' }] });
      else expect((await engine.getPage('notes/plan', { sourceId: 'default' }))?.compiled_truth).toContain('Typed by a person.');
    }), 120_000);
  });
}

test('a sync also brings back late text of a folder that no brain has yet', () => classic(undefined, async ({ root, sync }) => {
  const path = join(process.env.GBRAIN_HOME!, 'not-added', 'plan.md');
  mkdirSync(dirname(path)); writeFileSync(path, note('First.'));
  const fd = openSync(path, 'a');
  writePageFile(path, note('Second.'), sha256(note('First.')));
  writeSync(fd, 'Typed by a person.\n'); closeSync(fd);
  await Bun.sleep(100);
  await sync(false);
  expect([readFileSync(path, 'utf8'), existsSync(join(root, 'notes/plan.md'))]).toEqual([`${note('Second.')}Typed by a person.\n`, true]);
}), 120_000);

test('late text comes back at once in a source that this computer took over from another one', () => managed(undefined, async ({ engine, ctx, root, sync }) => {
  const path = join(root, 'notes/plan.md');
  await sync(false);
  const fd = openSync(path, 'a');
  await op('put_page').handler(ctx, { slug: 'notes/plan', content: note('The agent changed this.'), expected_revision: (await engine.readPageSnapshot('notes/plan', { sourceId: 'default' }))!.revision });
  writeSync(fd, 'Typed by a person.\n'); closeSync(fd);
  // As `gbrain sources writer transfer` leaves it: only the host's binding names the folder here.
  for (const sql of ['ALTER TABLE sources DISABLE TRIGGER USER', `UPDATE sources SET local_path='/folder-of-the-other-computer' WHERE id='default'`, 'ALTER TABLE sources ENABLE TRIGGER USER']) await engine.executeRaw(sql);
  await Bun.sleep(100);
  await sweepKeptFiles(engine);
  expect(readFileSync(path, 'utf8')).toEndWith('The agent changed this.\nTyped by a person.\n');
}), 120_000);

test('a sync hears of kept text in its own source only and never where it is; gbrain doctor names it to the owner here', () => classic(undefined, async ({ engine, root }) => {
  const other = join(process.env.GBRAIN_HOME!, 'other'), notes: unknown[] = [];
  mkdirSync(other);
  for (const [folder, remote] of [[other, true], [root, true], [root, undefined]] as const) {
    const path = join(folder, `private-${notes.length}.md`);
    writeFileSync(path, note('First.'));
    const fd = openSync(path, 'r+');
    writePageFile(path, note('Second.'), sha256(note('First.')));
    ftruncateSync(fd, 0); writeSync(fd, note('Typed by a person.'), 0); closeSync(fd);
    writeFileSync(path, note('Changed since.'));
    const { reason_notices } = await performSync(engine, { ...OPTS, repoPath: root, remote } as SyncOpts);
    const said = JSON.stringify((reason_notices ?? []).filter(notice => notice.code === 'late_text_kept'));
    notes.push([said.includes('late_text_kept'), said.includes('private-')]);
  }
  expect(notes).toEqual([[false, false], [true, false], [true, false]]);
  // Found while another source was synced, it's told by every sync of its own source until somebody dealt with it.
  const link = join(process.env.GBRAIN_HOME!, 'link'); symlinkSync(other, link);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('other','other',$1)", [link]);
  const told = async () => ((await performSync(engine, { ...OPTS, sourceId: 'other', repoPath: link } as SyncOpts)).reason_notices ?? []).filter(notice => notice.code === 'late_text_kept').length;
  git(other, 'init', '-q'); commit(other);
  expect([await told(), await told()]).toEqual([1, 1]);
  const doctor = async (remote: boolean) => await lateTextEntry.run({ remote } as DoctorContext) as Check[];
  expect((await doctor(false)).map(check => [check.name, check.message.includes('private-0.md')])).toEqual([['late_text_kept', true]]);
  expect(await doctor(true)).toEqual([]);
  await withEnv({ GBRAIN_ENFORCED_MEMBER: 'alice-example' }, async () => expect(await doctor(false)).toEqual([]));
}), 120_000);
