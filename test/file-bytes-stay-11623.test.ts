import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { importManagedFiles } from '../src/core/persistence/import-mutations.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { writeTimelineEntryThrough } from '../src/core/timeline-write-through.ts';
import { addTakeToPage } from '../src/core/takes-write.ts';
import { applyProposalAction } from '../src/core/facts/proposal-supersede.ts';
import { writeDerivedPageThrough, writeDreamPageFile } from '../src/core/cycle/derived-write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

// #11623: a note saved as Windows-1252 or Latin-1 reads as text with U+FFFD for every accented letter. The page stores that
// text, so page and file compared equal, and the next write put the replacement characters over the user's file.
// #11622: one file with a NUL byte made a managed import of its whole folder fail.

const PROSE = 'Crème brûlée – served “warm” at the café.';
/** Windows-1252: Latin-1 plus the dash and the curly quotes most editors write. */
const cp1252 = (text: string) => Buffer.from([...text].map(c => ({ '–': 0x96, '—': 0x97, '“': 0x93, '”': 0x94 } as Record<string, number>)[c] ?? c.charCodeAt(0)));
const note = (title: string, body = PROSE) => `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`;

let home: string;
const ENGINES = process.env.DATABASE_URL ? ['pglite', 'postgres'] as const : ['pglite'] as const;
const engines: Partial<Record<typeof ENGINES[number], BrainEngine>> = {};
let closePostgres: (() => Promise<void>) | undefined;
const env = () => ({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit'), GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_SOURCE: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-11623-')));
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.pglite = lite;
  if (process.env.DATABASE_URL) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL); engines.postgres = pg.engine; closePostgres = pg.close; }
}, 120_000);
afterEach(async () => { for (const engine of Object.values(engines)) await disposePersistenceConsumer(engine); });
afterAll(async () => {
  for (const engine of Object.values(engines)) await engine.disconnect();
  await closePostgres?.(); rmSync(home, { recursive: true, force: true });
});
/** One test per engine, so each engine reports its own result. */
const each = (name: string, fn: (engine: BrainEngine) => Promise<void>) => {
  for (const kind of ENGINES) test(`${kind}: ${name}`, () => withEnv(env(), () => fn(engines[kind]!)), 180_000);
};

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content'); };

interface Fixture { id: string; root: string; engine: BrainEngine; path(slug: string): string; bytes(slug: string): Buffer; sync(): Promise<Awaited<ReturnType<typeof performSync>>> }
async function enableManaged(f: Pick<Fixture, 'id' | 'root' | 'engine'>) {
  await claimWorktree(f.engine, f.id, f.root);
  await f.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
}
/** A Git source holding `files`, synced; `managed` turns on the persistence coordinator for it first. */
async function fixture(engine: BrainEngine, managed: boolean, files: Record<string, Buffer | string>): Promise<Fixture> {
  const id = `src-${randomUUID().slice(0, 12)}`, root = join(home, id);
  mkdirSync(root); git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
  const path = (slug: string) => join(root, `${slug}.md`);
  for (const [slug, content] of Object.entries(files)) { mkdirSync(dirname(path(slug)), { recursive: true }); writeFileSync(path(slug), content); }
  commit(root);
  // The writer of an earlier managed fixture would mark this folder as managed too when it read the switch just before.
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
  if (managed) await enableManaged({ id, root, engine });
  const f: Fixture = { id, root, engine, path, bytes: slug => readFileSync(path(slug)),
    sync: () => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 } as Parameters<typeof performSync>[1]) };
  await f.sync();
  return f;
}
async function op(f: Fixture, name: string, params: Record<string, unknown>, remote = false) {
  const clientId = `client-${f.id}`;
  if (remote) await f.engine.executeRaw("INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id) VALUES($1,'Example client','test-only','read write',$2) ON CONFLICT DO NOTHING", [clientId, f.id]);
  const result = await dispatchToolCall(f.engine, name, params, { remote, sourceId: f.id,
    ...(remote ? { auth: { token: 'synthetic', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId: f.id, allowedSources: [f.id] } } : {}) } as Parameters<typeof dispatchToolCall>[3]);
  return { error: result.isError === true, text: result.content.map(c => (c as { text: string }).text).join('\n') };
}
const revision = async (f: Fixture, slug: string) => (await f.engine.readPageSnapshot(slug, { sourceId: f.id }))!.revision;

