/**
 * Who can read what gbrain writes with a model.
 *
 * Protects: a saved answer, a drift report, an idea page and an open loop get no label from what they were made from;
 * a label a page or loop already has stays when gbrain writes it again; loop, take and timeline extraction read a page's
 * own text without its facts and takes tables.
 * Fails when: a page or loop somebody closed opens because gbrain wrote it again, or a new one is closed on its own.
 * Seams: injected chat models that repeat what they are given. PGLite in the unit lane; the e2e wrapper reruns the
 * cases on Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { extractTakesFromPages } from '../src/core/extract-takes-from-pages.ts';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { persistSynthesis, runThink } from '../src/core/think/index.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { runLoops } from '../src/commands/loops.ts';
import { persistSavedIdea } from '../src/commands/brainstorm.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { operationsByName } from '../src/core/operations.ts';
import { serializeMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { FENCES, HIDDEN_TAKE_ROW, PRIVATE_ROW, WORLD_PAGE_BODY } from './helpers/world-fence-page.ts';

const DAY = new Date().toISOString().slice(0, 10);
const NOTE = 'notes/launch-review', OPEN_NOTE = 'notes/office-move', MAIL = 'google/threads/launch', ALICE = 'people/alice-example';
const HIDDEN = [PRIVATE_ROW, HIDDEN_TAKE_ROW];
const OPEN_LINE = 'The office move is planned for spring.';

for (const kind of testBackends()) {
  describe(`what a model wrote and who can read it (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let ids: Record<string, number>;
    let sent: string[] = [];
    let respond: (seen: string) => string = () => '{}';
    const home = mkdtempSync(join(tmpdir(), 'gbrain-model-input-'));
    const repeated = (seen: string) => HIDDEN.filter(row => seen.includes(row)).join('. ') || OPEN_LINE;

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'fake-not-used' } });
      __setChatTransportForTests(async (opts: any) => {
        const seen = `${typeof opts.system === 'string' ? opts.system : ''}\n${(opts.messages as Array<{ content: unknown }>).map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')}`;
        sent.push(seen);
        const text = respond(seen);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
          usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } } as never;
      });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }, 120_000);
    afterAll(async () => {
      __setChatTransportForTests(null);
      if (close) await close(); else await engine.disconnect();
      resetGateway();
      rmSync(home, { recursive: true, force: true });
    });
    beforeEach(async () => {
      sent = [];
      await engine.executeRaw('DELETE FROM open_loops');
      await engine.executeRaw('DELETE FROM derivation_inputs');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw('DELETE FROM facts');
      const page = async (slug: string, type: string, text: string, frontmatter: Record<string, unknown> = {}) =>
        Number((await engine.putPage(slug, { type, title: slug, compiled_truth: text, timeline: '', frontmatter }, { sourceId: 'default' })).id);
      ids = { [NOTE]: await page(NOTE, 'note', WORLD_PAGE_BODY), [OPEN_NOTE]: await page(OPEN_NOTE, 'note', `# Office move\n\n${OPEN_LINE}`), [ALICE]: await page(ALICE, 'person', '# Alice'),
        [MAIL]: await page(MAIL, 'email', `# Launch thread\n\nAlice: I will send the checklist on Friday.\n\n${FENCES}\n\nBob: thanks.`, { from: 'alice@example.com', thread_id: 't1', date: `${DAY}T10:00:00Z`, visibility: 'world' }) };
      await engine.addTakesBatch([{ page_id: ids[NOTE]!, row_num: 1, claim: HIDDEN_TAKE_ROW, kind: 'take', holder: 'brain', weight: 0.6 },
        { page_id: ids[OPEN_NOTE]!, row_num: 1, claim: 'The office move saves money', kind: 'take', holder: 'world', weight: 0.6 }]);
    });

    const read = async (op: string, args: Record<string, unknown> = {}) => JSON.stringify(await dispatchToolCall(engine, op, args,
      { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'] }).catch(error => String(error)));
    const ownerRemote = async (op: string) => JSON.stringify(await withCallerAccess({ owner: true, identity: ['member:owner-example'], privateFactSources: ['default'] }, () =>
      operationsByName[op]!.handler({ engine, config: { engine: engine.kind }, sourceId: 'default', remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, {})));
    const others = async (...slugs: string[]) => (await Promise.all([read('open_loops'), read('open_loops', { group_by: 'none' }), read('learned'), read('get_backlinks', { slug: ALICE }), read('get_links', { slug: MAIL }),
      read('search', { query: 'renewal terms launch canaryprivaterow7781 canarytakerow4410' }), ...slugs.map(slug => read('get_page', { slug }))])).join('\n');
    const expectHidden = (text: string) => { for (const row of HIDDEN) expect(text).not.toContain(row); };
    const quiet = async <T>(run: () => Promise<T>, env: Record<string, string> = { GBRAIN_HOME: home }): Promise<{ lines: string; result: T }> => {
      const lines: string[] = [];
      const [log, write] = [console.log, process.stdout.write];
      console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
      process.stdout.write = ((text: string) => { lines.push(String(text)); return true; }) as never;
      try { const result = await withEnv(env, run); return { lines: lines.join('\n'), result }; } finally { console.log = log; process.stdout.write = write; }
    };
    const think = async (question: string, opts: { anchor?: string } = {}) => {
      const result = await runThink(engine, { question, remote: false, sourceId: 'default', ...opts, client: { create: async (request: unknown) => {
        const seen = JSON.stringify(request);
        sent.push(seen);
        return { id: 'x', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          content: [{ type: 'text', text: JSON.stringify({ answer: `${repeated(seen)} [${NOTE}].`, citations: [], gaps: [] }) }] };
      } } as never });
      return (await persistSynthesis(engine, result, { sourceId: 'default' })).slug;
    };

    test('a loop is made from the text around the tables', async () => {
      respond = seen => JSON.stringify({ commitments: [{ direction: 'owed_by_me', text: repeated(seen), quote: 'I will send the checklist on Friday.', counterparty_name: 'Alice Example', counterparty_email: 'alice@example.com', due_iso: null }], decisions_pending: [] });
      await runLoopsExtract(engine, { sourceId: 'default', slug: MAIL, threadId: 't1' });
      expect(sent[0]).toContain('I will send the checklist on Friday.');
      expect(sent[0]).toContain('Bob: thanks.');
      expectHidden(sent.join('\n'));
      expect(await read('open_loops')).toContain(OPEN_LINE);
    }, 60_000);

    test('proposed takes are made from the text around the tables', async () => {
      respond = () => '[]';
      await engine.putPage('writing/launch-essay', { type: 'writing', title: 'Launch essay', compiled_truth: WORLD_PAGE_BODY, timeline: '' }, { sourceId: 'default' });
      await extractTakesFromPages(engine, { bootstrapEnabled: true, dryRun: true, yes: true, maxPages: 5 });
      expect(sent.join('\n')).toContain('clear exit criteria');
      expectHidden(sent.join('\n'));
    }, 60_000);

    /** What a person or the repair sets on a saved page. */
    const mark = async (on: BrainEngine, slug: string, labels: Record<string, unknown>) => {
      await on.executeRaw('UPDATE pages SET frontmatter=frontmatter||$1::text::jsonb WHERE slug=$2', [JSON.stringify(labels), slug]);
    };
    const labels = async (on: BrainEngine, slug: string) => (await on.executeRaw<{ v: unknown }>("SELECT jsonb_build_object('visibility', frontmatter->'visibility', 'readable_by', frontmatter->'readable_by') AS v FROM pages WHERE slug=$1", [slug]))[0]!.v;
    const OPEN = { visibility: null, readable_by: null };
    const PRIVATE = { visibility: 'private', readable_by: null };
    const FOR_BOB = { visibility: null, readable_by: ['bob-example'] };

    test('a drift report has no label of its own and keeps the one its page has', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      await engine.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug: NOTE, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
      const report = async (reasoning: string) => {
        await runPhaseDrift(engine, { dryRun: false, auditPath: join(home, 'audit.jsonl'), judge: async () => ({ drifted: true, confidence: 0.9, reasoning }) });
        const [row] = await engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE slug LIKE 'reports/drift%'");
        expect(row!.body).toContain(reasoning);
        return row!.slug;
      };
      const slug = await report('It moved once');
      expect(await labels(engine, slug)).toEqual(OPEN);
      expect(await read('get_page', { slug })).toContain('It moved once');
      await mark(engine, slug, { visibility: 'private' });
      await report('It moved twice');
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expect(await read('get_page', { slug })).not.toContain('It moved');
      await mark(engine, slug, { visibility: 'world' });
      await report('It moved again');
      expect(await read('get_page', { slug })).toContain('It moved again');
    }, 60_000);

    test('a saved answer has no label of its own and keeps the one its page has, a deleted page too', async () => {
      const slug = await think('launch review', { anchor: NOTE });
      expect(sent.join('\n')).toContain(PRIVATE_ROW);
      expect(await labels(engine, slug)).toEqual(OPEN);
      expect(await read('get_page', { slug })).toContain(PRIVATE_ROW);
      await mark(engine, slug, { visibility: 'private' });
      expect(await think('launch review', { anchor: NOTE })).toBe(slug);
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expectHidden(await others(slug));
      await engine.softDeletePage(slug, { sourceId: 'default' });
      expect(await think('launch review', { anchor: NOTE })).toBe(slug);
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expectHidden(await others(slug));
      await engine.executeRaw("UPDATE pages SET frontmatter=frontmatter-'visibility' WHERE slug=$1", [slug]);
      await mark(engine, slug, { readable_by: ['bob-example'] });
      await think('launch review', { anchor: NOTE });
      expect(await labels(engine, slug)).toEqual(FOR_BOB);
      expectHidden(await others(slug));
    }, 60_000);

    test('an empty readable_by keeps a page closed when gbrain writes it again', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      await engine.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug: NOTE, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
      const writers: Array<() => Promise<string>> = [() => think('launch review', { anchor: NOTE }),
        async () => { await runPhaseDrift(engine, { dryRun: false, auditPath: join(home, 'audit.jsonl'), judge: async () => ({ drifted: true, confidence: 0.9, reasoning: PRIVATE_ROW }) }); return `reports/drift-${DAY}`; },
        async () => { expect((await persistSavedIdea(engine, { slug: 'wiki/ideas/empty', content: idea(PRIVATE_ROW), provenanceVia: 'brainstorm' })).dbSaved).toBe(true); return 'wiki/ideas/empty'; }];
      for (const write of writers) {
        const slug = await write();
        expect(await read('get_page', { slug })).toContain(PRIVATE_ROW);
        await mark(engine, slug, { readable_by: null });
        for (const deleted of [false, true]) {
          if (deleted) await engine.softDeletePage(slug, { sourceId: 'default' });
          expect(await write()).toBe(slug);
          expect([slug, await engine.executeRaw("SELECT deleted_at IS NULL AS live, frontmatter ? 'readable_by' AS has FROM pages WHERE slug=$1", [slug])]).toEqual([slug, [{ live: true, has: true }]]);
          expect([slug, (await read('get_page', { slug })).includes(PRIVATE_ROW)]).toEqual([slug, false]);
        }
      }
    }, 60_000);

    const idea = (text: string) => serializeMarkdown({ question: 'q', source_kind: 'brainstorm' }, text, '', { type: 'note', title: 'Launch ideas', tags: [] });
    test('an idea page keeps the label its page has when a run is resumed', async () => {
      const slug = 'wiki/ideas/launch';
      const save = (text: string) => persistSavedIdea(engine, { slug, content: idea(text), provenanceVia: 'brainstorm' });
      expect((await save('Idea one')).dbSaved).toBe(true);
      expect(await labels(engine, slug)).toEqual(OPEN);
      await mark(engine, slug, { visibility: 'private' });
      expect((await save('Idea two')).dbSaved).toBe(true);
      expect((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toContain('Idea two');
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expect(await read('get_page', { slug })).not.toContain('Idea');
    }, 60_000);

    test('a label set while an idea page is being saved stays, and the save says it did not happen', async () => {
      const slug = 'wiki/ideas/race';
      const save = (text: string) => persistSavedIdea(engine, { slug, content: idea(text), provenanceVia: 'brainstorm' });
      expect((await save('Idea one')).dbSaved).toBe(true);
      const readSnapshot = engine.readPageSnapshot;
      engine.readPageSnapshot = async function (this: BrainEngine, ...args: Parameters<BrainEngine['readPageSnapshot']>) {
        const snapshot = await readSnapshot.apply(this, args);
        engine.readPageSnapshot = readSnapshot;
        await mark(engine, slug, { visibility: 'private' });
        return snapshot;
      } as typeof engine.readPageSnapshot;
      try {
        const saved = await save('Idea two');
        expect(saved.dbSaved).toBe(false);
        expect(saved.dbError).toBeTruthy();
      } finally { engine.readPageSnapshot = readSnapshot; }
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expect((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toContain('Idea one');
      expect((await save('Idea two')).dbSaved).toBe(true);
      expect(await labels(engine, slug)).toEqual(PRIVATE);
    }, 60_000);

    test('a managed brain keeps the labels of a saved answer, a drift report and an idea page', async () => {
      await managedBrain(async ({ engine: managed, ctx }) => {
        const others = async (slug: string) => JSON.stringify(await dispatchToolCall(managed, 'get_page', { slug }, { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'] }).catch(error => String(error)));
        await managed.setConfig('dream.drift.enabled', 'true');
        const answer = (text: string) => persistSynthesis(managed, { question: 'renewal terms', answer: text, citations: [], gaps: [], pagesGathered: 1, takesGathered: 0, graphHits: 0, modelUsed: 'm', rounds: 1, warnings: [],
          synthesisOk: true, taint_refs: [{ table: 'pages', sourceId: 'default', slug: NOTE }] } as never, { sourceId: 'default' }).then(saved => saved.slug);
        const writers: Array<(text: string) => Promise<string>> = [answer,
          async text => {
            await runPhaseDrift(managed, { dryRun: false, auditPath: join(home, 'audit.jsonl'), judge: async () => ({ drifted: true, confidence: 0.9, reasoning: text }) });
            return `reports/drift-${DAY}`;
          },
          async text => { expect((await persistSavedIdea(managed, { slug: 'wiki/ideas/managed', content: idea(text), provenanceVia: 'brainstorm' })).dbSaved).toBe(true); return 'wiki/ideas/managed'; }];
        for (const write of writers) {
          const slug = await write('The first text');
          expect(await others(slug)).toContain('The first text');
          const saved = (await managed.readPageSnapshot(slug, { sourceId: 'default' }))!;
          await operationsByName.put_page!.handler(ctx, { slug, expected_revision: saved.revision, content: serializePageToMarkdown({ ...saved.page, frontmatter: { ...saved.page.frontmatter, visibility: 'private' } }, saved.tags) });
          expect(await write('The second text')).toBe(slug);
          expect((await managed.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toContain('The second text');
          expect([slug, await labels(managed, slug)]).toEqual([slug, PRIVATE]);
          expect(await others(slug)).not.toContain('The second text');
          const closed = (await managed.readPageSnapshot(slug, { sourceId: 'default' }))!;
          const { visibility: _private, ...rest } = closed.page.frontmatter ?? {};
          await operationsByName.put_page!.handler(ctx, { slug, expected_revision: closed.revision, content: serializePageToMarkdown({ ...closed.page, frontmatter: { ...rest, readable_by: null } }, closed.tags) });
          expect(await write('The third text')).toBe(slug);
          expect((await managed.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toContain('The third text');
          expect(await others(slug)).not.toContain('The third text');
        }
      }, { ...(kind === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {}), setup: async ({ engine: managed }) => {
        const page = await managed.putPage(NOTE, { type: 'note', title: 'Launch', compiled_truth: WORLD_PAGE_BODY, timeline: '' }, { sourceId: 'default' });
        await managed.addTakesBatch([{ page_id: page.id, row_num: 1, claim: HIDDEN_TAKE_ROW, kind: 'take', holder: 'brain', weight: 0.6 }]);
        await managed.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug: NOTE, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
      } });
    }, 120_000);

    const loop = (summary: string, quote = '', page_slug = MAIL) => upsertOpenLoop(engine, { sourceId: 'default', dedupKey: `${summary}${quote}`, loopType: 'commitment_owed_by_me', counterpartySlug: ALICE, summary, evidence: [{ page_slug, quote }],
      pageSlug: page_slug, detector: 'llm_extract' } as never).then(row => row.id);

    test('a link written with a loop shows its text only where the page does', async () => {
      await engine.addLink(MAIL, ALICE, `I owe: ${PRIVATE_ROW}`, 'owes_to', 'google-loops', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
      await engine.addLink(MAIL, ALICE, 'I will send the checklist on Friday.', 'awaiting_reply_from', 'google-loops', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
      const text = await others();
      expectHidden(text);
      expect(text).toContain('I will send the checklist on Friday.');
    }, 60_000);

    test('a loop from a private page is the owner\'s only', async () => {
      await engine.putPage('google/threads/closed', { type: 'email', title: 'Closed', compiled_truth: 'Send the contract.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      await loop('I send the closed contract', '', 'google/threads/closed');
      await loop('I send the checklist');
      const text = await others();
      expect(text).toContain('I send the checklist');
      expect(text).not.toContain('closed contract');
      const own = JSON.stringify(await dispatchToolCall(engine, 'open_loops', { group_by: 'none' }, { remote: false, sourceId: 'default' }));
      expect(own).toContain('closed contract');
    }, 60_000);

    test('a loop whose page was deleted or renamed is not shown to others', async () => {
      for (const slug of ['google/threads/deleted', 'google/threads/moved']) {
        await engine.putPage(slug, { type: 'email', title: slug, compiled_truth: 'Send it.', timeline: '' }, { sourceId: 'default' });
        await loop(`I send ${slug}`, '', slug);
      }
      expect(await others()).toContain('I send google/threads/moved');
      await engine.softDeletePage('google/threads/deleted', { sourceId: 'default' });
      await engine.executeRaw("UPDATE pages SET slug='private/moved', frontmatter='{\"visibility\":\"private\"}' WHERE slug='google/threads/moved'");
      const text = await others();
      expect(text).not.toContain('I send google/threads/deleted');
      expect(text).not.toContain('I send google/threads/moved');
      const own = await ownerRemote('open_loops');
      expect(own).toContain('I send google/threads/deleted');
      expect(own).toContain('I send google/threads/moved');
      await engine.putPage('google/threads/bob', { type: 'email', title: 'Bob', compiled_truth: 'Send it.', timeline: '', frontmatter: { readable_by: ['bob-example'] } }, { sourceId: 'default' });
      await loop('I send google/threads/bob', '', 'google/threads/bob');
      expect(await ownerRemote('open_loops')).not.toContain('I send google/threads/bob');
      await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER pages_access_derive_readers');
      try { await engine.executeRaw("UPDATE pages SET page_readers=NULL WHERE slug='google/threads/bob'"); } finally { await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER pages_access_derive_readers'); }
      expect((await engine.executeRaw<{ none: boolean }>("SELECT page_readers IS NULL AS none FROM pages WHERE slug='google/threads/bob'"))[0]!.none).toBe(true);
      expect(await ownerRemote('open_loops')).not.toContain('I send google/threads/bob');
    }, 60_000);

    test('the owner keeps a hidden loop over a remote connection', async () => {
      const id = await loop('I send the hidden notes', '', OPEN_NOTE);
      await quiet(() => runLoops(engine, ['hide', String(id), '--json']));
      expect(await read('open_loops')).not.toContain('I send the hidden notes');
      expect(await ownerRemote('open_loops')).toContain('I send the hidden notes');
    }, 60_000);

    test('hide keeps a loop from others, share shows it again', async () => {
      const id = await loop(`I check: ${PRIVATE_ROW}`);
      expect(await others()).toContain(PRIVATE_ROW);
      expect(JSON.parse((await quiet(() => runLoops(engine, ['hide', String(id), '--json']))).lines)).toMatchObject({ status: 'hidden', changed: true, undo_command: `gbrain loops share ${id}` });
      expectHidden(await others());
      const own = JSON.stringify(await dispatchToolCall(engine, 'open_loops', { group_by: 'none' }, { remote: false, sourceId: 'default' }));
      expect(own).toContain(PRIVATE_ROW);
      expect(own).toContain('owner_only');
      await quiet(() => runLoops(engine, ['share', String(id), '--json']));
      expect(await others()).toContain(PRIVATE_ROW);
      expect((await engine.executeRaw<{ evidence: string }>('SELECT evidence::text AS evidence FROM open_loops WHERE id=$1', [id])).map(row => JSON.parse(row.evidence))).toEqual([[{ page_slug: MAIL, quote: '' }]]);
    }, 120_000);

    test('a hidden loop stays hidden when its thread is read again, until it is shared', async () => {
      const extract = async (text: string) => {
        respond = () => JSON.stringify({ commitments: [{ direction: 'owed_by_me', text, quote: 'I will send the checklist on Friday.', counterparty_name: 'Alice Example', counterparty_email: 'alice@example.com', due_iso: null }], decisions_pending: [] });
        await runLoopsExtract(engine, { sourceId: 'default', slug: MAIL, threadId: 't1' });
        const rows = await engine.executeRaw<{ id: number; summary: string; evidence: string }>('SELECT id, summary, evidence::text AS evidence FROM open_loops');
        expect(rows.map(row => row.summary)).toEqual([text]);
        return { id: String(rows[0]!.id), evidence: JSON.parse(rows[0]!.evidence) as Array<Record<string, unknown>> };
      };
      const { id, evidence } = await extract('I send the checklist');
      expect(await read('open_loops')).toContain('I send the checklist');
      await quiet(() => runLoops(engine, ['hide', id, '--json']));
      for (const text of ['I send the list', 'I send the whole list']) {
        expect(await extract(text)).toEqual({ id, evidence: [...evidence, { owner_only: true }] });
        expect(await read('open_loops')).not.toContain(text);
      }
      await quiet(() => runLoops(engine, ['share', id, '--json']));
      expect((await extract('I send all of it')).evidence).toEqual(evidence);
      expect(await read('open_loops')).toContain('I send all of it');
    }, 60_000);

  });
}
