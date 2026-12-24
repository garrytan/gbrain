import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runImport } from '../src/commands/import.ts';
import { runLintCore } from '../src/commands/lint.ts';
import { fixBacklinkGaps } from '../src/commands/backlinks.ts';
import { runFrontmatter } from '../src/commands/frontmatter.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { beginConnectorSync } from '../src/core/persistence/connector-sync.ts';
import { parseGitHubSourceConfig } from '../src/core/github-source.ts';
import { importRendered } from '../src/core/google/sweep-shared.ts';
import { githubConfig, options as connectorOptions } from './helpers/connector-fixture.ts';
import { importManagedFiles } from '../src/core/persistence/import-mutations.ts';
import { createStagedConnectorGitBatch, deleteConnectorPage, flushStagedConnectorGit, isLeaseLoss, publishConnectorPage, type ConnectorPublishCtx } from '../src/core/connectors/api-source.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { connectorFactsSession, retireFactsFromPage } from '../src/core/facts/retire.ts';
import { writeTimelineEntryThrough } from '../src/core/timeline-write-through.ts';
import { addTakeToPage } from '../src/core/takes-write.ts';
import { applyProposalAction } from '../src/core/facts/proposal-supersede.ts';
import { runPhantomRedirectPass, tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { writeDerivedPageThrough, writeDreamPageFile } from '../src/core/cycle/derived-write-through.ts';
import { applyAutoLinks, planAutoLinks } from '../src/core/entities/evidence/auto.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { publishMutation, recoverPublication } from '../src/core/persistence/coordinator.ts';
import { liveFileDrift } from '../src/core/persistence/drift-conflicts.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { frontmatterRepair } from '../src/core/repair/frontmatter.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { SUPERSESSION_THRESHOLDS_KEY } from '../src/core/facts/supersession-threshold.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

// #11623: a note saved as Windows-1252 or Latin-1 reads as text with U+FFFD for every accented letter. The page stores that
// text, so the page and the file compared equal, and the next write of the page put the replacement characters over the
// user's file: the letters were gone. No writer may change the bytes of such a file.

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

const MANAGED_WRITES: Array<[string, (f: Fixture, slug: string) => Promise<{ error: boolean; text: string }>]> = [
  ['remember', (f, slug) => op(f, 'remember', { fact: 'The menu changes on Monday', entity: slug, provenance: 'synthetic test' })],
  ['add_tag', (f, slug) => op(f, 'add_tag', { slug, tag: 'lunch' })],
  ['add_timeline_entry', (f, slug) => op(f, 'add_timeline_entry', { slug, date: '2026-12-01', summary: 'Tasting' })],
  ['append_page', (f, slug) => op(f, 'append_page', { slug, text: 'Closed on Sunday.', request_id: randomUUID() })],
  ['put_page', async (f, slug) => op(f, 'put_page', { slug, content: note('Menu', 'Rewritten.'), expected_revision: await revision(f, slug), request_id: randomUUID() })],
  ['put_page from a remote caller', async (f, slug) => op(f, 'put_page', { slug, content: note('Menu', 'Rewritten.'), expected_revision: await revision(f, slug), request_id: randomUUID() }, true)],
];
for (const [name, write] of MANAGED_WRITES) each(`managed: ${name} refuses a page whose file is not UTF-8 and writes a UTF-8 one`, async engine => {
  const original = cp1252(note('Menu'));
  const f = await fixture(engine, true, { 'people/menu': original, 'people/plain': note('Plain'), 'people/literal': note('Literal', 'A literal \uFFFD stays.') });
  const before = await engine.readPageSnapshot('people/menu', { sourceId: f.id });
  const refused = await write(f, 'people/menu');
  expect(f.bytes('people/menu').equals(original)).toBe(true);
  expect(refused.error).toBe(true);
  expect(refused.text).toContain('not UTF-8 text');
  expect(refused.text).toContain('file_not_utf8');
  expect((await engine.readPageSnapshot('people/menu', { sourceId: f.id }))!.revision).toBe(before!.revision);
  for (const slug of ['people/plain', 'people/literal']) {
    const file = f.bytes(slug);
    expect(await write(f, slug)).toMatchObject({ error: false });
    expect(f.bytes(slug).equals(file)).toBe(false);
  }
});

each('managed: the refusal is stored with its cause, and saving the file as UTF-8 clears it', async engine => {
  const f = await fixture(engine, true, { menu: cp1252(note('Menu')) });
  expect((await op(f, 'add_tag', { slug: 'menu', tag: 'lunch' })).error).toBe(true);
  const receipts = await engine.executeRaw<{ state: string; error_code: string; origin: string }>(
    "SELECT state,error_code,error_detail->>'origin' AS origin FROM persistence_requests WHERE source_id=$1 AND operation='add_tag'", [f.id]);
  expect(receipts).toEqual([{ state: 'conflict', error_code: 'source_changed', origin: 'file_not_utf8' }]);
  writeFileSync(f.path('menu'), note('Menu')); commit(f.root); await f.sync();
  expect(await op(f, 'add_tag', { slug: 'menu', tag: 'lunch' })).toMatchObject({ error: false });
  const text = f.bytes('menu').toString('utf8');
  expect(text).toContain(PROSE); expect(text).toContain('lunch');
});

each('managed: a page stored in segments names the encoding of its file and keeps its bytes', async engine => {
  await engine.setConfig('pages.segmented_storage', 'on');
  try {
    const text = note('Menu', Array.from({ length: 16_000 }, (_, i) => `${i}: ${PROSE} The kitchen opens at noon.`).join('\n\n'));
    const f = await fixture(engine, true, { menu: text });
    expect(await engine.executeRaw("SELECT body_storage FROM pages WHERE source_id=$1 AND slug='menu'", [f.id])).toEqual([{ body_storage: 'segmented' }]);
    const original = cp1252(text);
    writeFileSync(f.path('menu'), original);
    const refused = await op(f, 'append_page', { slug: 'menu', text: 'Closed on Sunday.', request_id: randomUUID() });
    expect(refused.error).toBe(true); expect(refused.text).toContain('file_not_utf8');
    expect(f.bytes('menu').equals(original)).toBe(true);
    expect(await liveFileDrift(engine, f.id, 'menu', undefined, { willWrite: true })).toMatchObject({ still_present: true, reason: 'file_not_utf8' });
  } finally { await engine.unsetConfig('pages.segmented_storage'); }
});

each('managed: a page whose file is not UTF-8 can still be deleted', async engine => {
  const f = await fixture(engine, true, { menu: cp1252(note('Menu')) });
  expect(await op(f, 'delete_page', { slug: 'menu', expected_revision: await revision(f, 'menu'), request_id: randomUUID() })).toMatchObject({ error: false });
  expect(existsSync(f.path('menu'))).toBe(false);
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

const FACT = (text: string) => ({ fact: text, kind: 'fact' as const, notability: 'medium' as const, source: 'synthetic test', visibility: 'world' as const, embedding: null, sessionId: null });
const target = (f: Fixture, slug: string) => ({ sourceId: f.id, localPath: f.root, slug, resolutionSource: 'exact_page' as const });
/** Adds a fact to the page's file, then saves the file again as Windows-1252, commits and syncs it. */
async function factOnResavedNote(f: Fixture, slug: string, text: string, edit = (body: string) => body): Promise<{ id: number; original: Buffer }> {
  const written = await writeFactsToFence(f.engine, target(f, slug), [FACT(text)]);
  expect(written.inserted).toBe(1);
  const original = cp1252(edit(f.bytes(slug).toString('utf8')));
  expect(original.includes(0xe8)).toBe(true);
  writeFileSync(f.path(slug), original); commit(f.root); await f.sync();
  return { id: written.ids[0]!, original };
}

each('unmanaged: page, fact, take, timeline and derived writers leave a file that is not UTF-8 alone', async engine => {
  const original = cp1252(note('Menu'));
  const f = await fixture(engine, false, { menu: original, plain: note('Plain') });
  const kept = () => expect(f.bytes('menu').equals(original)).toBe(true);
  expect(await writePageThrough(engine, 'menu', { sourceId: f.id })).toMatchObject({ written: false, skipped: 'file_not_utf8' }); kept();
  const facts = await writeFactsToFence(engine, target(f, 'menu'), [FACT('The chef moved in March')]);
  expect(facts).toMatchObject({ inserted: 0, legacyFallback: true }); expect(facts.warning).toContain('file_not_utf8'); kept();
  await expect(addTakeToPage({ engine, slug: 'menu', sourceId: f.id, brainDir: f.root }, { claim: 'The menu is too long', kind: 'take', holder: 'world' })).rejects.toThrow('not UTF-8 text'); kept();
  expect(await writeTimelineEntryThrough(engine, 'menu', f.id, { date: '2026-12-01', summary: 'Tasting', source: 'synthetic test' })).toMatchObject({ handled: false, skipped: 'file_not_utf8' }); kept();
  expect(await writeDerivedPageThrough(engine, 'menu', f.id)).toMatchObject({ written: false }); kept();
  expect(await writeDreamPageFile(engine, f.root, 'menu', f.id, { nativeSourceId: f.id, markdown: note('Menu', 'Dreamt.') })).toMatchObject({ written: false, held: expect.stringContaining('file_not_utf8') }); kept();
  expect(await writePageThrough(engine, 'plain', { sourceId: f.id })).toMatchObject({ written: true });
  expect(await writeFactsToFence(engine, target(f, 'plain'), [FACT('The chef moved in March')])).toMatchObject({ inserted: 1 });
  expect(await addTakeToPage({ engine, slug: 'plain', sourceId: f.id, brainDir: f.root }, { claim: 'The menu is too long', kind: 'take', holder: 'world' })).toMatchObject({ rowNum: 2 });   // rows count on from the fact
  expect(f.bytes('plain').toString('utf8')).toContain(PROSE);
});

each('unmanaged: a withdrawal, an accepted proposal and a phantom merge leave a file that is not UTF-8 alone', async engine => {
  const f = await fixture(engine, false, { forget: note('Forget'), accept: note('Accept'), 'people/alice-example': cp1252(note('Alice Example')), donor: note('Donor') });
  const forget = await factOnResavedNote(f, 'forget', 'The menu changes on Monday');
  expect(await forgetFactInFence(engine, forget.id, { sourceId: f.id })).toMatchObject({ ok: true, warning: expect.stringContaining('file_not_utf8') });
  expect(f.bytes('forget').equals(forget.original)).toBe(true);
  expect(await engine.executeRaw('SELECT id FROM facts WHERE id=$1 AND expired_at IS NOT NULL', [forget.id])).toHaveLength(1);

  const accept = await factOnResavedNote(f, 'accept', 'The kitchen opens at noon');
  const [old] = await engine.executeRaw<{ entity_slug: string; visibility: string }>('SELECT entity_slug,visibility FROM facts WHERE id=$1', [accept.id]);
  const [next] = await engine.executeRaw<{ id: number }>("INSERT INTO facts(source_id,entity_slug,fact,source,visibility) VALUES($1,$2,'The kitchen opens at one','synthetic test',$3) RETURNING id", [f.id, old!.entity_slug, old!.visibility]);
  const [proposal] = await engine.executeRaw<{ id: number }>("INSERT INTO decide_proposals(source_id,sweep_id,pair_index,new_fact_id,old_fact_id,p_supersede,proposal_floor) VALUES($1,'sweep-example',0,$2,$3,0.9,0.5) RETURNING id", [f.id, next!.id, accept.id]);
  expect(await applyProposalAction(engine, Number(proposal!.id), 'accept')).toMatchObject({ status: 'refused', reason: expect.stringContaining('file_not_utf8') });
  expect(f.bytes('accept').equals(accept.original)).toBe(true);
  const pair = () => engine.executeRaw('SELECT f.id,f.expired_at,f.superseded_by,p.status FROM facts f, decide_proposals p WHERE p.id=$1 AND f.id IN (p.new_fact_id,p.old_fact_id) ORDER BY f.id', [proposal!.id]);
  writeFileSync(f.path('accept'), accept.original.toString('latin1')); commit(f.root); await f.sync();
  expect(await applyProposalAction(engine, Number(proposal!.id), 'accept')).toMatchObject({ status: 'accepted' });
  const accepted = await pair(), resaved = cp1252(f.bytes('accept').toString('utf8'));
  writeFileSync(f.path('accept'), resaved);
  expect(await applyProposalAction(engine, Number(proposal!.id), 'undo')).toMatchObject({ status: 'refused', reason: expect.stringContaining('file_not_utf8') });
  expect(await pair()).toEqual(accepted);
  expect(f.bytes('accept').equals(resaved)).toBe(true);

  await phantomStub(f, 'Alice runs the kitchen');
  const alice = f.bytes('people/alice-example');
  const merged = await tryRedirectPhantom(engine, (await engine.getPage('alice', { sourceId: f.id }))!, f.id, f.root, false);
  expect(merged).toMatchObject({ outcome: 'drift', held: expect.stringContaining('file_not_utf8') });
  expect(f.bytes('people/alice-example').equals(alice)).toBe(true);
});

each('managed: forget_fact refuses a page whose file is not UTF-8 and rewrites a UTF-8 one', async engine => {
  const f = await fixture(engine, false, { menu: note('Menu'), plain: note('Plain') });
  const claim = 'The terrace has ten tables';
  const plain = await writeFactsToFence(engine, target(f, 'plain'), [FACT(claim)]);
  const menu = await factOnResavedNote(f, 'menu', 'The kitchen opens at noon');
  await enableManaged(f);
  const refused = await op(f, 'forget_fact', { id: menu.id, request_id: randomUUID() });
  expect(refused.error).toBe(true); expect(refused.text).toContain('file_not_utf8');
  expect(await op(f, 'forget_fact', { id: plain.ids[0]!, request_id: randomUUID() })).toMatchObject({ error: false });
  expect(f.bytes('menu').equals(menu.original)).toBe(true);
  expect(f.bytes('plain').toString('utf8')).toContain(`~~${claim}~~`);
});

each('managed: a file too large to import as one string is refused and names its encoding', async engine => {
  const f = await fixture(engine, true, { seed: note('Seed') });
  const original = Buffer.concat([Buffer.from(note('Big', 'A long synthetic line of text for a large page.\n'.repeat(560_000))), Buffer.from([0xe9, 0x0a])]);
  writeFileSync(f.path('big'), original);
  const [big] = await importManagedFiles(engine, [{ filePath: f.path('big'), sourcePath: 'big.md' }], { sourceId: f.id, noEmbed: true });
  expect(big!.status === 'rejected' && String(big!.reason)).toContain('not valid UTF-8');
  expect(f.bytes('big').equals(original)).toBe(true);
});

each('managed: importing a UTF-8 file from another folder does not replace a file that is not UTF-8', async engine => {
  const original = cp1252(note('Menu'));
  const f = await fixture(engine, true, { menu: original, plain: note('Plain') });
  const folder = join(home, `incoming-${f.id}`); mkdirSync(folder);
  const files = ['menu', 'plain'].map(slug => ({ filePath: join(folder, `${slug}.md`), sourcePath: `${slug}.md` }));
  for (const file of files) writeFileSync(file.filePath, note('Incoming', 'Rewritten.'));
  const [menu, plain] = await importManagedFiles(engine, files, { sourceId: f.id, noEmbed: true });
  expect(f.bytes('menu').equals(original)).toBe(true);
  expect(menu).toMatchObject({ status: 'rejected', reason: { reason: 'file_not_utf8' } });
  expect(plain).toMatchObject({ status: 'fulfilled' });
  expect(f.bytes('plain').toString('utf8')).toContain('Rewritten.');
});

each('unmanaged: a fact on a page whose file is not UTF-8 is superseded or retired only once the file can record it', async engine => {
  const f = await fixture(engine, false, { menu: note('Menu'), item: note('Item'), plain: note('Plain') });
  const old = await factOnResavedNote(f, 'menu', 'The kitchen opens at noon');
  const next = await writeFactsToFence(engine, target(f, 'plain'), [FACT('The kitchen opens at one')]);
  const item = await factOnResavedNote(f, 'item', 'The terrace opens in May');
  await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [item.id, connectorFactsSession(f.id, 'item')]);
  const supersede = () => forgetFactInFence(engine, old.id, { sourceId: f.id, supersededBy: { rowNum: null, factId: next.ids[0]! } });
  const retire = () => retireFactsFromPage(engine, { sourceId: f.id, slug: 'item', reason: 'changed upstream', managed: false });
  const active = async () => (await engine.executeRaw<{ fact: string }>("SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND fact <> 'The kitchen opens at one' ORDER BY fact", [f.id])).map(r => r.fact);
  // An ordinary sync reads the row back from the file, so an expiry the file does not record would not last.
  const again = async () => { await engine.executeRaw('UPDATE pages SET content_hash=$2 WHERE source_id=$1', [f.id, 'stale']); await f.sync(); await runExtractFacts(engine, { sourceId: f.id, slugs: ['menu', 'item'] }); };

  expect(await supersede()).toMatchObject({ ok: false, path: 'file_not_utf8', warning: expect.stringContaining('stays active') });
  expect(await retire()).toMatchObject({ retired: 0, failed: 1 });
  expect(await active()).toEqual(['The kitchen opens at noon', 'The terrace opens in May']);
  await again();
  expect(await active()).toEqual(['The kitchen opens at noon', 'The terrace opens in May']);
  expect([f.bytes('menu').equals(old.original), f.bytes('item').equals(item.original)]).toEqual([true, true]);

  for (const [slug, original] of [['menu', old.original], ['item', item.original]] as const) writeFileSync(f.path(slug), original.toString('latin1'));
  commit(f.root); await f.sync();
  await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [item.id, connectorFactsSession(f.id, 'item')]);
  expect(await supersede()).toMatchObject({ ok: true, path: 'fence' });
  expect(await retire()).toMatchObject({ retired: 1, failed: 0 });
  commit(f.root); await again();
  expect(await active()).toEqual([]);
});

each('unmanaged: a fact on another page whose file is not UTF-8 holds the connector item it came from, and goes with a deleted one', async engine => {
  for (const staged of [true, false]) {
    const f = await fixture(engine, false, { menu: note('Menu'), attic: note('Attic'), bar: note('Bar'), item: note('Item', 'The kitchen opens at noon.') });
    const fact = await factOnResavedNote(f, 'menu', 'The kitchen opens at noon');
    const own = () => engine.executeRaw('UPDATE facts SET source_session=$2 WHERE source_id=$1', [f.id, connectorFactsSession(f.id, 'item')]);
    await own();
    const ctx = (): ConnectorPublishCtx => ({ engine, sourceId: f.id, managed: null, label: 'Example', tag: 'example', record: 'git', dir: f.root,
      summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 }, ...(staged ? { stagedGit: createStagedConnectorGitBatch() } : {}) });
    const publish = async (body: string, front = '') => {
      const c = ctx();
      await publishConnectorPage(c, { relPath: 'item.md', markdown: note('Item', body).replace('type: note\n', `type: note\n${front}`), commitMessage: 'update', privateMessage: 'remove', retireReason: 'changed upstream' });
      if (staged) await flushStagedConnectorGit(c, 'example: update');
      return c.summary.factsRetired;
    };
    const active = async () => (await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1 AND expired_at IS NULL', [f.id])).length;
    const withdrawn = async () => (await engine.executeRaw('SELECT 1 FROM fact_withdrawals WHERE source_id=$1', [f.id])).length;
    const before = f.bytes('item');
    await expect(publish('The kitchen opens at one.')).rejects.toMatchObject({ code: 'file_not_utf8', message: expect.stringContaining('menu') });
    expect([f.bytes('item').equals(before), f.bytes('menu').equals(fact.original), await active()]).toEqual([true, true, 1]);
    writeFileSync(f.path('menu'), fact.original.toString('latin1')); commit(f.root); await f.sync(); await own();
    expect(await publish('The kitchen opens at one.')).toBe(1);
    expect(await active()).toBe(0);

    // A page that turns private takes its facts along; one that already was private is held like any other.
    await factOnResavedNote(f, 'attic', 'The attic opens at two');
    const secret = await factOnResavedNote(f, 'menu', 'The cellar opens at ten');
    await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [secret.id, connectorFactsSession(f.id, 'item')]);
    const hidden = (body: string) => publish(body, staged ? '' : 'visibility: private\n');
    // A staged source always renders public pages: there it is the owner who marks the page private.
    // Elsewhere the stored page is still readable (`visibility: world` wins over the alias) and an interrupted run already removed its file.
    const stored = staged ? { visibility: 'private' } : { visibility: 'world', access: 'private' };
    await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter || $2::text::jsonb WHERE source_id=$1 AND slug='item'`, [f.id, JSON.stringify(stored)]);
    if (!staged) rmSync(f.path('item'));
    expect(await withdrawn()).toBe(0);
    expect(await hidden('The cellar opens at ten.')).toBe(1);
    expect([await active(), await withdrawn(), f.bytes('menu').equals(secret.original)]).toEqual([1, 1, true]);
    await own();
    await expect(hidden('The cellar opens at ten. More.')).rejects.toMatchObject({ code: 'file_not_utf8' });
    expect([await active(), await withdrawn()]).toEqual([1, 1]);

    // The upstream item is gone: its page is removed, and the claim stays out when the other file is saved as UTF-8.
    const again = await factOnResavedNote(f, 'bar', 'The bar opens at six'); await own();
    await deleteConnectorPage(ctx(), 'item.md', 'remove', 'deleted upstream');
    expect(await active()).toBe(0);
    expect(f.bytes('bar').equals(again.original)).toBe(true);
    writeFileSync(f.path('bar'), again.original.toString('latin1')); commit(f.root); await f.sync();
    await runExtractFacts(engine, { sourceId: f.id, slugs: ['bar'] });
    expect(await active()).toBe(0);
  }
});

each('unmanaged: a file saved in another encoding while a fact is superseded or retired keeps the fact as it was', async engine => {
  const text = note('Menu', 'Served at the caf\uFFFD.');
  const f = await fixture(engine, false, { old: text, item: text, gone: text, next: note('Next') });
  const next = await writeFactsToFence(engine, target(f, 'next'), [FACT('The kitchen opens at one')]);
  const during = async (slug: string, claim: string, run: (late: BrainEngine, id: number) => Promise<unknown>) => {
    const { ids: [id] } = await writeFactsToFence(engine, target(f, slug), [FACT(claim)]);
    await engine.executeRaw("UPDATE facts SET source_session=$2, valid_until='2031-05-01T10:00:00.123456Z' WHERE id=$1", [id, connectorFactsSession(f.id, slug)]);
    const row = () => engine.executeRaw('SELECT expired_at,valid_until::text,superseded_by FROM facts WHERE id=$1', [id]);
    const before = await row(), late = lateSave(f.path(slug));
    const result = await run(savedDuring(engine, sql => /^\s*UPDATE facts SET valid_until/.test(sql ?? ''), () => writeFileSync(f.path(slug), late)), id!);
    expect(f.bytes(slug).equals(late)).toBe(true);
    return { result, kept: JSON.stringify(await row()) === JSON.stringify(before) };
  };
  expect(await during('old', 'The kitchen opens at noon', (late, id) => forgetFactInFence(late, id, { sourceId: f.id, supersededBy: { rowNum: null, factId: next.ids[0]! } })))
    .toMatchObject({ result: { ok: false, path: 'file_not_utf8' }, kept: true });
  const retire = (slug: string, gone: boolean) => (late: BrainEngine) => retireFactsFromPage(late, { sourceId: f.id, slug, reason: 'changed upstream', managed: false, gone });
  expect(await during('item', 'The terrace opens in May', retire('item', false))).toMatchObject({ result: { retired: 0, failed: 1 }, kept: true });
  expect(await during('gone', 'The cellar opens at ten', retire('gone', true))).toMatchObject({ result: { retired: 1, failed: 0 }, kept: false });
  expect((await engine.executeRaw('SELECT 1 FROM fact_withdrawals WHERE source_id=$1', [f.id])).length).toBe(1);
});

each('a deleted item takes its fact from a page whose file is not UTF-8, and an equal fact somebody else stated stays', async engine => {
  for (const managed of [false, true]) {
    const f = await fixture(engine, false, { menu: note('Menu'), other: note('Other'), attic: note('Attic') });
    const claim = 'The terrace opens in May';
    const items = [await factOnResavedNote(f, 'menu', claim), await factOnResavedNote(f, 'attic', 'The attic opens at two')];
    // The same sentence about the same page, remembered by a person.
    const [stated] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,source,source_session) SELECT source_id,entity_slug,fact,kind,visibility,'stated',NULL FROM facts WHERE id=$1 RETURNING id`, [items[0]!.id]);
    for (const item of items) await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [item.id, connectorFactsSession(f.id, 'item')]);
    const active = async (id: number) => (await engine.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND expired_at IS NULL', [id])).length === 1;
    if (managed) await enableManaged(f);
    const retire = (gone: boolean) => retireFactsFromPage(engine, { sourceId: f.id, slug: 'item', reason: 'deleted upstream', managed, gone });
    expect({ managed, result: await retire(false) }).toMatchObject({ managed, result: { retired: 0, failed: 2 } });
    expect([await active(items[0]!.id), await active(items[1]!.id)]).toEqual([true, true]);
    await retire(true);
    // A managed brain leaves the doubled claim active: the same sentence is active anyway.
    expect({ managed, rows: [await active(items[0]!.id), await active(items[1]!.id), await active(Number(stated!.id))] }).toEqual({ managed, rows: [managed, false, true] });
    expect([f.bytes('menu').equals(items[0]!.original), f.bytes('attic').equals(items[1]!.original)]).toEqual([true, true]);
    if (managed) continue;
    writeFileSync(f.path('attic'), items[1]!.original.toString('latin1')); commit(f.root); await f.sync();
    await runExtractFacts(engine, { sourceId: f.id, slugs: ['attic'] });
    expect((await engine.executeRaw('SELECT 1 FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL', [f.id, 'The attic opens at two'])).length).toBe(0);
  }
});