const MANAGED_WRITES: Array<[string, (f: Fixture, slug: string, remote: boolean) => Promise<{ error: boolean; text: string }>]> = [
  ['remember', (f, slug, remote) => op(f, 'remember', { fact: 'The menu changes on Monday', entity: slug, provenance: 'synthetic test' }, remote)],
  ['add_tag', (f, slug, remote) => op(f, 'add_tag', { slug, tag: 'lunch' }, remote)],
  ['add_timeline_entry', (f, slug, remote) => op(f, 'add_timeline_entry', { slug, date: '2026-12-01', summary: 'Tasting' }, remote)],
  ['append_page', (f, slug, remote) => op(f, 'append_page', { slug, text: 'Closed on Sunday.', request_id: randomUUID() }, remote)],
];
for (const [name, write] of MANAGED_WRITES) for (const remote of [false, true]) each(`managed: ${name} from ${remote ? 'a remote' : 'the local'} caller leaves a file that is not UTF-8 alone and writes a UTF-8 one`, async engine => {
  const original = cp1252(note('Menu'));
  const f = await fixture(engine, true, { 'people/menu': original, 'people/plain': note('Plain'), 'people/literal': note('Literal', 'A literal \uFFFD stays.') });
  const before = (await engine.readPageSnapshot('people/menu', { sourceId: f.id }))!.revision;
  const refused = await write(f, 'people/menu', remote);
  expect(f.bytes('people/menu').equals(original)).toBe(true);
  expect(refused.error).toBe(true);
  expect(refused.text).toContain('not UTF-8 text');
  expect(refused.text).toContain('Save the file as UTF-8');
  expect((await engine.readPageSnapshot('people/menu', { sourceId: f.id }))!.revision).toBe(before);
  for (const slug of ['people/plain', 'people/literal']) {
    const file = f.bytes(slug);
    expect(await write(f, slug, remote)).toMatchObject({ error: false });
    expect(f.bytes(slug).equals(file)).toBe(false);
  }
});

each('managed: saving the file as UTF-8 and syncing lets the write through, with every letter', async engine => {
  const f = await fixture(engine, true, { menu: cp1252(note('Menu')) });
  expect((await op(f, 'add_tag', { slug: 'menu', tag: 'lunch' })).text).toContain('Save the file as UTF-8');
  writeFileSync(f.path('menu'), note('Menu')); commit(f.root); await f.sync();
  expect(await op(f, 'add_tag', { slug: 'menu', tag: 'lunch' })).toMatchObject({ error: false });
  expect(f.bytes('menu').toString('utf8')).toContain(PROSE);
});

each('managed: a page whose file is not UTF-8 can still be deleted', async engine => {
  const f = await fixture(engine, true, { menu: cp1252(note('Menu')) });
  const revision = (await engine.readPageSnapshot('menu', { sourceId: f.id }))!.revision;
  expect(await op(f, 'delete_page', { slug: 'menu', expected_revision: revision, request_id: randomUUID() })).toMatchObject({ error: false });
  expect(existsSync(f.path('menu'))).toBe(false);
});

