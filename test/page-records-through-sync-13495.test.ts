/**
 * A real sync joins two pages (#13241: a file renamed in Git onto the name of a page that is already there; #13495: two
 * pages that record one file). Everything that hung on the page that goes is on the page that stays, also after the
 * nightly cleanup has erased the old one, and an agent finds it there.
 *
 * Real seams: performSync and performManagedSync on a Git checkout, the purge, and recall and takes_list as a remote
 * caller; PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import { performSync } from '../src/commands/sync.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { dropOriginIndex } from './helpers/origin-index.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

type Row = Record<string, any>;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
const person = (title: string, body: string) => `---\ntype: person\ntitle: ${title}\n---\n\n${body}\n`;
const GONE = 'people/alice', STAYS = 'people/alice-example', PEER = 'people/bob-example';
const setup = ({ root }: { root: string }) => {
  mkdirSync(join(root, 'people'), { recursive: true }); git(root, 'init', '-q');
  writeFileSync(join(root, `${GONE}.md`), person('Alice', 'Alice runs the design team.'));
  writeFileSync(join(root, `${PEER}.md`), person('Bob', 'Bob works with Alice.'));
  commit(root, 'people');
};
const sync = async (engine: BrainEngine, root: string) => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-records-sync-'));
  try {
    return await withEnv({ GBRAIN_SYNC_FAILURES_DIR: home }, () => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
  } finally { rmSync(home, { recursive: true, force: true }); }
};
const id = async (engine: BrainEngine, slug: string) => Number((await engine.executeRaw<Row>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [slug]))[0]!.id);
const write = <T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => fn(tx), TEST_WRITE_ATTRIBUTION));
const run = (engine: BrainEngine, sql: string, params: unknown[]) => write(engine, tx => tx.executeRaw<Row>(sql, params));

/** What only the database knows about the page that goes, and a fact with the same row number on the page that stays. */
async function records(engine: BrainEngine, gone: number, goneSlug: string, staysSlug: string): Promise<void> {
  const peer = await id(engine, PEER);
  const seeds: Array<[string, unknown[]]> = [
    ["INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, source, visibility) VALUES ('default', $1, $1, 1, 'Lives in Lisbon', 'fact', 'test', 'world')", [goneSlug]],
    ["INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, source, visibility) VALUES ('default', $1, $1, 1, 'Plays the cello', 'fact', 'test', 'world')", [staysSlug]],
    ["INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, resolved_at, resolved_quality, resolved_outcome) VALUES ($1, 1, 'Ships in May', 'bet', 'world', 0.7, '2024-06-01', 'correct', true)", [gone]],
    ["INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, page_slug, status, detector) VALUES ('default', 'k1', 'commitment_owed_by_me', 'Send the deck', $1, 'open', 'manual')", [goneSlug]],
    ["INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, acted_by) VALUES ('default', $1, 'c', 'v', 'r', 'rejected', 'Raises in June', 'bet', 'world', 0.5, 'm', 'owner')", [goneSlug]],
    ["INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) VALUES ('default', $1, $2, 'advises', 'start', '2020-03-01', 'manual')", [gone, peer]],
    ["INSERT INTO link_relationships (from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, recorded_at, evidence_hash) VALUES ($1, $2, 'advises', 'all', 'default', 'state', '{}', 'live', '2020-03-02', 'x')", [gone, peer]],
    ["INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status) VALUES ('default', $1, $1, $2, 'works_at', 'h1', 'rejected')", [gone, peer]],
    ["INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, canonical) VALUES ('person-alice', 'default', $1, 'manual', true)", [gone]],
    ["INSERT INTO page_label_guards (page_id, tier) VALUES ($1, 'operator_curated')", [gone]],
    ["INSERT INTO page_versions (page_id, compiled_truth, frontmatter) VALUES ($1, 'What the page said before', '{}')", [gone]],
  ];
  for (const seed of seeds) await run(engine, ...seed);
}