each('a statement somebody wrote into the row of a gone item\'s fact stays, also when the file is not UTF-8', async engine => {
  for (const encoded of [false, true]) for (const managed of [false, true]) for (const written of ['The kitchen opens at noon', 'The pantry opens at five']) {
    const f = await fixture(engine, false, { menu: note('Menu') });
    const { ids } = await writeFactsToFence(engine, target(f, 'menu'), [FACT('The kitchen opens at noon'), FACT('The lounge opens at three')]);
    await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE source_id=$1', [f.id, connectorFactsSession(f.id, 'item')]);
    const text = f.bytes('menu').toString('utf8'), edited = text.replace('synthetic test |', 'manual |').replace('The kitchen opens at noon', written);
    expect(edited).not.toBe(text);
    const bytes = encoded ? cp1252(edited) : Buffer.from(edited);
    writeFileSync(f.path('menu'), bytes); commit(f.root); await f.sync();   // saved and synced, not indexed yet
    if (managed) await enableManaged(f);
    const done = await retireFactsFromPage(engine, { sourceId: f.id, slug: 'item', reason: 'deleted upstream', managed, gone: true });
    const state = async () => {
      const body = (await engine.getPage('menu', { sourceId: f.id }))!.compiled_truth.split('\n');
      return { theirs: body.find(line => line.includes(written)), lounge: (await engine.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND expired_at IS NULL', [ids[1]])).length };
    };
    const as = { encoded, managed, written };
    expect({ ...as, done, ...await state() }).toMatchObject({ ...as, done: managed ? { retired: 1, failed: 1 } : { retired: 2, failed: 0 }, theirs: expect.not.stringContaining('~~'), lounge: 0 });
    if (encoded) expect(f.bytes('menu').equals(bytes)).toBe(true);
    if (managed) continue;
    // Saved as UTF-8, the file still lacks the withdrawal's mark: re-saving the page, as the warning says, puts the two in step.
    if (encoded) { writeFileSync(f.path('menu'), edited); commit(f.root); await f.sync(); expect(await writePageThrough(engine, 'menu', { sourceId: f.id })).toMatchObject({ written: true }); }
    await runExtractFacts(engine, { sourceId: f.id, slugs: ['menu'] });
    expect({ ...as, active: (await engine.executeRaw<{ fact: string; source: string }>('SELECT fact, source FROM facts WHERE source_id=$1 AND expired_at IS NULL', [f.id])) }).toEqual({ ...as, active: [{ fact: written, source: 'manual' }] });
  }
});

each('unmanaged: a statement that takes the row while the gone item\'s fact is withdrawn stays', async engine => {
  // The same claim or another one: saved in the file while the page is read, only saved in the file, synced,
  // or read into the fact itself when the withdrawal starts.
  for (const claim of ['The kitchen opens at noon', 'The pantry opens at five']) for (const reached of ['late', 'file', 'page', 'fact']) {
    const f = await fixture(engine, false, { menu: note('Menu') });
    const { ids } = await writeFactsToFence(engine, target(f, 'menu'), [FACT('The kitchen opens at noon')]);
    await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [ids[0], connectorFactsSession(f.id, 'item')]);
    const text = f.bytes('menu').toString('utf8'), edited = text.replace('synthetic test |', 'manual |').replace('The kitchen opens at noon', claim);
    writeFileSync(f.path('menu'), cp1252(text)); commit(f.root); await f.sync();
    let transactions = 0;
    const late = savedDuring(engine, (_sql, method) => {
      if (method === 'transaction') transactions++;
      return transactions >= 2 && (reached !== 'late' || method === 'readLiveStoredBody');
    }, async () => {
      writeFileSync(f.path('menu'), cp1252(edited)); commit(f.root);
      if (reached === 'page' || reached === 'fact') await f.sync();
      if (reached === 'fact') await runExtractFacts(engine, { sourceId: f.id, slugs: ['menu'] });
    });
    const as = { claim, reached };
    expect({ ...as, ...await retireFactsFromPage(late, { sourceId: f.id, slug: 'item', reason: 'deleted upstream', managed: false, gone: true }) }).toMatchObject({ ...as, failed: 0, ...(reached === 'fact' ? {} : { retired: 1 }) });
    expect(f.bytes('menu').equals(cp1252(edited))).toBe(true);
    writeFileSync(f.path('menu'), edited); commit(f.root); await f.sync(); await writePageThrough(engine, 'menu', { sourceId: f.id });
    await runExtractFacts(engine, { sourceId: f.id, slugs: ['menu'] });
    expect({ ...as, file: f.bytes('menu').toString('utf8').includes('~~'), active: await engine.executeRaw<{ fact: string; source: string }>('SELECT fact, source FROM facts WHERE source_id=$1 AND expired_at IS NULL', [f.id]) })
      .toEqual({ ...as, file: false, active: [{ fact: claim, source: 'manual' }] });
  }
});

each('unmanaged: a gone item\'s fact with letters the file cannot show stays withdrawn once the file is UTF-8', async engine => {
  const f = await fixture(engine, false, { menu: note('Menu') });
  const { ids } = await writeFactsToFence(engine, target(f, 'menu'), [FACT('The crème brûlée is served at noon')]);
  await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [ids[0], connectorFactsSession(f.id, 'item')]);
  const text = f.bytes('menu').toString('utf8');
  writeFileSync(f.path('menu'), cp1252(text)); commit(f.root); await f.sync();
  expect(await retireFactsFromPage(engine, { sourceId: f.id, slug: 'item', reason: 'deleted upstream', managed: false, gone: true })).toMatchObject({ retired: 1, failed: 0 });
  expect(f.bytes('menu').equals(cp1252(text))).toBe(true);
  writeFileSync(f.path('menu'), text); commit(f.root); await f.sync(); await writePageThrough(engine, 'menu', { sourceId: f.id });
  await runExtractFacts(engine, { sourceId: f.id, slugs: ['menu'] });
  expect(await engine.executeRaw('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL', [f.id])).toEqual([]);
});