const FACT = (text: string) => ({ fact: text, kind: 'fact' as const, notability: 'medium' as const, source: 'synthetic test', visibility: 'world' as const, embedding: null, sessionId: null });
const target = (f: Fixture, slug: string) => ({ sourceId: f.id, localPath: f.root, slug, resolutionSource: 'exact_page' as const });
/** Adds a fact to the page's file, then saves the file again as Windows-1252, commits and syncs it. */
async function factOnResavedNote(f: Fixture, slug: string, text: string): Promise<{ id: number; original: Buffer }> {
  const written = await writeFactsToFence(f.engine, target(f, slug), [FACT(text)]);
  expect(written.inserted).toBe(1);
  const original = cp1252(f.bytes(slug).toString('utf8'));
  expect(original.includes(0xe8)).toBe(true);
  writeFileSync(f.path(slug), original); commit(f.root); await f.sync();
  return { id: written.ids[0]!, original };
}

each('unmanaged: page, fact, take, timeline and dream writers leave a file that is not UTF-8 alone', async engine => {
  const original = cp1252(note('Menu'));
  const names = ['page', 'fact', 'take', 'timeline', 'dream'];
  const f = await fixture(engine, false, Object.fromEntries(names.flatMap(name => [[`menu-${name}`, original], [`plain-${name}`, note('Plain')]])));
  const writers: Array<[string, (slug: string) => Promise<unknown>]> = [
    ['page', async slug => { await engine.addTag(slug, 'lunch', { sourceId: f.id }); return writePageThrough(engine, slug, { sourceId: f.id }); }],
    ['fact', slug => writeFactsToFence(engine, target(f, slug), [FACT('The chef moved in March')])],
    ['take', slug => addTakeToPage({ engine, slug, sourceId: f.id, brainDir: f.root }, { claim: 'The menu is too long', kind: 'take', holder: 'world' })],
    ['timeline', slug => writeTimelineEntryThrough(engine, slug, f.id, { date: '2026-12-01', summary: 'Tasting', source: 'synthetic test' })],
    ['dream', slug => writeDreamPageFile(engine, f.root, slug, f.id, { nativeSourceId: f.id, markdown: f.bytes(slug).toString('utf8') + '\nDreamt.\n' })],
  ];
  for (const [name, write] of writers) {
    await write(`menu-${name}`).catch(error => expect(String(error)).toContain('not UTF-8 text'));
    expect([name, f.bytes(`menu-${name}`).equals(original)]).toEqual([name, true]);
    await write(`plain-${name}`);
    const text = f.bytes(`plain-${name}`).toString('utf8');
    expect(text).toContain(PROSE);
    expect([name, text === note('Plain')]).toEqual([name, false]);
  }
});

each('unmanaged: a withdrawal and an accepted proposal leave a file that is not UTF-8 alone', async engine => {
  const f = await fixture(engine, false, { forget: note('Forget'), accept: note('Accept') });
  const forget = await factOnResavedNote(f, 'forget', 'The menu changes on Monday');
  await forgetFactInFence(engine, forget.id, { sourceId: f.id });
  expect(f.bytes('forget').equals(forget.original)).toBe(true);
  const accept = await factOnResavedNote(f, 'accept', 'The kitchen opens at noon');
  const [old] = await engine.executeRaw<{ entity_slug: string; visibility: string }>('SELECT entity_slug,visibility FROM facts WHERE id=$1', [accept.id]);
  const [next] = await engine.executeRaw<{ id: number }>("INSERT INTO facts(source_id,entity_slug,fact,source,visibility) VALUES($1,$2,'The kitchen opens at one','synthetic test',$3) RETURNING id", [f.id, old!.entity_slug, old!.visibility]);
  const [proposal] = await engine.executeRaw<{ id: number }>("INSERT INTO decide_proposals(source_id,sweep_id,pair_index,new_fact_id,old_fact_id,p_supersede,proposal_floor) VALUES($1,'sweep-example',0,$2,$3,0.9,0.5) RETURNING id", [f.id, next!.id, accept.id]);
  expect(await applyProposalAction(engine, Number(proposal!.id), 'accept')).toMatchObject({ status: 'refused' });
  expect(f.bytes('accept').equals(accept.original)).toBe(true);
  writeFileSync(f.path('accept'), accept.original.toString('latin1')); commit(f.root); await f.sync();
  expect(await applyProposalAction(engine, Number(proposal!.id), 'accept')).toMatchObject({ status: 'accepted' });
});

