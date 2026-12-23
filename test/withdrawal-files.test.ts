/**
 * Forgotten facts in Git (src/core/facts/withdrawal-files.ts): each withdrawal has a file without the claim's text, so a
 * brain rebuilt from its repository still refuses the claim. Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { censusGitGap, describeGitGap } from '../src/commands/sources-git-gap.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseWithdrawal, serializeWithdrawal, syncWithdrawalFiles, withdrawalPath, WITHDRAWALS_DIR, type FiledWithdrawal } from '../src/core/facts/withdrawal-files.ts';
import { isFactWithdrawn } from '../src/core/facts/withdrawal.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const CLAIM = 'Keeps a rooftop beehive wfiles';
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const strict = (engine: BrainEngine) => engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
const person = (name: string, extra = '') => `---\ntype: person\ntitle: ${name}\n${extra}---\n\nFictional.\n`;
const filed = (root: string) => git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', '.gbrain/withdrawals').split('\n').filter(Boolean);
const subjects = (root: string) => filed(root).map(path => JSON.parse(/subject: (.*)/.exec(git(root, 'show', `HEAD:${path}`))![1]!) as string).sort();
const sync = (engine: BrainEngine) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
const ledger = (engine: BrainEngine) => engine.executeRaw<{ subject: string }>(`SELECT subject FROM fact_withdrawals WHERE source_id='default' ORDER BY subject`).then(rows => rows.map(row => row.subject));

/** A fact with no row in any file; with `conversation`, one that extraction made from that page. */
async function databaseOnlyFact(engine: BrainEngine, fact: string, entity: string, conversation: string | null = null): Promise<number> {
  const attribution = await maintenanceAttribution(engine);
  const [row] = await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw<{ id: number }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
     VALUES ('default', $1, $2, 'fact', 'world', $3, $4, $5) RETURNING id`,
    [entity, fact, conversation ? 'cli:extract-conversation-facts' : 'chat', conversation, conversation ? 1 : null]), attribution));
  return Number(row!.id);
}

const entry = async (engine: BrainEngine, claim: string, subject: string): Promise<FiledWithdrawal> => ({ visibility: 'world', subject, withdrawn_on: '2026-01-02',
  fact_hash: (await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [claim]))[0]!.hash });

function commitEntry(root: string, withdrawal: FiledWithdrawal, path = withdrawalPath(withdrawal)): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), serializeWithdrawal(withdrawal));
  git(root, 'add', '--', path);
  git(root, 'commit', '-qm', 'a forgotten fact from another clone');
}

test('a withdrawal file reads back as written, and one whose content is not its name does not validate', () => {
  const withdrawal: FiledWithdrawal = { visibility: 'private', subject: '*', fact_hash: 'ab'.repeat(32), withdrawn_on: '2026-12-23' };
  const path = withdrawalPath(withdrawal);
  expect(parseWithdrawal(serializeWithdrawal(withdrawal), path)).toEqual(withdrawal);
  expect(parseWithdrawal(serializeWithdrawal(withdrawal).replaceAll('\n', '\r\n'), path)).toEqual(withdrawal);
  const oddName = { ...withdrawal, subject: 'People/Älice "Al": Example' };
  expect(parseWithdrawal(serializeWithdrawal(oddName), withdrawalPath(oddName))).toEqual(oddName);
  expect(parseWithdrawal(serializeWithdrawal({ ...withdrawal, subject: 'people/alice-example' }), path)).toBeNull();
  expect(parseWithdrawal(serializeWithdrawal({ ...withdrawal, withdrawn_on: '2020-01-01' }), path)).toBeNull();
  for (const broken of ['', '---\n---\n', serializeWithdrawal(withdrawal).replace('private', 'secret'), serializeWithdrawal(withdrawal).replace('2026-12-23', 'yesterday')]) {
    expect(parseWithdrawal(broken, path)).toBeNull();
  }
});

for (const backend of testBackends()) describe(`[${backend}] forgotten facts in Git`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  for (const canonical of [false, true]) test(`a rebuilt brain refuses a fact forgotten before, struck in a page or not in any file (canonical git: ${canonical})`, async () => {
    const copy = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-files-'));
    const UNFILED = 'Collects vintage barometers wfiles';
    try {
      await managedBrain(async ({ engine, ctx, root }) => {
        if (canonical) await strict(engine);
        expect(await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') })).toMatchObject({ state: 'committed' });
        const saved = await call(ctx, 'remember', { fact: CLAIM, provenance: 'test', visibility: 'world', entity: 'people/alice-example' });
        expect(await call(ctx, 'forget', { id: String(saved.id) })).toMatchObject({ state: 'committed', expired: true });
        const unfiled = await databaseOnlyFact(engine, UNFILED, 'people/alice-example');
        expect(await call(ctx, 'forget', { id: String(unfiled) })).toMatchObject({ state: 'committed', expired: true });
        await settleManagedGitEffects(engine);
        expect(filed(root)).toHaveLength(2);
        expect(git(root, 'status', '--porcelain')).toBe('');
        expect(git(root, 'log', '-p', '--all', '--format=%B')).not.toContain(UNFILED);
        const commits = git(root, 'rev-list', '--count', 'HEAD');
        await sync(engine);
        expect(git(root, 'rev-list', '--count', 'HEAD')).toBe(commits);
        execFileSync('git', ['clone', '-q', root, join(copy, 'repo')]);
      }, { databaseUrl, setup });
      await managedBrain(async ({ engine, ctx }) => {
        if (canonical) await strict(engine);
        expect((await sync(engine)).status).toBe('first_sync');
        expect(await ledger(engine)).toEqual(['people/alice-example', 'people/alice-example']);
        for (const fact of [CLAIM, UNFILED]) {
          expect(await isFactWithdrawn(engine, 'default', 'world', fact, 'people/alice-example')).toBe(true);
          const refused = await call(ctx, 'remember', { fact, provenance: 'test', visibility: 'world', entity: 'people/alice-example' }).catch((error: Error) => error);
          expect(String((refused as Error).message)).toContain('fact_withdrawn');
        }
      }, { databaseUrl, setup: ({ root }) => { rmSync(root, { recursive: true, force: true }); execFileSync('git', ['clone', '-q', join(copy, 'repo'), root]); } });
    } finally { rmSync(copy, { recursive: true, force: true }); }
  }, 240_000);

  test('fingerprint, path and bytes are the ones the native engine reads and writes', () => managedBrain(async ({ engine }) => {
    const examples = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/withdrawal-files/examples.json'), 'utf8')) as Array<Record<string, string>>;
    for (const { claim, folded, visibility, subject, withdrawn_on, fingerprint, path, file } of examples) {
      const [row] = await engine.executeRaw<{ folded: string; fingerprint: string }>('SELECT gbrain_fact_normalize($1) AS folded, gbrain_fact_fingerprint($1) AS fingerprint', [claim]);
      expect(row).toEqual({ folded: folded!, fingerprint: fingerprint! });
      const withdrawal = { visibility, subject, fact_hash: fingerprint, withdrawn_on } as FiledWithdrawal;
      expect({ path: withdrawalPath(withdrawal), file: serializeWithdrawal(withdrawal) }).toEqual({ path: path!, file: file! });
    }
  }, { databaseUrl, setup }), 180_000);

  test('a fact another clone forgot ends here at the next sync, and only for its page', () => managedBrain(async ({ engine, root }) => {
    const alice = await databaseOnlyFact(engine, CLAIM, 'people/alice-example');
    const bob = await databaseOnlyFact(engine, CLAIM, 'people/bob-example');
    commitEntry(root, await entry(engine, CLAIM, 'people/alice-example'));
    await sync(engine);
    const active = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE expired_at IS NULL AND id = ANY($1::bigint[])`, [[alice, bob]]);
    expect(active.map(row => Number(row.id))).toEqual([bob]);
    expect(await ledger(engine)).toEqual(['people/alice-example']);
  }, { databaseUrl, setup }), 180_000);

  test('two clones that forget one claim on different days merge without a conflict, and a rebuild takes the earlier day', () => managedBrain(async ({ engine, root }) => {
    const first = await entry(engine, CLAIM, 'people/alice-example');
    const start = git(root, 'rev-parse', 'HEAD').trim(), branch = git(root, 'branch', '--show-current').trim();
    commitEntry(root, { ...first, withdrawn_on: '2026-02-03' });
    git(root, 'checkout', '-qb', 'other-clone', start);
    commitEntry(root, first);
    git(root, 'checkout', '-q', branch);
    git(root, 'merge', '-q', '-m', 'merge', 'other-clone');
    await sync(engine);
    expect(filed(root)).toHaveLength(2);
    expect(await engine.executeRaw(`SELECT to_char(withdrawn_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day FROM fact_withdrawals`)).toEqual([{ day: '2026-01-02' }]);
  }, { databaseUrl, setup }), 180_000);

  test('a file whose content is not its name is skipped and reported, and the others still load', () => managedBrain(async ({ engine, root }) => {
    const good = await entry(engine, CLAIM, 'people/alice-example');
    commitEntry(root, good);
    const wrong = `${WITHDRAWALS_DIR}/cd/${'cd'.repeat(16)}-2026-01-02.md`;
    commitEntry(root, { ...good, subject: '*' }, wrong);
    const lines: string[] = [];
    await syncWithdrawalFiles(engine, 'default', root, { log: line => lines.push(line) });
    expect(await ledger(engine)).toEqual(['people/alice-example']);
    expect(lines.join('\n')).toContain(wrong);
  }, { databaseUrl, setup }), 180_000);

  test('on a canonical: git source, a fact on or from a private page gets no file', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    expect(await call(ctx, 'put_page', { slug: 'people/alice-example', content: person('Alice Example') })).toMatchObject({ state: 'committed' });
    expect(await call(ctx, 'put_page', { slug: 'people/secret-example', content: person('Secret Example', 'visibility: private\n') })).toMatchObject({ state: 'committed' });
    expect(await call(ctx, 'put_page', { slug: 'notes/secret-chat', content: '---\ntype: note\ntitle: Secret chat\nvisibility: private\n---\n\nFictional.\n' })).toMatchObject({ state: 'committed' });
    for (const [fact, entity, conversation] of [['Open claim wfiles', 'people/alice-example', null], ['Private subject wfiles', 'people/secret-example', null],
      ['Private origin wfiles', 'people/alice-example', 'notes/secret-chat']] as const) {
      const id = await databaseOnlyFact(engine, fact, entity, conversation);
      expect(await call(ctx, 'forget', { id: String(id) })).toMatchObject({ state: 'committed', expired: true });
    }
    await sync(engine);
    expect(await ledger(engine)).toHaveLength(3);
    expect(subjects(root)).toEqual(['people/alice-example']);
    expect((await censusGitGap(engine, 'default', { sample: 0 })).withdrawals).toEqual({ in_git: 1, to_commit: 0, kept_in_database: { private_page: 2 } });
    const attribution = await maintenanceAttribution(engine);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () =>
      tx.executeRaw(`DELETE FROM pages WHERE source_id='default' AND slug IN ('people/secret-example','notes/secret-chat')`), attribution));
    await sync(engine);
    expect(subjects(root)).toEqual(['people/alice-example']);
    expect((await censusGitGap(engine, 'default', { sample: 0 })).withdrawals).toEqual({ in_git: 1, to_commit: 0, kept_in_database: { origin_unknown: 2 } });
  }, { databaseUrl, setup }), 180_000);

  test('on an ordinary source, a private page with a committed file may be named and one without may not', () => managedBrain(async ({ engine, ctx, root }) => {
    expect(await call(ctx, 'put_page', { slug: 'people/secret-example', content: person('Secret Example', 'visibility: private\n') })).toMatchObject({ state: 'committed' });
    await settleManagedGitEffects(engine);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) SELECT 'default','world','people/secret-example', gbrain_fact_fingerprint($1)`, [CLAIM]);
    await engine.executeRaw(`UPDATE pages SET source_path=NULL WHERE slug='people/secret-example'`);
    expect((await censusGitGap(engine, 'default', { sample: 0 })).withdrawals).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { private_page: 1 } });
    await engine.executeRaw(`UPDATE pages SET source_path='people/secret-example.md' WHERE slug='people/secret-example'`);
    expect((await censusGitGap(engine, 'default', { sample: 0 })).withdrawals).toEqual({ in_git: 0, to_commit: 1, kept_in_database: {} });
    expect(filed(root)).toEqual([]);
  }, { databaseUrl, setup }), 180_000);

  test('withdrawals made before the upgrade get their files at the next sync, and git-gap counts them first without writing', () => managedBrain(async ({ engine, root }) => {
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) SELECT 'default','world','people/p-' || n, gbrain_fact_fingerprint('Old claim ' || n) FROM generate_series(1,40) n`);
    const head = git(root, 'rev-parse', 'HEAD');
    const census = await censusGitGap(engine, 'default', { sample: 0 });
    expect(census.withdrawals).toEqual({ in_git: 0, to_commit: 40, kept_in_database: {} });
    expect(describeGitGap(census)).toContain('0 with a file in Git, 40 for the next sync to write');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(root, 'status', '--porcelain')).toBe('');
    await sync(engine);
    expect(filed(root)).toHaveLength(40);
    expect((await censusGitGap(engine, 'default', { sample: 0 })).withdrawals).toEqual({ in_git: 40, to_commit: 0, kept_in_database: {} });
  }, { databaseUrl, setup }), 180_000);

  test('a checkout whose .gitignore covers the folder keeps them in the database and leaves no file behind', () => managedBrain(async ({ engine, root }) => {
    writeFileSync(join(root, '.gitignore'), '.gbrain/\n');
    git(root, 'commit', '-qam', 'ignore');
    const { fact_hash } = await entry(engine, CLAIM, '*');
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES('default','world','*',$1)`, [fact_hash]);
    await sync(engine);
    expect(filed(root)).toEqual([]);
    expect(existsSync(join(root, WITHDRAWALS_DIR))).toBe(false);
    expect((await censusGitGap(engine, 'default', { sample: 0 })).withdrawals).toEqual({ in_git: 0, to_commit: 0, kept_in_database: { git_ignored: 1 } });
  }, { databaseUrl, setup }), 180_000);

  test('a read-only mirror and a brain that writes no files get no file', () => managedBrain(async ({ engine, root }) => {
    const { fact_hash } = await entry(engine, CLAIM, '*');
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES('default','world','*',$1)`, [fact_hash]);
    await engine.executeRaw(`UPDATE sources SET config = config || '{"mirror_read_only":"true"}'::jsonb WHERE id='default'`);
    await syncWithdrawalFiles(engine, 'default', root, { write: true });
    expect(filed(root)).toEqual([]);
    await engine.executeRaw(`UPDATE sources SET config = config - 'mirror_read_only' WHERE id='default'`);
    await engine.setConfig('sync.write_through', 'false');
    _resetWriteThroughCacheForTest();
    await syncWithdrawalFiles(engine, 'default', root, { write: true });
    expect(filed(root)).toEqual([]);
  }, { databaseUrl, setup }), 180_000);

  test('without managed persistence, sync writes the files in one commit that takes nothing else along, and reads them back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-withdrawal-files-classic-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      setup({ root: dir });
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [dir]);
      const { fact_hash } = await entry(engine, CLAIM, '*');
      await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at) VALUES('default','world','*',$1,'2026-01-02T10:00:00Z')`, [fact_hash]);
      writeFileSync(join(dir, 'draft.md'), 'Not committed yet.\n');
      const run = () => performSync(engine, { sourceId: 'default', repoPath: dir, noPull: true, noEmbed: true, noExtract: true });
      await run();
      expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean)).toEqual(filed(dir));
      expect(git(dir, 'status', '--porcelain')).toContain('draft.md');
      await engine.executeRaw('DELETE FROM fact_withdrawals');
      await run();
      expect(await engine.executeRaw(`SELECT visibility, subject, fact_hash, to_char(withdrawn_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI') AS at FROM fact_withdrawals`))
        .toEqual([{ visibility: 'world', subject: '*', fact_hash, at: '2026-01-02 00:00' }]);
    } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);
});
