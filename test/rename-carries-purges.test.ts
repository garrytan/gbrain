/**
 * A page rename takes the page's purge tombstones with it, so a purged claim is still refused under the new name. The facts
 * that name the page only as the head of `context` (filed on no page, #8859) keep the old name, and a purge of the next page
 * there leaves them alone.
 *
 * Synthetic data only. Runs on PGLite always, and on Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { openLegacyHolds, recordLegacyHold } from '../src/commands/sync/holds.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { carryPurgeRecords } from '../src/core/page-state/rename-alias.ts';
import { deletePurgedPageFacts } from '../src/core/engine-sql/page-purge.ts';
import { classifyPurgedPageFacts, countPurgedPageFacts } from '../src/core/repair/purged-page-facts.ts';
import { unpurgePage } from '../src/core/persistence/page-purge.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const CLAIM = 'Garage code is 9921';
const PAGE = 'people/alice-example', RENAMED = 'people/alice-smith-example';
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
/** Rows as an earlier version left them: written under replica role, so no current writer guard applies. */
const legacyRow = <T>(engine: BrainEngine, sql: string, params: unknown[]) => engine.transaction(async tx => {
  await tx.executeRaw('SET LOCAL session_replication_role = replica');
  return tx.executeRaw<T>(sql, params);
});
const unfiled = async (engine: BrainEngine, fact: string, context: string, source = 'mcp:put_page') => {
  const [row] = await legacyRow<{ id: number }>(engine, `INSERT INTO facts (source_id, fact, kind, visibility, notability, source, context, valid_from)
    VALUES ('default', $1, 'fact', 'private', 'high', $2, $3, now()) RETURNING id`, [fact, source, context]);
  return Number(row!.id);
};
const filed = (engine: BrainEngine, fact: string, slug: string) => legacyRow(engine, `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source, valid_from)
  VALUES ('default', $1, $2, 'fact', 'private', 'high', 'test', now())`, [slug, fact]);
const contexts = async (engine: BrainEngine) => Object.fromEntries((await engine.executeRaw<{ fact: string; context: string }>(
  "SELECT fact, context FROM facts WHERE source_id = 'default' AND source_markdown_slug IS NULL AND expired_at IS NULL ORDER BY fact")).map(r => [r.fact, r.context]));
