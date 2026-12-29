/**
 * The text of a page whose records GBrain moved to another page is kept, and goes when that other page is purged.
 *
 * 1. Protects: `gbrain delete <new name> --purge` leaves no copy of the page behind when a plain sync found another page at
 *    the new name of a renamed file, moved everything there and deleted the page at the old name; also after
 *    `gbrain repair rename-identity`, a phantom folded into its canonical page, a merged duplicate, a rename of a page that
 *    was brought back from a copy, and a move to another engine.
 * 2. Fails when: the copy lies under the old name and nothing says which page has its text now; and when the copy of a page
 *    that was restored and deleted again, or of a page nobody purged, goes with it.
 * 3. Real seams: performSync on a Git checkout, the nightly cleanup, delete_page, `gbrain pages kept`, on PGLite and Postgres.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyMigrationKeptPages } from '../src/commands/migrate-kept-pages.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { performSync } from '../src/commands/sync.ts';
import { runPhantomRedirectPass } from '../src/core/cycle/phantom-redirect.ts';
import { __runPhantomRequestsForTests } from '../src/core/persistence/prepared-maintenance.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { dropKeptPages } from '../src/core/persistence/kept-pages.ts';
import { releasePreActivationClaims } from '../src/core/persistence/pre-activation-release.ts';
import { mergeTwinInto } from '../src/core/persistence/twin-merge.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { age } from './helpers/concept-rebuild-9653.ts';
import { CLAIM, git, gitSetup, keptBrain, note, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

beforeAll(() => { __runPhantomRequestsForTests(true); });
afterAll(() => { __runPhantomRequestsForTests(false); });

const OLD = 'people/alice', NEW = 'people/bob';
const person = (body: string) => `---\ntype: person\ntitle: Alice\n---\n\n${body}\n`;

/** The source has its folder only while `fn` runs: a save claims the folder it writes to, and a plain sync refuses a claimed one. */
async function inFolder<T>(at: KeptBrain, fn: () => Promise<T>): Promise<T> {
  const folder = (path: string | null) => at.engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [path]);
  await folder(at.root);
  try { return await fn(); } finally { await folder(null); }
}
const files = (at: KeptBrain) => ({
  write: (slug: string, content: string) => { mkdirSync(dirname(join(at.root, slug)), { recursive: true }); writeFileSync(join(at.root, `${slug}.md`), content); },
  sync: (message: string) => at.raw(async () => {
    git(at.root, 'add', '-A'); git(at.root, 'commit', '-qm', message);
    const home = mkdtempSync(join(tmpdir(), 'gbrain-kept-moved-'));
    try {
      return await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () => inFolder(at, () => performSync(at.engine, { repoPath: at.root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 })));
    } finally { rmSync(home, { recursive: true, force: true }); }
  }),
});
const deleted = async (at: KeptBrain, id: number) => (await at.engine.executeRaw<{ gone: boolean }>('SELECT deleted_at IS NOT NULL AS gone FROM pages WHERE id = $1', [id])).map(row => row.gone);
/** Where the claim still stands: live pages with their versions, and copies. */
const left = async (at: KeptBrain, words = 'QX7731') => (await at.engine.executeRaw<{ at: string }>(`SELECT 'page ' || slug AS at FROM pages WHERE compiled_truth LIKE $1 UNION ALL SELECT 'version ' || page_id FROM page_versions WHERE compiled_truth LIKE $1
  UNION ALL SELECT 'copy ' || k.slug || ' ' || r.tbl FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE r.data::text LIKE $1`, [`%${words}%`])).map(row => row.at).sort();
const purge = (at: KeptBrain, slug: string) => at.call('delete_page', { slug, purge: true });
const names = async (at: KeptBrain) => (await at.copies()).map(copy => copy.slug).sort();
/** The copies as a move to another engine carries them. */
async function inAnotherEngine(at: KeptBrain, run: (target: PGLiteEngine) => Promise<void>): Promise<void> {
  const target = new PGLiteEngine();
  await target.connect({});
  try {
    await target.initSchema();
    await copyMigrationKeptPages(at.engine, target);
    await run(target);
  } finally { await target.disconnect(); }
}
/** Ten days pass, with a retention longer than checkpoints live, and then the night comes. */
const later = async (at: KeptBrain, slug: string) => {
  await age(at.engine, slug, 240);
  await at.raw(() => purgeStaleCheckpoints(at.engine, 7));
  await at.night();
};

/** The file of OLD is renamed in Git to the name of a page that is already there; the plain sync moves everything to that page. */
async function renameOntoAnother(at: KeptBrain): Promise<{ old: number; now: number }> {
  const { write, sync } = files(at);
  write(OLD, person(`${CLAIM}.`));
  await sync('alice');
  const old = await at.id(OLD);
  await at.put(NEW, note('Something else.'));
  const now = await at.id(NEW);
  await moveFile(at);
  expect(await deleted(at, old)).toEqual([true]);
  expect(await deleted(at, now)).toEqual([false]);
  return { old, now };
}
async function moveFile(at: KeptBrain): Promise<void> {
  renameSync(join(at.root, `${OLD}.md`), join(at.root, `${NEW}.md`));
  expect((await files(at).sync('rename')).status).toBe('synced');
}