each('managed: importing a folder with one file that holds a NUL byte imports the others and names that one', async engine => {
  const f = await fixture(engine, true, { seed: note('Seed') });
  const folder = join(home, `incoming-${f.id}`); mkdirSync(folder);
  const files = Array.from({ length: 5 }, (_, i) => ({ filePath: join(folder, `n${i}.md`), sourcePath: `n${i}.md` }));
  files.forEach((file, i) => writeFileSync(file.filePath, note(`Note ${i}`, i === 2 ? 'Padded\0\0after a crash.' : `Text ${i}.`)));
  const results = await importManagedFiles(engine, files, { sourceId: f.id, noEmbed: true });
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  expect(results[2]).toMatchObject({ reason: { code: 'content_null_bytes', message: expect.stringContaining('n2.md holds a NUL byte (U+0000) on line 6') } });
  expect((await engine.getPage('n3', { sourceId: f.id }))!.compiled_truth).toBe('Text 3.');
});

each('managed: the first managed sync of a page with a database-only tag imports a file that is not UTF-8 without rewriting it', async engine => {
  const f = await fixture(engine, false, { menu: cp1252(note('Menu')), other: note('Other') });
  await engine.addTag('menu', 'lunch', { sourceId: f.id });
  await enableManaged(f);
  await engine.executeRaw("UPDATE persistence_host_bindings h SET git_durability='enabled' FROM persistence_source_bindings b WHERE b.worktree_id=h.worktree_id AND b.source_id=$1", [f.id]);   // sync writes the tag back only to a checkout this host commits
  const original = Buffer.concat([cp1252(note('Menu')), Buffer.from('\n')]);   // a commit that changes the file, not the page
  writeFileSync(f.path('menu'), original); writeFileSync(f.path('other'), note('Other', 'Changed.')); commit(f.root);
  const result = await f.sync();
  expect(result.status).toBe('synced');
  expect((result as { held?: unknown[] }).held ?? []).toEqual([]);
  expect(f.bytes('menu').equals(original)).toBe(true);
  expect((await engine.getPage('other', { sourceId: f.id }))!.compiled_truth).toBe('Changed.');
  expect(await engine.getTags('menu', { sourceId: f.id })).toEqual(['lunch']);
});

each('managed: import indexes a file in place that is not UTF-8 without rewriting it, private when it says so', async engine => {
  const f = await fixture(engine, true, { seed: note('Seed'), diary: note('Diary') });
  const original = cp1252(note('Menu')), diary = cp1252(note('Diary').replace('type: note', 'type: note\nvisibility: private')), code = cp1252('// café\nexport const open = true;\n');
  writeFileSync(f.path('menu'), original); writeFileSync(f.path('diary'), diary); writeFileSync(join(f.root, 'hours.ts'), code); writeFileSync(f.path('fresh'), note('Fresh'));
  const run = () => runImport(engine, [f.root, '--no-embed'], { sourceId: f.id } as Parameters<typeof runImport>[2]);
  expect((await run()).failures).toEqual([]);
  expect((await run()).failures).toEqual([]);
  expect([f.bytes('menu').equals(original), f.bytes('diary').equals(diary), readFileSync(join(f.root, 'hours.ts')).equals(code)]).toEqual([true, true, true]);
  expect((await engine.getPage('menu', { sourceId: f.id }))!.compiled_truth).toBe(original.toString('utf8').split('---\n\n')[1]!.trim());
  expect((await engine.getPage('diary', { sourceId: f.id }))!.frontmatter.visibility).toBe('private');
  expect((await engine.getPage('fresh', { sourceId: f.id }))!.compiled_truth).toBe(PROSE);
});