// concurrency 1: parallel full-sync workers would connect to the configured database, not this isolated one.
const syncSettled = async (engine: BrainEngine, root: string) => {
  await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1 } as never);
  await settleManagedGitEffects(engine);
};
const importPage = (engine: BrainEngine, slug: string, body: string) =>
  importFromContent(engine, slug, `---\ntitle: Example\ntype: note\n---\n# Example\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });

for (const backend of testBackends()) describe(`a rename carries purges and keeps unfiled facts safe (${backend})`, () => {
  const databaseUrl = () => backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const managed = (run: Parameters<typeof managedBrain>[0]) => managedBrain(run, { databaseUrl: databaseUrl(),
    setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } });
  const plain = async (run: (engine: BrainEngine) => Promise<void>) => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl());
    try { await run(engine); } finally { await close(); }
  };

  test('a claim purged from a page stays out after the page is renamed in Git: an agent, the owner and an old copy', () => managed(async ({ engine, ctx, root }) => {
    const sync = () => syncSettled(engine, root);
    await call(ctx, 'put_page', { slug: PAGE, content: '---\ntype: person\ntitle: Alice Example\n---\n\nLikes tea.\n' });
    const saved = await call(ctx, 'remember', { fact: CLAIM, entity: PAGE, provenance: 'chat, 2026-01-02' });
    await call(ctx, 'remember', { fact: 'Lives in Example City', entity: PAGE, provenance: 'chat, 2026-01-02' });
    await settleManagedGitEffects(engine);
    await sync();
    const old = readFileSync(join(root, `${PAGE}.md`), 'utf8');
    expect(old).toContain(CLAIM);
    const id = Number(saved.fact_id ?? saved.id);
    const dry = await call(ctx, 'purge_fact', { id, dry_run: true });
    await call(ctx, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    await settleManagedGitEffects(engine);
    await sync();
    git(root, 'mv', `${PAGE}.md`, `${RENAMED}.md`);
    git(root, 'commit', '-q', '-m', 'rename');
    await sync();
    expect((await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug = $1 AND expired_at IS NULL', [RENAMED])).map(r => r.fact))
      .toEqual(['Lives in Example City']);

    const remote = await dispatchToolCall(engine, 'remember', { fact: CLAIM, entity: RENAMED, provenance: 'old notes', visibility: 'world', request_id: randomUUID() },
      { remote: true, transport: 'http', sourceId: 'default', writeWaitMs: 30_000 } as never);
    expect(remote.isError).toBe(true);
    expect(JSON.stringify(remote.content)).toContain('purged');
    await expect(call(ctx, 'remember', { fact: CLAIM, entity: RENAMED, provenance: 'old notes' })).rejects.toMatchObject({ message: expect.stringContaining('purged') });

    writeFileSync(join(root, `${RENAMED}.md`), old.replace('Likes tea.', 'Likes tea and coffee.'));
    git(root, 'commit', '-qam', 'old copy back');
    await sync();
    await runExtractFacts(engine, { slugs: [RENAMED] });
    const page = await engine.getPage(RENAMED, { sourceId: 'default' });
    expect(page!.compiled_truth).toContain('Likes tea and coffee.');
    expect(page!.compiled_truth).not.toContain(CLAIM);
    expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact = $1', [CLAIM])).toEqual([]);
  }), 240_000);

  test('take tombstones follow too, the old name keeps its own, and a second rename carries them on', () => plain(async engine => {
    await importPage(engine, 'notes/plan', 'The plan.');
    await engine.executeRaw(`INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ('default', 'notes/plan', gbrain_fact_fingerprint($1))`, [CLAIM]);
    await engine.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' });
    await engine.updateSlug('notes/plan-2026', 'notes/plan-final', { sourceId: 'default' });
    expect((await engine.executeRaw<{ subject: string }>('SELECT subject FROM take_purges ORDER BY subject')).map(r => r.subject)).toEqual(['notes/plan', 'notes/plan-2026', 'notes/plan-final']);
    const takes = `<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | ${CLAIM} | take | world | 0.5 | 2026-01 | chat |\n| 2 | The plan holds | take | world | 0.5 | 2026-01 | chat |\n<!--- gbrain:takes:end -->`;
    await importPage(engine, 'notes/plan-final', `The plan.\n\n## Takes\n\n${takes}`);
    const page = await engine.getPage('notes/plan-final', { sourceId: 'default' });
    expect(page!.compiled_truth).toContain('The plan holds');
    expect(page!.compiled_truth).not.toContain(CLAIM);
  }), 120_000);

  for (const mode of ['direct', 'expiry'] as const) test(`${mode} purge of the next page at the old name keeps the renamed page's facts`, () => managed(async ({ engine, ctx, root }) => {
    const sync = () => syncSettled(engine, root);
    await call(ctx, 'put_page', { slug: 'notes/plan', content: '---\ntype: note\ntitle: Plan\n---\n\nA synthetic page.\n' });
    await settleManagedGitEffects(engine);
    await sync();
    const kept = [await unfiled(engine, 'Launch is in May', 'notes/plan'), await unfiled(engine, 'Launch is in Example City', 'notes/plan — entity inferred from text')];
    git(root, 'mv', 'notes/plan.md', 'notes/plan-2026.md');
    git(root, 'commit', '-q', '-m', 'rename');
    await sync();
    expect(await engine.readPageSnapshot('notes/plan-2026', { sourceId: 'default' })).not.toBeNull();
    writeFileSync(join(root, 'notes/plan.md'), '---\ntype: note\ntitle: Next plan\n---\n\nAnother page.\n');
    git(root, 'add', 'notes/plan.md');
    git(root, 'commit', '-q', '-m', 'next page');
    await sync();
    const live = await engine.readPageSnapshot('notes/plan', { sourceId: 'default' });
    await call(ctx, 'delete_page', { slug: 'notes/plan', expected_revision: live!.revision });
    if (mode === 'direct') {
      const gone = await engine.readPageSnapshot('notes/plan', { sourceId: 'default', includeDeleted: true });
      await call(ctx, 'delete_page', { slug: 'notes/plan', purge: true, expected_revision: gone!.revision });
    } else await purgeDeletedPagesCoordinated(engine, 0);
    expect(await engine.readPageSnapshot('notes/plan', { sourceId: 'default', includeDeleted: true })).toBeNull();
    expect((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND expired_at IS NULL ORDER BY id', [kept])).map(r => Number(r.id))).toEqual(kept);
  }), 240_000);

  test('a rename leaves the facts filed on no page as they are, and only a purge of the page they came from takes them', () => plain(async engine => {
    await importPage(engine, 'notes/plan', 'The plan.');
    await unfiled(engine, 'a bare', 'notes/plan');
    await unfiled(engine, 'b noted', 'notes/plan — see notes/plan — again');
    await unfiled(engine, 'c longer name', 'notes/plan-b');
    const all = () => engine.executeRaw('SELECT fact, context, trust_tier FROM facts ORDER BY fact');
    const before = await all();
    await engine.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' });
    expect(await all()).toEqual(before);
    await importPage(engine, 'notes/plan', 'The next plan.');
    await unfiled(engine, 'd on the next page', 'notes/plan');
    expect(await deletePurgedPageFacts(engine, 'default', 'notes/plan')).toBe(1);
    expect(await all()).toEqual(before);

    // The page comes back: the facts are its own again. A second move protects what was written in between, too.
    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'default' AND slug = 'notes/plan'");
    await engine.updateSlug('notes/plan-2026', 'notes/plan', { sourceId: 'default' });
    await unfiled(engine, 'e while back', 'notes/plan');
    await engine.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' });
    expect(await deletePurgedPageFacts(engine, 'default', 'notes/plan')).toBe(0);
    await engine.updateSlug('notes/plan-2026', 'notes/plan', { sourceId: 'default' });
    expect(await deletePurgedPageFacts(engine, 'default', 'notes/plan')).toBe(3);
    expect(Object.keys(await contexts(engine))).toEqual(['c longer name']);
  }), 120_000);

  test('a rename onto a deleted page leaves both pages\' unfiled facts, and a carried identity takes the purge along', () => plain(async engine => {
    await importPage(engine, 'notes/old', 'The old page.');
    await importPage(engine, 'notes/target', 'The deleted page.');
    await unfiled(engine, 'from old', 'notes/old');
    await unfiled(engine, 'from deleted', 'notes/target');
    await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = 'notes/target'");
    expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: 'notes/old', newSlug: 'notes/target', to: 'notes/target.md' })).toBe('renamed');
    await importPage(engine, 'notes/new-home', 'The old page, imported again.');
    await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'notes/target', gbrain_fact_fingerprint($1))`, [CLAIM]);
    await carryRenameIdentity(engine, 'default', 'notes/target', 'notes/new-home');
    expect(await engine.executeRaw("SELECT 1 AS n FROM fact_purges WHERE subject = 'notes/new-home'")).toEqual([{ n: 1 }]);
    for (const slug of ['notes/old', 'notes/target']) expect(await deletePurgedPageFacts(engine, 'default', slug)).toBe(0);
    expect(await contexts(engine)).toEqual({ 'from old': 'notes/old', 'from deleted': 'notes/target' });
  }), 120_000);

  for (const slug of ['notes/plan', 'agenda']) test(`the repair for facts of purged pages lists a fact a renamed page may own, but not as purged (${slug})`, () => plain(async engine => {
    await importPage(engine, slug, 'The plan.');
    await unfiled(engine, 'from the renamed page', slug);
    await engine.updateSlug(slug, 'notes/plan-2026', { sourceId: 'default' });
    await unfiled(engine, 'from the next page', slug);
    await engine.executeRaw("INSERT INTO page_purges (source_id, content_hash, slug, request_id) VALUES ('default', 'a hash', $1, $2)", [slug, randomUUID()]);
    const classes = Object.fromEntries(await Promise.all((await classifyPurgedPageFacts(engine, ['default'])).map(async row =>
      [(await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = $1', [row.id]))[0]!.fact, `${row.class}: ${row.reason}`])));
    expect(classes).toEqual({ 'from the renamed page': 'ambiguous: page_left_by_rename', 'from the next page': 'evidenced: page_purge_recorded' });
    expect(await countPurgedPageFacts(engine, ['default'], 10)).toEqual({ evidenced: 1, ambiguous: 1, capped: false });
  }), 120_000);

  test('undoing the purge of another page does not lift the purge a rename brought along', () => plain(async engine => {
    const [own, other, earlier] = [randomUUID(), randomUUID(), randomUUID()];
    await importPage(engine, 'notes/plan', 'The plan.');
    const guard = (slug: string, claim: string, request: string) => Promise.all([
      engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, request_id) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2), $3)`, [slug, claim, request]),
      engine.executeRaw(`INSERT INTO take_purges (source_id, subject, claim_hash, request_id) VALUES ('default', $1, gbrain_fact_fingerprint($2), $3)`, [slug, claim, request])]);
    const pagePurge = (slug: string, request: string) => engine.executeRaw(`INSERT INTO page_purges (source_id, content_hash, slug, request_id) VALUES ('default', $1, $2, $3)`, [`hash of ${slug}`, slug, request]);
    // `notes/plan` lost one claim to a fact purge and one to the purge of an earlier page there; a purged page at `notes/next` held both.
    await guard('notes/plan', CLAIM, own);
    await guard('notes/plan', 'Launch is in May', earlier);
    for (const claim of [CLAIM, 'Launch is in May', 'Only on the other page']) await guard('notes/next', claim, other);
    await pagePurge('notes/plan', earlier);
    await pagePurge('notes/next', other);
    await engine.updateSlug('notes/plan', 'notes/next', { sourceId: 'default' });
    await engine.updateSlug('notes/next', 'notes/final', { sourceId: 'default' });
    const left = async (table: string, hash: string) => (await engine.executeRaw<{ claim: string }>(`SELECT c.claim FROM ${table} p
      JOIN unnest($1::text[]) c(claim) ON p.${hash} = gbrain_fact_fingerprint(c.claim) WHERE p.subject = 'notes/final' ORDER BY 1`, [[CLAIM, 'Launch is in May', 'Only on the other page']])).map(r => r.claim);
    for (const [table, hash] of [['fact_purges', 'fact_hash'], ['take_purges', 'claim_hash']] as const) expect(await left(table, hash)).toEqual([CLAIM, 'Launch is in May', 'Only on the other page']);
    await unpurgePage({ engine, remote: false, sourceId: 'default' } as unknown as OperationContext, { slug: 'notes/next' });
    for (const [table, hash] of [['fact_purges', 'fact_hash'], ['take_purges', 'claim_hash']] as const) expect(await left(table, hash)).toEqual([CLAIM, 'Launch is in May']);
  }), 120_000);

  for (const old of ['live', 'gone', 'with no recorded file'] as const) test(`a Git rename that cannot move the old page does not bring purged text back (old page ${old})`, () => plain(async engine => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-rename-purges-'));
    try {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      const body = Array.from({ length: 30 }, (_, i) => `Line ${i} of a synthetic note that keeps the rename detectable.`).join('\n');
      const file = (facts = '') => `---\ntype: person\ntitle: Alice Example\n---\n\n${body}\n${facts}`;
      const fence = `\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${CLAIM} | fact | 1.0 | private | high | | | test | |\n| 2 | Likes tea | fact | 1.0 | private | high | | | test | |\n<!--- gbrain:facts:end -->\n`;
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, `${PAGE}.md`), file());
      durableGitRepo(root, ['.']);
      await syncSettled(engine, root);
      if (old !== 'gone') await importPage(engine, RENAMED, 'A page that is already here.');
      if (old === 'gone') await engine.deletePage(PAGE, { sourceId: 'default' });
      if (old === 'with no recorded file') await engine.executeRaw('UPDATE pages SET source_path = NULL WHERE slug = $1', [PAGE]);
      await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', $1, gbrain_fact_fingerprint($2))`, [PAGE, CLAIM]);
      git(root, 'mv', `${PAGE}.md`, `${RENAMED}.md`);
      writeFileSync(join(root, `${RENAMED}.md`), file(fence));
      git(root, 'commit', '-qam', 'rename, with an old copy of the facts');
      await syncSettled(engine, root);
      const [stored] = await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE slug = $1', [RENAMED]);
      expect(stored!.text).toContain('Likes tea');
      expect(stored!.text).not.toContain(CLAIM);
      if (old !== 'with no recorded file') expect(await engine.getPage(PAGE, { sourceId: 'default' })).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 120_000);

  /** A classic Git source with the page `PAGE`, whose fact CLAIM was purged. `file(true)` is an old copy that still holds it. */
  const classic = (run: (brain: { engine: BrainEngine; root: string; file: (old?: boolean) => string; move: (from: string, to: string) => void; sync: (opts?: object) => Promise<string>; stays: () => Promise<void> }) => Promise<void>) => plain(async engine => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-rename-classic-'));
    try {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      const body = Array.from({ length: 30 }, (_, i) => `Line ${i} of a synthetic note that keeps the rename detectable.`).join('\n');
      const fence = `\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${CLAIM} | fact | 1.0 | private | high | | | test | |\n| 2 | Likes tea | fact | 1.0 | private | high | | | test | |\n<!--- gbrain:facts:end -->\n`;
      const file = (old = false) => `---\ntype: person\ntitle: Alice Example\n---\n\n${body}\n${old ? fence : ''}`;
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, `${PAGE}.md`), file());
      durableGitRepo(root, ['.']);
      const sync = async (opts: object = {}) => (await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1, ...opts } as never)).status;
      await sync();
      await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', $1, gbrain_fact_fingerprint($2))`, [PAGE, CLAIM]);
      /** An old copy at the new name is imported without the purged claim. */
      const stays = async () => {
        writeFileSync(join(root, `${RENAMED}.md`), file(true));
        git(root, 'add', '-A');
        git(root, 'commit', '-q', '--allow-empty', '-m', 'an old copy of the facts');
        await sync();
        const [stored] = await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE slug = $1 AND deleted_at IS NULL', [RENAMED]);
        expect(stored!.text).toContain('Likes tea');
        expect(stored!.text).not.toContain(CLAIM);
      };
      await run({ engine, root, file, move: (from, to) => git(root, 'mv', `${from}.md`, `${to}.md`), sync, stays });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  const failures = [['a missing table', 'ALTER TABLE take_purges RENAME TO take_purges_away', 'ALTER TABLE take_purges_away RENAME TO take_purges'],
    ['a missing column', 'ALTER TABLE fact_purges RENAME COLUMN reason TO reason_away', 'ALTER TABLE fact_purges RENAME COLUMN reason_away TO reason']] as const;
  for (const [what, breaks, repairs] of failures) test(`a sync that cannot carry a purge stops, however often it runs, and nothing is lost (${what})`, () => classic(async ({ engine, root, file, move, sync, stays }) => {
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'rename');
    writeFileSync(join(root, `${RENAMED}.md`), file(true));
    await engine.executeRaw(breaks);
    for (const opts of [{}, {}, {}, {}, { skipFailed: true }, { workingTree: true }, { full: true }]) await expect(sync(opts)).rejects.toThrow();
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE 'people/%'")).map(r => r.slug)).toEqual([PAGE]);
    await engine.executeRaw(repairs);
    expect(await sync()).toBe('synced');
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE deleted_at IS NULL AND slug LIKE 'people/%'")).map(r => r.slug)).toEqual([RENAMED]);
    await stays();
  }), 240_000);

  test('a rename whose facts cannot follow is retried until it works: never skipped, never imported as a second page', () => classic(async ({ engine, root, file, move, sync, stays }) => {
    await filed(engine, 'kept back', PAGE);
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'rename');
    writeFileSync(join(root, `${RENAMED}.md`), file(true));
    await engine.executeRaw("CREATE FUNCTION keep_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'");
    await engine.executeRaw('CREATE TRIGGER aaa_keep_row BEFORE UPDATE ON facts FOR EACH ROW EXECUTE FUNCTION keep_row()');
    for (const opts of [{}, { workingTree: true }, {}, {}, { skipFailed: true }, { full: true }, { full: true, skipFailed: true }]) expect(await sync(opts)).toBe('blocked_by_failures');
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE 'people/%'")).map(r => r.slug)).toEqual([PAGE]);
    await engine.executeRaw('DROP TRIGGER aaa_keep_row ON facts');
    expect(await sync()).toBe('synced');
    expect(await engine.executeRaw("SELECT entity_slug FROM facts WHERE fact = 'kept back'")).toEqual([{ entity_slug: RENAMED }]);
    await stays();
  }), 240_000);

  test('a file moved in a commit and again in the working tree keeps its page and its purge', () => classic(async ({ engine, root, move, sync, stays }) => {
    const [before] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [PAGE]);
    move(PAGE, 'people/alice-between-example');
    git(root, 'commit', '-qam', 'first move');
    move('people/alice-between-example', RENAMED);
    expect(await sync({ workingTree: true })).toBe('synced');
    expect(await engine.executeRaw("SELECT id, slug FROM pages WHERE deleted_at IS NULL AND slug LIKE 'people/%'")).toEqual([{ id: before!.id, slug: RENAMED }]);
    await stays();
  }), 240_000);

  test('a file moved in a commit and moved back in the working tree keeps its page', () => classic(async ({ engine, root, move, sync }) => {
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'move');
    move(RENAMED, PAGE);
    await sync({ workingTree: true });
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE deleted_at IS NULL AND slug LIKE 'people/%'")).map(r => r.slug)).toEqual([PAGE]);
  }), 240_000);

  test('a full sync carries the purge of a file renamed since the last sync', () => classic(async ({ root, move, sync, stays }) => {
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'rename');
    await sync({ full: true });
    await stays();
  }), 240_000);

  for (const old of ['gone', 'live, with a page at the new name'] as const) test(`a full sync of a held rename carries the purge (old page ${old})`, () => classic(async ({ engine, root, file, move, sync, stays }) => {
    move(PAGE, RENAMED);
    writeFileSync(join(root, `${RENAMED}.md`), file().replace('---\n', `---\nslug: ${PAGE}\n`));
    git(root, 'commit', '-qam', 'rename, with the old slug line');
    await sync();
    expect((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE slug = $1", [RENAMED]))[0]!.n).toBe(0);
    if (old === 'gone') await engine.deletePage(PAGE, { sourceId: 'default' });
    else await importPage(engine, RENAMED, 'A page that is already here.');
    writeFileSync(join(root, `${RENAMED}.md`), file(true));
    git(root, 'commit', '-qam', 'fixed, from an old copy');
    await sync({ full: true });
    await stays();
  }), 240_000);

  const guarded = async (engine: BrainEngine) => (await engine.executeRaw<{ subject: string }>('SELECT subject FROM fact_purges ORDER BY subject')).map(r => r.subject);
  const storedText = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE slug = $1 AND deleted_at IS NULL', [slug]))[0]?.text;
  const MODES: Array<{ full?: boolean }> = [{ full: true }, {}];

  for (const [path, slug] of [['people/alice-renamed', "people/alice'-renamed"], ['💡', 'people/alice-renamed']] as const) for (const mode of MODES)
    test(`the purge goes to the name the file is imported under, not the one its path spells (${path}.md, ${JSON.stringify(mode)})`, () => classic(async ({ engine, root, file, move, sync }) => {
      move(PAGE, path);
      writeFileSync(join(root, `${path}.md`), file(true).replace('---\n', `---\nslug: ${slug}\n`));
      git(root, 'commit', '-qam', 'rename, from an old copy');
      // Sync can't import the file under such a name yet once it moved the page to the path's own name, and fails the file.
      await sync({ ...mode, skipFailed: true });
      writeFileSync(join(root, `${path}.md`), `${readFileSync(join(root, `${path}.md`), 'utf8')}\nOne more line.\n`);
      git(root, 'commit', '-qam', 'edited');
      await sync(mode);
      expect(await guarded(engine)).toContain(slug);
      expect(await engine.executeRaw('SELECT slug FROM pages WHERE position($1 in compiled_truth) > 0', [CLAIM])).toEqual([]);
      if (path === '💡') expect(await storedText(engine, slug)).toMatch(/Likes tea[\s\S]*One more line\./);
    }), 240_000);

  for (const ids of ['with ids', 'without ids', 'with ids, and the old file gone', 'with structured ids, and the old file gone', 'with ids that differ in a space, and the old file gone', 'with id true, and the old file gone', 'with blank ids, and the old file gone', 'with an id on one, and the old file gone'] as const) for (const first of MODES) for (const mode of MODES) test(`a page keeps its facts when its move was held and another page then takes the new name (${ids}, ${JSON.stringify(first)}, then ${JSON.stringify(mode)})`, () => classic(async ({ engine, root, file, move, sync }) => {
    const id = (name: string) => ids === 'without ids' || (ids.includes('on one') && name === 'carol') ? '' : ids.includes('true') ? 'id: true\n' : ids.includes('blank') ? 'id: "  "\n' : ids.startsWith('with structured') ? `id: { name: ${name}-example }\n` : ids.includes('space') ? `id: "example${name === 'alice' ? ' ' : ''}"\n` : `id: ${name}-example\n`;
    const alice = (more = '') => `${file().replace('---\n', `---\n${id('alice')}slug: ${PAGE}\n`)}${more}`;
    writeFileSync(join(root, `${PAGE}.md`), alice());
    git(root, 'commit', '-qam', 'an id and a slug line');
    await sync();
    await unfiled(engine, 'Alice keeps bees', PAGE);
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'move');
    await sync(first);
    if (!ids.endsWith('gone')) writeFileSync(join(root, `${PAGE}.md`), alice('\nOne more line.\n'));
    writeFileSync(join(root, `${RENAMED}.md`), `---\ntype: person\n${id('carol')}title: Carol Example\n---\n\nA different page.\n`);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'another page at the new name');
    await sync(mode);
    if (!ids.endsWith('gone')) expect(await storedText(engine, PAGE)).toContain('One more line.');
    expect(await storedText(engine, RENAMED)).toContain('A different page.');
    expect(await contexts(engine)).toEqual({ 'Alice keeps bees': PAGE });
    expect(await guarded(engine)).toEqual([PAGE]);
  }), 240_000);

  for (const next of ['new', 'an older draft', 'new, on the row of the deleted first page', 'an older draft, before the first move is fixed', 'new, and nothing records the first move'] as const) for (const purge of ['the next page', 'the page after it'] as const) test(`a purge of ${purge} at a name leaves the facts of the page that had it first (the next page is ${next})`, () => classic(async ({ engine, root, move, sync }) => {
    const LATEST = 'meetings/latest', JAN = 'meetings/january', DRAFT = 'meetings/upcoming', ARCHIVE = 'meetings/march-archive';
    const draft = next.startsWith('an older draft'), revived = next.includes('row');
    const note = (month: string, slug = '') => `---\ntype: note\n${slug}title: ${month} meeting\n---\n\n${Array.from({ length: 10 }, (_, i) => `${month}, topic ${i}.`).join('\n')}\n`;
    const commit = async (message: string) => {
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', message);
      await sync();
    };
    mkdirSync(join(root, 'meetings'));
    writeFileSync(join(root, `${LATEST}.md`), note('January', `slug: ${LATEST}\n`));
    if (draft) writeFileSync(join(root, `${DRAFT}.md`), note('March'));
    await commit('a note');
    await unfiled(engine, 'The January supplier is by the station', LATEST);
    if (revived) {
      rmSync(join(root, `${LATEST}.md`));
      await commit('the first note is gone');
    } else {
      move(LATEST, JAN);
      await commit('move, held for its slug line');
    }
    const fixed = async () => {
      writeFileSync(join(root, `${JAN}.md`), note('January').replace('January meeting', 'January check-in'));
      await commit('fixed');
    };
    if (!revived && !next.endsWith('fixed')) await fixed();
    if (next.endsWith('first move')) for (const table of ['slug_rename_history', 'slug_aliases']) await engine.executeRaw(`DELETE FROM ${table}`);
    if (draft) move(DRAFT, LATEST);
    else writeFileSync(join(root, `${LATEST}.md`), note('March'));
    await commit('the next note takes the name');
    if (next.endsWith('fixed')) await fixed();
    move(LATEST, ARCHIVE);
    await commit('the next note moves on');
    if (purge === 'the page after it') {
      writeFileSync(join(root, `${LATEST}.md`), note('April'));
      await commit('a third note takes the name');
    }
    await deletePurgedPageFacts(engine, 'default', purge === 'the next page' ? ARCHIVE : LATEST);
    expect(await contexts(engine)).toEqual({ 'The January supplier is by the station': LATEST });
  }), 240_000);

  for (const where of ['back', 'new'] as const) for (const committed of [true, false]) test(`two notes with one title and no ids: a held move leaves the facts filed on no page at the old name (the old file is ${where}, ${committed ? 'committed' : 'staged'})`, () => classic(async ({ engine, root, sync }) => {
    const JAN = 'meetings/january', MAR = 'meetings/march';
    const note = (month: string, slug = '') => `---\ntype: note\n${slug}title: Monthly check-in\n---\n\n- [ ] Agenda\n- [ ] Minutes\n\n${Array.from({ length: 10 }, (_, i) => `${month}, topic ${i}.`).join('\n')}\n`;
    mkdirSync(join(root, 'meetings'));
    writeFileSync(join(root, `${JAN}.md`), note('January', `slug: ${JAN}\n`));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'a note');
    await sync();
    await unfiled(engine, 'The supplier is by the station', JAN);
    git(root, 'mv', `${JAN}.md`, `${MAR}.md`);
    git(root, 'commit', '-qm', 'move');
    await sync();
    writeFileSync(join(root, `${JAN}.md`), where === 'back' ? note('January', `slug: ${JAN}\n`) : note('April'));
    writeFileSync(join(root, `${MAR}.md`), where === 'back' ? note('March') : note('January'));
    git(root, 'add', '-A');
    if (committed) git(root, 'commit', '-qm', 'the next note');
    await sync();
    expect(await contexts(engine)).toEqual({ 'The supplier is by the station': JAN });
  }), 240_000);

  test('a purge made while a renamed file is held follows its next move', () => classic(async ({ engine, root, file, move, sync }) => {
    await engine.executeRaw('DELETE FROM fact_purges');
    move(PAGE, 'people/alice-between-example');
    writeFileSync(join(root, 'people/alice-between-example.md'), file().replace('---\n', `---\nslug: ${PAGE}\n`));
    git(root, 'commit', '-qam', 'rename, with the old slug line');
    await sync();
    await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', $1, gbrain_fact_fingerprint($2))`, [PAGE, CLAIM]);
    move('people/alice-between-example', RENAMED);
    git(root, 'commit', '-qam', 'second move');
    await sync();
    writeFileSync(join(root, `${RENAMED}.md`), file(true));
    git(root, 'commit', '-qam', 'fixed, from an old copy');
    await sync();
    expect(await storedText(engine, RENAMED)).toContain('Likes tea');
    expect(await storedText(engine, RENAMED)).not.toContain(CLAIM);
  }), 240_000);

  for (const mode of [{ full: true }, { workingTree: true }]) test(`a file moved in a commit, then moved and edited in the working tree, takes its purge along (${JSON.stringify(mode)})`, () => classic(async ({ engine, root, file, move, sync }) => {
    move(PAGE, 'people/alice-between-example');
    git(root, 'commit', '-qam', 'first move');
    move('people/alice-between-example', RENAMED);
    writeFileSync(join(root, `${RENAMED}.md`), file(true));
    await sync(mode);
    expect(await storedText(engine, RENAMED)).toContain('Likes tea');
    expect(await storedText(engine, RENAMED)).not.toContain(CLAIM);
  }), 240_000);

  for (const mode of [{ workingTree: true }, { full: true }]) test(`a page another file moved away from still counts when two notes share a title (${JSON.stringify(mode)})`, () => classic(async ({ engine, root, sync }) => {
    const note = (month: string) => `---\ntype: note\ntitle: Monthly check-in\n---\n\n${Array.from({ length: 30 }, (_, i) => `- [ ] Line ${i} of the shared checklist`).join('\n')}\n\nNotes of ${month}: ${month} went well for the example team.\n`;
    mkdirSync(join(root, 'meetings'));
    for (const month of ['january', 'february']) writeFileSync(join(root, `meetings/${month}.md`), note(month));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'two notes');
    await sync();
    await unfiled(engine, 'January had a launch', 'meetings/january');
    await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'meetings/january', gbrain_fact_fingerprint($1))`, [CLAIM]);
    git(root, 'mv', 'meetings/february.md', 'meetings/archived.md');
    git(root, 'commit', '-qm', 'one note archived');
    git(root, 'mv', 'meetings/january.md', 'meetings/march.md');
    writeFileSync(join(root, 'meetings/march.md'), note('march'));
    git(root, 'add', '-A');
    await sync(mode);
    expect(await storedText(engine, 'meetings/march')).toContain('march went well');
    expect(await guarded(engine)).toEqual(['meetings/january', PAGE]);
    expect(await contexts(engine)).toEqual({ 'January had a launch': 'meetings/january' });
  }), 240_000);

  for (const mode of MODES) test(`a database that drops the copy of a purge record stops the sync (${JSON.stringify(mode)})`, () => classic(async ({ engine, root, move, sync, stays }) => {
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'rename');
    await engine.executeRaw("CREATE FUNCTION drop_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'");
    await engine.executeRaw('CREATE TRIGGER aaa_drop_row BEFORE INSERT ON fact_purges FOR EACH ROW EXECUTE FUNCTION drop_row()');
    await expect(sync(mode)).rejects.toMatchObject({ code: 'facts_left_behind' });
    await engine.executeRaw('DROP TRIGGER aaa_drop_row ON fact_purges');
    await sync(mode);
    await stays();
  }), 240_000);

  for (const committed of [true, false]) test(`a full sync carries no purge to another note that took the renamed file's place (${committed ? 'committed' : 'not committed'})`, () => classic(async ({ engine, root, file, move, sync }) => {
    writeFileSync(join(root, `${PAGE}.md`), file().replace('---\n', '---\nid: alice-example\n'));
    git(root, 'commit', '-qam', 'an id');
    await sync();
    move(PAGE, RENAMED);
    git(root, 'commit', '-qam', 'move');
    writeFileSync(join(root, `${RENAMED}.md`), file(true).replace('---\n', '---\nid: carol-example\n').replace('Alice Example', 'Carol Example'));
    if (committed) git(root, 'commit', '-qam', 'another note at the new name');
    await sync({ full: true });
    expect(await guarded(engine)).toEqual([PAGE]);
    expect(await storedText(engine, RENAMED)).toContain(CLAIM);
  }), 240_000);

  test('a full sync carries no purge to a file it does not import', () => classic(async ({ engine, root, file, sync }) => {
    writeFileSync(join(root, 'people/alice-example.mdx'), file());
    git(root, 'rm', '-q', '--cached', `${PAGE}.md`);
    rmSync(join(root, `${PAGE}.md`));
    writeFileSync(join(root, 'people/carol-example.md'), '---\ntype: person\ntitle: Carol Example\n---\n\nAnother page.\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'an excluded file, and another page');
    await engine.executeRaw('UPDATE pages SET source_path = NULL WHERE slug = $1', [PAGE]);
    await sync({ exclude: ['**/*.mdx'] });
    git(root, 'mv', 'people/alice-example.mdx', 'people/carol-example.mdx');
    git(root, 'commit', '-qm', 'the excluded file moves');
    await sync({ full: true, exclude: ['**/*.mdx'] });
    expect(await guarded(engine)).toEqual([PAGE]);
  }), 240_000);

  for (const first of MODES) for (const mode of MODES) test(`an unrelated file at the new name of an undone rename keeps its own facts (${JSON.stringify(first)}, then ${JSON.stringify(mode)})`, () => classic(async ({ engine, root, file, move, sync }) => {
    move(PAGE, RENAMED);
    writeFileSync(join(root, `${RENAMED}.md`), file().replace('---\n', `---\nslug: ${PAGE}\n`));
    git(root, 'commit', '-qam', 'rename, with the old slug line');
    await sync(first);
    expect(await guarded(engine)).toEqual([PAGE]);
    writeFileSync(join(root, `${PAGE}.md`), file());
    writeFileSync(join(root, `${RENAMED}.md`), file(true).replace('Alice Example', 'Carol Example').replaceAll('synthetic note', 'different page'));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'rename undone, and another page');
    await sync(mode);
    expect(await storedText(engine, RENAMED)).toContain(CLAIM);
    expect(await guarded(engine)).toEqual([PAGE]);
  }), 240_000);

  test('a full sync decides again whether a held file is the renamed page before it carries anything', () => classic(async ({ engine, root, file, sync }) => {
    const [page] = await engine.executeRaw<{ id: number; revision: string }>('SELECT id, knowledge_revision::text AS revision FROM pages WHERE slug = $1', [PAGE]);
    const holds = (await openLegacyHolds(engine, 'default'))!;
    await recordLegacyHold(engine, holds, { path: 'people/carol-example.md', upstreamVersion: null, renameFrom: { sourcePath: `${PAGE}.md`, slug: PAGE, pageId: Number(page!.id), revision: page!.revision },
      refusal: { code: 'rename_identity_unreadable', message: 'the database refused to compare the two files' } });
    rmSync(join(root, `${PAGE}.md`));
    writeFileSync(join(root, 'people/carol-example.md'), file(true).replace('title: Alice Example', 'id: carol-example\ntitle: Carol Example').replaceAll('synthetic note', 'different page'));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'one page gone, and another page');
    await sync({ full: true });
    expect(await storedText(engine, 'people/carol-example')).toContain(CLAIM);
    expect((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', ['people/carol-example']))[0]!.id).not.toBe(page!.id);
    expect(await guarded(engine)).toEqual([PAGE]);
  }), 240_000);

  test('a fact the database keeps at the old name stops the rename', () => plain(async engine => {
    await importPage(engine, 'notes/plan', 'The plan.');
    await filed(engine, 'kept back', 'notes/plan');
    await engine.executeRaw("CREATE FUNCTION keep_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'");
    await engine.executeRaw('CREATE TRIGGER aaa_keep_row BEFORE UPDATE ON facts FOR EACH ROW EXECUTE FUNCTION keep_row()');
    await expect(engine.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' })).rejects.toMatchObject({ code: 'facts_left_behind' });
    expect(await engine.getPage('notes/plan', { sourceId: 'default' })).not.toBeNull();
  }), 120_000);

  test('a missing purge table stops the rename, and a schema from before them does not', () => plain(async engine => {
    await importPage(engine, 'notes/plan', 'The plan.');
    await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'notes/plan', gbrain_fact_fingerprint($1))`, [CLAIM]);
    const rename = () => engine.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' });
    const ledgers = ['take_purges', 'page_purges', 'fact_purges'];
    for (const table of ledgers.slice(0, 2)) {
      await engine.executeRaw(`ALTER TABLE ${table} RENAME TO ${table}_away`);
      await expect(rename()).rejects.toMatchObject({ code: 'facts_left_behind' });
      await engine.executeRaw(`ALTER TABLE ${table}_away RENAME TO ${table}`);
    }
    expect(await rename()).toBe(1);
    expect(await engine.executeRaw("SELECT 1 AS n FROM fact_purges WHERE subject = 'notes/plan-2026'")).toEqual([{ n: 1 }]);
    for (const table of ledgers) await engine.executeRaw(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    await engine.transaction(tx => carryPurgeRecords(tx, 'default', [['notes/plan', 'notes/plan-2027']]));
  }), 120_000);

  if (backend === 'postgres') test('a login that cannot read every purge record, or read and change every fact, is refused, and nothing is renamed', () => plain(async engine => {
    const role = `gbrain_ren_${randomUUID().slice(0, 8)}`;
    await importPage(engine, 'notes/plan', 'The plan.');
    await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'notes/plan', gbrain_fact_fingerprint($1))`, [CLAIM]);
    await engine.executeRaw(`CREATE ROLE ${role}`);
    try {
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      for (const { name } of await engine.executeRaw<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relrowsecurity")) {
        await engine.executeRaw(`CREATE POLICY ren_${name} ON ${name} FOR ALL TO ${role} USING (true) WITH CHECK (true)`);
      }
      const rename = () => engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return tx.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' }); });
      await engine.executeRaw('ALTER POLICY ren_fact_purges ON fact_purges USING (false)');
      await expect(rename()).rejects.toMatchObject({ code: 'facts_left_behind' });
      expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'default' AND slug LIKE 'notes/%'")).map(r => r.slug)).toEqual(['notes/plan']);
      await engine.executeRaw('ALTER POLICY ren_fact_purges ON fact_purges USING (true)');
      await engine.executeRaw(`REVOKE SELECT ON take_purges FROM ${role}`);
      await expect(rename()).rejects.toMatchObject({ code: 'facts_left_behind' });
      await engine.executeRaw(`GRANT SELECT ON take_purges TO ${role}`);
      await engine.executeRaw(`REVOKE INSERT ON fact_purges, take_purges FROM ${role}`);
      await expect(rename()).rejects.toMatchObject({ code: 'facts_left_behind' });
      await engine.executeRaw(`GRANT INSERT ON fact_purges, take_purges TO ${role}`);
      await filed(engine, 'private', 'notes/plan');
      await engine.executeRaw(`CREATE POLICY ren_frozen ON facts AS RESTRICTIVE FOR UPDATE TO ${role} USING (visibility = 'world')`);
      await expect(rename()).rejects.toMatchObject({ code: 'facts_left_behind' });
      await engine.executeRaw('DROP POLICY ren_frozen ON facts');
      await engine.executeRaw("ALTER POLICY ren_facts ON facts USING (visibility = 'world')");
      await expect(rename()).rejects.toMatchObject({ code: 'facts_left_behind' });
      expect(await engine.executeRaw('SELECT entity_slug FROM facts')).toEqual([{ entity_slug: 'notes/plan' }]);
      await engine.executeRaw('ALTER POLICY ren_facts ON facts USING (true)');
      expect(await rename()).toBe(1);
      expect(await engine.executeRaw('SELECT entity_slug FROM facts')).toEqual([{ entity_slug: 'notes/plan-2026' }]);
      expect(await engine.executeRaw("SELECT 1 AS n FROM fact_purges WHERE subject = 'notes/plan-2026'")).toEqual([{ n: 1 }]);

      await importPage(engine, 'notes/other', 'Nothing was purged here.');
      await engine.executeRaw(`REVOKE INSERT ON fact_purges, take_purges FROM ${role}`);
      expect(await engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return tx.updateSlug('notes/other', 'notes/other-2026', { sourceId: 'default' }); })).toBe(1);
    } finally {
      await engine.executeRaw(`DROP OWNED BY ${role}`);
      await engine.executeRaw(`DROP ROLE ${role}`);
    }
  }), 120_000);

  if (backend === 'postgres') test('a scoped login with the documented policies still renames, unless its scopes leave the source out or a purge record cannot be copied', () => plain(async engine => {
    const role = `gbrain_ren_${randomUUID().slice(0, 8)}`;
    const recipe = readFileSync(join(import.meta.dir, '../docs/reference/engines-internals.md'), 'utf8').split('<!-- gbrain:ledger-rls-recipe:begin')[1]!.split('```sql')[1]!.split('```')[0]!;
    const filter = `(current_setting('app.scopes', true) = '*' OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`;
    await importPage(engine, 'notes/plan', 'The plan.');
    await filed(engine, 'on the plan', 'notes/plan');
    await engine.executeRaw(`CREATE ROLE ${role}`);
    try {
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      for (const statement of recipe.replaceAll('<writer-role>', role).split(';').filter(sql => sql.trim())) await engine.executeRaw(statement);
      for (const { name } of await engine.executeRaw<{ name: string }>("SELECT relname AS name FROM pg_class c WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relrowsecurity AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)")) {
        await engine.executeRaw(`CREATE POLICY ren_${name} ON ${name} FOR ALL TO ${role} USING (${name === 'facts' ? filter : 'true'}) WITH CHECK (true)`);
      }
      const rename = (from: string, to: string, scopes: string) => engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        await tx.executeRaw("SELECT set_config('app.scopes', $1, true)", [scopes]);
        return tx.updateSlug(from, to, { sourceId: 'default' });
      });
      expect(await rename('notes/plan', 'notes/plan-2026', '*')).toBe(1);
      expect(await rename('notes/plan-2026', 'notes/plan-final', 'other,default')).toBe(1);
      expect(await engine.executeRaw('SELECT entity_slug FROM facts')).toEqual([{ entity_slug: 'notes/plan-final' }]);
      await expect(rename('notes/plan-final', 'notes/plan', 'other')).rejects.toMatchObject({ code: 'facts_left_behind' });
      await engine.executeRaw(`CREATE POLICY ren_hidden ON fact_purges AS RESTRICTIVE FOR SELECT TO ${role} USING (visibility = 'world')`);
      await expect(rename('notes/plan-final', 'notes/plan', '*')).rejects.toMatchObject({ code: 'facts_left_behind' });
      await engine.executeRaw('DROP POLICY ren_hidden ON fact_purges');
      await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'notes/plan-final', gbrain_fact_fingerprint($1))`, [CLAIM]);
      await expect(rename('notes/plan-final', 'notes/plan', '*')).rejects.toMatchObject({ code: 'facts_left_behind' });
      expect(await engine.executeRaw('SELECT entity_slug FROM facts')).toEqual([{ entity_slug: 'notes/plan-final' }]);
      for (const cmd of ['INSERT TO ROLE WITH CHECK (true)', 'UPDATE TO ROLE USING (true) WITH CHECK (true)']) {
        await engine.executeRaw(`CREATE POLICY ren_copy_${cmd.slice(0, 6)} ON fact_purges FOR ${cmd.replace('ROLE', role)}`);
      }
      expect(await rename('notes/plan-final', 'notes/plan', '*')).toBe(1);
      expect(await engine.executeRaw("SELECT 1 AS n FROM fact_purges WHERE subject = 'notes/plan'")).toEqual([{ n: 1 }]);
    } finally {
      await engine.executeRaw(`DROP OWNED BY ${role}`);
      await engine.executeRaw(`DROP ROLE ${role}`);
    }
  }), 120_000);
});
