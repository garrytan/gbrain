/**
 * Loading forgotten facts from Git (src/core/facts/withdrawal-files.ts): a loaded withdrawal keeps its own page and day,
 * one bad page or file stops none of the others, and a sync that cannot read the files imports nothing.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializeWithdrawal, syncWithdrawalFiles, withdrawalPath } from '../src/core/facts/withdrawal-files.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { testWaitMs } from './helpers/wait-for.ts';
import { call, commitEntry, databaseOnlyFact, entry, filed, ledger, oldWithdrawal, person, setup, strict, subjects, sync } from './helpers/withdrawal-files.ts';

const CLAIM = 'Works at Acme Example wload';
const activeIds = async (engine: BrainEngine, ids: number[]) =>
  (await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE expired_at IS NULL AND id = ANY($1::bigint[]) ORDER BY id', [ids])).map(row => Number(row.id));
const days = (engine: BrainEngine) => engine.executeRaw(`SELECT subject, to_char(withdrawn_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM fact_withdrawals ORDER BY subject`);

for (const backend of testBackends()) describe(`[${backend}] loading forgotten facts from Git`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('a loaded withdrawal keeps its page and its day, also when the claim sits on a bare name or on a shared page', () => managedBrain(async ({ engine, ctx, root }) => {
    for (const name of ['alice', 'bob']) await call(ctx, 'put_page', { slug: `people/${name}-example`, content: person(name) });
    await settleManagedGitEffects(engine);
    const shared = `${CLAIM} shared`;
    await databaseOnlyFact(engine, CLAIM, 'dave example');
    const bob = await databaseOnlyFact(engine, CLAIM, 'people/bob-example');
    const alice = await databaseOnlyFact(engine, CLAIM, 'people/alice-example');
    const sharedAlice = await databaseOnlyFact(engine, shared, 'people/alice-example', 'memory/scope', 1);
    const sharedBob = await databaseOnlyFact(engine, shared, 'people/bob-example', 'memory/scope', 2);
    for (const claim of [CLAIM, shared]) commitEntry(root, await entry(engine, claim, 'people/alice-example'));
    await sync(engine);
    expect(await activeIds(engine, [alice, bob, sharedAlice, sharedBob])).toEqual([bob, sharedBob]);
    expect(await days(engine)).toEqual(Array(2).fill({ subject: 'people/alice-example', day: '2026-01-02' }));
    expect(subjects(root)).toEqual(['people/alice-example', 'people/alice-example']);
  }, { databaseUrl, setup }), 180_000);

  test('a page whose facts table does not parse stops neither its own withdrawal nor the others', () => managedBrain(async ({ engine, ctx, root }) => {
    await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') });
    await settleManagedGitEffects(engine);
    const alice = await databaseOnlyFact(engine, CLAIM, 'people/alice-example');
    const bob = await databaseOnlyFact(engine, 'Sold the boat wload', 'people/bob-example');
    const attribution = await maintenanceAttribution(engine);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE pages SET compiled_truth=$1 WHERE slug='people/alice-example'`,
      [`## Facts\n\n<!--- gbrain:facts:begin -->\n\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${CLAIM} | fact | 1.0 | world | medium |  |  | t |  |\n`]), attribution));
    for (const [claim, subject] of [[CLAIM, 'people/alice-example'], ['Sold the boat wload', 'people/bob-example'], ['Moved to Oslo wload', 'people/carol-example']] as const) {
      commitEntry(root, await entry(engine, claim, subject));
    }
    const lines: string[] = [];
    await syncWithdrawalFiles(engine, 'default', root, { log: line => lines.push(line) });
    expect(await ledger(engine)).toEqual(['people/alice-example', 'people/bob-example', 'people/carol-example']);
    expect(await activeIds(engine, [alice, bob])).toEqual([]);
    expect(lines.join('\n')).toContain('gbrain repair fences');
    const refused = await call(ctx, 'remember', { fact: 'Moved to Oslo wload', provenance: 'test', visibility: 'world', entity: 'people/carol-example' }).catch((error: Error) => error);
    expect(String((refused as Error).message)).toContain('fact_withdrawn');
  }, { databaseUrl, setup }), 180_000);

  test('a loaded withdrawal ends a fact that lost its source page, also when its page cannot be changed', () => managedBrain(async ({ engine, ctx, root }) => {
    const attribution = await maintenanceAttribution(engine), claims = { 'people/alice-example': `${CLAIM} lost`, 'people/bob-example': 'Sold the boat wload lost' };
    const write = (sql: string, params: unknown[] = []) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw<{ id: number }>(sql, params), attribution));
    const facts: number[] = [];
    for (const [slug, claim] of Object.entries(claims)) {
      await call(ctx, 'put_page', { slug, content: person(slug) });
      facts.push(await databaseOnlyFact(engine, claim, slug));
    }
    await call(ctx, 'put_page', { slug: 'notes/origin', content: person('Origin', 'visibility: private\n') });
    await settleManagedGitEffects(engine);
    const [origin] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/origin'");
    for (const id of facts) await write("INSERT INTO derivation_inputs(derived_table,derived_id,source_id,input_table,input_id) VALUES ('facts',$1,'default','pages',$2)", [String(id), String(origin!.id)]);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.deletePages(['notes/origin'], { sourceId: 'default' }), attribution));
    expect(await engine.executeRaw('SELECT visibility FROM facts WHERE id = ANY($1::bigint[])', [facts])).toEqual([{ visibility: 'private' }, { visibility: 'private' }]);
    await write(`UPDATE pages SET compiled_truth=$1 WHERE slug='people/bob-example'`,
      [`## Facts\n\n<!--- gbrain:facts:begin -->\n\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claims['people/bob-example']} | fact | 1.0 | world | medium |  |  | t |  |\n`]);
    for (const [slug, claim] of Object.entries(claims)) commitEntry(root, await entry(engine, claim, slug));
    await syncWithdrawalFiles(engine, 'default', root, { log: () => undefined });
    expect(await activeIds(engine, facts)).toEqual([]);
    expect(await engine.executeRaw('SELECT subject, visibility FROM fact_withdrawals ORDER BY 1, 2')).toEqual(Object.keys(claims).flatMap(subject => ['private', 'world'].map(visibility => ({ subject, visibility }))));
  }, { databaseUrl, setup }), 180_000);

  test('a load that stops halfway leaves the fact for the next one, which ends it under both labels', () => managedBrain(async ({ engine, ctx, root }) => {
    const attribution = await maintenanceAttribution(engine), slug = 'people/alice-example', claim = `${CLAIM} halfway`;
    const write = (run: (tx: BrainEngine) => Promise<unknown>) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => run(tx), attribution));
    await call(ctx, 'put_page', { slug, content: person(slug) });
    const id = await databaseOnlyFact(engine, claim, slug);
    await call(ctx, 'put_page', { slug: 'notes/origin', content: person('Origin', 'visibility: private\n') });
    await settleManagedGitEffects(engine);
    const [origin] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/origin'");
    await write(tx => tx.executeRaw("INSERT INTO derivation_inputs(derived_table,derived_id,source_id,input_table,input_id) VALUES ('facts',$1,'default','pages',$2)", [String(id), String(origin!.id)]));
    await write(tx => tx.deletePages(['notes/origin'], { sourceId: 'default' }));
    commitEntry(root, await entry(engine, claim, slug));
    await engine.executeRaw("CREATE FUNCTION public.stop_private_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stopped here'; END $$");
    await engine.executeRaw("CREATE TRIGGER stop_private_withdrawal BEFORE INSERT ON fact_withdrawals FOR EACH ROW WHEN (NEW.visibility = 'private') EXECUTE FUNCTION public.stop_private_withdrawal()");
    await expect(syncWithdrawalFiles(engine, 'default', root, { required: true, log: () => undefined })).rejects.toThrow('stopped here');
    expect(await activeIds(engine, [id])).toEqual([id]);
    await engine.executeRaw('DROP TRIGGER stop_private_withdrawal ON fact_withdrawals');
    await engine.executeRaw('DROP FUNCTION public.stop_private_withdrawal()');
    await syncWithdrawalFiles(engine, 'default', root, { log: () => undefined });
    expect(await activeIds(engine, [id])).toEqual([]);
    expect(await engine.executeRaw('SELECT subject, visibility FROM fact_withdrawals ORDER BY 2')).toEqual(['private', 'world'].map(visibility => ({ subject: slug, visibility })));
  }, { databaseUrl, setup }), 180_000);

  test('a brain without the input tables loads a withdrawal and ends its fact', () => managedBrain(async ({ engine, ctx, root }) => {
    const slug = 'people/alice-example', claim = `${CLAIM} older schema`;
    await call(ctx, 'put_page', { slug, content: person(slug) });
    const id = await databaseOnlyFact(engine, claim, slug);
    await settleManagedGitEffects(engine);
    commitEntry(root, await entry(engine, claim, slug));
    await engine.executeRaw('DROP TABLE derivation_inputs, needs_rederive CASCADE');
    await syncWithdrawalFiles(engine, 'default', root, { log: () => undefined });
    expect(await activeIds(engine, [id])).toEqual([]);
    expect(await ledger(engine)).toEqual([slug]);
  }, { databaseUrl, setup }), 180_000);

  test('a withdrawal filed under the older fingerprint ends its fact', () => managedBrain(async ({ engine, root }) => {
    const claim = 'Lives in Lisbon, Portugal.';
    const fact = await databaseOnlyFact(engine, claim, 'people/alice-example');
    const [row] = await engine.executeRaw<{ v1: string; v2: string }>('SELECT gbrain_fact_fingerprint_v1($1) AS v1, gbrain_fact_fingerprint($1) AS v2', [claim]);
    expect(row!.v1).not.toBe(row!.v2);
    commitEntry(root, { ...await entry(engine, claim, 'people/alice-example'), fact_hash: row!.v1 });
    await sync(engine);
    expect(await activeIds(engine, [fact])).toEqual([]);
  }, { databaseUrl, setup }), 180_000);

  test('many withdrawals for every page load quickly into a brain with many facts', () => managedBrain(async ({ engine, root }) => {
    const attribution = await maintenanceAttribution(engine);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source)
      SELECT 'default', 'bare name ' || n, 'Live claim ' || n, 'fact', 'world', 'chat' FROM generate_series(1, 5000) n`), attribution));
    for (let n = 1; n <= 200; n++) {
      const withdrawal = await entry(engine, n === 1 ? 'Live claim 1' : `Other claim ${n}`, '*'), path = join(root, withdrawalPath(withdrawal));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, serializeWithdrawal(withdrawal));
    }
    git(root, 'add', '--', '.gbrain');
    git(root, 'commit', '-qm', 'many');
    const start = performance.now();
    await syncWithdrawalFiles(engine, 'default', root, { required: true });
    // One comparison per pair took 33 s here, and a brain ten times the size would meet the statement timeout at every sync.
    expect(performance.now() - start).toBeLessThan(testWaitMs(10_000));
    expect(await ledger(engine)).toHaveLength(200);
    expect(await engine.executeRaw(`SELECT fact FROM facts WHERE expired_at IS NOT NULL`)).toEqual([{ fact: 'Live claim 1' }]);
  }, { databaseUrl, setup }), 180_000);

  test('a day that does not exist, a broken or oversized subject and an unreadable earlier file stop none of the others', () => managedBrain(async ({ engine, root }) => {
    const alice = await entry(engine, CLAIM, 'people/alice-example'), bob = await entry(engine, CLAIM, 'people/bob-example');
    for (const withdrawn_on of ['2026-02-31', '2026-02-29', '0000-01-01', '2026-13-01']) commitEntry(root, { ...bob, withdrawn_on });
    commitEntry(root, { ...bob, subject: 'people/\ud800' });
    commitEntry(root, { ...bob, subject: `people/${Array.from({ length: 1000 }, (_, n) => n * 7919).join('-')}` });
    commitEntry(root, alice);
    const later = { ...alice, subject: 'people/carol-example', withdrawn_on: '2026-05-06' }, earlier = join(root, withdrawalPath({ ...later, withdrawn_on: '2026-03-04' }));
    commitEntry(root, later);
    mkdirSync(dirname(earlier), { recursive: true });
    writeFileSync(earlier, 'not a withdrawal\n');
    git(root, 'add', '--', earlier);
    git(root, 'commit', '-qm', 'broken');
    await sync(engine);
    expect(await days(engine)).toEqual([{ subject: 'people/alice-example', day: '2026-01-02' }, { subject: 'people/carol-example', day: '2026-05-06' }]);
  }, { databaseUrl, setup }), 180_000);

  test('a sync that cannot read the files imports nothing and says why', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-load-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      writeFileSync(join(repo, 'x.md'), person('X Example'));
      durableGitRepo(repo, ['x.md']);
      const withdrawal = await entry(engine, CLAIM, '*');
      commitEntry(repo, withdrawal);
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [repo]);
      const oid = git(repo, 'rev-parse', `HEAD:${withdrawalPath(withdrawal)}`).trim(), object = join(repo, '.git/objects', oid.slice(0, 2), oid.slice(2));
      const kept = join(dir, 'object');
      execFileSync('mv', [object, kept]);
      const run = () => performSync(engine, { sourceId: 'default', repoPath: repo, noPull: true, noEmbed: true, noExtract: true });
      const failed = await run().then(() => null, (error: Error) => error);
      expect(failed?.message).toContain('git sparse-checkout add .gbrain/withdrawals');
      expect(await engine.executeRaw(`SELECT slug FROM pages`)).toEqual([]);
      execFileSync('mv', [kept, object]);
      await run();
      expect(await engine.executeRaw(`SELECT slug FROM pages`)).toEqual([{ slug: 'x' }]);
      expect(await ledger(engine)).toEqual(['*']);
      expect(filed(repo)).toHaveLength(1);
    } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);

  test('a sparse partial clone says how to fetch the files, and syncs once it has them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-sparse-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const up = join(dir, 'up'), clone = join(dir, 'clone');
      mkdirSync(up);
      writeFileSync(join(up, 'x.md'), person('X Example'));
      durableGitRepo(up, ['x.md']);
      git(up, 'config', 'uploadpack.allowFilter', 'true');
      git(up, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      commitEntry(up, await entry(engine, CLAIM, '*'));
      execFileSync('git', ['clone', '-q', '--filter=blob:none', '--sparse', `file://${up}`, clone]);
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [clone]);
      const run = () => performSync(engine, { sourceId: 'default', repoPath: clone, noPull: true, noEmbed: true, noExtract: true });
      expect((await run().then(() => null, (error: Error) => error))?.message).toContain('git sparse-checkout add .gbrain/withdrawals');
      git(clone, 'sparse-checkout', 'add', '.gbrain/withdrawals');
      await run();
      expect(await ledger(engine)).toEqual(['*']);
    } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);

  /** `/repo` with a forgotten claim of its own at the top, and another one in its folder `wiki`. */
  const scopedRepo = async (engine: BrainEngine, repo: string) => {
    mkdirSync(join(repo, 'wiki'), { recursive: true });
    writeFileSync(join(repo, 'wiki/x.md'), person('X Example'));
    durableGitRepo(repo, ['wiki/x.md']);
    commitEntry(repo, await entry(engine, 'Forgotten in the parent folder', '*'));
    const own = await entry(engine, 'Forgotten in the synced folder', 'people/alice-example');
    commitEntry(repo, own, `wiki/${withdrawalPath(own)}`);
  };
  const paths = (repo: string) => git(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(path => path.includes('.gbrain/withdrawals/')).sort();

  test('a sync of one folder of a repository reads and writes the files of that folder only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-scoped-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const repo = join(dir, 'repo');
      await scopedRepo(engine, repo);
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [join(repo, 'wiki')]);
      const kept = await databaseOnlyFact(engine, 'Forgotten in the parent folder', 'people/alice-example');
      await oldWithdrawal(engine, 'Forgotten before the upgrade', '*');
      const before = paths(repo);
      await performSync(engine, { sourceId: 'default', repoPath: repo, srcSubpath: 'wiki', noPull: true, noEmbed: true, noExtract: true });
      expect(await ledger(engine)).toEqual(['*', 'people/alice-example']);
      expect(await activeIds(engine, [kept])).toEqual([kept]);
      const added = paths(repo).filter(path => !before.includes(path));
      expect(added).toHaveLength(1);
      expect(added[0]).toStartWith('wiki/.gbrain/withdrawals/');
    } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);

  test('so does a managed sync that names the repository and the folder', () => managedBrain(async ({ engine, root }) => {
    await oldWithdrawal(engine, 'Forgotten before the upgrade', '*');
    await strict(engine);
    const before = paths(root);
    await performManagedSync(engine, { sourceId: 'default', repoPath: root, srcSubpath: 'wiki', noPull: true, noEmbed: true, noExtract: true });
    expect(await ledger(engine)).toEqual(['*', 'people/alice-example']);
    const added = paths(root).filter(path => !before.includes(path));
    expect(added).toHaveLength(1);
    expect(added[0]).toStartWith('wiki/.gbrain/withdrawals/');
  }, { databaseUrl, sourceDir: 'wiki', setup: ({ engine, root }) => scopedRepo(engine, root) }), 180_000);

  test('a managed source whose path is recorded only with its owner loads and writes there', () => managedBrain(async ({ engine, ctx, root }) => {
    commitEntry(root, await entry(engine, CLAIM, 'people/alice-example'));
    await sync(engine);
    expect(await ledger(engine)).toEqual(['people/alice-example']);
    const id = await databaseOnlyFact(engine, 'A claim said today', 'people/bob-example');
    await call(ctx, 'put_page', { slug: 'people/bob-example', content: person('Bob Example') });
    await call(ctx, 'forget', { id: String(id) });
    expect(subjects(root)).toEqual(['people/alice-example', 'people/bob-example']);
  }, { databaseUrl, setup: async ({ engine, root }) => {
    setup({ root });
    await strict(engine);
    await engine.executeRaw(`UPDATE sources SET local_path=NULL WHERE id='default'`);
  } }), 180_000);

  test('a folder reached through a link gets its file and leaves nothing staged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-link-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const repo = join(dir, 'repo'), link = join(dir, 'vault');
      await scopedRepo(engine, repo);
      symlinkSync(join(repo, 'wiki'), link);
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [link]);
      await oldWithdrawal(engine, 'Forgotten before the upgrade', '*');
      const before = paths(repo);
      await syncWithdrawalFiles(engine, 'default', null, { write: true });
      expect(paths(repo).filter(path => !before.includes(path))).toHaveLength(1);
      expect(git(repo, 'status', '--porcelain')).toBe('');
    } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);
});