each('two items that are deleted or turn private do not keep their shared claim active, a statement saved meanwhile stays', async engine => {
  const run = async (managed: boolean, ends: 'deleted' | 'purged' | 'private', visibility: 'world' | 'private', claims = ['The terrace opens in May', 'the terrace opens in May!'], origin: 'session' | 'context' = 'session', source = ends === 'purged' ? 'sync:import' : 'fence:reconcile') => {
    const f = await fixture(engine, false, { menu: note('Menu'), 'items/one': note('One'), 'items/two': note('Two') });
    const { ids } = await writeFactsToFence(engine, target(f, 'menu'), claims.map(claim => ({ ...FACT(claim), visibility, source })));
    expect(ids).toHaveLength(claims.length);
    const original = cp1252(f.bytes('menu').toString('utf8')); writeFileSync(f.path('menu'), original); commit(f.root); await f.sync();
    const items = ids.map((id, at) => ({ slug: ['items/one', 'items/two'][at]!, id }));
    for (const { slug, id } of items) await engine.executeRaw(`UPDATE facts SET ${origin === 'session' ? 'source_session' : 'context'}=$2 WHERE id=$1`, [id, origin === 'session' ? connectorFactsSession(f.id, slug) : slug]);
    if (managed) await enableManaged(f);
    const active = async () => (await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [f.id])).map(row => Number(row.id));
    // Prepares a state the brain is in, past the coordinator of a managed one.
    const seed = async <T>(sql: string, params: unknown[]): Promise<T[]> => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      const rows = await engine.executeRaw<T & Record<string, unknown>>(sql, params);
      if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      return rows;
    };
    const page = (slug: string) => seed(ends === 'purged' ? 'DELETE FROM pages WHERE source_id=$1 AND slug=$2' : ends === 'deleted' ? 'UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug=$2'
        : `UPDATE pages SET frontmatter=frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND slug=$2`, [f.id, slug]);
    const end = async (slug: string, over: BrainEngine = engine) => {
      if (ends === 'private') await page(slug);
      await retireFactsFromPage(over, { sourceId: f.id, slug, reason: 'gone upstream', managed, gone: true });
      if (ends !== 'private') await page(slug);
      expect(f.bytes('menu').equals(original)).toBe(true);
    };
    return { f, items, active, seed, page, end };
  };
  for (const managed of [false, true]) {
    for (const [ends, origin] of [['deleted', 'session'], ['private', 'session'], ['deleted', 'context'], ['purged', 'context'], ['private', 'context']] as const) {
      const { f, items, active, end } = await run(managed, ends, 'world', undefined, origin);
      await end('items/one');
      expect({ managed, ends, origin, two: (await active()).includes(items[1]!.id) }).toEqual({ managed, ends, origin, two: true });
      if (origin === 'session') await runExtractFacts(engine, { sourceId: f.id, slugs: ['menu'] });   // the unreadable file still states both rows
      await end('items/two');
      expect({ managed, ends, origin, active: await active() }).toEqual({ managed, ends, origin, active: [] });
    }
    // A private claim of an item that is private itself is a statement like any other.
    const own = await run(managed, 'private', 'private');
    await own.page('items/two'); await own.end('items/one');
    expect({ managed, two: (await own.active()).includes(own.items[1]!.id) }).toEqual({ managed, two: true });
    // Somebody states it by hand and names a link, or the item, as where it is from.
    for (const from of ['https://example.invalid/menu', 'items/two']) {
      const hand = await run(managed, 'private', 'world');
      await hand.seed("UPDATE facts SET source='manual', source_session=NULL, context=$2 WHERE id=$1 RETURNING id", [hand.items[1]!.id, from]);
      await hand.page('items/two'); await hand.end('items/one');
      expect({ managed, from, two: (await hand.active()).includes(hand.items[1]!.id) }).toEqual({ managed, from, two: true });
    }
    // A page that was purged is known by its record when the row names no source.
    const purged = await run(managed, 'purged', 'world', undefined, 'context', 'fence:reconcile');
    await purged.seed("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ($1,'made-up','items/one') RETURNING slug", [purged.f.id]);
    await purged.page('items/one'); await purged.end('items/two');
    expect({ managed, active: await purged.active() }).toEqual({ managed, active: [] });
    // Somebody states the claim after the item's rows were read and before the withdrawal starts.
    const late = await run(managed, 'deleted', 'world', ['The terrace opens in May']);
    let stated = 0, transactions = 0;
    await late.end('items/one', savedDuring(engine, (sql, method) => managed ? /config->>'role' AS role FROM sources/.test(sql ?? '') : method === 'transaction' && ++transactions === 2, async () => {
      const [row] = await late.seed<{ id: number }>(`INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,source) SELECT source_id,entity_slug,fact,kind,visibility,'stated' FROM facts WHERE id=$1 RETURNING id`, [late.items[0]!.id]);
      stated = Number(row!.id);
    }));
    expect(stated).toBeGreaterThan(0);
    expect({ managed, stated: (await late.active()).includes(stated) }).toEqual({ managed, stated: true });
    expect(await engine.executeRaw('SELECT 1 FROM fact_withdrawals WHERE source_id=$1', [late.f.id])).toHaveLength(0);
  }
});

