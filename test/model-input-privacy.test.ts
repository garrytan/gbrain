/**
 * What gbrain writes with a model, and who can read it.
 *
 * Protects: a saved result is never readable by someone who may not read a row it was made from; results of earlier
 * versions are listed by the repair, hidden by its apply and shown again by the undo; a label a page or loop already
 * has stays when gbrain writes it again; every step that calls a chat model has a rule in CALLERS.
 * Fails when: another reader gets a private fact or someone else's take from a loop, a link, a synthesis, a drift report
 * or an idea page; when a result made from open rows only is hidden; when a new step calls a model without a rule.
 * Seams: injected chat models that repeat what they are given. PGLite in the unit lane; the e2e wrapper reruns the
 * database cases on Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { extractTakesFromPages } from '../src/core/extract-takes-from-pages.ts';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { persistSynthesis, runThink } from '../src/core/think/index.ts';
import { buildBrainstormFrontmatterObject, runBrainstorm } from '../src/core/brainstorm/orchestrator.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { persistSavedIdea } from '../src/commands/brainstorm.ts';
import { runLoops } from '../src/commands/loops.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { atomFenceRowsCheck } from '../src/commands/doctor/checks/atom-fence-rows.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withLocalScope } from '../src/core/engine-scope.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { operationsByName } from '../src/core/operations.ts';
import { serializeMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { quotesHiddenRows, readsHiddenInput } from '../src/core/trust/hidden-inputs.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { FENCES, HIDDEN_TAKE_ROW, PRIVATE_ROW, WORLD_PAGE_BODY, WORLD_ROW } from './helpers/world-fence-page.ts';

const OWN_TEXT = "reads a page's own text without its facts and takes tables";
const WORLD_TEXT = 'reads a page as a world reader sees it';
const HIDES = 'saves its page as private when it read a hidden row';
const KEEPS_CLASS = 'stores its answer as private as what it read';
const OWNER = "the owner's own tool, shows its answer to the person who ran it";
const ON_ROW = 'stores its answer on the row it read, which keeps its readers';
const CONVERSATIONS = 'reads conversations';
const NO_PAGE = 'reads no page, or gives back a label or score only';
const HANDED = 'gets its text from a caller in this list or from the page it writes back to';

/** Every file outside src/core/ai that calls a chat model. A new one needs a rule here: who may read what it writes? */
const CALLERS: Record<string, string> = {
  'src/core/chronicle/extract-events.ts': OWN_TEXT,
  'src/core/google/loops-extract.ts': OWN_TEXT,
  'src/core/extract-takes-from-pages.ts': OWN_TEXT,
  'src/core/cycle/propose-takes.ts': WORLD_TEXT,
  'src/core/cycle/drift.ts': HIDES,
  'src/core/think/index.ts': HIDES,
  'src/core/brainstorm/orchestrator.ts': HIDES,
  'src/core/cycle/extract-atoms.ts': KEEPS_CLASS,
  'src/core/cycle/synthesize-concepts.ts': KEEPS_CLASS,
  'src/core/cycle/synthesize.ts': CONVERSATIONS,
  'src/core/questions/refresh.ts': KEEPS_CLASS,
  'src/commands/enrich.ts': KEEPS_CLASS,
  'src/core/facts/extract.ts': HANDED,
  'src/core/page-summary.ts': HANDED,
  'src/core/content-repair/llm.ts': HANDED,
  'src/core/fence-repair/llm.ts': HANDED,
  'src/core/fence-repair/llm-tail.ts': HANDED,
  'src/core/conversation-parser/llm-base.ts': HANDED,
  'src/core/think/compose-cards.ts': HANDED,
  'src/core/brainstorm/judges.ts': HANDED,
  'src/core/facts/relink-model.ts': NO_PAGE,
  'src/core/facts/slot-tagging.ts': NO_PAGE,
  'src/core/people/synthesize.ts': NO_PAGE,
  'src/core/search/llm-intent.ts': NO_PAGE,
  'src/core/calibration/voice-gate.ts': NO_PAGE,
  'src/core/cycle/calibration-profile.ts': NO_PAGE,
  'src/core/cycle/edge-contradictions.ts': NO_PAGE,
  'src/core/cycle/grade-takes.ts': ON_ROW,
  'src/core/eval-contradictions/judge.ts': OWNER,
  'src/commands/models.ts': NO_PAGE,
  'src/commands/providers.ts': NO_PAGE,
  'src/core/minions/handlers/subagent.ts': OWNER,
  'src/core/minions/handlers/subagent-oneshot.ts': OWNER,
  'src/core/cross-modal-eval/runner.ts': OWNER,
  'src/core/takes-quality-eval/runner.ts': OWNER,
  'src/core/skillopt/bootstrap-benchmark.ts': OWNER,
  'src/core/skillopt/efficient-skill.ts': OWNER,
  'src/core/skillopt/reflect.ts': OWNER,
  'src/core/skillopt/rollout.ts': OWNER,
  'src/core/skillopt/score.ts': OWNER,
  'src/commands/notability-eval.ts': OWNER,
  'src/commands/eval-longmemeval.ts': OWNER,
  'src/eval/longmemeval/gateway-client.ts': OWNER,
};
/** The function a file with this rule has to call. */
const APPLIES: Record<string, string> = { [OWN_TEXT]: 'stripProtectedFencesForLlmExtraction(', [WORLD_TEXT]: 'publicBody(', [HIDES]: 'readsHiddenInput(' };

