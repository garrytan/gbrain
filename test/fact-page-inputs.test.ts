/**
 * Facts judged by the pages they were derived from (`derivation_inputs`), read through a real token over the MCP
 * dispatch with remote=true and by the local owner.
 *
 * 1. Protects: who reads a fact does not change when a page it was derived from leaves the database, whichever path
 *    removes the page and however the fact names it (by id, by slug, or in its own provenance); the owner still recalls it.
 * 2. Fails when: a token's recall after the page is gone differs from its recall before, the owner loses the fact, a
 *    fact with only open pages changes readers, or `repair open-facts` plans to open one it left private before.
 * 3. Real seams: PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { purgeDeletedPages } from '../src/core/engine-sql/pages.ts';
import { sqlTopologyStore } from '../src/core/engine-sql/topology-store.ts';
import { recordDerivationInputs, recordRestatement } from '../src/core/facts/derivation-inputs.ts';
import { keepFactReadersWithoutPages } from '../src/core/facts/gone-page-readers.ts';
import { addClosingMark, dropClosingMarks, readClosingMarks } from '../src/core/engine-sql/closed-sources.ts';
import { madeFromClosedSourceSql } from '../src/core/access/closed-lineage.ts';
import { factOriginAllowedInSourceSql, factReadsToReadersOfSql } from '../src/core/access/member-facts.ts';
import { factPageReasons } from '../src/core/facts/private-fact-pages.ts';
import { planFactPurge, type PurgeTarget } from '../src/core/facts/purge.ts';
import { decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { importFile } from '../src/core/import-file.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { movePageIdReferences } from '../src/core/page-state/rename-alias.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { prepareCanonicalProjections } from '../src/core/persistence/canonical-projections.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { readForgetTarget } from '../src/core/persistence/forget-prepare.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { vacateTombstoneForRename } from '../src/core/persistence/sync-rename-tombstone.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { createConnectorFixture } from './helpers/connector-fixture.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const { engines, env, setup, teardown } = createConnectorFixture();
beforeAll(async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await setup();
  for (const engine of engines) {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.setConfig('brain.audience', 'shared');
  }
}, 240_000);
/**
 * A local call in one test starts a consumer under that test's home, which never takes the writes of a checkout another home claimed.
 * Every test adds facts to one brain, and PGLite has no autovacuum: without ANALYZE it keeps the query plans it made while the facts
 * table was empty, and recall's contested lookup then compares each fact with each other one.
 */
beforeEach(async () => {
  for (const engine of engines) {
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.executeRaw('ANALYZE facts');
  }
});
afterAll(async () => { resetGateway(); await teardown(); });

const HOLDER = 'notes/holder';
const ORIGIN = 'notes/origin';
const BARE = 'orchard';