each('managed: a connector item that is deleted or turns private is not held for a file that is not UTF-8', async engine => {
  const f = await fixture(engine, false, { item: note('Item'), turns: cp1252(note('Turns')), saved: note('Saved'), gone: cp1252(note('Gone')), late: note('Late'), diner: note('Diner') });
  const fact = await factOnResavedNote(f, 'diner', 'The cellar opens at ten');
  await engine.executeRaw('UPDATE facts SET source_session=$2 WHERE id=$1', [fact.id, connectorFactsSession(f.id, 'turns')]);
  await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [f.id, JSON.stringify(githubConfig)]);
  await enableManaged(f);
  const kept = Object.fromEntries(['turns', 'saved', 'gone', 'late'].map(slug => [slug, cp1252(note(slug === 'saved' || slug === 'late' ? slug[0]!.toUpperCase() + slug.slice(1) : slug === 'turns' ? 'Turns' : 'Gone'))]));
  for (const slug of ['saved', 'late']) writeFileSync(f.path(slug), kept[slug]!);   // saved in another encoding after the last sync
  const session = (await beginConnectorSync(engine, f.id, 'github', parseGitHubSourceConfig(githubConfig, f.root), connectorOptions))!;
  const ctx: ConnectorPublishCtx = { engine, sourceId: f.id, managed: session, label: 'Example', tag: 'example', record: 'git', dir: f.root,
    summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
  const publish = (slug: string, front = '') => publishConnectorPage(ctx, { relPath: `${slug}.md`, markdown: note(slug, 'Upstream.').replace('type: note\n', `type: note\n${front}`), commitMessage: 'update', privateMessage: 'remove', retireReason: 'turned private' });
  const page = async (slug: string) => engine.getPage(slug, { sourceId: f.id });
  for (const slug of ['turns', 'saved']) {
    expect(await publish(slug).catch(error => ({ code: error.code, reason: error.reason }))).toEqual({ code: 'source_changed', reason: 'file_not_utf8' });
    expect(await publish(slug, 'visibility: private\n')).toBe('modified');
    expect((await page(slug))!.frontmatter.visibility).toBe('private');
    expect(f.bytes(slug).equals(kept[slug]!)).toBe(true);
  }
  expect((await engine.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND expired_at IS NULL', [fact.id])).length).toBe(0);
  expect(f.bytes('diner').equals(fact.original)).toBe(true);
  for (const slug of ['gone', 'late']) {
    expect((await session.page(slug))!.slug).toBe(slug);
    await deleteConnectorPage(ctx, `${slug}.md`, 'remove', 'deleted upstream');
    expect(await page(slug)).toBeNull();
  }
  expect(ctx.summary.deleted).toBe(2);
  expect(f.bytes('late').equals(kept.late!)).toBe(true);
});

each('unmanaged: a Google item that turns private is private at once, also when its file is not UTF-8', async engine => {
  const original = cp1252(note('Event'));
  const f = await fixture(engine, false, { event: original });
  const summary = { pagesAffected: [], chunksCreated: 0, added: 0, modified: 0 };
  const run = (markdown: string) => importRendered({ engine, sourceId: f.id, cfg: { account: 'alice@example.com', dir: f.root }, opts: {}, log() {}, tick() {} } as never, 'event.md', markdown, undefined as never, summary as never, new Set());
  await expect(run(note('Event', 'Moved to noon.'))).rejects.toMatchObject({ code: 'file_not_utf8' });
  await run(note('Event', 'Moved to noon.').replace('type: note\n', 'type: note\nvisibility: private\n'));
  expect((await engine.getPage('event', { sourceId: f.id }))!.frontmatter.visibility).toBe('private');
  expect(f.bytes('event').equals(original)).toBe(true);
});

each('unmanaged: a fact restated on a page whose file is not UTF-8 is added beside the old one, which is not expired', async engine => {
  const f = await fixture(engine, false, { menu: note('Menu'), plain: note('Plain') });
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: { OPENAI_API_KEY: 'test-only' } });
  __setEmbedTransportForTests((async (opts: { values: string[] }) => ({ embeddings: opts.values.map(() => Array.from({ length: LEGACY_EMBEDDING_CONFIG.embedding_dimensions }, (_, i) => i ? 0 : 1)) })) as never);
  try {
    await engine.setConfig(SUPERSESSION_THRESHOLDS_KEY, JSON.stringify({ [`${LEGACY_EMBEDDING_CONFIG.embedding_model}@${LEGACY_EMBEDDING_CONFIG.embedding_dimensions}`]: 0.9 }));
    const write = (slug: string, fact: string) => writeSingleFact(engine, f.id, { fact, provenance: 'synthetic test', entity: slug, kind: 'fact' });
    const old = await write('menu', 'The kitchen opens at noon');
    const saved = cp1252(f.bytes('menu').toString('utf8'));
    writeFileSync(f.path('menu'), saved); commit(f.root); await f.sync();
    expect(await write('menu', 'The kitchen opens at one')).toMatchObject({ status: 'inserted' });
    expect(await engine.executeRaw('SELECT id FROM facts WHERE id=$1 AND expired_at IS NULL AND superseded_by IS NULL', [old.id])).toHaveLength(1);
    expect(f.bytes('menu').equals(saved)).toBe(true);
    await write('plain', 'The terrace opens in May');
    expect(await write('plain', 'The terrace opens in June')).toMatchObject({ status: 'superseded' });
  } finally { await engine.unsetConfig(SUPERSESSION_THRESHOLDS_KEY); __setEmbedTransportForTests(null); resetGateway(); }
});