test('every step that calls a chat model has a rule about who may read its answer', () => {
  const gateway = /import\s*\{([^{}]*)\}\s*from\s*'[^']*ai\/gateway(?:\.ts)?'|\{([^{}]*)\}\s*=\s*await import\('[^']*ai\/gateway(?:\.ts)?'\)|\(await import\('[^']*ai\/gateway(?:\.ts)?'\)\)\.(\w+)|(import\s*\*\s*as\s+\w+\s+from\s*'[^']*ai\/gateway(?:\.ts)?')/g;
  const root = join(import.meta.dir, '..');
  const callers = new Map<string, string>();
  for (const entry of readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })) {
    const file = `src/${entry.replaceAll('\\', '/')}`;
    if (!file.endsWith('.ts') || file.startsWith('src/core/ai/')) continue;
    // test-reads-source-ok[structural]: every caller of a chat model has to name its rule, also one that no test runs.
    const text = readFileSync(join(root, file), 'utf8');
    for (const [, named, lazy, member, everything] of text.matchAll(gateway)) {
      if (everything || /(?<!type )\b(chat|chatOnBatchLane|toolLoop)\b/.test(named ?? lazy ?? member ?? '')) callers.set(file, text);
    }
  }
  expect([...callers.keys()].filter(file => !(file in CALLERS)).sort()).toEqual([]);
  expect(Object.keys(CALLERS).filter(file => !callers.has(file)).sort()).toEqual([]);
  for (const [file, rule] of Object.entries(CALLERS)) {
    if (APPLIES[rule]) expect([file, callers.get(file)!.includes(APPLIES[rule])]).toEqual([file, true]);
  }
});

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
    const visibility = async (slug: string) => (await engine.executeRaw<{ v: string | null }>("SELECT frontmatter->>'visibility' AS v FROM pages WHERE slug=$1", [slug]))[0]?.v;
    const quiet = async <T>(run: () => Promise<T>, env: Record<string, string> = { GBRAIN_HOME: home }): Promise<{ lines: string; result: T }> => {
      const lines: string[] = [];
      const [log, write] = [console.log, process.stdout.write];
      console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
      process.stdout.write = ((text: string) => { lines.push(String(text)); return true; }) as never;
      try { const result = await withEnv(env, run); return { lines: lines.join('\n'), result }; } finally { console.log = log; process.stdout.write = write; }
    };
    const repair = async (...args: string[]) => JSON.parse((await quiet(() => runRepairCommand(engine, ['atom-fence-rows', '--source', 'default', ...args, '--json']))).lines).results[0] as {
      listing?: Array<{ item: string; detail: string }>; apply_command: string; applied: number; residuals: Record<string, number>; details?: Record<string, unknown> };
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

    test('a drift report about a hidden take is private, one about an open take is not', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      const report = async (slug: string, event?: string) => {
        await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'reports/drift%'");
        await engine.executeRaw('DELETE FROM timeline_entries');
        await engine.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
        if (event) await engine.executeRaw('UPDATE timeline_entries SET event_page_id=(SELECT id FROM pages WHERE slug=$1) WHERE summary=$2', [event, 'Reviewed a']);
        await runPhaseDrift(engine, { dryRun: false, auditPath: join(home, 'audit.jsonl'), judge: async () => ({ drifted: true, confidence: 0.9, reasoning: 'It moved' }) });
        return (await engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE slug LIKE 'reports/drift%'"))[0]!;
      };
      const hidden = await report(NOTE);
      expect(hidden.body).toContain(HIDDEN_TAKE_ROW);
      expectHidden(await others(hidden.slug));
      expect(await visibility(hidden.slug)).toBe('private');
      await engine.putPage('life/events/closed-1', { type: 'event', title: 'Closed', compiled_truth: 'Closed.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      const open = await report(OPEN_NOTE);
      expect(await visibility(open.slug)).toBeNull();
      expect(await read('get_page', { slug: open.slug })).toContain('The office move saves money');
      expect((await report(OPEN_NOTE, 'life/events/closed-1')).body).toContain('The office move saves money');
      expect(await visibility(open.slug)).toBe('private');
    }, 60_000);

    test('a world fact about a closed page counts as hidden', async () => {
      await engine.putPage('people/bob-example', { type: 'person', title: 'Bob', compiled_truth: 'Bob.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      const fact = async (entity: string) => Number((await engine.executeRaw<{ id: number }>("INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,source) VALUES('default',$1,$2,'fact','world','test') RETURNING id", [entity, `About ${entity}`]))[0]!.id);
      expect(await readsHiddenInput(engine, [{ table: 'facts', id: await fact('people/bob-example') }], 'default')).toBe(true);
      expect(await readsHiddenInput(engine, [{ table: 'facts', id: await fact(ALICE) }], 'default')).toBe(false);
    }, 60_000);

    test('open rows stay open next to a source only the owner reads', async () => {
      await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('owner-example','owner-example','{"owner_only":true}') ON CONFLICT DO NOTHING`);
      try {
        const saved = await engine.putPage('synthesis/open', { type: 'synthesis', title: 'Open', compiled_truth: OPEN_LINE, timeline: '', frontmatter: { takes_gathered: 1 } }, { sourceId: 'default' });
        await engine.executeRaw("INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id) VALUES('pages',$1,'pages',$2,'default')", [String(saved.id), String(ids[OPEN_NOTE])]);
        const other = await engine.putPage('chats/one', { type: 'note', title: 'One', compiled_truth: 'One', timeline: '' }, { sourceId: 'owner-example' });
        const hidden = (id: number, sourceId: string) => withLocalScope(() => readsHiddenInput(engine, [{ table: 'pages', id }], sourceId));
        expect(await hidden(ids[OPEN_NOTE]!, 'default')).toBe(false);
        expect(await withCallerAccess({ owner: true }, () => hidden(Number(other.id), 'owner-example'))).toBe(true);
        expect((await withLocalScope(() => atomFenceRowsCheck(engine, ['default']))).details).toMatchObject({ count: 0 });
      } finally {
        await engine.executeRaw("DELETE FROM pages WHERE source_id='owner-example'");
        await engine.executeRaw("DELETE FROM sources WHERE id='owner-example'");
      }
    }, 60_000);

    test('a passage counts when it holds a hidden row, whole or cut, and not for its open text', async () => {
      const quotes = (text: string) => quotesHiddenRows(engine, [ids[NOTE]!, ids[OPEN_NOTE]!], text);
      expect(await quotes(`| 2 | ${PRIVATE_ROW} | fact |`)).toBe(true);
      expect(await quotes(`Terms: ${PRIVATE_ROW.slice(20)}`)).toBe(true);
      expect(await quotes(`| 1 | ${WORLD_ROW} | fact | and every launch against clear exit criteria`)).toBe(false);
      await engine.executeRaw("INSERT INTO facts(source_id,entity_slug,source_markdown_slug,row_num,fact,kind,visibility,source) VALUES('default',$1,$1,1,$2,'fact','private','test')", [NOTE, WORLD_ROW]);
      expect(await quotes(`| 1 | ${WORLD_ROW} | fact |`)).toBe(true);
    }, 60_000);

    test('a passage counts for a forgotten row, an escaped one, a short one and a table that does not parse', async () => {
      const table = (rows: string) => `# Terms\n\nThe terms are open.\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n${rows}\n<!--- gbrain:facts:end -->\n`;
      const row = (n: number, claim: string, visibility: string, context = '') => `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium | 2026-01-01 |  | test | ${context} |`;
      const quotes = async (body: string, text: true | string) => {
        const { id } = await engine.putPage('notes/terms', { type: 'note', title: 'Terms', compiled_truth: body, timeline: '' }, { sourceId: 'default' });
        return quotesHiddenRows(engine, [Number(id)], text);
      };
      const open = row(1, 'The office opens at nine every day', 'world');
      expect(await quotes(table(open), open)).toBe(false);
      expect(await quotes(table(open), true)).toBe(false);
      const forgotten = row(2, '~~The office closes for good in the coming spring~~', 'world', 'forgotten: asked to');
      expect(await quotes(table(`${open}\n${forgotten}`), forgotten)).toBe(true);
      expect(await quotes(table(`${open}\n${forgotten}`), true)).toBe(true);
      const escaped = row(2, 'Tier A \\| 500 a<br>year', 'private');
      expect(await quotes(table(`${open}\n${escaped}`), escaped)).toBe(true);
      const short = row(2, 'Moves in May', 'private');
      expect(await quotes(table(`${open}\n${short}`), short)).toBe(true);
      expect(await quotes(table(`${open}\n${short}`), open)).toBe(false);
      const broken = row(2, 'The lease ends early in the coming year', 'secret');
      expect(await quotes(table(`${open}\n${broken}`), broken)).toBe(true);
      expect(await quotes(`${table(open).split('<!--- gbrain:facts:end')[0]}\nThe lease ends early in the coming year.`, 'the lease ends early in the coming year')).toBe(true);
      expect(await quotes(table(`${open}\n${broken}`), 'The terms are open.')).toBe(false);
      expect(await quotes(table(`${open}\n${broken}`), row(1, 'Another page says that lunch is at noon', 'world'))).toBe(false);
      expect(await quotes(table(open.replaceAll(' | ', '|')), true)).toBe(false);
      expect(await quotes(table(`${open}\n${row(2, 'Moves in May', 'private')}`), row(2, 'Moves in May', 'private').replaceAll(' | ', '|'))).toBe(true);
      const split = row(2, 'Tier A | 500 a year for the example customer', 'private');
      expect(await quotes(table(`${open}\n${split}`), '500 a year for the example customer | fact')).toBe(true);
      const takes = (rows: string) => `# Terms\n\nThe terms are open.\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n${rows}\n<!--- gbrain:takes:end -->\n`;
      const shared = '| 1 | The office is worth its rent today | take | world | 0.7 | 2026-01 | test |';
      expect(await quotes(takes(shared), true)).toBe(false);
      expect(await quotes(takes(`${shared}\n| 2 | ~~(removed)~~ | fact | brain | 0 |  | removed |`), true)).toBe(false);
      for (const line of ['| 2 | The owner wants to sell it next year | take | brain |', '| two | The owner wants to sell it next year | take | brain | 0.7 | 2026-01 | test |',
        `| 2 | ~~(removed)~~ | fact | brain | 0 |  | removed |\n| 2 | The owner wants to sell it next year | take | brain | 0.7 | 2026-01 | test |`, '<!-- The owner wants to sell it next year -->',
        '| 2 | The owner wants to sell it next year | guess | brain | 0.7 | 2026-01 | test |', '| 1 | The owner wants to sell it next year | take | brain | 0.7 | 2026-01 | test |', 'The owner wants to sell it next year']) {
        expect(await quotes(takes(`${shared}\n${line}`), line)).toBe(true);
        expect(await quotes(takes(`${shared}\n${line}`), 'the owner wants to sell it next')).toBe(true);
        expect(await quotes(takes(`${shared}\n${line}`), true)).toBe(true);
        expect(await quotes(takes(`${shared}\n${line}`), shared)).toBe(false);
      }
    }, 60_000);

    test('a page stored in segments counts when it holds a fence', async () => {
      const segmented = (flags: string) => engine.transaction(async tx => {
        await tx.executeRaw("UPDATE pages SET body_storage='segmented', compiled_truth=NULL, timeline=NULL, body_bytes=128, body_generation=2, body_flags=$2::text::jsonb WHERE id=$1", [ids[NOTE]!, flags]);
        throw Object.assign(new Error('undo'), { counts: await quotesHiddenRows(tx, [ids[NOTE]!], `| 2 | ${PRIVATE_ROW}`) });
      }).catch(error => (error as { counts?: boolean }).counts);
      expect(await segmented('{"has_protected":true}')).toBe(true);
      expect(await segmented('{}')).toBe(true);
      expect(await segmented('{"has_protected":false}')).toBe(false);
    }, 60_000);

    test('a saved synthesis is private when a hidden take or a whole page went in, and open otherwise', async () => {
      const fromTake = await think('move the launch Acme-example');
      expect(sent.join('\n')).toContain(HIDDEN_TAKE_ROW);
      expect(await visibility(fromTake)).toBe('private');
      expectHidden(await others(fromTake));
      sent = [];
      await engine.executeRaw('DELETE FROM takes');
      const fromPage = await think('launch review', { anchor: NOTE });
      expect(sent.join('\n')).toContain(PRIVATE_ROW);
      expect(await visibility(fromPage)).toBe('private');
      const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [NOTE]);
      await engine.transaction(async tx => {
        await tx.executeRaw("UPDATE pages SET body_storage='segmented', compiled_truth=NULL, timeline=NULL, body_bytes=128, body_generation=2 WHERE id=$1", [page!.id]);
        expect(await readsHiddenInput(tx, [{ table: 'pages', id: Number(page!.id) }], 'default', { rawPages: true })).toBe(true);
        throw new Error('undo');
      }).catch(error => { if (!String(error).includes('undo')) throw error; });
      const open = await think('office move spring');
      expect(await visibility(open)).toBeNull();
      expect(await read('get_page', { slug: open })).toContain(OPEN_LINE);
    }, 60_000);

    test('an idea page follows the pages it was made from', () => {
      const result = { profile_label: 'brainstorm', question: 'q', ideas: [], close_set: [], far_set: [], active_bias_tags: null, short_of_target: false, judge_failed: false, cost: { actual_usd: 0 } } as unknown as Awaited<ReturnType<typeof runBrainstorm>>;
      expect(buildBrainstormFrontmatterObject({ ...result, reads_hidden: true }).visibility).toBe('private');
      expect(buildBrainstormFrontmatterObject({ ...result, reads_hidden: false }).visibility).toBeUndefined();
    });

    /** What a person or the repair sets on a saved page. */
    const mark = async (on: BrainEngine, slug: string, labels: Record<string, unknown>) => {
      await on.executeRaw('UPDATE pages SET frontmatter=frontmatter||$1::text::jsonb WHERE slug=$2', [JSON.stringify(labels), slug]);
    };
    const labels = async (on: BrainEngine, slug: string) => (await on.executeRaw<{ v: unknown }>("SELECT jsonb_build_object('visibility', frontmatter->'visibility', 'readable_by', frontmatter->'readable_by') AS v FROM pages WHERE slug=$1", [slug]))[0]!.v;
    const OPEN = { visibility: null, readable_by: null };
    const PRIVATE = { visibility: 'private', readable_by: null };
    const FOR_BOB = { visibility: null, readable_by: ['bob-example'] };

    test('a drift report about open rows has no label of its own and keeps the one its page has', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      await engine.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug: OPEN_NOTE, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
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

    test('a saved answer from open pages has no label of its own and keeps the one its page has, a deleted page too', async () => {
      const slug = await think('office move spring');
      expect(await labels(engine, slug)).toEqual(OPEN);
      expect(await read('get_page', { slug })).toContain(OPEN_LINE);
      await mark(engine, slug, { visibility: 'private' });
      expect(await think('office move spring')).toBe(slug);
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expect(await read('get_page', { slug })).not.toContain(OPEN_LINE);
      await engine.softDeletePage(slug, { sourceId: 'default' });
      expect(await think('office move spring')).toBe(slug);
      expect(await labels(engine, slug)).toEqual(PRIVATE);
      expect(await read('get_page', { slug })).not.toContain(OPEN_LINE);
      await engine.executeRaw("UPDATE pages SET frontmatter=frontmatter-'visibility' WHERE slug=$1", [slug]);
      await mark(engine, slug, { readable_by: ['bob-example'] });
      await think('office move spring');
      expect(await labels(engine, slug)).toEqual(FOR_BOB);
      expect(await read('get_page', { slug })).not.toContain(OPEN_LINE);
    }, 60_000);

    test('an empty readable_by keeps a page closed when gbrain writes it again', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      await engine.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug: OPEN_NOTE, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
      const writers: Array<() => Promise<string>> = [() => think('office move spring'),
        async () => { await runPhaseDrift(engine, { dryRun: false, auditPath: join(home, 'audit.jsonl'), judge: async () => ({ drifted: true, confidence: 0.9, reasoning: OPEN_LINE }) }); return `reports/drift-${DAY}`; },
        async () => { expect((await persistSavedIdea(engine, { slug: 'wiki/ideas/empty', content: idea(OPEN_LINE), provenanceVia: 'brainstorm' })).dbSaved).toBe(true); return 'wiki/ideas/empty'; }];
      for (const write of writers) {
        const slug = await write();
        expect(await read('get_page', { slug })).toContain(OPEN_LINE);
        await mark(engine, slug, { readable_by: null });
        for (const deleted of [false, true]) {
          if (deleted) await engine.softDeletePage(slug, { sourceId: 'default' });
          expect(await write()).toBe(slug);
          expect([slug, await engine.executeRaw("SELECT deleted_at IS NULL AS live, frontmatter ? 'readable_by' AS has FROM pages WHERE slug=$1", [slug])]).toEqual([slug, [{ live: true, has: true }]]);
          expect([slug, (await read('get_page', { slug })).includes(OPEN_LINE)]).toEqual([slug, false]);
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
        await managed.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'The launch is ready', kind: 'take', holder: 'world', weight: 0.6 }]);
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

    test('older loops: doctor counts them, the repair lists and hides them, share undoes it', async () => {
      const whole = await loop(`I check: ${PRIVATE_ROW}`);
      const part = await loop('I tell Acme about the date', HIDDEN_TAKE_ROW.slice(14));
      const reworded = await loop('I look at the renewal');
      await loop('I send the notes', '', OPEN_NOTE);
      expect(await others()).toContain(PRIVATE_ROW);
      const finding = await atomFenceRowsCheck(engine, ['default']);
      expect(finding.status).toBe('warn');
      expect(finding.details).toMatchObject({ count: 2, events_unmatched: 1 });
      expectHidden(JSON.stringify(finding));

      const preview = await repair();
      expect(preview.listing!.map(({ item, detail }) => ({ item, detail }))).toEqual([
        { item: `default:loop#${whole}`, detail: `source page ${MAIL}: facts row 2` }, { item: `default:loop#${part}`, detail: `source page ${MAIL}: takes row 1` }]);
      expect(preview.details!.events_unmatched).toEqual([{ event: `default:loop#${reworded}`, source_page: MAIL }]);
      expectHidden(JSON.stringify(preview));
      expect(await others()).toContain(PRIVATE_ROW);
      expect((await repair('--apply', '--expect', preview.apply_command.match(/--expect ([0-9a-f]+)/)![1]!)).applied).toBe(2);

      const after = await others();
      expectHidden(after);
      for (const text of ['I look at the renewal', 'I send the notes']) expect(after).toContain(text);
      expect(after).not.toContain('I tell Acme about the date');
      expect((await atomFenceRowsCheck(engine, ['default'])).status).toBe('ok');
      const own = JSON.stringify(await dispatchToolCall(engine, 'open_loops', { group_by: 'none' }, { remote: false, sourceId: 'default' }));
      expect(own).toContain(PRIVATE_ROW);
      expect(own).toContain('owner_only');

      await quiet(() => runLoops(engine, ['share', String(whole), '--json']));
      expect(await others()).toContain(PRIVATE_ROW);
      expect(JSON.parse((await quiet(() => runLoops(engine, ['hide', String(whole), '--json']))).lines)).toMatchObject({ status: 'hidden', changed: true, undo_command: `gbrain loops share ${whole}` });
      expectHidden(await others());
      const [{ evidence }] = await engine.executeRaw<{ evidence: string }>('SELECT evidence::text AS evidence FROM open_loops WHERE id=$1', [whole]) as [{ evidence: string }];
      expect(JSON.parse(evidence)).toEqual([{ page_slug: MAIL, quote: '' }, { owner_only: true }]);
    }, 120_000);

    test('the repair keeps a loop that was written anew after its check', async () => {
      const id = await loop(`I check: ${PRIVATE_ROW}`);
      const { apply_command } = await repair();
      const run = engine.executeRaw;
      engine.executeRaw = async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        if (args[0].includes('UPDATE open_loops l SET evidence') && args[1]?.[0] === id) await run.call(this, "UPDATE open_loops SET summary='I send the checklist' WHERE id=$1", [id]);
        return run.apply(this, args);
      } as typeof engine.executeRaw;
      try {
        expect((await repair('--apply', '--expect', apply_command.match(/--expect ([0-9a-f]+)/)![1]!)).applied).toBe(0);
      } finally { engine.executeRaw = run; }
      expect(await read('open_loops')).toContain('I send the checklist');
    }, 60_000);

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

    test('older syntheses, drift reports and idea pages are listed by what they were made from', async () => {
      const [hiddenTake, openTake] = (await engine.executeRaw<{ id: number }>('SELECT id FROM takes ORDER BY page_id')).map(row => Number(row.id));
      const saved = async (slug: string, text: string, frontmatter: Record<string, unknown>, inputs: Array<[string, number]>) => {
        const page = await engine.putPage(slug, { type: 'takes_gathered' in frontmatter ? 'synthesis' : 'note', title: slug, compiled_truth: text, timeline: '', frontmatter }, { sourceId: 'default' });
        for (const [table, id] of inputs) await engine.executeRaw("INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id) VALUES('pages',$1,$2,$3,'default')", [String(page.id), table, String(id)]);
      };
      await saved('synthesis/take', `Moves: ${HIDDEN_TAKE_ROW}`, { takes_gathered: 1 }, [['takes', hiddenTake!]]);
      await saved('synthesis/page', `Terms: ${PRIVATE_ROW}`, { takes_gathered: 0 }, [['pages', ids[NOTE]!]]);
      await saved('synthesis/open', `Ships: ${WORLD_ROW}`, { takes_gathered: 1 }, [['pages', ids[NOTE]!], ['takes', openTake!]]);
      await saved('synthesis/gone', 'Something', { takes_gathered: 1 }, [['takes', 999_999]]);
      await saved('reports/drift-2026-01-01', `Drifted: ${HIDDEN_TAKE_ROW}`, { report_type: 'drift' }, [['takes', hiddenTake!]]);
      await saved('wiki/ideas/launch', `Idea: ${PRIVATE_ROW}`, { close_slugs: [NOTE], far_slugs: [OPEN_NOTE] }, []);
      await saved('wiki/ideas/reworded', 'Idea: the renewal terms of a source', { close_slugs: [NOTE], far_slugs: [] }, []);
      await saved('wiki/ideas/moved', 'Idea: something', { close_slugs: [OPEN_NOTE, 'notes/renamed-since'], far_slugs: [] }, []);
      await saved('synthesis/again', `First: ${PRIVATE_ROW}`, { takes_gathered: 1 }, [['pages', ids[NOTE]!]]);
      await engine.createVersion('synthesis/again', { sourceId: 'default' });
      await engine.putPage('synthesis/again', { type: 'synthesis', title: 'synthesis/again', compiled_truth: 'Second: nothing new', timeline: '', frontmatter: { takes_gathered: 1 } }, { sourceId: 'default' });
      const all = ['synthesis/take', 'synthesis/page', 'synthesis/open', 'synthesis/gone', 'reports/drift-2026-01-01', 'wiki/ideas/launch'];
      expect(await others(...all)).toContain(PRIVATE_ROW);

      expect((await atomFenceRowsCheck(engine, ['default'])).details).toMatchObject({ count: 5, events_unmatched: 4 });
      const preview = await repair();
      expect(preview.listing!.map(({ item, detail }) => ({ item, detail }))).toEqual([
        { item: 'default:synthesis/take', detail: `written from takes #${hiddenTake}` }, { item: 'default:synthesis/page', detail: `written from pages #${ids[NOTE]}` },
        { item: 'default:reports/drift-2026-01-01', detail: `written from takes #${hiddenTake}` }, { item: 'default:wiki/ideas/launch', detail: `written from pages #${ids[NOTE]}` },
        { item: 'default:synthesis/again', detail: `written from pages #${ids[NOTE]}` }]);
      expect((preview.details!.events_unmatched as Array<{ event: string }>).map(e => e.event)).toEqual(['synthesis/open', 'synthesis/gone', 'wiki/ideas/reworded', 'wiki/ideas/moved'].map(slug => `default:${slug}`));
      expect(await read('get_versions', { slug: 'synthesis/again', include_body: true })).toContain(PRIVATE_ROW);
      expect((await repair('--apply', '--expect', preview.apply_command.match(/--expect ([0-9a-f]+)/)![1]!)).applied).toBe(5);
      expectHidden(await read('get_versions', { slug: 'synthesis/again', include_body: true }));
      const after = await others(...all);
      expectHidden(after);
      expect(after).toContain(WORLD_ROW);
      expect((await atomFenceRowsCheck(engine, ['default'])).status).toBe('ok');
    }, 120_000);

    test('one apply hides an event and the drift report that quotes it', async () => {
      const event = await engine.putPage(`life/events/${DAY}-launch`, { type: 'event', title: 'Launch', compiled_truth: PRIVATE_ROW, timeline: '',
        frontmatter: { visibility: 'world', captured_via: 'life-chronicle:test', event: { what: PRIVATE_ROW, depth: NOTE } } }, { sourceId: 'default' });
      await engine.addTimelineEntry(NOTE, { date: DAY, source: 'chronicle', summary: PRIVATE_ROW, detail: '' } as never, { sourceId: 'default' });
      const [entry] = await engine.executeRaw<{ id: number }>('UPDATE timeline_entries SET event_page_id=$1 WHERE page_id=$2 RETURNING id', [event.id, ids[NOTE]!]);
      const report = await engine.putPage('reports/drift-2026-01-02', { type: 'note', title: 'Drift', compiled_truth: `Drifted: ${PRIVATE_ROW}`, timeline: '', frontmatter: { report_type: 'drift' } }, { sourceId: 'default' });
      for (const [table, id] of [['timeline_entries', entry!.id], ['pages', ids[NOTE]!]]) {
        await engine.executeRaw("INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id) VALUES('pages',$1,$2,$3,'default')", [String(report.id), table, String(id)]);
      }
      const preview = await repair();
      expect(preview.listing!.map(({ item, detail }) => ({ item, detail }))).toEqual([{ item: `default:life/events/${DAY}-launch`, detail: `source page ${NOTE}: facts row 2` },
        { item: 'default:reports/drift-2026-01-02', detail: `written from pages #${ids[NOTE]}` }]);
      expect((await repair('--apply', '--expect', preview.apply_command.match(/--expect ([0-9a-f]+)/)![1]!)).applied).toBe(2);
      expectHidden(await others(`life/events/${DAY}-launch`, 'reports/drift-2026-01-02'));
      expect((await atomFenceRowsCheck(engine, ['default'])).details).toMatchObject({ count: 0 });
    }, 120_000);

    test('an open answer is not listed for an older version that only the owner reads', async () => {
      const saved = async (text: string, visibility?: string) => Number((await engine.putPage('synthesis/again', { type: 'synthesis', title: 'Again', compiled_truth: text, timeline: '',
        frontmatter: { takes_gathered: 1, ...(visibility ? { visibility } : {}) } }, { sourceId: 'default' })).id);
      await saved(`First: ${PRIVATE_ROW}`, 'private');
      await engine.createVersion('synthesis/again', { sourceId: 'default' });
      const id = await saved('Second: nothing new');
      await engine.executeRaw("INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id) VALUES('pages',$1,'pages',$2,'default')", [String(id), String(ids[NOTE])]);
      expectHidden(await read('get_versions', { slug: 'synthesis/again', include_body: true }));
      expect((await atomFenceRowsCheck(engine, ['default'])).details).toMatchObject({ count: 0 });
    }, 60_000);

    test('a saved synthesis of a managed brain can be hidden and shared again', async () => {
      await managedBrain(async ({ engine: managed, ctx }) => {
        await operationsByName.put_page!.handler(ctx, { slug: NOTE, content: `---\ntype: note\ntitle: Launch\n---\n\n${WORLD_PAGE_BODY}` });
        const { slug } = await persistSynthesis(managed, { question: 'renewal terms', answer: PRIVATE_ROW, citations: [], gaps: [], pagesGathered: 1, takesGathered: 0, graphHits: 0, modelUsed: 'm', rounds: 1, warnings: [],
          synthesisOk: true, taint_refs: [{ table: 'pages', sourceId: 'default', slug: NOTE }] } as never, { sourceId: 'default' });
        const others = async () => JSON.stringify(await dispatchToolCall(managed, 'get_page', { slug }, { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'] }).catch(error => String(error)));
        const run = async (...args: string[]) => JSON.parse((await quiet(() => runRepairCommand(managed, ['atom-fence-rows', '--source', 'default', ...args, '--json']), {})).lines).results[0];
        expect(await others()).toContain(PRIVATE_ROW);
        const preview = await run();
        expect((await run('--apply', '--expect', preview.apply_command.match(/--expect ([0-9a-f]+)/)[1])).applied).toBe(1);
        expect(await others()).not.toContain(PRIVATE_ROW);
        const saved = (await managed.readPageSnapshot(slug, { sourceId: 'default' }))!;
        await operationsByName.put_page!.handler(ctx, { slug, expected_revision: saved.revision, content: serializePageToMarkdown({ ...saved.page, frontmatter: { ...saved.page.frontmatter, visibility: 'world' } }, saved.tags) });
        expect(await others()).toContain(PRIVATE_ROW);
      }, kind === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {});
    }, 120_000);
  });
}