const newSource = async (engine: BrainEngine) => {
  const id = `s${randomUUID().replace(/-/g, '').slice(0, 14)}`;
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
  return id;
};
const putPage = async (engine: BrainEngine, sourceId: string, slug: string, frontmatter: Record<string, unknown> = {}) => {
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Text of ${slug}.`, timeline: '', frontmatter }, { sourceId });
  const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  return Number(row!.id);
};
const factFrom = async (engine: BrainEngine, sourceId: string, input: number | string | { provenance: string }, visibility: 'private' | 'world') => {
  const text = `Orchardline ${visibility} claim ${randomUUID()}`;
  const [row] = await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: fact fixture whose only page link is its derivation input
    `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $2, $3, 'mcp:extract_facts', $4) RETURNING id`,
    [sourceId, HOLDER, text, visibility]);
  if (typeof input === 'object') await engine.executeRaw("UPDATE facts SET source = 'mcp:put_page', context = $2, source_session = 'put_page:' || $2 WHERE id = $1", [row!.id, input.provenance]);
  else await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(row!.id), sourceId }, [{ table: 'pages', id: input }]));
  return { id: Number(row!.id), text };
};
/** What an MCP call made with a fresh token for `sources` returns, as serve --http makes it. */
const tokenCaller = async (engine: BrainEngine, sources: string[], opts: { privateFacts?: boolean; member?: string } = {}) => {
  const name = `reader-${randomUUID().slice(0, 8)}`;
  const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: sources });
  await readsUnscopedOnPurpose(engine, minted.id);
  if (opts.privateFacts) await rescopeLegacyToken(engine, parseRescopeTokenArgs([name, '--private-facts', 'granted-sources']));
  if (opts.member) await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [minted.id, opts.member]);
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  return async (op: string, params: Record<string, unknown> & { source_id: string }) => {
    __resetPrivateVisibilityCacheForTests();
    const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, op, params,
      { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? params.source_id, takesHoldersAllowList: ['world'] });
    expect(out.isError ?? false).toBe(false);
    return out.content.map(c => c.text).join('\n');
  };
};
/** A token granted the private facts of `sources`, and its recall of an entity. */
const grantedToken = async (engine: BrainEngine, sources: string[]) => {
  const call = await tokenCaller(engine, sources, { privateFacts: true });
  return (sourceId: string, entity: string) => call('recall', { entity, source_id: sourceId });
};
const ownerRecall = async (engine: BrainEngine, sourceId: string, entity: string) =>
  (await dispatchToolCall(engine, 'recall', { entity, source_id: sourceId }, { remote: false, sourceId })).content.map(c => c.text).join('\n');
const reasons = async (engine: BrainEngine, id: number) => {
  const [row] = await engine.executeRaw<Record<string, boolean>>(
    `SELECT ${factPageReasons('f').map(([name, sql]) => `COALESCE((${sql}), false) AS ${name}`).join(', ')} FROM facts f WHERE f.id = $1`, [id]);
  return Object.entries(row!).filter(([, on]) => on).map(([name]) => name);
};

const PATHS: Record<string, (engine: BrainEngine, sourceId: string, id: number, slug?: string) => Promise<unknown>> = {
  purge: async (engine, sourceId, id, slug = ORIGIN) => {
    await engine.softDeletePage(slug, { sourceId });
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE id = $1", [id]);
    await purgeDeletedPagesCoordinated(engine, 72);
  },
  deletePages: (engine, sourceId, _id, slug = ORIGIN) => engine.deletePages([slug], { sourceId }),
  deletePage: (engine, sourceId, _id, slug = ORIGIN) => engine.deletePage(slug, { sourceId }),
  removeSource: (engine, sourceId) => deleteSourceRow(engine, sourceId),
};

/** The owner's `delete_page` with `purge` on ORIGIN, on a managed brain. */
const managedPurge = async (engine: BrainEngine, source: string, checkout: string) => {
  mkdirSync(checkout);
  await registerLocalWriter(engine, 'cli');
  await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [source, checkout]);
  await claimWorktree(engine, source, checkout);
  await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
  try {
    const snapshot = await engine.readPageSnapshot(ORIGIN, { sourceId: source, includeDeleted: true });
    const out = await dispatchToolCall(engine, 'delete_page', { slug: ORIGIN, source_id: source, purge: true, request_id: randomUUID(), expected_revision: snapshot!.revision }, { remote: false, sourceId: source });
    expect({ kind: engine.kind, error: out.isError ? out.content.map(c => c.text).join('\n') : null }).toEqual({ kind: engine.kind, error: null });
  } finally {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await disposePersistenceConsumer(engine);
  }
};
const purgeClaim = (engine: BrainEngine, source: string, claim: string) =>
  engine.executeRaw("INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, reason) VALUES ($1, 'private', '*', gbrain_fact_fingerprint($2), 'fact purge')", [source, claim]);
const RETIRED = "UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE id = ANY($1::bigint[])";

describe('facts and the pages they were derived from', () => {
  const labels = { private: { visibility: 'private' }, readers: { readable_by: ['member:alice-example'] } };
  for (const path of Object.keys(PATHS)) for (const form of ['slug', 'id', 'provenance'] as const) for (const where of ['same', 'other'] as const) for (const label of ['private', 'readers'] as const) {
    if (path === 'removeSource' && where === 'same' || form === 'provenance' && where === 'other') continue;
    test(`same readers: ${path}, by ${form}, ${where} source, ${label}`, async () => {
      for (const engine of engines) {
        const origin = await newSource(engine);
        const home = where === 'same' ? origin : await newSource(engine);
        const originId = await putPage(engine, origin, ORIGIN, labels[label]);
        await putPage(engine, home, HOLDER);
        const input = form === 'slug' ? `${origin}:${ORIGIN}` : form === 'id' ? originId : { provenance: ORIGIN };
        const facts = { closed: await factFrom(engine, home, input, 'private'), narrowed: await factFrom(engine, home, input, 'world') };
        const other = await putPage(engine, home, 'notes/open');
        const open = { private: await factFrom(engine, home, other, 'private'), world: await factFrom(engine, home, other, 'world') };
        const recall = await grantedToken(engine, [...new Set([origin, home])]);
        const seenIn = (text: string) => ({ kind: engine.kind, closed: text.includes(facts.closed.text), narrowed: text.includes(facts.narrowed.text),
          openPrivate: text.includes(open.private.text), openWorld: text.includes(open.world.text) });
        const remote = { kind: engine.kind, closed: false, narrowed: false, openPrivate: true, openWorld: true };
        expect(seenIn(await recall(home, HOLDER))).toEqual(remote);

        await PATHS[path]!(engine, origin, originId);
        expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [originId])).toEqual([]);

        expect(seenIn(await recall(home, HOLDER))).toEqual(remote);
        // A purge also marks the facts it reaches by id in its own source for re-derivation, which hides them from every reader.
        const marked = path === 'purge' && form === 'id' && where === 'same';
        expect(seenIn(await ownerRecall(engine, home, HOLDER))).toEqual({ ...remote, closed: !marked, narrowed: !marked });
        for (const fact of [facts.closed, facts.narrowed]) expect(await reasons(engine, fact.id)).toEqual(['provenance_unresolved']);
        if (path !== 'removeSource') {
          await putPage(engine, origin, ORIGIN);
          expect({ then: 'another page at the slug', ...seenIn(await recall(home, HOLDER)) }).toEqual({ then: 'another page at the slug', ...remote });
        }
        expect(await reasons(engine, open.private.id)).toEqual([]);
        expect(await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [open.world.id])).toEqual([{ visibility: 'world' }]);
      }
    }, 240_000);
  }

  test('a closed source hides no fact that two notes of an open one state, and still hides what was made from it', async () => {
    for (const engine of engines) {
      const [open, closed] = [await newSource(engine), await newSource(engine)];
      const [march, june] = [await putPage(engine, open, ORIGIN), await putPage(engine, open, 'notes/june')];
      await putPage(engine, open, HOLDER);
      const stated = async (input: number) => {
        const fact = await factFrom(engine, open, input, 'world');
        await maintenanceTransaction(engine, tx => recordRestatement(tx, fact.id, [{ table: 'pages', id: june }], open, { fact: fact.text, visibility: 'world' }, { pageId: june, key: '1:0:abc' }));
        expect((await engine.executeRaw("SELECT 1 FROM derivation_inputs WHERE derived_id = $1 AND input_table IN ('restating_pages', 'restating_windows')", [String(fact.id)])).length).toBe(2);
        return fact;
      };
      const twice = await stated(march);
      const call = await tokenCaller(engine, [open]);
      const reads = async (fact: { text: string }) => ({ kind: engine.kind, reads: (await call('recall', { entity: HOLDER, source_id: open })).includes(fact.text) });
      await engine.transaction(tx => addClosingMark(tx.executeRaw.bind(tx), closed, 'run-1', '{"state":"partial"}'));
      try {
        expect(await reads(twice)).toEqual({ kind: engine.kind, reads: true });
        for (const path of ['deletePage', 'purge'] as const) {
          const origin = `notes/${path.toLowerCase()}`;
          const left = await factFrom(engine, open, await putPage(engine, closed, origin), 'world');
          if (path === 'purge') await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [closed, origin]);
          else await engine.softDeletePage(origin, { sourceId: closed });
          await maintenanceTransaction(engine, tx => recordRestatement(tx, left.id, [{ table: 'pages', id: june }], open, { fact: left.text, visibility: 'world' }));
          expect({ path, ...await reads(left) }).toEqual({ path, kind: engine.kind, reads: false });
          await maintenanceTransaction(engine, tx => tx.executeRaw('DELETE FROM facts WHERE id = $1', [left.id]));
        }
        const madeFromClosed = await stated(await putPage(engine, closed, ORIGIN));
        expect(await reads(madeFromClosed)).toEqual({ kind: engine.kind, reads: false });
      } finally {
        const mark = (await readClosingMarks(engine.executeRaw.bind(engine))).find(m => m.source_id === closed)!.marks!;
        await engine.transaction(tx => dropClosingMarks(tx.executeRaw.bind(tx), closed, mark));
      }
    }
  }, 120_000);

  test('an open page leaves its facts as they were', async () => {
    for (const engine of engines) for (const path of ['purge', 'deletePages', 'deletePage']) {
      const source = await newSource(engine);
      const originId = await putPage(engine, source, ORIGIN);
      await putPage(engine, source, HOLDER);
      const fact = await factFrom(engine, source, `${source}:${ORIGIN}`, 'world');
      await PATHS[path]!(engine, source, originId);
      const recall = await grantedToken(engine, [source]);
      expect({ kind: engine.kind, path, seen: (await recall(source, HOLDER)).includes(fact.text) }).toEqual({ kind: engine.kind, path, seen: true });
    }
  }, 240_000);

  test('same readers for a fact that names its page by another name', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), page = 'people/alice-example';
      const pageId = await putPage(engine, source, page, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      await engine.executeRaw('INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, $2, $3)', [source, 'people/alice-old', page]);
      const recall = await grantedToken(engine, [source]);
      const named = async (row: { holder: string | null; entity: string; context?: string; visibility?: string }) => {
        const text = `Orchardline ${randomUUID()}`;
        await engine.executeRaw( // gbrain-allow-direct-insert: fact fixture that names its page only in its own columns
          `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility, context) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [source, row.holder, row.entity, text, row.context ? 'mcp:put_page' : 'mcp:remember', row.visibility ?? 'world', row.context ?? null]);
        return { entity: row.entity, text };
      };
      const facts = { about: await named({ holder: HOLDER, entity: page }), aboutPrivate: await named({ holder: HOLDER, entity: page, visibility: 'private' }),
        namePrivate: await named({ holder: HOLDER, entity: 'alice-example', visibility: 'private' }), name: await named({ holder: HOLDER, entity: 'alice-example' }),
        earlier: await named({ holder: HOLDER, entity: HOLDER, context: 'people/alice-old' }), unfiled: await named({ holder: null, entity: HOLDER, context: page }) };
      const seen = async (read: (entity: string) => Promise<string>) => {
        const out: Record<string, boolean> = {};
        for (const [name, fact] of Object.entries(facts)) out[name] = (await read(fact.entity)).includes(fact.text);
        return { kind: engine.kind, ...out };
      };
      const all = (value: boolean) => ({ kind: engine.kind, ...Object.fromEntries(Object.keys(facts).map(name => [name, value])) });
      expect(await seen(entity => recall(source, entity))).toEqual(all(false));
      await engine.deletePages([page], { sourceId: source });
      expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [pageId])).toEqual([]);
      expect(await seen(entity => recall(source, entity))).toEqual(all(false));
      expect(await seen(entity => ownerRecall(engine, source, entity))).toEqual(all(true));
      await dispatchToolCall(engine, 'remember', { fact: facts.about.text, entity: HOLDER, source_id: source, provenance: 'owner', visibility: 'world', content_origin: 'user_said' }, { remote: false, sourceId: source });
      expect(await recall(source, HOLDER)).toContain(facts.about.text);
    }
  }, 240_000);

  test('same readers for a fact whose page gives its name to another page', async () => {
    for (const engine of engines) {
      const source = await newSource(engine);
      const pageId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      await putPage(engine, source, 'notes/next');
      const facts = [await factFrom(engine, source, { provenance: ORIGIN }, 'world'), await factFrom(engine, source, { provenance: ORIGIN }, 'private')];
      const recall = await grantedToken(engine, [source]);
      const seen = async () => {
        const remote = await recall(source, HOLDER), owner = await ownerRecall(engine, source, HOLDER);
        return { kind: engine.kind, remote: facts.map(f => remote.includes(f.text)), owner: facts.map(f => owner.includes(f.text)) };
      };
      const expected = { kind: engine.kind, remote: [false, false], owner: [true, true] };
      expect(await seen()).toEqual(expected);
      await engine.softDeletePage(ORIGIN, { sourceId: source });
      const deleted = await seen();
      expect(deleted.remote).toEqual([false, false]);
      expect(await renamePageOntoSlug(engine, { sourceId: source, oldSlug: 'notes/next', newSlug: ORIGIN, to: `${ORIGIN}.md` })).toBe('renamed');
      expect(await seen()).toEqual(deleted);
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE id = $1", [pageId]);
      await purgeDeletedPagesCoordinated(engine, 72);
      expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [pageId])).toEqual([]);
      expect(await seen()).toEqual(expected);
    }
  }, 240_000);

  test('a deleted page restored while another page takes its name keeps its facts as they were', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), away = await newSource(engine);
      const pageId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      await putPage(engine, away, HOLDER);
      await putPage(engine, source, 'notes/next');
      const facts = [await factFrom(engine, source, { provenance: ORIGIN }, 'world'), await factFrom(engine, source, `${source}:${ORIGIN}`, 'private'), await factFrom(engine, away, `${source}:${ORIGIN}`, 'world')].map(f => f.id);
      const state = async () => ({ facts: await engine.executeRaw('SELECT id::int AS id, visibility FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id', [facts]),
        inputs: await engine.executeRaw("SELECT derived_id, input_id FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = ANY($1::text[]) ORDER BY 1, 2", [facts.map(String)]),
        marks: await engine.executeRaw("SELECT derived_id FROM needs_rederive WHERE derived_table = 'facts' AND derived_id = ANY($1::text[])", [facts.map(String)]) });
      const before = await state();
      await engine.softDeletePage(ORIGIN, { sourceId: source });
      let restored = 0;
      const racing = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
          const rows = await target.executeRaw(sql, params);
          if (sql.includes('AS tombstone FROM pages')) { restored++; await target.restorePage(ORIGIN, { sourceId: source }); }
          return rows;
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      expect(await renamePageOntoSlug(racing, { sourceId: source, oldSlug: 'notes/next', newSlug: ORIGIN, to: `${ORIGIN}.md` })).toBe('live_destination');
      expect(restored).toBe(1);
      expect(await engine.executeRaw('SELECT slug, deleted_at FROM pages WHERE id = $1', [pageId])).toEqual([{ slug: ORIGIN, deleted_at: null }]);
      expect({ kind: engine.kind, ...await state() }).toEqual({ kind: engine.kind, ...before });
    }
  }, 240_000);

  test('a re-read of the holding page keeps the readers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      const claim = 'The orchardline pilot starts in May', file = join(root, `${HOLDER}.md`);
      mkdirSync(join(root, 'notes'));
      for (const engine of engines) {
        const source = await newSource(engine);
        const reread = async (text: string) => {
          writeFileSync(file, `---\ntype: note\ntitle: Holder\n---\n${text}\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n`
            + `|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | 0.9 | world | medium | | | mcp:extract_facts | |\n<!--- gbrain:facts:end -->\n`);
          await importFile(engine, file, `${HOLDER}.md`, { noEmbed: true, sourceId: source });
          await runExtractFacts(engine, { sourceId: source, slugs: [HOLDER] });
        };
        const stored = () => engine.executeRaw<{ id: number; visibility: string; trust_tier: string }>('SELECT id, visibility, trust_tier FROM facts WHERE source_id = $1 AND expired_at IS NULL', [source]);
        const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        await reread('First text.');
        const [fact] = await stored();
        await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact!.id), sourceId: source }, [{ table: 'pages', id: originId }]));
        const recall = await grantedToken(engine, [source]);
        expect({ kind: engine.kind, before: (await recall(source, HOLDER)).includes(claim) }).toEqual({ kind: engine.kind, before: false });
        await engine.deletePages([ORIGIN], { sourceId: source });
        await putPage(engine, source, ORIGIN);
        await reread('Second text.');
        expect(await stored()).toEqual([{ ...fact!, visibility: 'private' }]);
        expect({ kind: engine.kind, after: (await recall(source, HOLDER)).includes(claim) }).toEqual({ kind: engine.kind, after: false });
        expect(await ownerRecall(engine, source, HOLDER)).toContain(claim);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);

  /** A page on disk with one world fact row, read as a sync and the nightly step read it. */
  const heldOnFile = (engine: BrainEngine, source: string, root: string, claim: string, run: BrainEngine = engine) => async (text: string, confidence = '0.9') => {
    const file = join(root, `${source}.md`);
    writeFileSync(file, `---\ntype: note\ntitle: Holder\n---\n${text}\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n`
      + `|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | ${confidence} | world | medium | | | mcp:extract_facts | |\n<!--- gbrain:facts:end -->\n`);
    await importFile(engine, file, `${HOLDER}.md`, { noEmbed: true, sourceId: source });
    await runExtractFacts(run, { sourceId: source, slugs: [HOLDER] });
  };

  test('what takes a claim back reaches every row of a fact whose page went (a loaded withdrawal, a purge)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`, second = 'notes/second';
        const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        await heldOnFile(engine, source, root, claim)('First text.');
        const [{ text }] = await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE source_id = $1 AND slug = $2', [source, HOLDER]) as [{ text: string }];
        await engine.putPage(second, { type: 'note', title: 'Second', compiled_truth: text, timeline: '' }, { sourceId: source });
        const [held] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND expired_at IS NULL', [source]);
        const add = async (visibility: string, page: string | null) => Number((await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: a second fact with the same claim
          `INSERT INTO facts (source_id, source_markdown_slug, row_num, entity_slug, fact, source, visibility) VALUES ($1, $2, CASE WHEN $2::text IS NULL THEN NULL ELSE 1 END, $3, $4, 'mcp:extract_facts', $5) RETURNING id`,
          [source, page, HOLDER, claim, visibility]))[0]!.id);
        const ids = [Number(held!.id), await add('world', second)];
        for (const id of ids) await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id, sourceId: source }, [{ table: 'pages', id: originId }]));
        await engine.deletePages([ORIGIN], { sourceId: source });
        const copy = await add('private', null), plain = await add('world', null);
        for (const id of [ids[0]!, copy, plain]) {
          const [row] = await engine.executeRaw<PurgeTarget>('SELECT *, gbrain_fact_fingerprint(fact) AS fact_hash FROM facts WHERE id = $1', [id]);
          const plan = await planFactPurge(engine, { ...row!, id }, false);
          expect({ kind: engine.kind, id, labels: plan.labels, purges: plan.factIds, pages: plan.pages.map(p => p.slug) }).toEqual({ kind: engine.kind, id, labels: ['private', 'world'], purges: [...ids, copy, plain], pages: [HOLDER, second] });
        }
        await engine.transaction(tx => withCoordinatedWrite(tx, [source], () => recordFactWithdrawal(tx, copy, source, false, { loaded: { subject: HOLDER, withdrawnAt: '2026-05-01T00:00:00Z' } }), TEST_WRITE_ATTRIBUTION));
        const page = (await dispatchToolCall(engine, 'get_page', { slug: HOLDER, source_id: source }, { remote: true, sourceId: source })).content.map(c => c.text).join('\n');
        expect({ kind: engine.kind, page: page.includes('First text.'), claim: new RegExp(`(?<!~~)${claim}`).test(page) }).toEqual({ kind: engine.kind, page: true, claim: false });
        await heldOnFile(engine, source, root, claim)('Second text.');
        expect(await engine.executeRaw('SELECT visibility FROM facts WHERE source_id = $1 AND expired_at IS NULL', [source])).toEqual([]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);

  test('a forget reaches the copies of a fact whose page went, and a caller who takes back shared facts only the shared ones', async () => {
    for (const engine of engines) for (const by of ['the fact', 'a copy', 'a copy, shared only'] as const) {
      const source = await newSource(engine);
      await putPage(engine, source, HOLDER);
      const lost = await factFrom(engine, source, await putPage(engine, source, ORIGIN, { visibility: 'private' }), 'world');
      const [copy] = await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: a second fact with the same claim
        `INSERT INTO facts (source_id, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, 'cli', 'world') RETURNING id`, [source, HOLDER, lost.text]);
      await engine.deletePages([ORIGIN], { sourceId: source });
      const active = () => engine.executeRaw('SELECT id::int AS id, visibility FROM facts WHERE source_id = $1 AND expired_at IS NULL ORDER BY id', [source]);
      expect(await active()).toEqual([{ id: lost.id, visibility: 'private' }, { id: Number(copy!.id), visibility: 'world' }]);
      const only = by === 'a copy, shared only';
      await engine.transaction(tx => withCoordinatedWrite(tx, [source], () => recordFactWithdrawal(tx, by === 'the fact' ? lost.id : Number(copy!.id), source, only), TEST_WRITE_ATTRIBUTION));
      expect({ kind: engine.kind, by, active: await active() }).toEqual({ kind: engine.kind, by, active: only ? [{ id: lost.id, visibility: 'private' }] : [] });
      expect(await engine.executeRaw('SELECT visibility FROM fact_withdrawals WHERE source_id = $1 ORDER BY 1', [source])).toEqual((only ? ['world'] : ['private', 'world']).map(visibility => ({ visibility })));
    }
  }, 240_000);

  test('the preview of a purge names every row it drops from a page that holds facts about several', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`, about = ['notes/alice-example', 'notes/charlie-example'], shared = 'memory/unattributed';
      for (const slug of about) await putPage(engine, source, slug);
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await engine.putPage(shared, { type: 'note', title: 'Shared', timeline: '', compiled_truth: `## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |\n|---|---|---|---|---|---|---|---|---|---|---|\n`
        + about.map((slug, i) => `| ${i + 1} | ${claim} | fact | 0.9 | world | medium | | | cli | | ${slug} |\n`).join('') + '<!--- gbrain:facts:end -->\n' }, { sourceId: source });
      const ids: number[] = [];
      for (const [i, slug] of about.entries()) ids.push(Number((await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: the facts of a shared page's rows
        `INSERT INTO facts (source_id, source_markdown_slug, row_num, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, $5, 'cli', 'world') RETURNING id`, [source, shared, i + 1, slug, claim]))[0]!.id));
      await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: ids[0]!, sourceId: source }, [{ table: 'pages', id: originId }]));
      const plan = async () => {
        const [row] = await engine.executeRaw<PurgeTarget>('SELECT *, gbrain_fact_fingerprint(fact) AS fact_hash FROM facts WHERE id = $1', [ids[0]]);
        const { pages, tableRows, factIds } = await planFactPurge(engine, { ...row!, id: ids[0]! }, false);
        return { kind: engine.kind, label: row!.visibility, factIds, pages: pages.map(p => p.slug), rows: tableRows.map(r => [r.page, r.row, r.about]) };
      };
      const before = await plan();
      expect(before).toEqual({ kind: engine.kind, label: 'world', factIds: [ids[0]!], pages: [shared], rows: [[shared, 2, about[1]]] });
      await engine.deletePages([ORIGIN], { sourceId: source });
      expect(await plan()).toEqual({ ...before, label: 'private' });
    }
  }, 240_000);

  test('the preview of a purge names the page that holds a copy about a bare name, and what that page loses', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`, about = 'people/alice-example', other = 'people/charlie-example', shared = 'memory/unattributed';
      for (const slug of [about, other]) await putPage(engine, source, slug);
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      const body = `Shared notes.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |\n|---|---|---|---|---|---|---|---|---|---|---|\n`
        + [BARE, other].map((slug, i) => `| ${i + 1} | ${claim} | fact | 0.9 | private | medium | | | cli | | ${slug} |\n`).join('') + '<!--- gbrain:facts:end -->\n';
      await engine.putPage(shared, { type: 'note', title: 'Shared', timeline: '', compiled_truth: body }, { sourceId: source });
      const insert = async (page: string | null, row: number | null, entity: string, visibility: string) => Number((await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: one claim about three names, two of them rows of a shared page
        `INSERT INTO facts (source_id, source_markdown_slug, row_num, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, $5, 'cli', $6) RETURNING id`, [source, page, row, entity, claim, visibility]))[0]!.id);
      const id = await insert(null, null, about, 'world');
      const bare = await insert(shared, 1, BARE, 'private');
      await insert(shared, 2, other, 'private');
      await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id, sourceId: source }, [{ table: 'pages', id: originId }]));
      await engine.deletePages([ORIGIN], { sourceId: source });
      const [row] = await engine.executeRaw<PurgeTarget>('SELECT *, gbrain_fact_fingerprint(fact) AS fact_hash FROM facts WHERE id = $1', [id]);
      const plan = await planFactPurge(engine, { ...row!, id }, false);
      expect({ kind: engine.kind, factIds: plan.factIds, pages: plan.pages.map(p => p.slug), rows: plan.tableRows.map(r => [r.page, r.row, r.about]) })
        .toEqual({ kind: engine.kind, factIds: [id, bare], pages: [shared, about], rows: [[shared, 2, other]] });
      const call = async (params: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, 'purge_fact', { id, ...params }, { remote: false, sourceId: source })).content[0]!.text) as Record<string, unknown>;
      const preview = await call({ dry_run: true });
      expect(await call({ confirm: preview.confirm_token, expected_revision: preview.expected_revision, request_id: randomUUID() })).not.toHaveProperty('error');
      const [after] = await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2', [source, shared]);
      expect({ kind: engine.kind, claim: after!.body.includes(claim), rest: after!.body.includes('Shared notes.') }).toEqual({ kind: engine.kind, claim: false, rest: true });
    }
  }, 240_000);

  test('a page that holds facts about others never shows a row its reader could not read, once the owner takes the claim back', async () => {
    for (const engine of engines) for (const page of ['memory/unattributed', 'memory/scope']) for (const by of ['the fact', 'a copy']) for (const how of ['forget', 'purge']) {
      const source = await newSource(engine), about = 'people/alice-example', claim = `The orchardline pilot starts in May ${randomUUID()}`, kept = `The orchardline office is in Lisbon ${randomUUID()}`;
      await putPage(engine, source, about);
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' }), named = page === 'memory/unattributed';
      const body = `Shared notes.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |${named ? ' entity |' : ''}\n|---|---|---|---|---|---|---|---|---|---|${named ? '---|' : ''}\n`
        + [claim, kept].map((text, i) => `| ${i + 1} | ${text} | fact | 0.9 | world | medium | | | cli | |${named ? ` ${about} |` : ''}\n`).join('') + '<!--- gbrain:facts:end -->\n';
      await engine.putPage(page, { type: 'note', title: 'Shared', timeline: '', compiled_truth: body }, { sourceId: source });
      const insert = async (text: string, row: number | null, visibility: string) => Number((await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: the facts of a shared page's rows, and a copy of one
        `INSERT INTO facts (source_id, source_markdown_slug, row_num, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, $5, 'cli', $6) RETURNING id`, [source, row ? page : null, row, about, text, visibility]))[0]!.id);
      const id = await insert(claim, 1, 'world');
      await insert(kept, 2, 'world');
      const copy = by === 'a copy' ? await insert(claim, null, 'private') : id;
      await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id, sourceId: source }, [{ table: 'pages', id: originId }]));
      const plain = await tokenCaller(engine, [source]), granted = await tokenCaller(engine, [source], { privateFacts: true });
      const seen = async () => {
        const out: Record<string, [boolean, boolean]> = {};
        for (const [name, call] of Object.entries({ plain, granted })) for (const [op, params] of [['get_page', { slug: page }], ['recall', { entity: about }]] as const) {
          const text = await call(op, { ...params, source_id: source });
          out[`${name} ${op}`] = [text.includes(claim), text.includes(kept)];
        }
        return { kind: engine.kind, page, by, how, ...out };
      };
      const gone = { kind: engine.kind, page, by, how, 'plain get_page': [false, true], 'plain recall': [false, true], 'granted get_page': [false, true], 'granted recall': [false, true] };
      await engine.deletePages([ORIGIN], { sourceId: source });
      expect(await seen()).toEqual(gone);
      if (how === 'forget') await recordFactWithdrawal(engine, copy, source);
      else {
        const call = async (params: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, 'purge_fact', { id: copy, ...params }, { remote: false, sourceId: source })).content[0]!.text) as Record<string, unknown>;
        const preview = await call({ dry_run: true });
        expect(await call({ confirm: preview.confirm_token, expected_revision: preview.expected_revision, request_id: randomUUID() })).not.toHaveProperty('error');
      }
      expect(await seen()).toEqual(gone);
      await runExtractFacts(engine, { sourceId: source, slugs: [page] } as never);
      expect(await seen()).toEqual(gone);
    }
  }, 240_000);

  test('same readers for a fact on a member\'s own page', async () => {
    for (const engine of engines) for (const [path, remove] of Object.entries(PATHS).filter(([name]) => name !== 'removeSource')) for (const link of ['from', 'about'] as const) for (const [name, frontmatter] of Object.entries({
      private: { visibility: 'private' }, others: { readable_by: ['member:charlie-example'] }, ...(link === 'about' ? { own: { readable_by: ['member:alice-example'] }, group: { readable_by: ['group:orchard'] }, folder: {}, 'private by another key': { visibility: 'world', access: 'restricted' }, 'another member, named': { readable_by: ['member:charlie-example', 'member:alice-example'] }, 'other group': { readable_by: ['group:harbor'] } } : {}), 'folder, but no reader': { readable_by: [] }, ...(link === 'from' ? { elsewhere: { readable_by: ['group:orchard'] }, quarantined: { quarantine: { reason: 'test' } }, 'private, own page away': { visibility: 'private' } } : {}), 'another member, no readers': {}, open: {},
    })) {
      const source = await newSource(engine), home = name === 'elsewhere' ? await newSource(engine) : source, ruled = name.startsWith('folder'), own = 'memory/members/alice-example', origin = name.startsWith('another member') ? 'memory/members/charlie-example' : ORIGIN, claim = `Orchardline member claim ${randomUUID()}`, entity = link === 'about' ? origin : own;
      for (const id of ['alice-example', 'charlie-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      for (const id of ['orchard', 'harbor']) await engine.executeRaw('INSERT INTO access_groups (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      await engine.executeRaw("INSERT INTO access_group_members (group_id, member_id) VALUES ('orchard', 'alice-example') ON CONFLICT DO NOTHING");
      if (ruled) await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [source]);
      if (ruled) await engine.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'notes', $2, ARRAY['group:orchard']::text[], 1)", [source, ORIGIN]);
      const originId = await putPage(engine, home, origin, frontmatter);
      await putPage(engine, source, own, { readable_by: ['member:alice-example'] });
      const [fact] = await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: a fact on a member's page
        `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, 'mcp:remember', 'private') RETURNING id`, [source, own, entity, claim]);
      if (link === 'from') await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact!.id), sourceId: source }, [{ table: 'pages', id: originId }]));
      expect((await engine.executeRaw<{ ruled: boolean }>('SELECT folder_rule_ids IS NOT NULL AS ruled FROM pages WHERE id = $1', [originId]))[0]!.ruled).toBe(ruled);
      const alice = await tokenCaller(engine, [source], { member: 'alice-example' });
      const seen = async () => ({ kind: engine.kind, path, link, name, alice: (await alice('recall', { entity, source_id: source })).includes(claim), owner: (await ownerRecall(engine, source, entity)).includes(claim) });
      const before = { kind: engine.kind, path, link, name, alice: ['own', 'group', 'folder', 'private by another key', 'another member, named', 'another member, no readers', 'open'].includes(name), owner: name !== 'quarantined' };
      expect(await seen()).toEqual(before);
      if (name.endsWith('away')) await engine.deletePages([own], { sourceId: source });
      await remove(engine, home, originId, origin);
      if (name.endsWith('away')) await putPage(engine, source, own, { readable_by: ['member:alice-example'] });
      const kept = path !== 'purge' || link === 'about' || home !== source;
      expect(await seen()).toEqual({ ...before, alice: before.alice && kept, owner: kept });
      if (link === 'from') expect(await readForgetTarget(engine, Number(fact!.id), source, true, true, false, own) !== null).toBe(before.alice && kept);
      if (link === 'from') expect((await decideSingleFact(engine, source, { fact: claim, entity_slug: entity, page_slug: own, visibility: 'private' } as never, null, null, null, { excludePrivate: true })).status === 'duplicate').toBe(before.alice && kept);
      if (link === 'from') expect(await engine.readReplacementTarget({ targetId: Number(fact!.id), sourceId: source, excludePrivate: true, ownPage: own }) !== null).toBe(before.alice && kept);
      if (link === 'from' && kept) {
        await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [fact!.id]);
        await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', gbrain_fact_fingerprint($2))", [source, claim]);
        const withdrawal = await engine.readMemberPageWithdrawal({ sourceId: source, visibility: 'private', fact: claim, entitySlug: entity, page: own, owner: false, identity: ['member:alice-example'], satisfied: [] });
        expect({ kind: engine.kind, path, name, told: withdrawal !== null }).toEqual({ kind: engine.kind, path, name, told: before.alice });
      }
    }
  }, 240_000);

  test('same readers for a fact on a member\'s own page while that page is closed to the member', async () => {
    for (const engine of engines) for (const [path, remove] of Object.entries(PATHS).filter(([name]) => name !== 'removeSource')) for (const gone of ['the page itself', 'another page', 'another page under the same rule'] as const) {
      const source = await newSource(engine), own = 'memory/members/alice-example', claim = `Orchardline closed claim ${randomUUID()}`, readable = { readable_by: ['member:alice-example'] }, closed = { readable_by: ['member:charlie-example'] };
      for (const id of ['alice-example', 'charlie-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      const ruled = gone.endsWith('rule'), other = gone !== 'the page itself';
      if (ruled) await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [source]);
      if (ruled) for (const [rule, prefix] of [['notes', ORIGIN], ['members', own]]) await engine.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, $2, $3, ARRAY['member:charlie-example']::text[], 1)", [source, rule, prefix]);
      const originId = await putPage(engine, source, ORIGIN, ruled ? {} : closed), ownId = await putPage(engine, source, own, ruled ? readable : closed);
      await engine.executeRaw( // gbrain-allow-direct-insert: a fact on a member's page about another page
        `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, 'mcp:remember', 'private')`, [source, own, other ? ORIGIN : own, claim]);
      const alice = await tokenCaller(engine, [source], { member: 'alice-example' });
      const seen = async () => ({ kind: engine.kind, path, gone, alice: (await alice('recall', { entity: other ? ORIGIN : own, include_expired: true, source_id: source })).includes(claim) });
      expect(await seen()).toEqual({ kind: engine.kind, path, gone, alice: false });
      if (other) await remove(engine, source, originId);
      else await remove(engine, source, ownId, own);
      if (ruled) await engine.executeRaw("DELETE FROM access_rules WHERE source_id = $1 AND rule_id = 'members'", [source]);
      if (ruled) await engine.executeRaw('UPDATE pages SET folder_rule_ids = NULL WHERE source_id = $1 AND slug = $2', [source, own]);
      await putPage(engine, source, own, readable);
      expect((await engine.executeRaw<{ ruled: boolean }>('SELECT folder_rule_ids IS NOT NULL AS ruled FROM pages WHERE source_id = $1 AND slug = $2', [source, own]))[0]!.ruled).toBe(false);
      expect(await seen()).toEqual({ kind: engine.kind, path, gone, alice: false });
    }
  }, 240_000);

  for (const by of ['itself', 'a copy'] as const) for (const how of ['forget', 'forget_fact', 'purge_fact', 'forget and purge_fact'] as const) test(`a fact the owner takes back after its page went stays gone when the page that holds it is edited (${how}${by === 'itself' ? '' : `, by ${by}`})`, async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) for (const label of by === 'itself' ? ['private', 'world'] as const : ['private'] as const) {
        const origin = await newSource(engine), home = await newSource(engine), checkout = join(root, home), file = join(checkout, `${HOLDER}.md`);
        const claim = `The orchardline pilot starts in May ${randomUUID()}`, kept = `The orchardline office is in Lisbon ${randomUUID()}`;
        const originId = await putPage(engine, origin, ORIGIN, { visibility: label });
        mkdirSync(checkout);
        await registerLocalWriter(engine, 'cli');
        await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [home, checkout]);
        await claimWorktree(engine, home, checkout);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const call = async (op: string, params: Record<string, unknown>) => {
          const args = { request_id: randomUUID(), ...params }, ask = () => dispatchToolCall(engine, op, args, { remote: false, sourceId: home });
          let out = await ask();
          for (let tries = 0; tries < 60 && out.isError && out.content.some(c => c.text.includes('"error": "write_pending"')); tries++) { await Bun.sleep(500); out = await ask(); }
          const text = out.content.map(c => c.text).join('\n');
          expect({ kind: engine.kind, label, op, error: out.isError ? text : null }).toEqual({ kind: engine.kind, label, op, error: null });
          return JSON.parse(text) as Record<string, unknown>;
        };
        const save = async (content: string) => {
          const now = await engine.readPageSnapshot(HOLDER, { sourceId: home, includeDeleted: true });
          await call('put_page', { slug: HOLDER, content, ...(now ? { expected_revision: now.revision } : {}) });
        };
        const recall = await grantedToken(engine, [home]);
        const seen = async () => { const [remote, owner] = [await recall(home, HOLDER), await ownerRecall(engine, home, HOLDER)];
          return { kind: engine.kind, label, remote: remote.includes(claim), owner: owner.includes(claim), keptRemote: remote.includes(kept), keptOwner: owner.includes(kept) }; };
        try {
          await save(`---\ntype: note\ntitle: Holder\n---\nFirst text.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n`
            + `|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | 0.9 | world | medium | | | mcp:put_page | |\n| 2 | ${kept} | fact | 0.9 | world | medium | | | mcp:put_page | |\n<!--- gbrain:facts:end -->\n`);
          const facts = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND expired_at IS NULL ORDER BY row_num', [home]);
          for (const fact of facts) await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact.id), sourceId: home }, [{ table: 'pages', id: originId }]));
          await engine.transaction(tx => withCoordinatedWrite(tx, [origin], () => tx.deletePages([ORIGIN], { sourceId: origin }), TEST_WRITE_ATTRIBUTION));
          expect(await seen()).toEqual({ kind: engine.kind, label, remote: label === 'world', owner: true, keptRemote: label === 'world', keptOwner: true });
          const purge = async (id: number) => {
            const preview = await call('purge_fact', { id, dry_run: true });
            await call('purge_fact', { id, confirm: preview.confirm_token, expected_revision: preview.expected_revision });
          };
          const first = Number(facts[0]!.id);
          let id = first;
          if (by === 'a copy') {
            id = Number((await engine.transaction(tx => withCoordinatedWrite(tx, [home], () => tx.executeRaw<{ id: number }>(`INSERT INTO facts(source_id, fact, entity_slug, visibility, source)
              SELECT source_id, fact, entity_slug, 'private', 'cli' FROM facts WHERE id = $1 RETURNING id`, [first]), TEST_WRITE_ATTRIBUTION)))[0]!.id);
          }
          if (how === 'forget_fact') await call(how, { id }); else if (how !== 'purge_fact') await call('forget', { id: String(id) });
          if (how.endsWith('purge_fact')) await purge(id);
          await save(readFileSync(file, 'utf8').replace('First text.', 'Second text.'));
          expect({ ...await seen(), active: await engine.executeRaw('SELECT visibility FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL', [home, claim]),
            row: readFileSync(file, 'utf8').split('\n').find(line => line.startsWith('| 1 |'))?.includes(`~~${claim}~~`) ?? null })
            .toEqual({ kind: engine.kind, label, remote: false, owner: false, keptRemote: label === 'world', keptOwner: true, active: [], row: how.endsWith('purge_fact') ? null : true });
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await disposePersistenceConsumer(engine);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  for (const page of ['ruled', 'concept'] as const) test(`a re-read of the holding page keeps the readers after its input page gave its name or links away (${page})`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`, reread = heldOnFile(engine, source, root, claim);
        const originId = await putPage(engine, source, ORIGIN, page === 'concept' ? { synthesized_by: 'test', visibility: 'world' } : {});
        if (page === 'ruled') {
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [source]);
          await engine.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'exact-page', $2, ARRAY['member:alice-example']::text[], 1)", [source, ORIGIN]);
          await engine.executeRaw('UPDATE pages SET folder_rule_ids = gbrain_access_folder_rules(source_id, slug) WHERE id = $1', [originId]);
        } else await engine.executeRaw('UPDATE pages SET type = $2 WHERE id = $1', [originId, 'concept']);
        const live = await putPage(engine, source, 'notes/live');
        if (page === 'concept') await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')", [originId, await putPage(engine, source, 'notes/secret', { visibility: 'private' })]);
        await reread('First text.');
        const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [source, claim]);
        await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact!.id), sourceId: source }, [{ table: 'pages', id: `${source}:${ORIGIN}` }]));
        const recall = await grantedToken(engine, [source]);
        const state = async () => ({ kind: engine.kind, label: (await engine.executeRaw<{ visibility: string }>('SELECT visibility FROM facts WHERE id = $1 AND expired_at IS NULL', [fact!.id]))[0]?.visibility, remote: (await recall(source, HOLDER)).includes(claim) });
        expect((await state()).remote).toBe(false);
        if (page === 'concept') await maintenanceTransaction(engine, tx => movePageIdReferences(tx, originId, live));
        await engine.softDeletePage(ORIGIN, { sourceId: source });
        if (page !== 'concept') expect(await renamePageOntoSlug(engine, { sourceId: source, oldSlug: 'notes/live', newSlug: ORIGIN, to: `${ORIGIN}.md` })).toBe('renamed');
        await reread('Second text.', '0.8');
        expect({ then: 'read again', ...await state() }).toEqual({ then: 'read again', kind: engine.kind, label: 'private', remote: false });
        await engine.executeRaw(RETIRED, [[originId]]);
        await purgeDeletedPagesCoordinated(engine, 72);
        await reread('Third text.', '0.7');
        expect({ then: 'purged', ...await state() }).toEqual({ then: 'purged', kind: engine.kind, label: 'private', remote: false });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);

  test('a page deleted while the holding page is read again keeps the readers of its facts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`;
        const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        await heldOnFile(engine, source, root, claim)('First text.');
        const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [source, claim]);
        await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact!.id), sourceId: source }, [{ table: 'pages', id: originId }]));
        let deleted = false;
        /** The engine, with ORIGIN deleted between the plan and the first statement of the transaction that applies it. */
        const racing = new Proxy(engine, { get(target, key) {
          if (key === 'transaction') return async <T>(fn: (tx: BrainEngine) => Promise<T>) => {
            if (!deleted) { deleted = true; await target.deletePages([ORIGIN], { sourceId: source }); }
            return target.transaction(fn);
          };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        await heldOnFile(engine, source, root, claim, racing)('Second text.', '0.8');
        expect(deleted).toBe(true);
        expect(await engine.executeRaw('SELECT visibility, confidence::text AS confidence FROM facts WHERE id = $1', [fact!.id])).toEqual([{ visibility: 'private', confidence: '0.8' }]);
        const recall = await grantedToken(engine, [source]);
        expect({ kind: engine.kind, remote: (await recall(source, HOLDER)).includes(claim), owner: (await ownerRecall(engine, source, HOLDER)).includes(claim) }).toEqual({ kind: engine.kind, remote: false, owner: true });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);

  /** Resolves once a statement on this database waits for a lock, or `done` settles. */
  const lockWait = async (engine: BrainEngine, done: Promise<unknown>) => {
    let settled = false;
    void done.catch(() => undefined).then(() => { settled = true; });
    for (let i = 0; i < 200 && !settled; i++) {
      if ((await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length) return;
      await Bun.sleep(50);
    }
  };
  for (const first of ['read', 'delete'] as const) (testBackends().includes('postgres') ? test : test.skip)(`a page deleted while a re-read of the holding page is not committed yet keeps the readers of its facts (${first} first)`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines.filter(e => e.kind === 'postgres')) {
        const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`;
        const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        await heldOnFile(engine, source, root, claim)('First text.');
        const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [source, claim]);
        await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact!.id), sourceId: source }, [{ table: 'pages', id: originId }]));
        await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [fact!.id]);
        const recall = await grantedToken(engine, [source]);
        let other: Promise<unknown> | undefined;
        if (first === 'read') {
          /** The engine, with ORIGIN deleted by another session before the transaction that writes the fact commits. */
          const racing = new Proxy(engine, { get(target, key) {
            if (key === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction(async tx => {
              const out = await fn(tx);
              if (!other && (await tx.executeRaw("SELECT 1 FROM facts WHERE id = $1 AND visibility = 'world'", [fact!.id])).length) await lockWait(engine, other = engine.deletePages([ORIGIN], { sourceId: source }));
              return out;
            });
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
          await heldOnFile(engine, source, root, claim, racing)('Second text.', '0.8');
        } else {
          await engine.transaction(async tx => {
            await tx.deletePages([ORIGIN], { sourceId: source });
            await lockWait(engine, other = heldOnFile(engine, source, root, claim)('Second text.', '0.8'));
          });
        }
        expect(other).toBeDefined();
        await other;
        expect(await engine.executeRaw('SELECT visibility, confidence::text AS confidence FROM facts WHERE id = $1', [fact!.id])).toEqual([{ visibility: 'private', confidence: '0.8' }]);
        expect({ remote: (await recall(source, HOLDER)).includes(claim), owner: (await ownerRecall(engine, source, HOLDER)).includes(claim) }).toEqual({ remote: false, owner: true });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);

  (testBackends().includes('postgres') ? test : test.skip)('a page deleted while the holding page is written keeps the readers of its facts', async () => {
    for (const engine of engines.filter(e => e.kind === 'postgres')) {
      const source = await newSource(engine), claim = `The orchardline pilot starts in May ${randomUUID()}`;
      const text = (body: string) => `---\ntype: note\ntitle: Holder\n---\n${body}\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n`
        + `|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | 0.9 | world | medium | | | mcp:extract_facts | |\n<!--- gbrain:facts:end -->\n`;
      const write = async (body: string) => {
        const project = await prepareCanonicalProjections(engine, parseMarkdown(text(body), HOLDER), HOLDER, source, await engine.readPageSnapshot(HOLDER, { sourceId: source }), 'editing');
        return () => engine.transaction(tx => withCoordinatedWrite(tx, [source], async () => { await project(tx); }, TEST_WRITE_ATTRIBUTION));
      };
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      await (await write('First text.'))();
      const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [source, claim]);
      await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'facts', id: Number(fact!.id), sourceId: source }, [{ table: 'pages', id: originId }]));
      await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [fact!.id]);
      const recall = await grantedToken(engine, [source]), second = await write('Second text.');
      let other: Promise<unknown> | undefined;
      await engine.transaction(async tx => {
        await tx.deletePages([ORIGIN], { sourceId: source });
        await lockWait(engine, other = second());
      });
      await other;
      expect(await engine.executeRaw('SELECT id, visibility FROM facts WHERE source_id = $1 AND expired_at IS NULL', [source])).toEqual([{ id: fact!.id, visibility: 'private' }]);
      expect({ remote: (await recall(source, HOLDER)).includes(claim), owner: (await ownerRecall(engine, source, HOLDER)).includes(claim) }).toEqual({ remote: false, owner: true });
    }
  }, 240_000);

  test('same readers for the facts of a source whose removal stops after its pages went', async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) for (const path of ['lifecycle', 'store'] as const) {
        const source = await newSource(engine), originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        const fact = await factFrom(engine, source, originId, 'world'), recall = await grantedToken(engine, [source]);
        expect({ kind: engine.kind, path, before: (await recall(source, HOLDER)).includes(fact.text) }).toEqual({ kind: engine.kind, path, before: false });
        if (path === 'store') await maintenanceTransaction(engine, tx => sqlTopologyStore(tx).deletePageBatch(source, 10));
        else {
          const checkout = join(root, source);
          mkdirSync(checkout);
          await registerLocalWriter(engine, 'cli');
          await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [source, checkout]);
          await claimWorktree(engine, source, checkout);
          await engine.executeRaw("CREATE FUNCTION stop_removal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'removal stopped'; END $$");
          await engine.executeRaw('CREATE TRIGGER stop_removal BEFORE DELETE ON sources FOR EACH ROW EXECUTE FUNCTION stop_removal()');
          await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
          try {
            await expect(runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, confirmDestructive: true, requestId: randomUUID() })).rejects.toThrow('removal stopped');
          } finally {
            await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
            await engine.executeRaw('DROP FUNCTION stop_removal() CASCADE');
            await disposePersistenceConsumer(engine);
          }
        }
        expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [originId])).toEqual([]);
        expect({ kind: engine.kind, path, remote: (await recall(source, HOLDER)).includes(fact.text), owner: (await ownerRecall(engine, source, HOLDER)).includes(fact.text) }).toEqual({ kind: engine.kind, path, remote: false, owner: true });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  test('a source that stays leaves the facts of other sources as they were', async () => {
    for (const engine of engines) for (const [path, remove] of Object.entries({
      row: (id: string) => deleteSourceRow(engine, id, { expiredArchiveOnly: true }),
      record: async (id: string) => (await engine.deleteSourceRecord(id, { expiredArchiveOnly: true })).deleted,
    })) {
      const origin = await newSource(engine), home = await newSource(engine);
      const fact = await factFrom(engine, home, await putPage(engine, origin, ORIGIN, { visibility: 'private' }), 'world');
      expect({ kind: engine.kind, path, removed: await remove(origin), facts: await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]),
        inputs: await engine.executeRaw("SELECT count(*)::int AS n FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1", [String(fact.id)]) })
        .toEqual({ kind: engine.kind, path, removed: false, facts: [{ visibility: 'world' }], inputs: [{ n: 1 }] });
      await engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() - interval '4 days', archive_expires_at = now() - interval '1 day' WHERE id = $1", [origin]);
      expect({ kind: engine.kind, path, removed: await remove(origin), facts: await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]) })
        .toEqual({ kind: engine.kind, path, removed: true, facts: [{ visibility: 'private' }] });
    }
  }, 240_000);

  (testBackends().includes('postgres') ? test : test.skip)('a page changed while its delete waits is judged as it is when it goes', async () => {
    for (const engine of engines.filter(e => e.kind === 'postgres')) for (const path of ['deletePages', 'deletePage', 'purge', 'removeSource']) {
      const origin = await newSource(engine), home = await newSource(engine);
      const originId = await putPage(engine, origin, ORIGIN);
      const fact = await factFrom(engine, home, originId, 'world');
      if (path === 'purge') await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE id = $1", [originId]);
      let removal: Promise<unknown> | undefined;
      await engine.transaction(async tx => {
        await tx.executeRaw(`UPDATE pages SET frontmatter = '{"visibility":"private"}'::jsonb WHERE id = $1`, [originId]);
        removal = path === 'purge' ? engine.purgeDeletedPages(72) : PATHS[path]!(engine, origin, originId);
        for (let i = 0; i < 100; i++) {
          if ((await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length) return;
          await Bun.sleep(50);
        }
        throw new Error('the delete never waited');
      });
      await removal;
      expect({ path, pages: await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [originId]), facts: await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]) })
        .toEqual({ path, pages: [], facts: [{ visibility: 'private' }] });
    }
  }, 240_000);

  test('an older schema without the input tables keeps the readers too', async () => {
    for (const engine of engines) {
      const source = await newSource(engine);
      const originId = await putPage(engine, source, ORIGIN);
      const [row] = await engine.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: fact fixture filed on the page that goes
        `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $2, 'An older claim', 'mcp:remember', 'world') RETURNING id`, [source, ORIGIN]);
      const undo = new Error('undo');
      let visibility: unknown;
      await maintenanceTransaction(engine, async tx => {
        await tx.executeRaw('DROP TABLE derivation_inputs, needs_rederive CASCADE');
        await keepFactReadersWithoutPages(tx, { ids: [originId] });
        visibility = await tx.executeRaw('SELECT visibility FROM facts WHERE id = $1', [row!.id]);
        throw undo;
      }).catch(error => { if (error !== undo) throw error; });
      expect({ kind: engine.kind, visibility }).toEqual({ kind: engine.kind, visibility: [{ visibility: 'private' }] });
    }
  }, 240_000);

  test('same readers after a managed source removal for a fact in another source, and the owner still reads it', async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const origin = await newSource(engine), home = await newSource(engine);
        const originId = await putPage(engine, origin, ORIGIN, { visibility: 'private' });
        await putPage(engine, home, HOLDER);
        const fact = await factFrom(engine, home, originId, 'world');
        const recall = await grantedToken(engine, [home]);
        expect((await recall(home, HOLDER)).includes(fact.text)).toBe(false);
        const checkout = join(root, origin);
        mkdirSync(checkout);
        await registerLocalWriter(engine, 'cli');
        await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [origin, checkout]);
        await claimWorktree(engine, origin, checkout);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        try {
          expect(await runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: origin, confirmDestructive: true, requestId: randomUUID() })).toMatchObject({ state: 'committed' });
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await disposePersistenceConsumer(engine);
        }
        expect({ kind: engine.kind, pages: await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [originId]), owner: (await ownerRecall(engine, home, HOLDER)).includes(fact.text), remote: (await recall(home, HOLDER)).includes(fact.text),
          fact: await engine.executeRaw("SELECT f.visibility, f.expired_at, n.reason FROM facts f LEFT JOIN needs_rederive n ON n.derived_table = 'facts' AND n.derived_id = f.id::text WHERE f.id = $1", [fact.id]) })
          .toEqual({ kind: engine.kind, pages: [], owner: true, remote: false, fact: [{ visibility: 'private', expired_at: null, reason: null }] });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  test('same readers after a managed page delete for a fact in another source, and the owner still reads it', async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const origin = await newSource(engine), home = await newSource(engine);
        const originId = await putPage(engine, origin, ORIGIN, { visibility: 'private' });
        await putPage(engine, home, HOLDER);
        const fact = await factFrom(engine, home, `${origin}:${ORIGIN}`, 'world');
        const recall = await grantedToken(engine, [home]);
        expect((await recall(home, HOLDER)).includes(fact.text)).toBe(false);
        await managedPurge(engine, origin, join(root, origin));
        expect({ kind: engine.kind, pages: await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [originId]), owner: (await ownerRecall(engine, home, HOLDER)).includes(fact.text), remote: (await recall(home, HOLDER)).includes(fact.text),
          fact: await engine.executeRaw("SELECT f.visibility, f.expired_at, n.reason FROM facts f LEFT JOIN needs_rederive n ON n.derived_table = 'facts' AND n.derived_id = f.id::text WHERE f.id = $1", [fact.id]) })
          .toEqual({ kind: engine.kind, pages: [], owner: true, remote: false, fact: [{ visibility: 'private', expired_at: null, reason: null }] });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  test('same readers for a managed purge of a page that had another name', async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const source = await newSource(engine);
        const pageId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        await putPage(engine, source, HOLDER);
        await engine.executeRaw('INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, $2, $3)', [source, 'notes/earlier', ORIGIN]);
        const facts = [await factFrom(engine, source, { provenance: 'notes/earlier' }, 'world'), await factFrom(engine, source, { provenance: 'notes/earlier' }, 'private')];
        const recall = await grantedToken(engine, [source]);
        const seen = async () => { const text = await recall(source, HOLDER); return { kind: engine.kind, seen: facts.map(f => text.includes(f.text)) }; };
        expect(await seen()).toEqual({ kind: engine.kind, seen: [false, false] });
        await managedPurge(engine, source, join(root, source));
        expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [pageId])).toEqual([]);
        expect(await seen()).toEqual({ kind: engine.kind, seen: [false, false] });
        const owner = await ownerRecall(engine, source, HOLDER);
        expect(facts.map(f => owner.includes(f.text))).toEqual([true, true]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  test('same readers after a managed purge for a fact in another source whose page name is used again', async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const origin = await newSource(engine), home = await newSource(engine);
        await putPage(engine, origin, ORIGIN, { visibility: 'private' });
        await putPage(engine, home, HOLDER);
        const fact = await factFrom(engine, home, `${origin}:${ORIGIN}`, 'private');
        const recall = await grantedToken(engine, [home]);
        const seen = async () => ({ kind: engine.kind, remote: (await recall(home, HOLDER)).includes(fact.text), owner: (await ownerRecall(engine, home, HOLDER)).includes(fact.text), kept: (await reasons(engine, fact.id)).length > 0 });
        const expected = { kind: engine.kind, remote: false, owner: true, kept: true };
        expect(await seen()).toEqual(expected);
        await managedPurge(engine, origin, join(root, origin));
        await putPage(engine, origin, ORIGIN);
        expect(await seen()).toEqual(expected);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  test('a managed purge of a page that holds one claim as world and as private goes through', async () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-fact-page-inputs-'));
    try {
      for (const engine of engines) {
        const source = await newSource(engine), claim = `Orchardline claim ${randomUUID()}`;
        const pageId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
        await putPage(engine, source, HOLDER);
        for (const visibility of ['world', 'private']) await engine.executeRaw( // gbrain-allow-direct-insert: two facts filed on the page that goes
          "INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $2, $3, 'mcp:remember', $4)", [source, ORIGIN, claim, visibility]);
        const other = await factFrom(engine, source, { provenance: ORIGIN }, 'world');
        await managedPurge(engine, source, join(root, source));
        expect({ kind: engine.kind, pages: await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [pageId]), facts: await engine.executeRaw('SELECT fact, visibility FROM facts WHERE source_id = $1', [source]) })
          .toEqual({ kind: engine.kind, pages: [], facts: [{ fact: other.text, visibility: 'private' }] });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }), 240_000);

  test('a fact whose claim was purged does not stop the delete of its page, and stays as it was', async () => {
    const paths: typeof PATHS = { ...PATHS, rename: async (engine, sourceId) => {
      await engine.softDeletePage(ORIGIN, { sourceId });
      expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: 'notes/next', newSlug: ORIGIN, to: `${ORIGIN}.md` })).toBe('renamed');
    } };
    for (const engine of engines) for (const [path, remove] of Object.entries(paths)) {
      const origin = await newSource(engine), home = path === 'removeSource' ? await newSource(engine) : origin;
      const originId = await putPage(engine, origin, ORIGIN, { visibility: 'private' });
      await putPage(engine, origin, 'notes/next');
      await putPage(engine, home, HOLDER);
      const input = path === 'rename' ? `${origin}:${ORIGIN}` : path === 'removeSource' ? originId : { provenance: ORIGIN };
      const purged = await factFrom(engine, home, input, 'world'), kept = await factFrom(engine, home, input, 'world');
      await purgeClaim(engine, home, purged.text);
      await remove(engine, origin, originId);
      const owner = await ownerRecall(engine, home, HOLDER); // after a rename the page is still in the trash, and so are its facts
      expect({ kind: engine.kind, path, owner: [purged, kept].map(f => owner.includes(f.text)),
        facts: await engine.executeRaw("SELECT f.visibility, n.reason FROM facts f LEFT JOIN needs_rederive n ON n.derived_table = 'facts' AND n.derived_id = f.id::text WHERE f.id = ANY($1::bigint[]) ORDER BY f.id", [[purged.id, kept.id]]) })
        .toEqual({ kind: engine.kind, path, owner: [path !== 'rename', path !== 'rename'], facts: [{ visibility: 'world', reason: null }, { visibility: 'private', reason: null }] });
    }
  }, 240_000);

  test('same readers when a synced rename takes the slug of a deleted page', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), home = await newSource(engine);
      const pageId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      await putPage(engine, home, HOLDER);
      await putPage(engine, source, 'notes/next');
      const facts = [[source, await factFrom(engine, source, { provenance: ORIGIN }, 'world')], [source, await factFrom(engine, source, `${source}:${ORIGIN}`, 'private')],
        [home, await factFrom(engine, home, `${source}:${ORIGIN}`, 'world')]] as const;
      const about = `Orchardline ${randomUUID()}`;
      await engine.executeRaw("INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, 'mcp:remember', 'world')", [source, HOLDER, ORIGIN, about]); // gbrain-allow-direct-insert: fact fixture about a page
      const recall = await grantedToken(engine, [source, home]);
      const seen = async (read: (source: string, entity: string) => Promise<string>) => ({ kind: engine.kind, about: (await read(source, ORIGIN)).includes(about),
        derived: await Promise.all(facts.map(async ([at, fact]) => (await read(at, HOLDER)).includes(fact.text))) });
      const hidden = { kind: engine.kind, about: false, derived: [false, false, false] };
      expect(await seen(recall)).toEqual(hidden);
      await engine.softDeletePage(ORIGIN, { sourceId: source });
      expect(await seen(recall)).toEqual(hidden);
      const refused = () => new Error('refused');
      await maintenanceTransaction(engine, async tx => {
        await vacateTombstoneForRename(tx, { sourceId: source, slug: ORIGIN, tombstoneId: pageId, onMissing: refused, onAccessRestricted: refused });
        expect(await tx.updateSlug('notes/next', ORIGIN, { sourceId: source })).toBe(1);
      });
      expect(await seen(recall)).toEqual(hidden);
      await engine.executeRaw(RETIRED, [[pageId]]);
      await purgeDeletedPagesCoordinated(engine, 72);
      expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [pageId])).toEqual([]);
      expect(await seen(recall)).toEqual(hidden);
      expect(await seen((at, entity) => ownerRecall(engine, at, entity))).toEqual({ kind: engine.kind, about: true, derived: [true, true, true] });
    }
  }, 240_000);

  test('same readers for a fact about a file name or a name with signs', async () => {
    for (const engine of engines) {
      const source = await newSource(engine);
      await putPage(engine, source, HOLDER);
      const recall = await grantedToken(engine, [source]);
      for (const [page, name] of [['products/c', 'c--plus--plus'], ['design-doc', 'design-doc.md'], ['products/plain', 'plain']] as const) for (const open of [false, true]) {
        const text = `Orchardline ${randomUUID()}`;
        await putPage(engine, source, page, open ? {} : { visibility: 'private' });
        await engine.executeRaw("INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, 'mcp:remember', 'world')", [source, HOLDER, name, text]); // gbrain-allow-direct-insert: fact fixture about a name
        const before = (await recall(source, name)).includes(text);
        await engine.deletePages([page], { sourceId: source });
        expect({ kind: engine.kind, name, open, before, after: (await recall(source, name)).includes(text), owner: (await ownerRecall(engine, source, name)).includes(text) })
          .toEqual({ kind: engine.kind, name, open, before: open, after: open, owner: true });
      }
    }
  }, 240_000);

  test('a fact whose claim was forgotten as private stays active for the owner when its page goes', async () => {
    for (const engine of engines) for (const [path, remove] of Object.entries(PATHS)) {
      const origin = await newSource(engine), home = path === 'removeSource' ? await newSource(engine) : origin;
      const originId = await putPage(engine, origin, ORIGIN, { visibility: 'private' });
      await putPage(engine, home, HOLDER);
      const input = path === 'removeSource' ? originId : { provenance: ORIGIN };
      const forgotten = await factFrom(engine, home, input, 'world'), kept = await factFrom(engine, home, input, 'world');
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', gbrain_fact_fingerprint($2))", [home, forgotten.text]);
      const owner = async () => { const text = await ownerRecall(engine, home, HOLDER); return [forgotten, kept].map(f => text.includes(f.text)); };
      expect(await owner()).toEqual([true, true]);
      await remove(engine, origin, originId);
      expect({ kind: engine.kind, path, owner: await owner(), facts: await engine.executeRaw('SELECT visibility, expired_at IS NULL AS active FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id', [[forgotten.id, kept.id]]) })
        .toEqual({ kind: engine.kind, path, owner: [true, true], facts: [{ visibility: 'world', active: true }, { visibility: 'private', active: true }] });
    }
  }, 240_000);

  for (const [settled, settle] of Object.entries({
    forgotten: (engine: BrainEngine, source: string, claim: string) => engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', gbrain_fact_fingerprint($2))", [source, claim]),
    purged: purgeClaim,
  })) for (const path of Object.keys(PATHS)) for (const label of ['private', 'readers'] as const) {
    test(`same readers for a claim also ${settled} as private: ${path}, ${label}`, async () => {
      for (const engine of engines) {
        const origin = await newSource(engine), home = path === 'removeSource' ? await newSource(engine) : origin;
        const originId = await putPage(engine, origin, ORIGIN, labels[label]);
        await putPage(engine, home, HOLDER);
        const open = await factFrom(engine, home, await putPage(engine, home, 'notes/open'), 'world');
        const facts = [await factFrom(engine, home, originId, 'world'), await factFrom(engine, home, `${origin}:${ORIGIN}`, 'world'), ...path === 'removeSource' ? [] : [await factFrom(engine, home, { provenance: ORIGIN }, 'world')]];
        for (const fact of facts) await settle(engine, home, fact.text);
        const call = await tokenCaller(engine, [...new Set([origin, home])]), granted = await grantedToken(engine, [...new Set([origin, home])]);
        const seen = async () => {
          const texts = { plain: await call('recall', { entity: HOLDER, source_id: home }), granted: await granted(home, HOLDER), owner: await ownerRecall(engine, home, HOLDER) };
          return { kind: engine.kind, ...Object.fromEntries(Object.entries(texts).map(([who, text]) => [who, [...facts, open].map(f => text.includes(f.text))])) };
        };
        const mayCopy = () => engine.executeRaw(`SELECT f.id FROM facts f JOIN pages t ON t.source_id = f.source_id AND t.slug = f.source_markdown_slug
          WHERE f.id = ANY($1::bigint[]) AND f.visibility = 'world' AND (${factOriginAllowedInSourceSql('f')} OR ${factReadsToReadersOfSql('f', 't')})`, [facts.map(f => f.id)]);
        expect(await mayCopy()).toEqual([]);
        const shut = [...facts.map(() => false), true], expected = { kind: engine.kind, plain: shut, granted: shut, owner: shut.map(() => true) };
        expect(await seen()).toEqual(expected);
        if (path === 'purge') expected.owner[0] = false; // a purge takes the facts that name the page by id, for the owner too
        await PATHS[path]!(engine, origin, originId);
        expect(await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [originId])).toEqual([]);
        expect(await seen()).toEqual(expected);
        expect(await mayCopy()).toEqual([]);
      }
    }, 240_000);
  }

  test('a claim also forgotten as private keeps its readers when its page gives its name away, and is not taken for one from a closed source', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), closed = await newSource(engine);
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      const fact = await factFrom(engine, source, originId, 'world');
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', gbrain_fact_fingerprint($2))", [source, fact.text]);
      const call = await tokenCaller(engine, [source]);
      const seen = async () => ({ kind: engine.kind, plain: (await call('recall', { entity: HOLDER, source_id: source })).includes(fact.text),
        fromClosed: await engine.executeRaw(`SELECT f.id FROM facts f WHERE f.id = $1 AND ${madeFromClosedSourceSql('facts', 'f', `SELECT id FROM sources WHERE id = '${closed}'`)}`, [fact.id]) });
      const expected = { kind: engine.kind, plain: false, fromClosed: [] };
      expect(await seen()).toEqual(expected);
      const retired = `${ORIGIN}~purged-${originId}`;
      await maintenanceTransaction(engine, async tx => {
        await keepFactReadersWithoutPages(tx, { ids: [originId], retiredKey: `${source}:${retired}` });
        await tx.executeRaw('UPDATE pages SET slug = $2, deleted_at = now() WHERE id = $1', [originId, retired]);
        await tx.executeRaw("DELETE FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_id = $2::text", [String(fact.id), String(originId)]);
      });
      expect(await seen()).toEqual(expected);
    }
  }, 120_000);

  test('a fact about a page with a bare name stays with the owner when its claim was forgotten as private about something else', async () => {
    for (const engine of engines) for (const [path, remove] of Object.entries({ deletePages: PATHS.deletePages!, deletePage: PATHS.deletePage!, purge: PATHS.purge! })) {
      const source = await newSource(engine), text = `Orchardline ${randomUUID()}`, other = `Orchardline ${randomUUID()}`;
      await putPage(engine, source, HOLDER);
      const originId = await putPage(engine, source, BARE, { visibility: 'private' });
      for (const fact of [text, other]) await engine.executeRaw("INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, 'mcp:remember', 'world')", [source, HOLDER, BARE, fact]); // gbrain-allow-direct-insert: fact fixture about a name
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', 'notes/other', gbrain_fact_fingerprint($2))", [source, text]);
      const recall = await grantedToken(engine, [source]);
      const owner = async () => { const seen = await ownerRecall(engine, source, BARE); return [text, other].map(fact => seen.includes(fact)); };
      expect({ kind: engine.kind, path, owner: await owner() }).toEqual({ kind: engine.kind, path, owner: [true, true] });
      await remove(engine, source, originId, BARE);
      expect({ kind: engine.kind, path, pages: await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [originId]), owner: await owner(), other: (await recall(source, BARE)).includes(other) })
        .toEqual({ kind: engine.kind, path, pages: [], owner: [true, true], other: false });
    }
  }, 240_000);

  test('a delete and a withdrawal in the same source take their locks in the same order', async () => {
    for (const engine of engines.filter(e => e.kind === 'postgres')) for (const label of ['world', 'private'] as const) for (const path of ['deletePages', 'deletePage', 'engine purge'] as const) {
      const source = await newSource(engine);
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      const fact = await factFrom(engine, source, { provenance: ORIGIN }, label);
      if (path === 'engine purge') await engine.executeRaw(RETIRED, [[originId]]);
      let removal: Promise<unknown> = Promise.resolve();
      await engine.transaction(async tx => {
        await tx.executeRaw('SELECT id FROM sources WHERE id = $1 FOR UPDATE', [source]);
        removal = path === 'engine purge' ? engine.purgeDeletedPages(72) : PATHS[path]!(engine, source, originId);
        removal.catch(() => undefined);
        for (let waited = false; !waited;) {
          await Bun.sleep(50);
          waited = (await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length > 0;
        }
        expect(await tx.executeRaw('SELECT id::int AS id FROM facts WHERE id = $1 FOR UPDATE NOWAIT', [fact.id])).toEqual([{ id: fact.id }]);
        expect(await tx.executeRaw('SELECT id::int AS id FROM pages WHERE id = $1 FOR UPDATE NOWAIT', [originId])).toEqual([{ id: originId }]);
      });
      await removal;
      expect({ path, label, pages: await engine.executeRaw('SELECT id FROM pages WHERE id = $1', [originId]) }).toEqual({ path, label, pages: [] });
      expect(await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id])).toEqual([{ visibility: 'private' }]);
    }
  }, 60_000);

  test('an older schema finds the facts of a page that has moved aside already', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), originId = await putPage(engine, source, ORIGIN), fact = await factFrom(engine, source, { provenance: ORIGIN }, 'world');
      const undo = new Error('undo');
      let after: unknown;
      await maintenanceTransaction(engine, async tx => {
        await tx.executeRaw('DROP TABLE slug_rename_history CASCADE');
        await tx.executeRaw('UPDATE pages SET slug = $2 WHERE id = $1', [originId, 'notes/aside']);
        await keepFactReadersWithoutPages(tx, { ids: [originId], retiredKey: `${source}:notes/aside`, formerSlug: ORIGIN });
        after = await tx.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]);
        throw undo;
      }).catch(error => { if (error !== undo) throw error; });
      expect({ kind: engine.kind, after }).toEqual({ kind: engine.kind, after: [{ visibility: 'private' }] });
    }
  }, 240_000);

  test('an older schema with purged claims lets the page go too', async () => {
    for (const engine of engines) {
      const source = await newSource(engine), originId = await putPage(engine, source, ORIGIN);
      const purged = await factFrom(engine, source, { provenance: ORIGIN }, 'world'), kept = await factFrom(engine, source, { provenance: ORIGIN }, 'world');
      await purgeClaim(engine, source, purged.text);
      const undo = new Error('undo');
      let after: unknown;
      await maintenanceTransaction(engine, async tx => {
        await tx.executeRaw('DROP TABLE derivation_inputs CASCADE');
        await keepFactReadersWithoutPages(tx, { ids: [originId] });
        after = await tx.executeRaw("SELECT f.id::int AS id, f.visibility, n.reason FROM facts f LEFT JOIN needs_rederive n ON n.derived_table = 'facts' AND n.derived_id = f.id::text WHERE f.source_id = $1 ORDER BY f.id", [source]);
        throw undo;
      }).catch(error => { if (error !== undo) throw error; });
      expect({ kind: engine.kind, after }).toEqual({ kind: engine.kind, after: [{ id: purged.id, visibility: 'world', reason: null }, { id: kept.id, visibility: 'private', reason: null }] });
    }
  }, 240_000);

  test('same readers on a managed brain with an older schema, for facts in another source too', async () => {
    for (const engine of engines) for (const table of ['slug_rename_history', 'facts']) {
      const source = await newSource(engine), home = await newSource(engine), originId = await putPage(engine, source, ORIGIN);
      const own = await factFrom(engine, source, originId, 'world'), withdrawn = await factFrom(engine, source, originId, 'world'), far = await factFrom(engine, home, originId, 'world');
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', '*', gbrain_fact_fingerprint($2))", [source, withdrawn.text]);
      const undo = new Error('undo');
      let after: unknown;
      await maintenanceTransaction(engine, async tx => {
        await tx.executeRaw(`DROP TABLE ${table} CASCADE`);
        await tx.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([source])]);
        await keepFactReadersWithoutPages(tx, { ids: [originId] });
        if (table !== 'facts') after = await tx.executeRaw("SELECT f.id::int AS id, f.visibility, n.reason FROM facts f LEFT JOIN needs_rederive n ON n.derived_table = 'facts' AND n.derived_id = f.id::text WHERE f.id = ANY($1::bigint[]) ORDER BY f.id", [[own.id, withdrawn.id, far.id]]);
        throw undo;
      }).catch(error => { if (error !== undo) throw error; });
      if (table !== 'facts') expect({ kind: engine.kind, after }).toEqual({ kind: engine.kind, after: [
        { id: own.id, visibility: 'private', reason: null }, { id: withdrawn.id, visibility: 'world', reason: null }, { id: far.id, visibility: 'private', reason: null }] });
    }
  }, 240_000);

  test('a fact is another page\'s only when the rename records are sure of it', async () => {
    for (const engine of engines) for (const [name, moves, visibility] of [
      ['another page came to the name after this one left', [['earlier', ORIGIN, 1]], 'world'],
      ['this page had come back to the name it has now', [['earlier', ORIGIN, 1], [ORIGIN, ORIGIN, 2], ['earlier', 'other', 5]], 'private'],
      ['another page left the name later', [['earlier', 'other', 4], ['earlier', ORIGIN, 5]], 'world'],
      ['another page left the name as the fact was written', [['earlier', 'other', 3], ['earlier', ORIGIN, 5]], 'private'],
    ] as const) {
      const source = await newSource(engine), at = (minute: number) => `2026-01-01T00:0${minute}:00Z`;
      const originId = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      await putPage(engine, source, HOLDER);
      const other = await putPage(engine, source, name.startsWith('another page came') ? 'earlier' : 'other');
      await engine.executeRaw('UPDATE pages SET created_at = CASE WHEN id = $1 THEN $2::timestamptz ELSE $3::timestamptz END WHERE source_id = $4', [other, at(2), at(0), source]);
      for (const [from, to, minute] of moves) await engine.executeRaw('INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at) VALUES ($1, $2, $3, $4)', [source, from, to, at(minute)]);
      const fact = await factFrom(engine, source, { provenance: 'earlier' }, 'world');
      await engine.executeRaw('UPDATE facts SET created_at = $2 WHERE id = $1', [fact.id, at(3)]);
      await engine.deletePage(ORIGIN, { sourceId: source });
      expect({ kind: engine.kind, name, pages: await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [originId]), fact: await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]) })
        .toEqual({ kind: engine.kind, name, pages: [], fact: [{ visibility }] });
    }
  }, 240_000);

  (testBackends().includes('postgres') ? test : test.skip)('a database login that sees only some facts deletes an open page, and leaves one that not everyone may read', async () => {
    for (const engine of engines.filter(e => e.kind === 'postgres')) {
      const source = await newSource(engine), role = `gbrain_some_facts_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const open = await putPage(engine, source, 'notes/open'), closed = await putPage(engine, source, ORIGIN, { visibility: 'private' });
      const fact = await factFrom(engine, source, closed, 'world');
      const undo = new Error('undo');
      let left: unknown;
      // Making a policy locks each table, so the engine's own background write can meet it: Postgres then ends one of the two.
      // The grants come last: they write each table's `pg_class` row, which autovacuum also writes while it holds the lock a policy waits for.
      const attempt = () => engine.transaction(async tx => {
        await tx.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        for (const { t } of await tx.executeRaw<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND rowsecurity")) {
          await tx.executeRaw(`CREATE POLICY ${role}_open ON "${t}" FOR ALL TO ${role} USING (${t === 'facts' ? "source_id <> 'elsewhere'" : 'true'}) WITH CHECK (true)`);
        }
        for (const grant of ['USAGE ON SCHEMA public', 'ALL ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) await tx.executeRaw(`GRANT ${grant} TO ${role}`);
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        expect(await keepFactReadersWithoutPages(tx, { ids: [open] })).toBe(false);
        for (const ids of [[closed], [open, closed]]) await expect(keepFactReadersWithoutPages(tx, { ids })).rejects.toMatchObject({ code: 'facts_left_behind' });
        left = await tx.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]);
        throw undo;
      }).catch(error => { if (error !== undo) throw error; });
      await attempt().catch(error => { if (error?.code !== '40P01') throw error; return attempt(); });
      expect(left).toEqual([{ visibility: 'world' }]);
    }
  }, 240_000);

  test('a page that a hold keeps while its purge runs keeps its facts as they were', async () => {
    for (const engine of engines) {
      const source = await newSource(engine);
      const held = await putPage(engine, source, ORIGIN, { visibility: 'private' }), due = await putPage(engine, source, 'notes/due', { visibility: 'private' });
      const facts = [await factFrom(engine, source, { provenance: ORIGIN }, 'world'), await factFrom(engine, source, { provenance: 'notes/due' }, 'world')].map(f => f.id);
      await engine.executeRaw(RETIRED, [[held, due]]);
      let holds = 0;
      const hold = (db: Pick<BrainEngine, 'executeRaw'>) => db.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
        SELECT 'sync-identity-downgrade', id::text, jsonb_build_array(jsonb_build_object('old_deleted_at', deleted_at)) FROM pages WHERE id = $1`, [held]);
      const exec = (engine as unknown as { engineSql: SqlExecutor }).engineSql;
      const racing = (target: SqlExecutor): SqlExecutor => new Proxy(target, { get(from, key) {
        if (key === 'transaction') return (run: (tx: SqlExecutor) => Promise<unknown>) => from.transaction(tx => run(racing(tx)));
        if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
          if (sql.includes('narrowed AS') && holds++ === 0) await hold(engine.kind === 'postgres' ? engine : from as unknown as BrainEngine);
          return from.executeRaw(sql, params);
        };
        const value = Reflect.get(from, key, from);
        return typeof value === 'function' ? value.bind(from) : value;
      } });
      const purged = await purgeDeletedPages(racing(exec), 72, { onlyIds: [held, due] });
      expect({ kind: engine.kind, purged: purged.slugs, holds, pages: await engine.executeRaw('SELECT id::int AS id FROM pages WHERE id = ANY($1::bigint[])', [[held, due]]),
        facts: await engine.executeRaw('SELECT visibility FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id', [facts]),
        inputs: await engine.executeRaw("SELECT derived_id FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = ANY($1::text[])", [facts.map(String)]) })
        .toEqual({ kind: engine.kind, purged: ['notes/due'], holds: 2, pages: [{ id: held }], facts: [{ visibility: 'world' }, { visibility: 'private' }], inputs: [{ derived_id: String(facts[1]) }] });
    }
  }, 240_000);

  test('a source delete that names another incarnation leaves the facts of other sources as they were', async () => {
    for (const engine of engines) {
      const origin = await newSource(engine), home = await newSource(engine);
      const fact = await factFrom(engine, home, await putPage(engine, origin, ORIGIN, { visibility: 'private' }), 'world');
      const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [origin]);
      const remove = async (incarnation: string) => {
        await engine.transaction(tx => sqlTopologyStore(tx).deleteSourceIncarnation(origin, incarnation));
        return { kind: engine.kind, sources: (await engine.executeRaw('SELECT 1 FROM sources WHERE id = $1', [origin])).length, facts: await engine.executeRaw('SELECT visibility FROM facts WHERE id = $1', [fact.id]) };
      };
      expect(await remove(randomUUID())).toEqual({ kind: engine.kind, sources: 1, facts: [{ visibility: 'world' }] });
      expect(await remove(row!.incarnation)).toEqual({ kind: engine.kind, sources: 0, facts: [{ visibility: 'private' }] });
    }
  }, 240_000);

  // Last: a brain that has held owner-only data stays marked so.
  test('same readers for a page that counts as owner-only for want of a sure answer', async () => {
    for (const engine of engines) {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('messages-example', 'messages-example', '{\"kind\":\"imessage\",\"owner_only\":true}')");
      await putPage(engine, 'messages-example', 'imsg/thread');
      const source = await newSource(engine);
      await putPage(engine, source, HOLDER);
      const originId = await putPage(engine, source, ORIGIN);
      const seed = await putPage(engine, source, 'notes/seed');
      await maintenanceTransaction(engine, tx => recordDerivationInputs(tx, { table: 'pages', id: originId, sourceId: source }, [{ table: 'pages', id: seed }]));
      const fact = await factFrom(engine, source, { provenance: ORIGIN }, 'world');
      const recall = await grantedToken(engine, [source]);
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded')");
      try {
        expect({ kind: engine.kind, before: (await recall(source, HOLDER)).includes(fact.text) }).toEqual({ kind: engine.kind, before: false });
        await engine.deletePages([ORIGIN], { sourceId: source });
        expect({ kind: engine.kind, after: (await recall(source, HOLDER)).includes(fact.text) }).toEqual({ kind: engine.kind, after: false });
      } finally { await engine.executeRaw("DELETE FROM owner_only_marks WHERE row_table = '*'"); }
      expect({ kind: engine.kind, cleared: (await recall(source, HOLDER)).includes(fact.text) }).toEqual({ kind: engine.kind, cleared: false });
      expect(await ownerRecall(engine, source, HOLDER)).toContain(fact.text);
    }
  }, 240_000);
});