each('unmanaged: a withdrawal of a fact below the timeline of a page whose file is not UTF-8 is struck in the stored page', async engine => {
  const f = await fixture(engine, false, { low: note('Low') });
  const low = await factOnResavedNote(f, 'low', 'The terrace opens in May', text => { const at = text.indexOf('## Facts'); return `${text.slice(0, at)}<!-- timeline -->\n\n- **2026-12-01** | Tasting\n\n${text.slice(at)}`; });
  expect((await engine.getPage('low', { sourceId: f.id }))!.timeline).toContain('| The terrace opens in May');
  expect(await forgetFactInFence(engine, low.id, { sourceId: f.id })).toMatchObject({ ok: true, warning: expect.stringContaining('file_not_utf8') });
  expect((await engine.getPage('low', { sourceId: f.id }))!.timeline).toContain('~~The terrace opens in May~~');
  await runExtractFacts(engine, { sourceId: f.id, slugs: ['low'] });
  expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1 AND expired_at IS NULL', [f.id])).toEqual([]);
  expect(f.bytes('low').equals(low.original)).toBe(true);
});

/** `engine`, running `save` once, at the first call `when` accepts: a query (its `sql`) or another method, in a transaction too. */
function savedDuring(engine: BrainEngine, when: (sql: string | undefined, method: string) => boolean, save: () => void | Promise<void>): BrainEngine {
  let saved = false;
  const watch = (target: BrainEngine): BrainEngine => new Proxy(target, { get(real, key) {
    const value = Reflect.get(real, key, real);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      if (!saved && when(key === 'executeRaw' ? String(args[0]) : undefined, String(key))) {
        saved = true;
        const saving = save();
        if (saving) return saving.then(() => (watch(real) as unknown as Record<string, (...args: unknown[]) => unknown>)[String(key)]!(...args));
      }
      if (key === 'transaction') return value.call(real, (tx: BrainEngine) => (args[0] as (tx: BrainEngine) => unknown)(watch(tx)), ...args.slice(1));
      return value.apply(real, args);
    };
  } });
  return watch(engine);
}