async function allThere(engine: BrainEngine, gone: number, slug: string): Promise<void> {
  const old = await engine.executeRaw<Row>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE id = $1', [gone]);
  expect(old).toEqual([{ deleted: true }]);
  await run(engine, "UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [gone]);
  await purgeDeletedPagesCoordinated(engine, 72);
  expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [gone])).toEqual([]);
  const now = await id(engine, slug);
  const one = (sql: string, params: unknown[] = [now]) => engine.executeRaw<Row>(sql, params);
  expect((await one("SELECT fact, row_num AS n FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND entity_slug = $1 AND expired_at IS NULL ORDER BY fact", [slug])).map(row => row.fact)).toEqual(['Lives in Lisbon', 'Plays the cello']);
  expect(await one('SELECT claim, resolved_quality AS quality FROM takes WHERE page_id = $1')).toEqual([{ claim: 'Ships in May', quality: 'correct' }]);
  expect(await one("SELECT summary, status FROM open_loops WHERE source_id = 'default' AND page_slug = $1", [slug])).toEqual([{ summary: 'Send the deck', status: 'open' }]);
  expect(await one("SELECT claim_text AS claim, status FROM take_proposals WHERE source_id = 'default' AND page_slug = $1", [slug])).toEqual([{ claim: 'Raises in June', status: 'rejected' }]);
  expect(await one("SELECT occurred_on::text AS day FROM link_transitions WHERE from_page_id = $1 AND producer = 'manual'")).toEqual([{ day: '2020-03-01' }]);
  expect(await one("SELECT recorded_at < '2020-03-03' AS kept FROM link_relationships WHERE from_page_id = $1 AND link_type = 'advises' AND scope = 'all'")).toEqual([{ kept: true }]);
  expect(await one('SELECT status FROM link_edge_proposals WHERE from_page_id = $1')).toEqual([{ status: 'rejected' }]);
  expect(await one('SELECT entity_id AS entity FROM entity_identities WHERE page_id = $1')).toEqual([{ entity: 'person-alice' }]);
  expect(await one('SELECT tier FROM page_label_guards WHERE page_id = $1')).toEqual([{ tier: 'operator_curated' }]);
  expect(await one("SELECT 1 AS kept FROM page_versions WHERE page_id = $1 AND compiled_truth = 'What the page said before'")).toEqual([{ kept: 1 }]);
  const asAgent = async (tool: string, params: Row) => JSON.stringify(await dispatchToolCall(engine, tool, params, { remote: true, sourceId: 'default', takesHoldersAllowList: ['world'] } as never));
  const facts = await asAgent('recall', { entity: slug });
  for (const fact of ['Lives in Lisbon', 'Plays the cello']) expect(facts).toContain(fact);
  expect(await asAgent('takes_list', { page_slug: slug })).toContain('Ships in May');
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
  const managed = (body: Parameters<typeof managedBrain>[0]) => managedBrain(body, { ...(databaseUrl ? { databaseUrl } : {}), setup });

  describe(`a sync that joins two pages keeps what hangs on them (${backend})`, () => {
    /** The file is renamed onto the name of a page that only the database has. */
    async function renamed(engine: BrainEngine, root: string): Promise<void> {
      expect((await sync(engine, root)).status).toBe('first_sync');
      await write(engine, tx => tx.putPage(STAYS, { type: 'person', title: 'Alice', compiled_truth: 'Alice runs the design team.', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      expect((await sync(engine, root)).status).toBe('synced');
      const again = await sync(engine, root);
      expect([again.status, again.held]).toEqual(['up_to_date', undefined]);
      await allThere(engine, gone, STAYS);
    }

    async function unmanaged(body: (engine: BrainEngine, root: string) => Promise<void>): Promise<void> {
      const root = mkdtempSync(join(tmpdir(), 'gbrain-records-root-'));
      setup({ root });
      const pglite = new PGLiteEngine();
      const { engine, close } = databaseUrl ? await isolatedPersistencePostgres(databaseUrl) : { engine: pglite as BrainEngine, close: () => pglite.disconnect() };
      try {
        if (!databaseUrl) { await pglite.connect({}); await pglite.initSchema(); }
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
        await body(engine, root);
      } finally { await close(); rmSync(root, { recursive: true, force: true }); }
    }

    test('a file renamed onto a page that is there already, without managed writes', () => unmanaged(renamed), 180_000);
    test('a file renamed onto a page that is there already, with managed writes', () => managed(({ engine, root }) => renamed(engine, root)), 180_000);

    /** The name's page has a file of its own, which the renamed one replaces. Git reports a rename only when that file was never committed. */
    const OWN_FILE = [['committed', true], ['never committed', false]] as const;
    async function renamedOver(engine: BrainEngine, root: string, committed: boolean): Promise<void> {
      if (committed) { writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page'); }
      expect((await sync(engine, root)).status).toBe('first_sync');
      if (!committed) await write(engine, async tx => {
        await tx.putPage(STAYS, { type: 'person', title: 'Alice', compiled_truth: 'Alice leads design.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await tx.executeRaw("UPDATE pages SET source_path = $1 WHERE source_id = 'default' AND slug = $2", [`${STAYS}.md`, STAYS]);
      });
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      expect((await sync(engine, root)).status).toBe('synced');
      const again = await sync(engine, root);
      expect([again.status, again.held ?? []]).toEqual(['up_to_date', []]);
      await allThere(engine, gone, STAYS);
    }
    test('a file renamed over the committed file of another page, with managed writes', () => managed(({ engine, root }) => renamedOver(engine, root, true)), 180_000);
    for (const [name, committed] of OWN_FILE) test(`a file renamed over the ${name} file of another page, without managed writes`, () => unmanaged((engine, root) => renamedOver(engine, root, committed)), 180_000);

    test('a page deleted while another page changes to something else takes nothing along', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await records(engine, await id(engine, GONE), GONE, STAYS);
      rmSync(join(root, `${GONE}.md`));
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design and research.'));
      commit(root, 'one deleted, one changed');
      expect((await sync(engine, root)).status).toBe('synced');
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [await id(engine, STAYS)])).toEqual([]);
      expect(await engine.executeRaw("SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL", [STAYS])).toEqual([{ fact: 'Plays the cello' }]);
    }), 180_000);

    test('a rename back and a rename again: the page keeps everything', () => managed(async ({ engine, root }) => {
      await renamed(engine, root);
      renameSync(join(root, `${STAYS}.md`), join(root, `${GONE}.md`));
      commit(root, 'rename back');
      const result = await sync(engine, root);
      expect([result.status, result.renamed, result.held]).toEqual(['synced', 1, undefined]);
      const page = await id(engine, GONE);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [page])).toEqual([{ claim: 'Ships in May' }]);
      expect((await engine.executeRaw<Row>("SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL ORDER BY fact", [GONE])).map(row => row.fact)).toEqual(['Lives in Lisbon', 'Plays the cello']);
    }), 180_000);

    test('a page with other readers at the new name gets nothing: the old page keeps its records past the cleanup, and the sync says so', () => managed(async ({ engine, root }) => {
      expect((await sync(engine, root)).status).toBe('first_sync');
      await write(engine, tx => tx.putPage(STAYS, { type: 'person', title: 'Alice', compiled_truth: 'Alice runs the design team.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' }));
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      const result = await sync(engine, root);
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.to, pair.reason])).toEqual([[`${GONE}.md`, `${STAYS}.md`, 'access_differs']]);
      const purged = await purgeDeletedPagesCoordinated(engine, 0, { automatic: true });
      expect(purged.slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
      expect(await engine.executeRaw("SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL", [GONE])).toEqual([{ fact: 'Lives in Lisbon' }]);
      expect(await engine.executeRaw("SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL", [STAYS])).toEqual([{ fact: 'Plays the cello' }]);
    }), 180_000);

    for (const [name, on] of [['with', managed], ['without', (body: (at: { engine: BrainEngine; root: string }) => Promise<void>) => unmanaged((engine, root) => body({ engine, root }))]] as const)
    test(`a page only some readers may open, renamed over one everybody reads, keeps its records past the cleanup, ${name} managed writes`, () => on(async ({ engine, root }) => {
      const CLOSED = 'closed/alice';
      mkdirSync(join(root, 'closed'));
      writeFileSync(join(root, `${CLOSED}.md`), person('Alice', 'Alice plans the merger.')); writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.'));
      commit(root, 'a closed page and an open one');
      await proposeRevision(engine, 'default', [{ id: 'closed', prefix: 'closed/', readable_by: ['member:owner-example'] }], { origin: 'cli', store: 'database' });
      expect((await sync(engine, root)).status).toBe('first_sync');
      const gone = await id(engine, CLOSED);
      await records(engine, gone, CLOSED, STAYS);
      renameSync(join(root, `${CLOSED}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      const result = await sync(engine, root);
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.to, pair.reason])).toEqual([[`${CLOSED}.md`, `${STAYS}.md`, 'access_differs']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
      expect(await engine.executeRaw("SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL", [STAYS])).toEqual([{ fact: 'Plays the cello' }]);
    }), 180_000);

    test('a file renamed over a page that was changed apart from its file: the records wait on the old page', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Bob', 'Bob leads sales.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await write(engine, tx => tx.putPage(STAYS, { type: 'person', title: 'Bob', compiled_truth: 'Bob leads sales and support.', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      const result = await sync(engine, root);
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.to, pair.reason])).toEqual([[`${GONE}.md`, `${STAYS}.md`, 'target_not_imported']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
    }), 180_000);

    test('one deleted text on two other pages joins neither', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      writeFileSync(join(root, `${PEER}.md`), readFileSync(join(root, `${STAYS}.md`)));
      commit(root, 'one text, two pages');
      const result = await sync(engine, root);
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.reason])).toEqual([[`${GONE}.md`, 'several_files']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
    }), 180_000);

    test('one deleted text on two other pages, and sync holds the file of one: joins neither', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await write(engine, tx => tx.putPage(PEER, { type: 'person', title: 'Bob', compiled_truth: 'Bob leads sales and support.', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      writeFileSync(join(root, `${PEER}.md`), readFileSync(join(root, `${STAYS}.md`)));
      commit(root, 'one text, two pages');
      const result = await sync(engine, root);
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.reason])).toEqual([[`${GONE}.md`, 'several_files']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
    }), 180_000);

    test('a file renamed onto a page that never had one, with other text: sync holds the file and the records wait on the old page', () => managed(async ({ engine, root }) => {
      expect((await sync(engine, root)).status).toBe('first_sync');
      await write(engine, tx => tx.putPage(STAYS, { type: 'person', title: 'Bob', compiled_truth: 'Bob leads sales and support.', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      const result = await sync(engine, root);
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.to, pair.reason])).toEqual([[`${GONE}.md`, `${STAYS}.md`, 'target_not_imported']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
    }), 180_000);

    for (const again of [false, true]) test(`a file with a text the page once had, renamed over the held file of that page${again ? ', and a held file that is asked for again' : ''}: the records wait on the old page`, () => managed(async ({ engine, root }) => {
      const once = person('Bob', 'Bob leads sales.');
      writeFileSync(join(root, `${STAYS}.md`), once); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await write(engine, tx => tx.putPage(STAYS, { type: 'person', title: 'Bob', compiled_truth: 'Bob leads sales and support.', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
      const old = 'people/bob-old';
      writeFileSync(join(root, `${STAYS}.md`), person('Bob', 'Bob leads research.')); writeFileSync(join(root, `${old}.md`), once);
      commit(root, 'the old text in a file of its own');
      expect((await sync(engine, root)).held?.map(hold => hold.slug)).toEqual([STAYS]);
      const gone = await id(engine, old);
      await records(engine, gone, old, STAYS);
      renameSync(join(root, `${old}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      if (again) await retryHeld(engine, 'default');
      const result = await sync(engine, root);
      expect((await engine.getPage(STAYS, { sourceId: 'default' }))?.compiled_truth).toContain('and support');
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.reason])).toEqual([[`${old}.md`, 'target_not_imported']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
    }), 180_000);

    test('a file renamed over another, whose old text is back in the folder without a commit: the records wait on the old page', () => managed(async ({ engine, root }) => {
      const before = person('Bob', 'Bob leads sales.');
      writeFileSync(join(root, `${STAYS}.md`), before); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      const gone = await id(engine, GONE);
      await records(engine, gone, GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      writeFileSync(join(root, `${STAYS}.md`), before);
      const result = await sync(engine, root);
      expect((await engine.getPage(STAYS, { sourceId: 'default' }))?.compiled_truth).toContain('leads sales');
      expect(result.identityDowngrades?.map(pair => [pair.from, pair.to, pair.reason])).toEqual([[`${GONE}.md`, `${STAYS}.md`, 'target_not_imported']]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([]);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [gone])).toEqual([{ claim: 'Ships in May' }]);
    }), 180_000);

    test('one of two files with the same text is deleted: that page goes like any other', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), readFileSync(join(root, `${GONE}.md`))); commit(root, 'a copy');
      expect((await sync(engine, root)).status).toBe('first_sync');
      rmSync(join(root, `${GONE}.md`)); commit(root, 'one of them goes');
      expect((await sync(engine, root)).identityDowngrades ?? []).toEqual([]);
      expect((await purgeDeletedPagesCoordinated(engine, 0, { automatic: true })).slugs).toEqual([GONE]);
    }), 180_000);

    const told = (result: Awaited<ReturnType<typeof sync>>) => (result.reason_notices ?? []).filter(notice => notice.code === 'page_back_without_records').map(notice => notice.why);
    for (const [name, on] of [['with', managed], ['without', (body: (at: { engine: BrainEngine; root: string }) => Promise<void>) => unmanaged((engine, root) => body({ engine, root }))]] as const)
    test(`a rename over another page is reverted: both pages are back, and the sync says once where the records are, ${name} managed writes`, () => on(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await records(engine, await id(engine, GONE), GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`)); commit(root, 'rename');
      expect(told(await sync(engine, root))).toEqual([]);
      git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'revert', '--no-edit', 'HEAD');
      const said = told(await sync(engine, root));
      expect(said).toHaveLength(1);
      expect(said[0]).toStartWith(`${GONE} (now on ${STAYS}) is back`);
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [await id(engine, STAYS)])).toEqual([{ claim: 'Ships in May' }]);
      writeFileSync(join(root, `${PEER}.md`), person('Bob', 'Bob moved to another team.')); commit(root, 'something else');
      const next = await sync(engine, root);
      expect([next.status, told(next)]).toEqual(['synced', []]);
    }), 180_000);

    for (const [name, on] of [['with', managed], ['without', (body: (at: { engine: BrainEngine; root: string }) => Promise<void>) => unmanaged((engine, root) => body({ engine, root }))]] as const)
    test(`a file renamed over another page's file and back: its page has everything again, ${name} managed writes`, () => on(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await records(engine, await id(engine, GONE), GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`)); commit(root, 'rename');
      expect((await sync(engine, root)).status).toBe('synced');
      renameSync(join(root, `${STAYS}.md`), join(root, `${GONE}.md`)); commit(root, 'and back');
      const result = await sync(engine, root);
      expect([result.status, result.held ?? [], result.identityDowngrades ?? []]).toEqual(['synced', [], []]);
      expect(told(result)).toEqual([]);
      const [left] = await engine.executeRaw<Row>("SELECT id FROM pages WHERE source_id = 'default' AND deleted_at IS NOT NULL");
      await allThere(engine, Number(left!.id), GONE);
    }), 180_000);

    test('another file takes the old name later: it gets nothing when the joined page is deleted', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await records(engine, await id(engine, GONE), GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`)); commit(root, 'rename');
      expect((await sync(engine, root)).status).toBe('synced');
      writeFileSync(join(root, `${GONE}.md`), person('Bob', 'Bob keeps the books of another firm.')); commit(root, 'someone else');
      expect((await sync(engine, root)).status).toBe('synced');
      rmSync(join(root, `${STAYS}.md`)); commit(root, 'delete');
      expect((await sync(engine, root)).status).toBe('synced');
      expect(await engine.executeRaw("SELECT 1 FROM open_loops WHERE source_id = 'default' AND page_slug = $1", [GONE])).toEqual([]);
      expect(await engine.executeRaw('SELECT 1 FROM takes WHERE page_id = $1', [await id(engine, GONE)])).toEqual([]);
    }), 180_000);

    test('a page that took the records of two others gives them back to the one whose rename is undone', () => managed(async ({ engine, root }) => {
      const third = 'people/carol';
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); writeFileSync(join(root, `${third}.md`), person('Carol', 'Carol runs the lab.')); commit(root, 'more pages');
      expect((await sync(engine, root)).status).toBe('first_sync');
      renameSync(join(root, `${third}.md`), join(root, `${STAYS}.md`)); commit(root, 'the third page goes first');
      expect((await sync(engine, root)).status).toBe('synced');
      writeFileSync(join(root, `${third}.md`), person('Carol', 'Carol is back with other words.')); commit(root, 'the third page again');
      expect((await sync(engine, root)).status).toBe('synced');
      await records(engine, await id(engine, GONE), GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`)); commit(root, 'rename');
      expect((await sync(engine, root)).status).toBe('synced');
      expect(await engine.executeRaw("UPDATE op_checkpoints SET updated_at = now() + interval '1 hour' WHERE op = 'page-moved-on' AND fingerprint = $1 RETURNING 1", [String(await id(engine, third))])).toHaveLength(1);
      renameSync(join(root, `${STAYS}.md`), join(root, `${GONE}.md`)); commit(root, 'and back');
      expect((await sync(engine, root)).status).toBe('synced');
      expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [await id(engine, third)])).toEqual([]);
      const [left] = await engine.executeRaw<Row>("SELECT id FROM pages WHERE source_id = 'default' AND deleted_at IS NOT NULL");
      await allThere(engine, Number(left!.id), GONE);
    }), 180_000);

    test('an ordinary rename takes open proposals and notices along, and leaves those of another page', () => managed(async ({ engine }) => {
      await write(engine, async tx => {
        const page = (title: string) => ({ type: 'person' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter: {} });
        await tx.putPage('people/one', page('One'), { sourceId: 'default' }); await tx.putPage('people/other', page('Other'), { sourceId: 'default' });
      });
      const one = await id(engine, 'people/one'), other = await id(engine, 'people/other');
      await run(engine, "INSERT INTO core_edit_notices (source_id, slug, page_id, actor) VALUES ('default', 'people/one', $1, 'mine'), ('default', 'people/one', $2, 'another page')", [one, other]);
      const proposal = (slug: string, claim: string, status: string) => run(engine, `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id, status)
        VALUES ('default', $1, 'h', 'v', 'r', $2, 'bet', 'self', 0.5, 'm', $3)`, [slug, claim, status]);
      for (const [claim, was, left] of [['A', 'rejected', 'pending'], ['B', 'pending', 'rejected'], ['C', 'accepted', 'rejected'], ['D', 'pending', 'pending'], ['E', 'accepted', null]] as const) {
        await proposal('people/one', claim, was);
        if (left) await proposal('people/new', claim, left);
      }
      await write(engine, tx => tx.updateSlug('people/one', 'people/new', { sourceId: 'default' }));
      expect(await engine.executeRaw('SELECT slug, actor FROM core_edit_notices ORDER BY actor')).toEqual([{ slug: 'people/one', actor: 'another page' }, { slug: 'people/new', actor: 'mine' }]);
      expect((await engine.executeRaw<Row>("SELECT page_slug AS slug, claim_text AS claim, status, content_hash = 'h' AS key FROM take_proposals ORDER BY claim_text, status")).map(row => [row.slug, row.claim, row.status, row.key].join(' '))).toEqual([
        'people/new A rejected true', 'people/new B rejected true', 'people/new C accepted true', 'people/new C rejected false', 'people/new D pending true', 'people/new E accepted true']);
    }), 180_000);

    test('after a file is renamed over another page, its next edit is imported', () => managed(async ({ engine, root }) => {
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design.')); commit(root, 'second page');
      expect((await sync(engine, root)).status).toBe('first_sync');
      await records(engine, await id(engine, GONE), GONE, STAYS);
      renameSync(join(root, `${GONE}.md`), join(root, `${STAYS}.md`));
      commit(root, 'rename');
      const first = await sync(engine, root);
      expect([first.status, first.held ?? [], first.identityDowngrades ?? []]).toEqual(['synced', [], []]);
      writeFileSync(join(root, `${STAYS}.md`), person('Alice', 'Alice leads design and research.'));
      commit(root, 'edit');
      const next = await sync(engine, root);
      expect([next.status, next.held ?? []]).toEqual(['synced', []]);
      expect((await engine.getPage(STAYS, { sourceId: 'default' }))?.compiled_truth).toContain('design and research');
    }), 180_000);

    test('two pages that record one file: the sync merges the copy into the page the file names', () => managed(async ({ engine, root }) => {
      expect((await sync(engine, root)).status).toBe('first_sync');
      await dropOriginIndex(engine);
      const [page] = await engine.executeRaw<Row>("SELECT compiled_truth, timeline, trust_tier::text AS tier FROM pages WHERE source_id = 'default' AND slug = $1", [GONE]);
      const copy = `${GONE}-copy`;
      await write(engine, async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', $1, true)", [page!.tier]);
        await tx.putPage(copy, { type: 'person', title: 'Alice', compiled_truth: page!.compiled_truth, timeline: page!.timeline ?? '', frontmatter: {}, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
        await tx.executeRaw("UPDATE pages SET source_path = $2 WHERE source_id = 'default' AND slug = $1", [copy, `${GONE}.md`]);
      });
      const gone = await id(engine, copy);
      await records(engine, gone, copy, GONE);
      writeFileSync(join(root, `${PEER}.md`), person('Bob', 'Bob works with Alice and Carol.'));
      commit(root, 'edit another page');
      const result = await sync(engine, root);
      expect(result.origin_twins_resolved).toMatchObject({ twins_merged: 1, failed: 0 });
      expect(result.origin_twins_resolved!.notice).toContain('facts, takes, open loops and history moved');
      await allThere(engine, gone, GONE);
    }), 180_000);
  });
}
