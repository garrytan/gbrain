/**
 * The same facts on a source that is canonical in Git with the managed writer: they are saved, linked, retired and moved
 * out of the holding page in the database alone, and no commit carries them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { strictFactsOutsideGitEntry } from '../src/commands/doctor/checks/strict-facts-outside-git.ts';
import { insertProposal } from '../src/core/ai/decide/proposals-store.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { parseFactsFenceFor } from '../src/core/facts-fence.ts';
import { moveHeldFacts } from '../src/core/facts/held-fact-move.ts';
import { applyProposalAction } from '../src/core/facts/proposal-supersede.ts';
import { runFactsRelink } from '../src/core/facts/relink.ts';
import { operations } from '../src/core/operations.ts';
import { retireConnectorFacts } from '../src/core/persistence/connector-fact-retirement.ts';
import { git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { googleConfig } from './helpers/connector-fixture.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { initStrictCheckout, strictSource } from './helpers/strict-door-census.ts';

const SLUG = 'people/alice-example', HOLD = 'memory/unattributed';
const CLAIM = 'Alice will send the signed deck by Friday', OLD = 'Alice prefers calls in the morning';

for (const backend of testBackends()) describe(`[${backend}, canonical in Git] facts about a page a connector writes`, () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  beforeAll(async () => { if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase()); }, 60_000);
  afterAll(() => template?.dispose());
  const config = { engine: backend, embedding_disabled: true } as never;
  const page = (visibility: string, extra = '') => `---\ntype: person\ntitle: Alice Example\ngoogle_contact_id: people/c1\nvisibility: ${visibility}\n---\n\nA contact.\n${extra}`;
  interface Strict { engine: BrainEngine; call(name: string, params: Record<string, unknown>, remote?: boolean): Promise<any>; active(fact: string): Promise<boolean[]>; file(slug?: string): string }
  const strict = (run: (b: Strict) => Promise<void>) => () => managedBrain(async ({ engine, ctx, root }) => {
    await strictSource(engine);
    await run({ engine, call: (name, params, remote = false) => operations.find(o => o.name === name)!.handler({ ...ctx, remote }, { request_id: randomUUID(), ...params }) as Promise<any>,
      active: async fact => (await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE fact=$1 ORDER BY id', [fact])).map(row => row.active),
      file: (slug = SLUG) => git(root, 'show', `HEAD:${slug}.md`) });
  }, { ...(template ? { open: () => template!.clone() } : {}), setup: async ({ engine, root }) => {
    initStrictCheckout(root);
    await engine.executeRaw("UPDATE sources SET config=$1::text::jsonb WHERE id='default'", [JSON.stringify(googleConfig)]);
  } });

  test('a connector retires its own, a loose one is linked, and a proposal is accepted and undone', strict(async b => {
    await b.call('put_page', { slug: SLUG, content: page('world') });
    const before = b.file(), save = (fact: string, provenance = 'chat (synthetic)') => b.call('remember', { fact, provenance, entity: SLUG });
    const { id } = await save(CLAIM, 'apple-contacts:contacts-example');
    expect(await retireConnectorFacts(b.engine, 'default', SLUG, { factSource: 'apple-contacts:contacts-example', factIds: [Number(id)], note: 'removed in Apple Contacts' })).toMatchObject({ facts_retired: 1 });
    expect(await b.active(CLAIM)).toEqual([false]);

    const loose = `${SLUG} now runs the weekly review`;
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await b.engine.insertFact({ fact: loose, kind: 'fact', entity_slug: null, visibility: 'world', source: 'sweep:corpus', attributed_to: 'user' }, { source_id: 'default' });
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    expect(await runFactsRelink(b.engine, { sourceId: 'default', config, llm: false })).toMatchObject({ linked: 1 });
    expect(await b.engine.executeRaw('SELECT entity_slug, row_num FROM facts WHERE fact=$1', [loose])).toEqual([{ entity_slug: SLUG, row_num: null }]);

    const older = 'Alice leads research', newer = 'Alice leads design';
    const o = await save(older), n = await save(newer);
    const proposal = await insertProposal(b.engine, { source_id: 'default', sweep_id: 'sweep-example', pair_index: 0, new_fact_id: Number(n.id), old_fact_id: Number(o.id), direction: 'new_supersedes_old',
      p_supersede: 0.8, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'example-model' } as never);
    expect(await applyProposalAction(b.engine, proposal as never, 'accept', config)).toMatchObject({ status: 'accepted' });
    expect([await b.active(older), await b.active(newer)]).toEqual([[false], [true]]);
    expect(await applyProposalAction(b.engine, proposal as never, 'undo', config)).toMatchObject({ status: 'undone' });
    expect([await b.active(older), await b.active(newer)]).toEqual([[true], [true]]);
    expect(b.file()).toBe(before);
  }), 240_000);

  test('a commitment is retired when its loop closes', strict(async b => {
    await b.call('remember', { fact: OLD, provenance: 'chat (synthetic)' }); // The holding page exists, with a file.
    await b.call('put_page', { slug: SLUG, content: page('world') });
    const { id } = await b.call('remember', { fact: CLAIM, provenance: 'email thread (synthetic)', entity: SLUG });
    const [loop] = await b.engine.executeRaw<{ id: number }>(`INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id)
      VALUES ('default', 'loop-example', 'commitment_owed_to_me', 'Signed deck', 'manual', $1) RETURNING id`, [Number(id)]);
    expect(await b.call('loops_close', { id: Number(loop!.id), status: 'done' })).toMatchObject({ fact_expired: true });
    expect([await b.active(CLAIM), await b.active(OLD)]).toEqual([[false], [true]]);
  }), 240_000);

  test('a private page keeps its class when a fact about it is saved, so it can still be opened', strict(async b => {
    await b.call('put_page', { slug: SLUG, content: page('private') });
    await b.call('remember', { fact: CLAIM, provenance: 'chat (synthetic)', entity: SLUG, visibility: 'private' });
    expect(await b.engine.executeRaw('SELECT database_only_reason FROM pages WHERE slug=$1', [SLUG])).toEqual([{ database_only_reason: 'private' }]);
    const { revision } = (await b.engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
    await b.call('put_page', { slug: SLUG, content: page('world', 'More.\n'), expected_revision: revision });
    expect(b.file()).toContain('More.');
    expect(b.file()).not.toContain(CLAIM);
    expect(await b.active(CLAIM)).toEqual([true]);
  }), 240_000);

  test('one held for a page moves into the database when a connector writes that page, also under a bare name', strict(async b => {
    const named = 'Alice prefers tea';
    expect(await b.call('remember', { fact: CLAIM, entity: SLUG, provenance: 'chat (synthetic)' })).toMatchObject({ page: HOLD, write_through: { held_for: SLUG } });
    const bare = await b.call('remember', { fact: named, entity: 'Alice Example', provenance: 'chat (synthetic)' });
    expect(bare).toMatchObject({ page: HOLD, entity_slug: 'alice-example' });
    await b.call('put_page', { slug: SLUG, content: page('world') });
    const before = b.file();
    const result = await runExtractFacts(b.engine, { sourceId: 'default' });
    expect(result.heldFactsMoved).toBe(2);
    expect(result.warnings.filter(w => w.startsWith('HELD_'))).toEqual([]);
    for (const fact of [CLAIM, named]) {
      expect(await b.engine.executeRaw('SELECT entity_slug, source_markdown_slug, row_num FROM facts WHERE fact=$1 AND expired_at IS NULL', [fact])).toEqual([{ entity_slug: SLUG, source_markdown_slug: null, row_num: null }]);
      expect(parseFactsFenceFor(b.file(HOLD), { slug: HOLD }).facts.filter(f => f.claim === fact && f.active)).toEqual([]);
      expect(JSON.stringify(await b.call('recall', { entity: SLUG }))).toContain(fact);
    }
    expect(b.file()).toBe(before);
    expect((await runExtractFacts(b.engine, { sourceId: 'default' })).heldFactsMoved).toBeUndefined();
    expect(await b.engine.executeRaw('SELECT count(*)::int AS n FROM facts WHERE expired_at IS NULL')).toEqual([{ n: 2 }]);
    expect(await strictFactsOutsideGitEntry.run({ engine: b.engine, progress: { heartbeat() {} }, args: [] } as never)).toMatchObject([{ name: 'strict_facts_outside_git', status: 'ok' }]);
  }), 240_000);

  test('the holding page is still published when the page a fact moves to has no file', strict(async b => {
    const thread = 'gmail/thread-example';
    await b.call('remember', { fact: OLD, provenance: 'chat (synthetic)' });
    await b.call('remember', { fact: CLAIM, entity: thread, provenance: 'chat (synthetic)' });
    await settleManagedGitEffects(b.engine);
    expect(b.file(HOLD)).toContain(CLAIM);
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await b.engine.putPage(thread, { title: 'Thread', type: 'email', compiled_truth: 'A made-up thread.', frontmatter: { thread_id: 'thread-example' } }, { sourceId: 'default' });
    await b.engine.executeRaw("UPDATE pages SET source_path=NULL, database_only_reason='unbound_source' WHERE slug=$1", [thread]);
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    expect(await moveHeldFacts(b.engine, 'default')).toMatchObject({ moved: 1, unmovable: [], write_errors: 0 });
    await settleManagedGitEffects(b.engine);
    expect(parseFactsFenceFor(b.file(HOLD), { slug: HOLD }).facts.filter(f => f.active).map(f => f.claim)).toEqual([OLD]);
    expect(await b.engine.executeRaw('SELECT entity_slug, row_num FROM facts WHERE fact=$1 AND expired_at IS NULL', [CLAIM])).toEqual([{ entity_slug: thread, row_num: null }]);
  }), 240_000);

  test('one held for a page that turns out private, or that a rule closes, leaves the page everyone reads', strict(async b => {
    await b.call('remember', { fact: CLAIM, entity: SLUG, provenance: 'chat (synthetic)', visibility: 'world' });
    await b.call('put_page', { slug: SLUG, content: page('private') });
    expect((await runExtractFacts(b.engine, { sourceId: 'default' })).heldFactsMoved).toBe(1);
    expect(b.file(HOLD)).not.toContain(CLAIM);
    expect(await b.engine.executeRaw("SELECT 1 FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1 AND v.compiled_truth LIKE '%' || $2 || '%'", [HOLD, CLAIM])).toEqual([]);
    expect(JSON.stringify(await b.call('recall', { entity: SLUG }, true))).not.toContain(CLAIM);
    expect(JSON.stringify(await b.call('recall', { entity: SLUG }))).toContain(CLAIM);

    const other = 'people/bob-example', ruled = 'Bob will bring the contract';
    await b.call('remember', { fact: ruled, entity: other, provenance: 'chat (synthetic)', visibility: 'world' });
    await b.call('put_page', { slug: other, content: page('world').replaceAll('Alice', 'Bob').replace('people/c1', 'people/c2') });
    await proposeRevision(b.engine, 'default', [{ id: 'people', prefix: 'people/', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
    expect(await moveHeldFacts(b.engine, 'default')).toMatchObject({ moved: 1, unmovable: [] });
    expect(b.file(HOLD)).not.toContain(ruled);
    expect(JSON.stringify(await b.call('recall', { entity: other }, true))).not.toContain(ruled);
  }), 240_000);
});
