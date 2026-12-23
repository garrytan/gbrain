/**
 * A fact saved about a page a connector writes stays in the facts table: it is never written into the page's text or its
 * file, whichever writer saves it, and the reply says so. A `## Facts` table such a page already has is kept, read, and
 * its rows are still struck by a replacement or a withdrawal. A page the user wrote in the same folder keeps its table.
 * Real Google importer against made-up contacts, unmanaged and with the managed writer.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { FACTS_FENCE_BEGIN, parseFactsFence } from '../src/core/facts-fence.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { publishManagedEntityFacts } from '../src/core/facts/managed-fact-write.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { retireConnectorFacts } from '../src/core/persistence/connector-fact-retirement.ts';
import { CONNECTOR_SOURCE_KINDS, connectorItemKeys } from '../src/core/persistence/connector-kinds.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { contact, googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'google-example', SLUG = 'people/alice-example', OWN = 'notes/alice-plans';
const CLAIM = 'Alice will send the signed deck by Friday', OLD = 'Alice prefers calls in the morning';
const NOTE = "Saved in the database only: it is about a page a connector writes, so gbrain doesn't write this fact to a file. Rebuilding the brain from its files would lose it; a database backup keeps it.";

interface Stored { id: number; row_num: number | null; entity_slug: string | null; active: boolean }
interface Brain { engine: BrainEngine; managed: boolean; path: string; file(): string; body(slug?: string): Promise<string>; change(): void; sync(): Promise<void>;
  call(name: string, params: Record<string, unknown>, remote?: boolean): Promise<any>; stored(fact: string): Promise<Stored[]>; tableRow(): Promise<number>; unguarded(write: () => Promise<unknown>): Promise<void>; ownPage(): Promise<string> }

async function withBrain(databaseUrl: string | undefined, managed: boolean, run: (b: Brain) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-connector-facts-'));
  try {
    await withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture' }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const setManaged = (on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
        await setManaged(false);
        const dir = join(root, 'google');
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [SOURCE, dir, JSON.stringify(googleConfig)]);
        if (managed) { await claimWorktree(engine, SOURCE, dir); await setManaged(true); }
        let generation = 0;
        const fetcher = withGoogleAccount(async (url: string) => {
          if (new URL(url).pathname !== '/v1/people/me/connections') throw new Error(`Unexpected Google fixture route: ${url}`);
          return json({ connections: [{ ...contact('c1', 'Alice Example'), organizations: [{ name: `Upstream ${generation}` }] }], nextSyncToken: `token-${generation}` });
        }, googleConfig.g_account);
        const sync = async () => {
          expect((await runGoogleSync(engine, SOURCE, parseGoogleSourceConfig(googleConfig, dir), { ...options, sourceId: SOURCE }, fetcher)).failedFiles ?? 0).toBe(0);
          if (managed) await settleConnectorWrites(engine, SOURCE);
        };
        await sync();
        const path = join(dir, `${SLUG}.md`);
        const body = async (slug = SLUG) => {
          const [page] = await engine.executeRaw<{ text: string }>("SELECT compiled_truth || E'\\n' || COALESCE(timeline,'') AS text FROM pages WHERE source_id=$1 AND slug=$2", [SOURCE, slug]);
          return page!.text;
        };
        const stored = async (fact: string) => (await engine.executeRaw<Stored>('SELECT id, row_num, entity_slug, expired_at IS NULL AS active FROM facts WHERE source_id=$1 AND fact=$2 ORDER BY id', [SOURCE, fact]))
          .map(row => ({ ...row, id: Number(row.id) }));
        const call: Brain['call'] = (name, params, remote = false) => operations.find(o => o.name === name)!.handler({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: SOURCE,
          remote, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, params);
        const unguarded: Brain['unguarded'] = async write => { await setManaged(false); await write(); if (managed) await setManaged(true); };
        await run({ engine, managed, path, stored, unguarded, call, sync, body, file: () => readFileSync(path, 'utf8'), change: () => { generation++; },
          // A table an earlier version wrote: the folder passes for the user's own while the fact is saved.
          tableRow: async () => {
            await engine.executeRaw("UPDATE sources SET config = config - 'kind' WHERE id=$1", [SOURCE]);
            await writeSingleFact(engine, SOURCE, { fact: OLD, kind: 'preference', entity: SLUG, visibility: 'private', provenance: 'chat (synthetic)', remote: false });
            await engine.executeRaw(`UPDATE sources SET config = config || '{"kind":"google"}'::jsonb WHERE id=$1`, [SOURCE]);
            const [row] = await stored(OLD);
            expect(row!.row_num).not.toBeNull();
            expect(readFileSync(path, 'utf8')).toContain(OLD);
            return row!.id;
          },
          ownPage: async () => {
            const own = join(dir, `${OWN}.md`), text = '---\ntype: note\ntitle: Alice plans\n---\n\n# Alice plans\n\nMy own page.\n';
            mkdirSync(dirname(own), { recursive: true });
            writeFileSync(own, text);
            await unguarded(() => importFromContent(engine, OWN, text, { sourceId: SOURCE, sourcePath: `${OWN}.md`, noEmbed: true }));
            return own;
          } });
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const inputFact = (fact: string) => ({ fact, kind: 'fact' as const, notability: 'medium' as const, source: 'chat (synthetic)', visibility: 'private' as const, embedding: null, sessionId: null });
/** The page's text and its file are exactly what they were, and the fact is one active row outside every table. */
async function onlyInDatabase(b: Brain, before: { file: string; body: string }, fact: string): Promise<Stored> {
  expect(b.file()).toBe(before.file);
  expect(await b.body()).toBe(before.body);
  const rows = await b.stored(fact);
  expect(rows).toMatchObject([{ row_num: null, entity_slug: SLUG, active: true }]);
  return rows[0]!;
}
const textOf = async (b: Brain) => ({ file: b.file(), body: await b.body() });