/** The bytes at `path` with the first U+FFFD saved as the Latin-1 letter it stands for: another file that reads as the same text. */
function lateSave(path: string): Buffer {
  const before = readFileSync(path), at = before.indexOf(Buffer.from('\uFFFD'));
  const late = Buffer.concat([before.subarray(0, at), Buffer.from([0xe9]), before.subarray(at + 3)]);
  expect(late.toString('utf8')).toBe(before.toString('utf8'));
  return late;
}

/** A bare phantom page `alice` holding one fact, and its file, for a redirect to `people/alice-example`. */
async function phantomStub(f: Fixture, claim: string): Promise<void> {
  await writeFactsToFence(f.engine, target(f, 'donor'), [FACT(claim)]);
  const donor = f.bytes('donor').toString('utf8'), body = `# alice\n\n${donor.slice(donor.indexOf('## Facts'))}`;
  writeFileSync(f.path('alice'), body);
  await f.engine.putPage('alice', { type: 'note', title: 'alice', compiled_truth: body.trim(), timeline: '', frontmatter: {} }, { sourceId: f.id });
}

each('managed: a phantom page whose file is not UTF-8 is not merged into another page or removed', async engine => {
  const f = await fixture(engine, false, { 'people/alice-example': note('Alice Example'), donor: note('Donor') });
  await phantomStub(f, 'Alice runs the caf\uFFFD');
  const original = lateSave(f.path('alice')); writeFileSync(f.path('alice'), original); commit(f.root);
  const canonical = f.bytes('people/alice-example');
  await enableManaged(f);
  const pass = await runPhantomRedirectPass(engine, f.root, f.id, false);
  expect(pass).toMatchObject({ redirected: 0, skipped_drift: 1 });
  expect(f.bytes('alice').equals(original)).toBe(true);
  expect(f.bytes('people/alice-example').equals(canonical)).toBe(true);
  expect(await engine.getPage('alice', { sourceId: f.id })).not.toBeNull();
});

each('unmanaged: a phantom merge keeps a stub or a target file saved while it runs', async engine => {
  const f = await fixture(engine, false, { 'people/alice-example': note('Alice Example'), donor: note('Donor') });
  await phantomStub(f, 'Alice runs the caf\uFFFD');
  const stub = lateSave(f.path('alice'));
  const removing = savedDuring(engine, (_sql, method) => method === 'softDeletePage', () => writeFileSync(f.path('alice'), stub));
  await tryRedirectPhantom(removing, (await engine.getPage('alice', { sourceId: f.id }))!, f.id, f.root, false);
  expect(f.bytes('alice').equals(stub)).toBe(true);

  const g = await fixture(engine, false, { donor: note('Donor') });
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: PROSE, timeline: '', frontmatter: {} }, { sourceId: g.id });
  await phantomStub(g, 'Alice runs the kitchen');
  const created = cp1252(note('Alice Example', `${PROSE} Closed on Sunday.`));
  const creating = savedDuring(engine, (_sql, method) => method === 'getTags', () => { mkdirSync(dirname(g.path('people/alice-example')), { recursive: true }); writeFileSync(g.path('people/alice-example'), created); });
  const merged = await tryRedirectPhantom(creating, (await engine.getPage('alice', { sourceId: g.id }))!, g.id, g.root, false);
  expect(merged).toMatchObject({ outcome: 'drift', held: expect.stringContaining('file_not_utf8') });
  expect(g.bytes('people/alice-example').equals(created)).toBe(true);
});

each('unmanaged: a file saved in another encoding while a page, fact, take or withdrawal write runs keeps its bytes', async engine => {
  // The page holds U+FFFD, so the late save reads as the same text and only its bytes tell the two apart.
  const text = note('Menu', 'Served at the caf\uFFFD.');
  const f = await fixture(engine, false, { page: text, fact: text, take: text, forget: text });
  const forgotten = await writeFactsToFence(engine, target(f, 'forget'), [FACT('The menu changes on Monday')]);
  const kept: Record<string, boolean> = {};
  const during = async (slug: string, when: (sql: string | undefined, method: string) => boolean, write: (engine: BrainEngine) => Promise<unknown>) => {
    const late = lateSave(f.path(slug));
    let saved = false;
    const result = await write(savedDuring(engine, when, () => { saved = true; writeFileSync(f.path(slug), late); })).catch(error => error);
    kept[slug] = saved && f.bytes(slug).equals(late);
    return result;
  };
  const staged = (slug: string) => (_sql: string | undefined, method: string) => method === 'transaction' && readdirSync(f.root).some(name => name.startsWith(`${slug}.md.`));
  const page = await during('page', (_sql, method) => method === 'transaction', late => writePageThrough(late, 'page', { sourceId: f.id }));
  await during('fact', staged('fact'), late => writeFactsToFence(late, target(f, 'fact'), [FACT('The chef moved in March')]));
  const take = await during('take', sql => /FROM takes WHERE page_id/.test(sql ?? ''), late => addTakeToPage({ engine: late, slug: 'take', sourceId: f.id, brainDir: f.root },
    { claim: 'The menu is too long', kind: 'take', holder: 'world' }));
  await during('forget', staged('forget'), late => forgetFactInFence(late, forgotten.ids[0]!, { sourceId: f.id }));
  expect(kept).toEqual({ page: true, fact: true, take: true, forget: true });
  expect(page).toMatchObject({ written: false, skipped: 'file_not_utf8' });
  expect(take).toMatchObject({ code: 'mirror_unavailable' });
  expect(await engine.executeRaw('SELECT t.id FROM takes t JOIN pages p ON p.id=t.page_id WHERE p.source_id=$1', [f.id])).toEqual([]);
});

each('unmanaged: a connector that commits its pages refuses one whose file is not UTF-8', async engine => {
  for (const staged of [true, false]) {
    const original = cp1252(note('Menu'));
    const f = await fixture(engine, false, { menu: original, plain: note('Plain') });
    const ctx: ConnectorPublishCtx = { engine, sourceId: f.id, managed: null, label: 'Example', tag: 'example', record: 'git', dir: f.root,
      summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 }, ...(staged ? { stagedGit: createStagedConnectorGitBatch() } : {}) };
    const publish = (slug: string) => publishConnectorPage(ctx, { relPath: `${slug}.md`, markdown: note('Upstream', 'Rewritten.'), commitMessage: 'update', privateMessage: 'remove', retireReason: 'changed upstream' });
    const refused = await publish('menu').catch(error => error);
    await publish('plain');
    if (staged) await flushStagedConnectorGit(ctx, 'example: update');
    expect({ staged, kept: f.bytes('menu').equals(original), code: refused?.code }).toEqual({ staged, kept: true, code: 'file_not_utf8' });
    expect(f.bytes('plain').toString('utf8')).toContain('Rewritten.');
  }
});