/** A brain without managed writes and a checkout of its own. */
const plainBrain = (backend: Parameters<typeof keptBrain>[0], run: (at: KeptBrain) => Promise<void>) => keptBrain(backend, false, async at => {
  await at.raw(() => releasePreActivationClaims(at.engine, { blocked: async () => null }));
  const root = mkdtempSync(join(tmpdir(), 'gbrain-kept-moved-'));
  try { gitSetup({ root }); await run({ ...at, root }); } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const backend of testBackends()) {
  test(`${backend}: a plain sync moves a page onto another one; purging that one after the night leaves nothing`, () => plainBrain(backend, async at => {
    const { old } = await renameOntoAnother(at);
    await later(at, OLD);
    expect(await deleted(at, old)).toEqual([]);
    expect(await left(at)).toEqual([`copy ${OLD} pages`, `page ${NEW}`]);
    await purge(at, NEW);
    expect(await left(at)).toEqual([]);
    expect(await names(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: purging it before the night leaves nothing after the night`, () => plainBrain(backend, async at => {
    const { old } = await renameOntoAnother(at);
    await purge(at, NEW);
    await later(at, OLD);
    expect(await deleted(at, old)).toEqual([]);
    expect(await left(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: the old page restored and deleted again keeps its copy when the other page is purged`, () => plainBrain(backend, async at => {
    const { old } = await renameOntoAnother(at);
    await at.call('restore_page', { slug: OLD });
    expect(await deleted(at, old)).toEqual([false]);
    await at.call('delete_page', { slug: OLD });
    await later(at, OLD);
    expect(await deleted(at, old)).toEqual([]);
    await purge(at, NEW);
    expect((await at.copies(OLD)).map(copy => copy.rows.pages!.map(row => String(row.compiled_truth).includes('QX7731')))).toEqual([[true]]);
  }), 240_000);

  test(`${backend}: older copies of the old page, and what came from it in other copies, go with the purge of the page that stays`, () => plainBrain(backend, async at => {
    const { write, sync } = files(at);
    write(OLD, person(`${CLAIM}.`));
    await sync('alice');
    await at.remove(OLD);
    await at.night();
    const [copy] = await at.copies(OLD);
    await at.cli('kept', 'restore', String(copy!.id));
    await at.put('notes/meeting', note('The meeting.'));
    await at.raw(async () => at.engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'mentions', 'the word KJ5520', 'manual')", [await at.id(OLD), await at.id('notes/meeting')]));
    await at.remove('notes/meeting');
    await at.night();
    expect(await left(at, 'KJ5520')).toEqual(['copy notes/meeting links']);
    await at.put(NEW, note('Something else.'));
    await moveFile(at);
    await later(at, OLD);
    expect(await names(at)).toEqual(['notes/meeting', OLD, OLD]);
    await purge(at, NEW);
    expect(await names(at)).toEqual(['notes/meeting']);
    expect(await left(at)).toEqual([]);
    expect(await left(at, 'KJ5520')).toEqual([]);
  }), 240_000);

  test(`${backend}: gbrain repair rename-identity`, () => plainBrain(backend, async at => {
    const { write, sync } = files(at), shared = Array.from({ length: 30 }, (_, i) => `- Shared meeting ${i}: the roadmap, hiring and next steps.`).join('\n');
    write('notes/plan-a', `---\ntype: note\n---\n\n${shared}\n`);
    await sync('plan');
    renameSync(join(at.root, 'notes/plan-a.md'), join(at.root, 'notes/roadmap.md'));
    write('notes/roadmap', `---\ntype: note\n---\n\n${shared}\n${CLAIM}.\n`);
    expect((await sync('move and edit')).identityDowngrades?.length).toBe(1);
    const provisional = await at.id('notes/roadmap'), kept = await at.id('notes/plan-a');
    const repair = (...args: string[]) => at.raw(async () => {
      const lines: string[] = [], log = console.log;
      console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
      try { await inFolder(at, () => runRepairCommand(at.engine, ['rename-identity', '--source', 'default', '--slug', 'notes/roadmap', ...args, '--json'])); } finally { console.log = log; }
      return JSON.parse(lines.join('\n')).results[0] as { preview_hash: string; outcomes: Record<string, number> };
    });
    const { preview_hash } = await repair();
    expect((await repair('--apply', '--expect', preview_hash, '--yes')).outcomes).toEqual({ carried: 1 });
    expect(await at.id('notes/roadmap')).toBe(kept);
    await later(at, `notes/roadmap~purged-${provisional}`);
    expect(await deleted(at, provisional)).toEqual([]);
    expect(await names(at)).toEqual([`notes/roadmap~purged-${provisional}`]);
    await purge(at, 'notes/roadmap');
    expect(await left(at)).toEqual([]);
  }), 240_000);

  for (const managed of [false, true]) test(`${backend}, managed writing ${managed ? 'on' : 'off'}: a phantom folded into its canonical page`, () => keptBrain(backend, managed, async at => {
    const { write } = files(at), as = <T>(fn: () => Promise<T>) => managed ? fn() : at.raw(fn);
    const canonical = '---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\n';
    await at.put('people/alice-example', canonical);
    // A page a sync made, without put_page's record of who wrote it.
    await at.raw(() => at.engine.putPage('alice', { type: 'concept', title: 'alice', compiled_truth: '# alice', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
    const stub = (await at.engine.readPageSnapshot('alice', { sourceId: 'default' }))!;
    write('alice', serializePageToMarkdown(stub.page, stub.tags));
    const phantom = await at.id('alice');
    expect(await as(() => runPhantomRedirectPass(at.engine, at.root, 'default', false))).toMatchObject({ redirected: 1 });
    expect(await deleted(at, phantom)).toEqual([true]);
    await later(at, 'alice');
    expect(await deleted(at, phantom)).toEqual([]);
    expect(await names(at)).toEqual(['alice']);
    await purge(at, 'people/alice-example');
    expect(await names(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: a merged duplicate`, () => plainBrain(backend, async at => {
    await at.put(OLD, person(`${CLAIM}.`));
    await at.put(NEW, person('Alice.'));
    const [twin, survivor] = [await at.id(OLD), await at.id(NEW)];
    await at.raw(() => at.engine.transaction(tx => mergeTwinInto(tx, { sourceId: 'default', incarnation: 'x', twin: { page_id: twin, slug: OLD } as never, survivor: { page_id: survivor, slug: NEW } as never })));
    await later(at, OLD);
    expect(await left(at)).toEqual([`copy ${OLD} page_versions`, `copy ${OLD} pages`]);
    await purge(at, NEW);
    expect(await left(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: both pages deleted and erased in the same night keep their copies, and an order for the one that stayed takes both`, () => plainBrain(backend, async at => {
    await renameOntoAnother(at);
    await at.remove(NEW);
    await later(at, OLD);
    expect(await names(at)).toEqual([OLD, NEW]);
    const [kept] = await at.copies(NEW);
    await at.cli('kept', 'restore', String(kept!.id));
    await purge(at, NEW);
    expect(await names(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: a purge of a new page at the name of the one that stayed leaves the copy of the moved page`, () => plainBrain(backend, async at => {
    await renameOntoAnother(at);
    await at.remove(NEW);
    await later(at, OLD);
    await at.put(NEW, note('A new page at the name.'));
    await purge(at, NEW);
    expect(await names(at)).toEqual([OLD]);
  }), 240_000);

  test(`${backend}: the page that stays gets another name before the night`, () => plainBrain(backend, async at => {
    await renameOntoAnother(at);
    await at.raw(() => at.engine.updateSlug(NEW, 'people/carol', { sourceId: 'default' }));
    await later(at, OLD);
    await at.put(NEW, note('A new page at the name.'));
    await purge(at, NEW);
    expect(await names(at)).toEqual([OLD]);
    await purge(at, 'people/carol');
    expect(await names(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: the page that stayed comes back from its copy under another name`, () => plainBrain(backend, async at => {
    await renameOntoAnother(at);
    await at.remove(NEW);
    await later(at, OLD);
    const [kept] = await at.copies(NEW);
    await at.cli('kept', 'restore', String(kept!.id), '--to', 'people/carol');
    await inAnotherEngine(at, async target => { expect((await target.transaction(tx => dropKeptPages(tx, 'default', { slugs: ['people/carol'] }))).copies).toBe(2); });
    await at.put(NEW, note('A new page at the name.'));
    await purge(at, NEW);
    // The copy that lies at this name goes, as with every purge by name; the other one belongs to the page under its new name.
    expect(await names(at)).toEqual([OLD]);
    await purge(at, 'people/carol');
    expect(await names(at)).toEqual([]);
  }), 240_000);

  test(`${backend}: a page brought back from its copy and renamed, its copy brought back once more, and a move to another engine`, () => plainBrain(backend, async at => {
    await at.put(OLD, person(`${CLAIM}.`));
    await at.remove(OLD);
    await at.night();
    const [copy] = await at.copies(OLD);
    await at.cli('kept', 'restore', String(copy!.id));
    await at.raw(() => at.engine.updateSlug(OLD, NEW, { sourceId: 'default' }));
    await at.cli('kept', 'restore', String(copy!.id), '--to', 'people/carol');
    await inAnotherEngine(at, async target => { expect((await target.transaction(tx => dropKeptPages(tx, 'default', { slugs: [NEW] }))).copies).toBe(1); });
    await purge(at, NEW);
    expect(await names(at)).toEqual([]);
  }), 240_000);
}
