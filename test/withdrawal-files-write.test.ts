/**
 * Which forgotten facts get a file in Git (src/core/facts/withdrawal-files.ts): never one that names a private page Git
 * does not hold already, and none in a checkout whose pages GBrain does not commit. A failed commit leaves no file.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { censusGitGap } from '../src/commands/sources-git-gap.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { syncWithdrawalFiles, writeWithdrawalFiles } from '../src/core/facts/withdrawal-files.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { call, databaseOnlyFact, entry, filed, person, setup, strict, subjects, sync } from './helpers/withdrawal-files.ts';
import { withEnv } from './helpers/with-env.ts';

const PRIVATE = 'visibility: private\n';
const note = (extra = '') => `---\ntype: note\ntitle: Note\n${extra}---\n\nFictional.\n`;
const coordinated = async <T>(engine: BrainEngine, sql: string, params: unknown[] = [], sourceId = 'default'): Promise<T[]> => {
  const attribution = await maintenanceAttribution(engine);
  return engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.executeRaw<T>(sql, params), attribution));
};
const kept = async (engine: BrainEngine) => (await censusGitGap(engine, 'default', { sample: 0 })).withdrawals;
const withdraw = async (engine: BrainEngine, subject: string, claim = 'Fictional claim wwrite', sourceId = 'default') =>
  engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES ($1,'world',$2,$3)`, [sourceId, subject, (await entry(engine, claim, subject)).fact_hash]);

for (const backend of testBackends()) describe(`[${backend}] which forgotten facts get a file in Git`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  for (const page of ['people/secret-example', 'private/secret-example']) test(`a private page Git ignores stays unnamed, and so it does once it is gone (${page})`, () => managedBrain(async ({ engine, ctx, root }) => {
    writeFileSync(join(root, '.gitignore'), 'private/\npeople/secret-example.md\n');
    git(root, 'commit', '-qam', 'ignore');
    await call(ctx, 'put_page', { slug: page, content: person('Secret Example', PRIVATE) });
    const id = await databaseOnlyFact(engine, 'Charges by the hour wwrite', page);
    expect(await call(ctx, 'forget', { id: String(id) })).toMatchObject({ state: 'committed', expired: true });
    await sync(engine);
    expect(filed(root)).toEqual([]);
    expect(await kept(engine)).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { private_page: 1 } });
    await coordinated(engine, 'DELETE FROM pages WHERE slug=$1', [page]);
    await syncWithdrawalFiles(engine, 'default', root, { write: true });
    expect(filed(root)).toEqual([]);
    expect(await kept(engine)).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { origin_unknown: 1 } });
  }, { databaseUrl, setup }), 180_000);

  test('a fact that came from a private page stays unnamed however that origin was recorded, also once the page is gone', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') });
    await call(ctx, 'put_page', { slug: 'notes/secret-chat', content: note(PRIVATE) });
    const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug='notes/secret-chat'`);
    const bySession = await databaseOnlyFact(engine, 'Session origin wwrite', 'people/alice-example');
    await coordinated(engine, `UPDATE facts SET source='mcp:put_page', source_session='put_page:notes/secret-chat' WHERE id=$1`, [bySession]);
    const byInput = await databaseOnlyFact(engine, 'Recorded input wwrite', 'people/alice-example', 'people/alice-example');
    await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', $2)`, [String(byInput), String(page!.id)]);
    for (const id of [bySession, byInput]) expect(await call(ctx, 'forget', { id: String(id) })).toMatchObject({ state: 'committed', expired: true });
    await sync(engine);
    expect(filed(root)).toEqual([]);
    expect(await kept(engine)).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { private_page: 2 } });
    await coordinated(engine, `DELETE FROM pages WHERE slug='notes/secret-chat'`);
    await sync(engine);
    expect(filed(root)).toEqual([]);
  }, { databaseUrl, setup }), 180_000);

  test('a private person whose page is gone stays unnamed although the fact stood on an open page', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    await call(ctx, 'put_page', { slug: 'notes/open-meeting', content: note() });
    await call(ctx, 'put_page', { slug: 'people/secret-example', content: person('Secret Example', PRIVATE) });
    const id = await databaseOnlyFact(engine, 'Secret subject wwrite', 'people/secret-example', 'notes/open-meeting');
    expect(await call(ctx, 'forget', { id: String(id) })).toMatchObject({ state: 'committed', expired: true });
    expect(filed(root)).toEqual([]);
    await coordinated(engine, `DELETE FROM pages WHERE slug='people/secret-example'`);
    await sync(engine);
    expect(filed(root)).toEqual([]);
    expect(await kept(engine)).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { origin_unknown: 1 } });
  }, { databaseUrl, setup }), 180_000);

  test('a page private through another field, through its new name or through an owner-only source stays unnamed', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    await call(ctx, 'put_page', { slug: 'people/secret-deal', content: person('Secret Deal', 'confidentiality: secret\n') });
    await withdraw(engine, 'people/secret-deal', 'Alias wwrite');
    await call(ctx, 'put_page', { slug: 'people/secret-new', content: person('Secret New', PRIVATE) });
    await call(ctx, 'put_page', { slug: 'people/secret-newer', content: person('Secret Newer', PRIVATE) });
    await coordinated(engine, `INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ('default','people/secret-old','people/secret-new')`);
    await withdraw(engine, 'people/secret-old', 'Renamed wwrite');
    await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') });
    await addSource(engine, { id: 'personal', name: 'personal' });
    await engine.executeRaw(`UPDATE sources SET config = config || '{"owner_only":true}'::jsonb WHERE id='personal'`);
    const [diary] = await coordinated<{ id: number }>(engine, `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter, content_hash)
      VALUES ('personal','notes/diary','note','Diary','Fictional.','{"visibility":"world"}'::jsonb,'h1') RETURNING id`, [], 'personal');
    const derived = await databaseOnlyFact(engine, 'Owner only wwrite', 'people/alice-example', 'people/alice-example');
    await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', $2)`, [String(derived), String(diary!.id)]);
    expect(await call(ctx, 'forget', { id: String(derived) })).toMatchObject({ state: 'committed', expired: true });
    await sync(engine);
    expect(filed(root)).toEqual([]);
    expect(await kept(engine)).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { private_page: 3 } });
  }, { databaseUrl, setup }), 180_000);

  test('in an owner-only source an open page is named, and a private one Git does not hold is not', () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git","owner_only":true}'::jsonb WHERE id='default'`);
    await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') });
    await call(ctx, 'put_page', { slug: 'people/secret-example', content: person('Secret Example', PRIVATE) });
    for (const subject of ['people/alice-example', 'people/secret-example']) {
      const id = await databaseOnlyFact(engine, `About ${subject} wwrite`, subject);
      expect(await call(ctx, 'forget', { id: String(id) })).toMatchObject({ state: 'committed', expired: true });
    }
    await sync(engine);
    expect(subjects(root)).toEqual(['people/alice-example']);
  }, { databaseUrl, setup }), 180_000);

  test('a name without a page is written only when a holding page in Git names it already', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    const saved = await call(ctx, 'remember', { fact: 'Unlinked wwrite', provenance: 'test', visibility: 'world' });
    expect(await call(ctx, 'forget', { id: String(saved.id) })).toMatchObject({ state: 'committed', expired: true });
    const id = await databaseOnlyFact(engine, 'No page wwrite', 'people/nobody-example');
    expect(await call(ctx, 'forget', { id: String(id) })).toMatchObject({ state: 'committed', expired: true });
    await sync(engine);
    expect(subjects(root)).toEqual(['*']);
    expect(await kept(engine)).toEqual({ in_git: 1, to_commit: 0, kept_in_database: { origin_unknown: 1 } });
  }, { databaseUrl, setup }), 180_000);

  test('a page made private while the write waited for the checkout stays unnamed', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') });
    const id = await databaseOnlyFact(engine, 'Waited wwrite', 'people/alice-example');
    await coordinated(engine, 'UPDATE facts SET expired_at=now() WHERE id=$1', [id]);
    await withdraw(engine, 'people/alice-example', 'Waited wwrite');
    expect((await kept(engine))!.to_commit).toBe(1);
    const held = await acquireWorktree((await getWorktreeBinding(engine, 'default'))!, 10_000, undefined, engine);
    let settled = false;
    const write = writeWithdrawalFiles(engine, 'default', root).finally(() => { settled = true; });
    await Bun.sleep(700);
    expect(settled).toBe(false);
    git(root, 'rm', '-q', '--', 'people/alice-example.md');
    git(root, 'commit', '-qm', 'now private');
    await coordinated(engine, `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb, source_path=NULL WHERE slug='people/alice-example'`);
    await held!.release();
    expect(await write).toBe(0);
    expect(filed(root)).toEqual([]);
  }, { databaseUrl, setup }), 180_000);

  test('a commit that fails leaves no file behind, and the next sync writes it', () => managedBrain(async ({ engine, root }) => {
    await databaseOnlyFact(engine, 'Detached wwrite', '*');
    const branch = git(root, 'branch', '--show-current').trim();
    git(root, 'checkout', '-q', '--detach');
    const { fact_hash } = await entry(engine, 'Detached wwrite', '*');
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES ('default','world','*',$1)`, [fact_hash]);
    const lines: string[] = [];
    await syncWithdrawalFiles(engine, 'default', root, { write: true, log: line => lines.push(line) });
    expect(lines).toHaveLength(1);
    expect(git(root, 'status', '--porcelain', '-uall')).toBe('');
    git(root, 'checkout', '-q', branch);
    await syncWithdrawalFiles(engine, 'default', root, { write: true });
    expect(filed(root)).toHaveLength(1);
    expect(git(root, 'status', '--porcelain', '-uall')).toBe('');
  }, { databaseUrl, setup }), 180_000);

  test('a managed source without Git durability gets no commit', () => managedBrain(async ({ engine, root }) => {
    await withdraw(engine, '*');
    const head = git(root, 'rev-parse', 'HEAD');
    await sync(engine);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(root, 'status', '--porcelain')).toBe('');
    expect(await kept(engine)).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { commits_off: 1 } });
  }, { databaseUrl, setup: ({ root }) => { setup({ root }); rmSync(join(root, '.git/hooks/post-commit')); } }), 180_000);

  for (const urlClone of [true, false]) test(`a clone GBrain does not commit in keeps following its remote (url_clone: ${urlClone})`, () => withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-clone-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const up = join(dir, 'up'), clone = join(dir, 'clone');
      mkdirSync(up);
      writeFileSync(join(up, 'alice-example.md'), person('Alice Example'));
      durableGitRepo(up, ['alice-example.md']);
      execFileSync('git', ['clone', '-q', up, clone]);
      git(clone, 'config', 'user.name', 'Example Writer');
      git(clone, 'config', 'user.email', 'writer@example.invalid');
      await engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES ('team','team',$1,$2::text::jsonb)`, [clone, JSON.stringify(urlClone ? { url_clone: true } : {})]);
      const run = () => performSync(engine, { sourceId: 'team', noEmbed: true, noExtract: true });
      await run();
      await withdraw(engine, '*', undefined, 'team');
      await run();
      expect(filed(clone)).toEqual([]);
      writeFileSync(join(up, 'bob-example.md'), person('Bob Example'));
      git(up, 'add', '.');
      git(up, 'commit', '-qm', 'new page');
      expect((await run()).status).toBe('synced');
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id='team' ORDER BY slug`)).toEqual([{ slug: 'alice-example' }, { slug: 'bob-example' }]);
    } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
  }), 180_000);
});