each('unmanaged: a page saved as Latin-1 while the connector\'s commit fails is not put back to what it was', async engine => {
  for (const isNew of [false, true]) {
    const f = await fixture(engine, false, { other: note('Other'), ...(isNew ? {} : { menu: note('Menu') }) });
    const saved = join(home, `${f.id}.saved`), hook = join(f.root, '.git', 'hooks', 'pre-commit');
    // The provider's text already holds U+FFFD, so the user's Latin-1 file reads as the very text the connector just wrote.
    const upstream = note('Menu', 'Caf\ufffd menu.');
    writeFileSync(saved, Buffer.from(upstream.replace('\ufffd', '\u00e9'), 'latin1'));
    writeFileSync(hook, `#!/bin/sh\ncp "${saved}" "${f.path('menu')}"\nexit 1\n`, { mode: 0o755 });
    const ctx: ConnectorPublishCtx = { engine, sourceId: f.id, managed: null, label: 'Example', tag: 'example', record: 'git', dir: f.root,
      summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
    const failed = await publishConnectorPage(ctx, { relPath: 'menu.md', markdown: upstream, commitMessage: 'update', privateMessage: 'remove', retireReason: 'changed upstream' }).catch(error => error);
    expect(failed).toBeInstanceOf(Error);
    expect({ isNew, kept: existsSync(f.path('menu')) && f.bytes('menu').equals(readFileSync(saved)) }).toEqual({ isNew, kept: true });
  }
});

each('unmanaged: a page saved while the connector puts it back after a failed commit is kept', async engine => {
  const f = await fixture(engine, false, { menu: note('Menu') }), before = f.bytes('menu'), saved = cp1252(note('Menu'));
  writeFileSync(join(f.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const ctx: ConnectorPublishCtx = { engine, sourceId: f.id, managed: null, label: 'Example', tag: 'example', record: 'git', dir: f.root,
    summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
  const real = fs.fsyncSync, staged: number[] = [];
  // The staged file as long as the old page is the one the connector puts back.
  const spy = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    real(fd);
    if (fs.fstatSync(fd).isFile() && fs.fstatSync(fd).size === before.length && staged.push(fd) === 1) writeFileSync(f.path('menu'), saved);
  });
  const failed = await publishConnectorPage(ctx, { relPath: 'menu.md', markdown: note('Menu', 'Rewritten upstream.'), commitMessage: 'update', privateMessage: 'remove', retireReason: 'changed upstream' })
    .catch(error => error).finally(() => spy.mockRestore());
  expect({ staged: staged.length, message: String(failed?.message).includes('changed before sync') }).toEqual({ staged: 1, message: false });
  expect(failed).toBeInstanceOf(Error);
  expect(f.bytes('menu').equals(saved)).toBe(true);
});

each('unmanaged: a page saved while a connector writes the pages before it in one commit is kept, and the next run finishes', async engine => {
  const f = await fixture(engine, false, { first: note('First'), second: note('Second') });
  const run = async (late?: Buffer) => {
    const batch = createStagedConnectorGitBatch();
    const ctx: ConnectorPublishCtx = { engine, sourceId: f.id, managed: null, label: 'Example', tag: 'example', record: 'git', dir: f.root, stagedGit: batch,
      summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
    for (const slug of ['first', 'second']) await publishConnectorPage(ctx, { relPath: `${slug}.md`, markdown: note('Upstream', 'Rewritten.'), commitMessage: 'update', privateMessage: 'remove', retireReason: 'changed upstream' });
    if (late) {   // the flush reads the first page's text when it writes that page
      const text = batch.writes[0]!.markdown;
      Object.defineProperty(batch.writes[0]!, 'markdown', { get: () => { writeFileSync(f.path('second'), late); return text; } });
    }
    await flushStagedConnectorGit(ctx, 'example: update');
  };
  const committed = f.bytes('second'), late = cp1252(note('Second', `${PROSE} Closed on Sunday.`));
  await expect(run(late)).rejects.toMatchObject({ code: 'revision_conflict' });
  expect(f.bytes('second').equals(late)).toBe(true);
  writeFileSync(f.path('second'), committed);
  await run();
  for (const slug of ['first', 'second']) expect(f.bytes(slug).toString('utf8')).toContain('Rewritten.');
});

each('unmanaged: a save that stops a staged commit leaves the removal of the pages that turned private to the next run', async engine => {
  const f = await fixture(engine, false, { first: note('First'), second: note('Second'), secret: note('Secret'), shy: note('Shy') });
  const run = async (late?: Buffer, lateRemoval?: Buffer, lateRead?: Buffer) => {
    const batch = createStagedConnectorGitBatch();
    const ctx: ConnectorPublishCtx = { engine, sourceId: f.id, managed: null, label: 'Example', tag: 'example', record: 'git', dir: f.root, stagedGit: batch,
      summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
    for (const slug of ['first', 'second', 'secret', 'shy']) await publishConnectorPage(ctx, { relPath: `${slug}.md`, commitMessage: 'update', privateMessage: 'remove', retireReason: 'changed upstream',
      markdown: slug === 'secret' ? note('Secret') : slug === 'shy' ? note('Shy') : note('Upstream', 'Rewritten.') });
    if (late) { const text = batch.writes[0]!.markdown; Object.defineProperty(batch.writes[0]!, 'markdown', { get: () => { writeFileSync(f.path('second'), late); return text; } }); }
    const real = fs.rmSync, removing = lateRemoval && spyOn(fs, 'rmSync').mockImplementation((path, options) => { real(path, options); if (path === f.path('secret')) writeFileSync(f.path('shy'), lateRemoval); });
    let reads = 0; const read = fs.readFileSync as (...args: unknown[]) => unknown;
    const reading = lateRead && spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => { if (args[0] === f.path('shy') && ++reads === 3) writeFileSync(f.path('shy'), lateRead); return read(...args); }) as never);
    try { await flushStagedConnectorGit(ctx, 'example: update'); } finally { removing?.mockRestore(); reading?.mockRestore(); }
  };
  const committed = f.bytes('second'), shy = f.bytes('shy');
  git(f.root, 'commit', '-q', '--amend', '-m', `example(${f.id}): update`);   // the connector committed these pages
  await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND slug IN ('secret','shy')`, [f.id]);   // the owner's own label
  await expect(run(cp1252(note('Second', `${PROSE} Closed on Sunday.`)))).rejects.toMatchObject({ code: 'revision_conflict' });
  writeFileSync(f.path('second'), committed);
  // The second page to remove is saved while the first one is removed.
  const late = cp1252(note('Shy', `${PROSE} Closed on Sunday.`));
  await expect(run(undefined, late)).rejects.toMatchObject({ code: 'revision_conflict' });
  expect(f.bytes('shy').equals(late)).toBe(true);
  writeFileSync(f.path('shy'), shy);
  // It is saved between the last two reads before it would be removed.
  await expect(run(undefined, undefined, late)).rejects.toMatchObject({ code: 'revision_conflict' });
  expect(f.bytes('shy').equals(late)).toBe(true);
  writeFileSync(f.path('shy'), shy);
  await run();
  expect(git(f.root, 'ls-tree', '--name-only', 'HEAD').split('\n').sort()).toEqual(['first.md', 'second.md']);
  expect(git(f.root, 'status', '--porcelain')).toBe('');
});

each('unmanaged: merging two pages of one person leaves both files alone when one is not UTF-8', async engine => {
  const person = (title: string, handle: string, body: string) => `---\ntype: person\ntitle: ${title}\ngithub: ${handle}\n---\n\n${body}\n`;
  const handle = `ex-${randomUUID().slice(0, 8)}`, other = `ex-${randomUUID().slice(0, 8)}`;
  const files = { 'people/dana-example': Buffer.from(person('Dana Example', handle, 'Older copy.')), 'people/dana-example-2': cp1252(person('Dana Example', handle, PROSE)),
    'people/gus-example': Buffer.from(person('Gus Example', other, 'Older copy.')), 'people/gus-example-2': Buffer.from(person('Gus Example', other, PROSE)) };
  const f = await fixture(engine, false, files);
  const plan = await planAutoLinks(engine, { sourceId: f.id });
  expect(plan.collapses.map(c => c.canonical.split('/')[1]!.slice(0, 3)).sort()).toEqual(['dan', 'gus']);
  const { collapses } = await applyAutoLinks(engine, plan);
  const outcome = (name: string) => collapses.find(c => c.collapse === plan.collapses.find(p => p.canonical.includes(name))!.collapse);
  expect(outcome('gus')).toMatchObject({ status: 'collapsed', store: 'git' });
  expect(outcome('dana')).toMatchObject({ status: 'skipped', reason: 'file_not_utf8', store: 'git' });
  for (const slug of ['people/dana-example', 'people/dana-example-2'] as const) expect(f.bytes(slug).equals(files[slug])).toBe(true);
});

each('managed: a file saved while the new bytes are staged is kept and the write is refused', async engine => {
  const f = await fixture(engine, true, { menu: note('Menu') });
  // The test drives the write by hand; the writer the sync started would recover the same request at the same moment.
  await disposePersistenceConsumer(engine);
  const binding = (await getWorktreeBinding(engine, f.id))!, host = hostIdFor(engine), late = cp1252(note('Menu', `${PROSE} Closed on Sunday.`));
  const write = async (stagingFlushed: () => void) => {
    const authority = await submissionAuthority({ engine, remote: false, sourceId: f.id } as OperationContext, 'put_page', f.id, binding.source_incarnation, 'menu');
    const page = (await engine.readPageSnapshot('menu', { sourceId: f.id }))!, intent = { content: note('Menu', 'Rewritten.') };
    const { id } = await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: f.id, sourceIncarnation: binding.source_incarnation, slug: 'menu',
      worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, pageId: page.page.id, callerIntent: intent, intent });
    const row = (await claimNextWrite(engine, host))!; expect(row.id).toBe(id);
    return publishMutation(engine, row, { observedRevision: page.revision, file: { path: f.path('menu'), root: f.root, content: intent.content },
      apply: async tx => { await tx.putPage('menu', { type: 'note', title: 'Menu', compiled_truth: 'Rewritten.', frontmatter: {} }, { sourceId: f.id }); return { slug: 'menu' }; } }, host, { stagingFlushed });
  };
  const before = f.bytes('menu');
  const refused = await write(() => writeFileSync(f.path('menu'), late));
  expect(f.bytes('menu').equals(late)).toBe(true);
  // The journal holds the write until the file is what it was or the owner decides, as for any edit made during publication.
  expect(refused).toMatchObject({ state: 'recovering', error_code: 'source_changed', blocked_reason: 'unexpected_file_bytes' });
  expect((await engine.getPage('menu', { sourceId: f.id }))!.compiled_truth).toBe(PROSE);
  writeFileSync(f.path('menu'), before);
  expect(await recoverPublication(engine, refused.id, host)).toMatchObject({ state: 'conflict', error_code: 'source_changed', recovery: null });
  expect(await write(() => {})).toMatchObject({ state: 'committed' });
  expect(f.bytes('menu').toString('utf8')).toContain('Rewritten.');
});

each('managed: a file saved while a failed write is being undone is kept', async engine => {
  const f = await fixture(engine, true, { menu: note('Menu') });
  // The test drives the write by hand; the writer the sync started would recover the same request at the same moment.
  await disposePersistenceConsumer(engine);
  const binding = (await getWorktreeBinding(engine, f.id))!, host = hostIdFor(engine), late = cp1252(note('Menu', `${PROSE} Closed on Sunday.`));
  const authority = await submissionAuthority({ engine, remote: false, sourceId: f.id } as OperationContext, 'put_page', f.id, binding.source_incarnation, 'menu');
  const page = (await engine.readPageSnapshot('menu', { sourceId: f.id }))!, intent = { content: note('Menu', 'Rewritten.') };
  await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: f.id, sourceIncarnation: binding.source_incarnation, slug: 'menu',
    worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, pageId: page.page.id, callerIntent: intent, intent });
  const row = (await claimNextWrite(engine, host))!;
  const stopped = await publishMutation(engine, row, { observedRevision: page.revision, file: { path: f.path('menu'), root: f.root, content: intent.content },
    apply: async () => ({ slug: 'menu' }) }, host, { fileBoundary: name => { if (name === 'after_file') { writeFileSync(f.path('menu'), 'Something else.\n'); throw new Error('synthetic failure'); } } });
  expect(stopped).toMatchObject({ state: 'recovering', blocked_reason: 'unexpected_file_bytes' });
  writeFileSync(f.path('menu'), intent.content);
  const undone = await recoverPublication(engine, stopped.id, host, false, undefined, undefined, { fileBoundary: name => { if (name === 'restoration_staging_flushed') writeFileSync(f.path('menu'), late); } });
  expect(f.bytes('menu').equals(late)).toBe(true);
  expect(undone).toMatchObject({ state: 'recovering', blocked_reason: 'unexpected_file_bytes' });
});

each('unmanaged: gbrain repair frontmatter keeps a file saved at any database call of its apply', async engine => {
  const broken = `---\ntype: note\ntitle: Menu: of the day\n---\n\n${PROSE}\n`, late = cp1252(note('Menu', `${PROSE} Closed on Sunday.`));
  const f = await fixture(engine, false, { menu: broken });
  const ctx = (e: BrainEngine) => ({ engine: e, remote: false, config: { engine: e.kind }, sourceId: f.id, dryRun: false, logger: console }) as unknown as OperationContext;
  const kept: boolean[] = [];
  for (let at = 1, saved = true; saved; at++) {
    writeFileSync(f.path('menu'), broken);
    const { items } = await frontmatterRepair.plan(engine, await resolveRepairScope(engine, f.id), null);
    expect(items).toHaveLength(1);
    let calls = 0; saved = false;
    await frontmatterRepair.apply(ctx(savedDuring(engine, () => ++calls === at, () => { saved = true; writeFileSync(f.path('menu'), late); })), items[0]!).catch(() => undefined);
    if (saved) kept.push(f.bytes('menu').equals(late));
  }
  expect(kept.length).toBeGreaterThan(5);
  expect(kept).not.toContain(false);
  expect(f.bytes('menu').toString('utf8')).toContain("Menu: of the day");
});

test('a page whose file is not UTF-8 holds one connector item, not the run', async () => {
  const { fileNotUtf8Refusal } = await import('../src/core/file-encoding.ts');
  const { opError } = await import('../src/core/ops/contract.ts');
  expect(isLeaseLoss(fileNotUtf8Refusal('menu', 'example'))).toBe(false);
  expect(isLeaseLoss(opError('source_changed', 'The source was replaced.', 'Run the sync again.'))).toBe(true);
  // A held item is read again on every sync: the file may be UTF-8 by then, or the item may have turned private.
  const { ItemHoldsRun } = await import('../src/core/connectors/item-holds.ts');
  let state: unknown = null;
  for (let at = 0, held = false; !held; at++) {
    expect(at).toBeLessThan(10);
    const run = new ItemHoldsRun(state); run.fail('meeting-1', fileNotUtf8Refusal('menu', 'example')); state = run.finish().state; held = new ItemHoldsRun(state).isHeld('meeting-1');
  }
  expect(new ItemHoldsRun(state).shouldAttempt('meeting-1')).toBe(true);
});

test('gbrain lint --fix keeps a file saved after it read the file', async () => withEnv(env(), async () => {
  const dir = join(home, 'saved-during-lint'); mkdirSync(dir);
  const path = (name: string) => join(dir, name), fenced = `\`\`\`markdown\n${note('Menu')}\`\`\`\n`, late = Buffer.from(note('Saved later'));
  for (const name of ['a-saved.md', 'b-removed.md', 'c-fixed.md']) writeFileSync(path(name), fenced);
  const during = [() => writeFileSync(path('a-saved.md'), late), () => rmSync(path('b-removed.md')), () => {}];
  const lint = await runLintCore({ target: dir, fix: true, onPageScanned: () => during.shift()!() });
  expect(readFileSync(path('a-saved.md')).equals(late)).toBe(true);
  expect(existsSync(path('b-removed.md'))).toBe(false);
  expect(readFileSync(path('c-fixed.md'), 'utf8')).toBe(note('Menu'));
  expect(lint.pending_issues.map(i => [i.file, i.code])).toEqual([['a-saved.md', 'revision_conflict'], ['b-removed.md', 'revision_conflict']]);
}), 60_000);

test('a file over the read size is checked to its last byte, and a letter split between two reads is still UTF-8', async () => {
  const { fileNotUtf8 } = await import('../src/core/file-encoding.ts');
  const path = join(home, 'large.txt'), piece = 1024 * 1024;
  const check = (bytes: Buffer) => { writeFileSync(path, bytes); return fileNotUtf8(path); };
  expect(check(Buffer.concat([Buffer.alloc(piece - 1, 'a'), Buffer.from('é'), Buffer.alloc(piece, 'b')]))).toBe(false);
  expect(check(Buffer.concat([Buffer.alloc(2 * piece + 5, 'a'), Buffer.from([0xe9])]))).toBe(true);
  expect(check(Buffer.concat([Buffer.alloc(piece - 1, 'a'), Buffer.from([0xc3])]))).toBe(true);
  expect(check(Buffer.alloc(0))).toBe(false);
});

test('gbrain lint --fix, frontmatter --fix and backlinks fix report a file that is not UTF-8 and leave it unchanged', async () => withEnv(env(), async () => {
  const dir = join(home, 'plain-directory'); mkdirSync(dir);
  const files: Record<string, Buffer> = {
    'fenced.md': cp1252(`\`\`\`markdown\n${note('Menu')}\`\`\`\n`),
    'open.md': cp1252(`---\ntitle: "Menu "of" the day"\ntype: note\n---\n\n${PROSE}\n`),
    'bare.md': cp1252(`# Menu\n\n${PROSE}\n`),
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
  const utf8 = `\`\`\`markdown\n${note('Plain')}\`\`\`\n`; writeFileSync(join(dir, 'plain.md'), utf8);
  const lint = await runLintCore({ target: dir, fix: true });
  expect(lint.pending_issues.filter(i => i.code === 'file_not_utf8').map(i => i.file)).toEqual(['fenced.md']);
  expect(readFileSync(join(dir, 'plain.md'), 'utf8')).not.toBe(utf8);
  const log = console.log, err = console.error; const lines: string[] = [];
  console.log = console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  const exit = process.exitCode;
  try {
    await runFrontmatter(['validate', dir, '--fix']);
    await runFrontmatter(['generate', dir, '--fix', '--include-catch-all']);
  } finally { console.log = log; console.error = err; process.exitCode = exit ?? 0; }
  expect(lines.join('\n')).toContain('not UTF-8 text');
  writeFileSync(join(dir, 'source.md'), note('Source', '[Bare](bare.md)'));
  const links = await fixBacklinkGaps(dir, [{ targetPage: 'bare.md', sourcePage: 'source.md', sourceTitle: 'Source' } as Parameters<typeof fixBacklinkGaps>[1][number]], false, { lockRoot: dir });
  expect(links).toMatchObject({ fixed: 0, skipped: [{ page: 'bare.md', reason: expect.stringContaining('not UTF-8 text') }] });
  for (const [name, bytes] of Object.entries(files)) expect({ name, kept: readFileSync(join(dir, name)).equals(bytes) }).toEqual({ name, kept: true });
}), 60_000);