for (const backend of testBackends()) for (const managed of [false, true]) describe(`[${backend}, ${managed ? 'managed writer' : 'no managed writer'}] facts about a page a connector writes`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (run: (b: Brain) => Promise<void>) => () => withBrain(databaseUrl, managed, run);

  for (const remote of [false, true]) test(`remember (${remote ? 'remote' : 'local'}) saves it in the database only, and says so`, brain(async b => {
    const before = await textOf(b);
    const reply = await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG, visibility: 'world' }, remote);
    expect(reply).toMatchObject({ status: 'inserted', entity_slug: SLUG, database_only: true, note: NOTE, write_through: { written: false, skipped: 'connector_page' } });
    expect(reply).not.toHaveProperty('page');
    await onlyInDatabase(b, before, CLAIM);
  }), 180_000);

  test('it is still there, and still in no file, after the item changes upstream and maintenance runs', brain(async b => {
    await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG });
    b.change();
    await b.sync();
    const result = await runExtractFacts(b.engine, { sourceId: SOURCE });
    expect(result).toMatchObject({ guardTriggered: false, legacyRowsPending: 0, unfencedRowsFenced: 0 });
    expect(b.file()).toContain('Upstream 1');
    expect(b.file()).not.toContain(CLAIM);
    expect(b.file()).not.toContain(FACTS_FENCE_BEGIN);
    await onlyInDatabase(b, await textOf(b), CLAIM);
  }), 180_000);

  test('extraction and loop detection save it in the database only', brain(async b => {
    const before = await textOf(b);
    await writeSingleFact(b.engine, SOURCE, { fact: CLAIM, kind: 'commitment', entity: SLUG, visibility: 'private', provenance: 'email thread (synthetic)', remote: false });
    await onlyInDatabase(b, before, CLAIM);
    if (b.managed) await publishManagedEntityFacts(b.engine, SOURCE, SLUG, [inputFact(OLD)]);
    else expect(await writeFactsToFence(b.engine, { sourceId: SOURCE, localPath: dirname(dirname(b.path)), slug: SLUG, resolutionSource: 'exact_page' }, [inputFact(OLD)]))
      .toMatchObject({ inserted: 0, legacyFallback: true, databaseOnlyReason: 'connector_page' });
    expect(await textOf(b)).toEqual(before);
  }), 180_000);

  test('an unsaved edit in the file does not stop it and is left alone', brain(async b => {
    const edited = `${b.file()}\n## My notes\n\nAsked for the budget.\n`;
    writeFileSync(b.path, edited);
    expect(await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG })).toMatchObject({ status: 'inserted', database_only: true });
    expect(b.file()).toBe(edited);
  }), 180_000);

  test('a table the page already has stays and is read; a new fact is not added to it, and a replaced row is struck', brain(async b => {
    const old = await b.tableRow();
    const before = await textOf(b);
    const second = 'Alice moved to the Lisbon office';
    expect(await b.call('remember', { fact: second, provenance: 'chat (synthetic)', entity: SLUG })).toMatchObject({ database_only: true, note: NOTE });
    await onlyInDatabase(b, before, second);
    const reply = await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG, replaces: String(old) });
    expect(reply).toMatchObject({ status: 'superseded', superseded_fact_id: String(old), database_only: true, note: NOTE });
    // Without the managed writer the database's text is struck now and the file at the item's next change.
    expect(b.file()).not.toContain(CLAIM);
    for (const text of b.managed ? [b.file(), await b.body()] : [await b.body()]) {
      expect(text).not.toContain(CLAIM);
      expect(parseFactsFence(text).facts).toMatchObject([{ claim: OLD, active: false }]);
    }
    b.change();
    await b.sync();
    await runExtractFacts(b.engine, { sourceId: SOURCE });
    expect(b.file()).toContain('Upstream 1');
    expect(parseFactsFence(b.file()).facts).toMatchObject([{ claim: OLD, active: false }]);
    expect(await b.stored(OLD)).toMatchObject([{ active: false }]);
    expect(await b.stored(CLAIM)).toMatchObject([{ row_num: null, active: true }]);
    expect(await b.stored(second)).toMatchObject([{ row_num: null, active: true }]);
  }), 180_000);

  test('a row of a table the page already has is still read after an upstream change, and still withdrawn', brain(async b => {
    const old = await b.tableRow();
    b.change();
    await b.sync();
    await runExtractFacts(b.engine, { sourceId: SOURCE });
    expect(b.file()).toContain('Upstream 1');
    expect(parseFactsFence(b.file()).facts).toMatchObject([{ claim: OLD, active: true }]);
    expect(await b.stored(OLD)).toMatchObject([{ active: true }]);
    if (b.managed) await b.call('forget', { fact_id: String(old), reason: 'no longer true' });
    else await forgetFactInFence(b.engine, old, { reason: 'no longer true' });
    expect(parseFactsFence(b.file()).facts).toMatchObject([{ claim: OLD, active: false }]);
    expect(await b.stored(OLD)).toMatchObject([{ active: false }]);
  }), 180_000);

  test('forget withdraws one that is only in the database, and it stays withdrawn', brain(async b => {
    const before = await textOf(b);
    const { id } = await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG });
    await b.call('forget', { fact_id: id, reason: 'no longer true' });
    await runExtractFacts(b.engine, { sourceId: SOURCE });
    expect(await b.stored(CLAIM)).toMatchObject([{ active: false }]);
    expect(await textOf(b)).toEqual(before);
    await expect(b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG })).rejects.toThrow();
  }), 180_000);

  test('a fact saved without a page earlier is not moved into the table by maintenance', brain(async b => {
    await b.tableRow();
    const before = await textOf(b);
    await b.unguarded(() => b.engine.insertFact({ fact: CLAIM, kind: 'fact', entity_slug: SLUG, visibility: 'private', source: 'chat (synthetic)' }, { source_id: SOURCE }));
    expect(await runExtractFacts(b.engine, { sourceId: SOURCE })).toMatchObject({ guardTriggered: false, unfencedRowsFenced: 0 });
    await onlyInDatabase(b, before, CLAIM);
    expect(await b.stored(OLD)).toMatchObject([{ active: true }]);
  }), 180_000);

  test('a connector takes back a fact of its own that is only in the database', brain(async b => {
    const before = await textOf(b);
    const { id } = await b.call('remember', { fact: CLAIM, provenance: 'apple-contacts:contacts-example', entity: SLUG });
    expect(await retireConnectorFacts(b.engine, SOURCE, SLUG, { factSource: 'apple-contacts:contacts-example', factIds: [Number(id)], note: 'removed in Apple Contacts' })).toMatchObject({ facts_retired: 1 });
    expect(await b.stored(CLAIM)).toMatchObject([{ active: false }]);
    expect(await textOf(b)).toEqual(before);
  }), 180_000);

  test("a page the user wrote in the connector's folder keeps its table", brain(async b => {
    const own = await b.ownPage();
    const reply = await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: OWN });
    expect(reply).toMatchObject({ status: 'inserted', page: OWN, write_through: b.managed ? { written: true } : { skipped: 'connector_database' } });
    expect(reply).not.toHaveProperty('database_only');
    expect(parseFactsFence(await b.body(OWN)).facts).toMatchObject([{ claim: CLAIM, active: true }]);
    if (b.managed) expect(readFileSync(own, 'utf8')).toContain(CLAIM);
  }), 180_000);

  test('every kind of connector page is one, and a page with only part of the marks is not', brain(async b => {
    if (b.managed) return;
    const { connectorPages } = await import('../src/core/facts/connector-pages.ts');
    for (const kind of CONNECTOR_SOURCE_KINDS) {
      const source = `kind-${kind}`;
      await b.engine.executeRaw('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb)', [source, JSON.stringify({ kind })]);
      const slugs = connectorItemKeys(kind).map((_, i) => `items/item-${i}`);
      for (const [i, keys] of connectorItemKeys(kind).entries()) {
        await b.engine.putPage(`items/item-${i}`, { title: 'Item', type: 'note', compiled_truth: 'Text.', frontmatter: Object.fromEntries(keys.map(key => [key, 'example'])) }, { sourceId: source });
      }
      await b.engine.putPage('notes/own', { title: 'Own', type: 'note', compiled_truth: 'Text.', frontmatter: { repo: 'acme-example/app' } }, { sourceId: source });
      expect([...await connectorPages(b.engine, source, [...slugs, 'notes/own', 'notes/absent'])].sort()).toEqual(slugs);
    }
  }), 180_000);
});