each('managed: sync of a folder without Git keeps a file that is not UTF-8, makes its page private when it says so, and finishes', async engine => {
  const id = `src-${randomUUID().slice(0, 12)}`, root = join(home, id), at = (slug: string) => join(root, `${slug}.md`);
  mkdirSync(root); writeFileSync(at('menu'), note('Menu')); writeFileSync(at('fresh'), note('Fresh'));
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
  await enableManaged({ id, root, engine });
  const sync = async () => {
    const result = await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 } as Parameters<typeof performSync>[1]);
    expect([result.status, result.failedFiles ?? 0]).toEqual(['synced', 0]);
  };
  const page = async (slug: string) => (await engine.getPage(slug, { sourceId: id }))!;
  await sync();
  expect((await page('menu')).compiled_truth).toBe(PROSE);
  const original = cp1252(note('Menu').replace('type: note', 'type: note\nvisibility: private'));
  writeFileSync(at('menu'), original); writeFileSync(at('fresh'), note('Fresh', 'Changed.'));
  await sync();
  await sync();
  expect(readFileSync(at('menu')).equals(original)).toBe(true);
  expect((await page('menu')).frontmatter.visibility).toBe('private');
  expect((await page('fresh')).compiled_truth).toBe('Changed.');
  writeFileSync(at('menu'), original.toString('latin1'));
  await sync();
  expect((await page('menu')).compiled_truth).toContain('Crème brûlée');
});

each('managed: the first managed sync of a page with a database-only tag imports a file that is not UTF-8 without rewriting it', async engine => {
  const f = await fixture(engine, false, { menu: cp1252(note('Menu')), other: note('Other') });
  await engine.addTag('menu', 'lunch', { sourceId: f.id });
  await enableManaged(f);
  await engine.executeRaw("UPDATE persistence_host_bindings h SET git_durability='enabled' FROM persistence_source_bindings b WHERE b.worktree_id=h.worktree_id AND b.source_id=$1", [f.id]);
  const original = Buffer.concat([cp1252(note('Menu')), Buffer.from('\n')]);
  writeFileSync(f.path('menu'), original); writeFileSync(f.path('other'), note('Other', 'Changed.')); commit(f.root);
  const result = await f.sync();
  expect(result.status).toBe('synced');
  expect((result as { held?: unknown[] }).held ?? []).toEqual([]);
  expect(f.bytes('menu').equals(original)).toBe(true);
  expect((await engine.getPage('other', { sourceId: f.id }))!.compiled_truth).toBe('Changed.');
  expect(await engine.getTags('menu', { sourceId: f.id })).toEqual(['lunch']);
});

each('managed: a page stored in segments keeps the bytes of a file that is not UTF-8, before and after sync read it', async engine => {
  await engine.setConfig('pages.segmented_storage', 'on');
  try {
    const text = note('Menu', Array.from({ length: 16_000 }, (_, i) => `${i}: ${PROSE} The kitchen opens at noon.`).join('\n\n'));
    const f = await fixture(engine, true, { menu: text });
    expect(await engine.executeRaw("SELECT body_storage FROM pages WHERE source_id=$1 AND slug='menu'", [f.id])).toEqual([{ body_storage: 'segmented' }]);
    const original = cp1252(text);
    writeFileSync(f.path('menu'), original);
    const append = () => op(f, 'append_page', { slug: 'menu', text: 'Closed on Sunday.', request_id: randomUUID() });
    expect((await append()).error).toBe(true);
    expect(f.bytes('menu').equals(original)).toBe(true);
    commit(f.root); await f.sync();
    const second = await append();
    expect(f.bytes('menu').subarray(0, original.length).equals(original)).toBe(true);
    expect(second.error || f.bytes('menu').toString('latin1').includes('Closed on Sunday.')).toBe(true);
  } finally { await engine.unsetConfig('pages.segmented_storage'); }
});
