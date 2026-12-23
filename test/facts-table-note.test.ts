/**
 * #13277 / #13266: a person keeps a line of their own inside a page's `## Facts` table.
 *
 * Since #13031 such a table is never re-rendered, because a re-render would drop the line. Automatic writers took that
 * refusal as "nothing to do": the maintenance sweep lost the page's new facts and still marked the session as ingested,
 * and a fact that ended (a closed commitment, a changed connector item) ended in the database alone, so the row, active
 * in the page, came back with the next edit or extract_facts. These writers now change only the lines they own.
 *
 * PGLite, and Postgres with DATABASE_URL. Synthetic data; the model is a stub.
 */
import { prepareFenceRowRetirement } from '../src/core/facts/fence-fact-append.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CapabilityReport } from '../src/core/capability.ts';
import { configDir, configPath } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { runSweep } from '../src/commands/sweep.ts';
import { performSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { moveHeldFacts } from '../src/core/facts/held-fact-move.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, parseFactsFenceFor } from '../src/core/facts-fence.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { retireFactsFromPage } from '../src/core/facts/retire.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { invokeAI } from '../src/core/ai/invocation-guard.ts';
import { corpusFileStat, resetCorpusFailure, runCorpusWindows } from '../src/core/context/corpus-windows.ts';
import { CORPUS_FAILURE_SUFFIX, corpusRefusedPages, gcCorpusTurnFiles, listCorpusFailures, readCorpusFailure } from '../src/core/context/corpus-segments.ts';
import { releaseStartedTranscripts } from '../src/core/context/released-transcripts.ts';
import { retireConnectorFacts } from '../src/core/persistence/connector-fact-retirement.ts';
import { compactReceipt } from '../src/core/persistence/journal.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { CORPUS_INGESTED_SUFFIX, runMaintenanceSweep } from '../src/core/sweep.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const ITEM = 'tickets/example-1';
const NOTE = '_Both dates confirmed by phone; ask about the Lisbon office._';
const HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |';
const RULE = '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
/** Hand-formatted on purpose (padding, a bare `1` confidence): a re-render would change these bytes. */
const COMMITMENT = '| 1 | Send Alice the deck by Friday   | commitment | 0.9 | world | medium | 2026-01-05 |  | manual |  |';
const TICKET = `| 2 | Alice's ticket is waiting on legal | fact | 1 | world | medium | 2026-01-06 |  | manual | ${ITEM} |`;
const CONTACT = TICKET.replace('| manual |', '| example-connector |');
const UNREADABLE = '| 3 | Alice likes tea | fact | 1.0 | world | medium | 2026-01-02 |';
const page = (name: string, ...inside: string[]) => `---
type: person
title: ${name} Example
---

# ${name} Example

Met at the spring workshop.

## Facts

${FACTS_FENCE_BEGIN}

${[HEADER, RULE, ...inside].join('\n')}
${FACTS_FENCE_END}
`;
const MAIL = '---\ntype: email\ntitle: Contract thread\nthread_id: contract-thread\nfrom: alice@example.invalid\n---\n\nI will send the signed contract by Friday.\n';
const NOTED = page('Alice', COMMITMENT, TICKET, '', NOTE);
const SPLIT = (body: string, timeline: string) => `${body}\n<!-- timeline -->\n\n${timeline.slice(timeline.indexOf('## Facts'))}`;
const CAT = '| 2 | Alice adopted a cat | fact | 1 | private | medium | 2026-02-06 |  | manual |  |';

const moved = (slug: string) => `${slug} moved to Paris`;
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
let modelCalls = 0;
/** The model finds one fact about each of these pages in every turn it reads. */
function extracting(...slugs: string[]): void {
  modelCalls = 0;
  __setChatTransportForTests(async () => {
    modelCalls++;
    return { text: JSON.stringify({ facts: slugs.map(entity => ({ fact: moved(entity), kind: 'fact', entity, confidence: 1, notability: 'medium' })) }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:test-stub', providerId: 'anthropic' };
  });
}
afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

interface Brain { engine: BrainEngine; ctx: OperationContext; root: string }
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
const file = ({ root }: Brain, slug = ALICE) => readFileSync(join(root, `${slug}.md`), 'utf8');
const stored = async ({ engine }: Brain, slug = ALICE) => (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;
const factAt = async ({ engine }: Brain, rowNum: number) => {
  const [row] = await engine.executeRaw<{ id: number | string; expired_at: unknown }>(
    "SELECT id, expired_at FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND row_num=$2", [ALICE, rowNum]);
  expect(row).toBeDefined();
  return { id: Number(row!.id), ended: row!.expired_at !== null };
};
/** The new facts a recall would find, by page. */
const saved = async ({ engine }: Brain) => (await engine.executeRaw<{ entity_slug: string | null }>(
  "SELECT entity_slug FROM facts WHERE fact LIKE '%moved to Paris' AND expired_at IS NULL ORDER BY entity_slug")).map(r => r.entity_slug);

/** `stored`: the pages were in the brain before it was managed, which is how one with an unreadable row is stored at all. */
const managed = (databaseUrl?: string) => (pages: Record<string, string>, run: (brain: Brain) => Promise<void>, stored = false) => managedBrain(async (brain: ManagedBrain) => {
  await performSync(brain.engine, { sourceId: 'default', noPull: true, noEmbed: true });
  await run(brain);
}, { databaseUrl, setup: async ({ engine, root }) => {
  for (const [slug, text] of Object.entries(pages)) {
    mkdirSync(dirname(join(root, slug)), { recursive: true });
    writeFileSync(join(root, `${slug}.md`), text);
    if (stored) await importFromContent(engine, slug, text, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
  }
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'content');
} });

const unmanaged = (databaseUrl?: string) => async (pages: Record<string, string>, run: (brain: Brain) => Promise<void>, _stored = false) => {
  const home = mkdtempSync(join(tmpdir(), 'facts-table-note-'));
  const root = join(home, 'content');
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        _resetWriteThroughCacheForTest();
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        for (const [slug, text] of Object.entries(pages)) {
          mkdirSync(dirname(join(root, slug)), { recursive: true });
          writeFileSync(join(root, `${slug}.md`), text);
          await importFromContent(engine, slug, text, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
        }
        await runExtractFacts(engine, { sourceId: 'default' });
        await run({ engine, root, ctx: { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default',
          remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } });
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
};

/** One captured session, read by the maintenance sweep; whether the sweep marked it as ingested. */
async function sweep({ engine, root }: Brain, log: (line: string) => void = () => {}): Promise<boolean> {
  const corpus = join(root, '..', 'transcripts');
  mkdirSync(corpus, { recursive: true });
  await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
  const transcript = join(corpus, 'session-example.txt');
  if (!existsSync(transcript)) writeFileSync(transcript, toCorpusText([{ role: 'user', text: 'Alice and Bob told me they moved to Paris.' }, { role: 'assistant', text: 'Noted.' }]));
  await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 120_000, batchLimit: 20, log });
  return existsSync(transcript + CORPUS_INGESTED_SUFFIX);
}

/** Every way a managed write can have refused an entity's facts, as its receipt stores it; the last is one this build does not know. */
const STORED_REFUSALS = ['revision_conflict', 'invalid_fence', 'target_fence_malformed', 'page_body_segmented', 'invalid_params', 'page_identity_changed', 'page_not_found',
  'request_too_large', 'payload_too_large', 'source_changed', 'embedding_configuration', 'example_unknown'];

/** A captured session of three parts, last written 100 days ago; cleanup runs after every sweep and must leave it until it is read. It lies in gbrain's own folder: only there is anything ever deleted by age (#13401). */
function oldSession(brain: Brain, name = 'session-example.txt') {
  const full = join(configDir(), 'transcripts', 'corpus', name);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, toCorpusText(['first', 'second', 'third'].flatMap(part => [{ role: 'user' as const, text: `The ${part} part. ${'Alice and Bob moved to Paris. '.repeat(240)}` }, { role: 'assistant' as const, text: 'Noted.' }])));
  const written = Date.now() / 1000 - 100 * 86_400;
  utimesSync(full, written, written);
  const ingested = () => existsSync(full + CORPUS_INGESTED_SUFFIX);
  const cleanup = () => { if (ingested()) return; gcCorpusTurnFiles(dirname(full), 30 * 86_400_000); expect(existsSync(full)).toBe(true); };
  return { file: full, ingested, cleanup, sweep: async () => {
    for (const { full: waiting, record } of listCorpusFailures(dirname(full))) writeFileSync(waiting + CORPUS_FAILURE_SUFFIX, JSON.stringify({ ...record, last_at: 0 }));
    await brain.engine.setConfig('dream.synthesize.session_corpus_dir', dirname(full));
    await runMaintenanceSweep(brain.engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 120_000, batchLimit: 20, log: () => {} });
    cleanup();
    return ingested();
  } };
}

/** What receipt retention does to refused facts after 30 days. */
async function expireFacts(engine: BrainEngine): Promise<void> {
  const refused = await engine.executeRaw<Parameters<typeof compactReceipt>[1]>("SELECT id, principal_kind, principal_id FROM persistence_requests WHERE operation='extract_facts' AND state<>'committed' AND NOT compacted");
  expect(refused.length).toBeGreaterThan(0);
  for (const row of refused) expect(await compactReceipt(engine, row, { states: ['failed', 'conflict'] })).toHaveProperty('freed_bytes');
}

/** The person fixes the page's file, and the brain reads it. */
async function repair(brain: Brain, kind: 'managed' | 'unmanaged', text: string): Promise<void> {
  writeFileSync(join(brain.root, `${ALICE}.md`), text);
  if (kind === 'unmanaged') return void await importFromContent(brain.engine, ALICE, text, { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
  git(brain.root, 'commit', '-qam', 'repair');
  await performSync(brain.engine, { sourceId: 'default', noPull: true, noEmbed: true });
}

/** Every line that was in the page before is still there, in order, apart from those `changed` names. */
function expectOtherLinesKept(before: string, after: string, changed: string[] = []): void {
  const kept = before.split('\n').filter(line => !changed.includes(line));
  let from = 0;
  for (const line of kept) {
    const at = after.split('\n').indexOf(line, from);
    expect({ line, found: at !== -1 }).toEqual({ line, found: true });
    from = at + 1;
  }
}

/** What reads the page's table again later. */
const LATER: Array<[string, (brain: Brain, kind: 'managed' | 'unmanaged') => Promise<void>]> = [
  ['the next edit of the page', async (brain, kind) => {
    if (kind === 'unmanaged') {
      const text = file(brain).replace('spring workshop.', 'spring workshop in May.');
      writeFileSync(join(brain.root, `${ALICE}.md`), text);
      await importFromContent(brain.engine, ALICE, text, { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
      await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [ALICE] });
      expect(await stored(brain)).toContain('workshop in May.');
      return;
    }
    const snapshot = (await brain.engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
    const content = serializePageToMarkdown(snapshot.page, snapshot.tags).replace('spring workshop.', 'spring workshop in May.');
    await operationsByName.put_page!.handler(brain.ctx, { slug: ALICE, content, expected_revision: snapshot.revision, request_id: randomUUID() });
    expect(await stored(brain)).toContain('workshop in May.');
  }],
  ['the next extract_facts run', async ({ engine }) => { await runExtractFacts(engine, { sourceId: 'default' }); }],
];

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const [kind, onBrain] of [['managed', managed(databaseUrl)], ['unmanaged', unmanaged(databaseUrl)]] as const) {
    describe(`${kind} brain (${backend}): a facts table that holds a person's note`, () => {
      for (const [title, slugs] of [['about two people', [ALICE, BOB]], ['about the noted page alone', [ALICE]]] as const) {
        test(`a session ${title} is read once and every fact is saved`, () => onBrain({ [ALICE]: NOTED, [BOB]: page('Bob', COMMITMENT) }, async (brain) => {
          extracting(...slugs);
          const ingested = await sweep(brain);
          expect({ ingested, saved: await saved(brain) }).toEqual({ ingested: true, saved: [...slugs] });
          await sweep(brain);
          expect(modelCalls).toBe(1);
          expect(file(brain)).toContain(`| ${moved(ALICE)} |`);
          expectOtherLinesKept(NOTED, file(brain));
          for (const [, later] of LATER.slice(1)) await later(brain, kind);
          expect(await saved(brain)).toEqual([...slugs]);
        }), 180_000);
      }

      for (const remote of [false, true]) {
        test(`extract_facts saves the fact (remote=${remote})`, () => onBrain({ [ALICE]: NOTED }, async (brain) => {
          extracting(ALICE);
          const out = await operationsByName.extract_facts!.handler({ ...brain.ctx, remote }, { turn_text: 'Alice said she moved to Paris.', session_id: 'example' });
          expect(out).toMatchObject({ inserted: 1 });
          expect(await saved(brain)).toEqual([ALICE]);
          expectOtherLinesKept(NOTED, file(brain));
        }), 180_000);
      }

      for (const [title, slugs, others] of [['alone', [ALICE], []], ['beside another page', [ALICE, BOB], [BOB]]] as const) {
        test(`control: facts for a table with a row nobody can read are held back, ${title}, and the session is not marked as read`, () => {
          const text = page('Alice', COMMITMENT, UNREADABLE, '', NOTE);
          return onBrain({ [ALICE]: text, [BOB]: page('Bob', COMMITMENT) }, async (brain) => {
            extracting(...slugs);
            const lines: string[] = [];
            for (let i = 0; i < 6; i++) expect({ ingested: await sweep(brain, line => { lines.push(line); }), saved: await saved(brain), file: file(brain) }).toEqual({ ingested: false, saved: [...others], file: text });
            expect(modelCalls).toBe(1);
            const fault = /people\/alice-example \(the facts fence \(body\), row 3, at line \d+\)/;
            const stopped = lines.filter(line => line.includes('corpus_window_dead_lettered'));
            expect(stopped).toHaveLength(6);
            for (const line of stopped) {
              expect(line).toMatch(fault);
              expect(line).toContain('Repair the page');
              expect(line).not.toContain('failed 5 times');
            }
            const out = await operationsByName.extract_facts!.handler(brain.ctx, { turn_text: 'Alice said she moved to Paris again.', session_id: 'example' }).catch(error => ({ refused: error.reason }));
            expect(out).toMatchObject(kind === 'unmanaged' ? { fence_refused: 1 } : { refused: others.length ? [{ slug: ALICE }] : 'target_fence_malformed' });
            const check = await buildMemoryWritebackCheck(brain.engine);
            expect(check).toMatchObject({ status: 'warn', details: { corpus_failed_windows: { stopped: 1, held: 1, last_codes: { facts_refused: 1 } } } });
            expect(check.message).toContain('Repair the page');
            expect((check as { fix?: unknown }).fix).toBeUndefined();
            expect(check.message).toMatch(fault);
            expect(check.message + stopped.join()).not.toContain('likes tea');
            const repaired = text.replace(`${UNREADABLE}\n`, '');
            await repair(brain, kind, repaired);
            // The next sweep goes on by itself. A managed brain saves the facts it kept, so it pays for no model call.
            const paid = modelCalls;
            expect({ ingested: await sweep(brain), saved: await saved(brain), paid: modelCalls - paid }).toEqual({ ingested: true, saved: [...slugs], paid: kind === 'managed' ? 0 : 1 });
            expectOtherLinesKept(repaired, file(brain));
          }, true);
        }, 180_000);
      }

      if (kind === 'managed') for (const others of [[BOB], []]) for (const [title, text] of [['while its facts are being written', NOTED], ['after its unreadable table held the session', page('Alice', COMMITMENT, UNREADABLE)]] as const) {
        test(`the rest of a session is read when ${others.length ? 'a' : 'its only'} page is deleted ${title}`, () => onBrain({ [ALICE]: text, [BOB]: page('Bob', COMMITMENT) }, async (brain) => {
          extracting(ALICE, ...others);
          const transcript = join(brain.root, '..', 'transcripts', 'session-example.txt');
          mkdirSync(dirname(transcript), { recursive: true });
          writeFileSync(transcript, toCorpusText(['first', 'second', 'third'].flatMap(part => [{ role: 'user' as const, text: `The ${part} part. ${'Alice and Bob moved to Paris. '.repeat(240)}` }, { role: 'assistant' as const, text: 'Noted.' }])));
          const remove = async () => operationsByName.delete_page!.handler(brain.ctx, { slug: ALICE, expected_revision: (await brain.engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.revision, request_id: randomUUID() });
          const read = brain.engine.readPageSnapshot;
          const refused = text !== NOTED;
          let deleted = refused;
          if (!deleted) brain.engine.readPageSnapshot = async function (this: BrainEngine, slug: string, ...rest) {
            const before = await read.call(this, slug, ...rest);
            if (!deleted && slug === ALICE && /publishManagedFacts/.test(new Error().stack ?? '')) {
              deleted = true;
              await remove();
            }
            return before;
          };
          // A page that is gone has no table to repair, so the session is read on at once.
          expect(await sweep(brain)).toBe(!refused);
          brain.engine.readPageSnapshot = read;
          expect(deleted).toBe(true);
          // Long past retention, and still there while any part of it is unread.
          const old = () => { if (!existsSync(transcript + CORPUS_INGESTED_SUFFIX)) gcCorpusTurnFiles(dirname(transcript), 30 * 86_400_000, Date.now() + 100 * 86_400_000); expect(existsSync(transcript)).toBe(true); };
          old();
          if (refused) { expect(modelCalls).toBe(1); await remove(); }
          for (let i = 0; i < 5 && !existsSync(transcript + CORPUS_INGESTED_SUFFIX); i++) {
            const failed = readCorpusFailure(transcript);
            if (failed) writeFileSync(transcript + CORPUS_FAILURE_SUFFIX, JSON.stringify({ ...failed, last_at: 0 }));
            if (!await sweep(brain)) old();
          }
          expect({ ingested: existsSync(transcript + CORPUS_INGESTED_SUFFIX), paid: modelCalls, saved: (await saved(brain)).filter(slug => slug === BOB).length, failure: readCorpusFailure(transcript) }).toEqual({ ingested: true, paid: 3, saved: others.length, failure: null });
        }, true), 240_000);
      }

      // #13438: a session that was started is kept until all of it is read, whatever refused its facts and however often it was tried.
      const REPAIRED = page('Alice', COMMITMENT);
      const pages = (text: string) => ({ [ALICE]: text, [BOB]: page('Bob', COMMITMENT) });
      for (const slugs of [[ALICE], [ALICE, BOB]]) {
        const about = slugs.length > 1 ? 'about two people' : 'about one person';
        for (const row of [3, 1_000_000_000]) for (const expired of kind === 'managed' ? [false, true] : [false]) {
          test(`a session ${about} is kept while row ${row} cannot be read, and read to its end after the repair${expired ? ', when the kept facts have expired' : ''}`, () => onBrain(pages(page('Alice', COMMITMENT, UNREADABLE.replace('3', String(row)))), async (brain) => {
            extracting(...slugs);
            const session = oldSession(brain);
            for (let i = 0; i < 6; i++) expect(await session.sweep()).toBe(false);
            const waits = `${ALICE} (the facts fence (body), row ${row}, at line`;
            const check = await buildMemoryWritebackCheck(brain.engine);
            expect(check.message).toContain(waits);
            expect(check.details!.transcripts_kept).toEqual([{ file: session.file, kept_since: expect.any(String), waits_for: expect.stringContaining(waits), read: expect.stringContaining('repair the page'), delete: `rm '${session.file}'` }]);
            if (expired) { await expireFacts(brain.engine); for (let i = 0; i < 3; i++) expect(await session.sweep()).toBe(false); }
            expect(modelCalls).toBe(1);
            await repair(brain, kind, REPAIRED);
            for (let i = 0; i < 4 && !await session.sweep(); i++);
            expect({ ingested: session.ingested(), saved: await saved(brain), paid: modelCalls }).toEqual({ ingested: true, saved: slugs, paid: kind === 'managed' && !expired ? 3 : 4 });
          }, true), 240_000);
        }

        if (kind === 'managed') test(`a session ${about} is kept after any refusal a receipt stores, and read to its end`, () => onBrain(pages(page('Alice', COMMITMENT, UNREADABLE)), async (brain) => {
          extracting(...slugs);
          const sessions = STORED_REFUSALS.map(code => ({ code, ...oldSession(brain, `session-${code}.txt`) })).sort((a, b) => a.file.localeCompare(b.file));
          const sweeps = async (times: number) => { for (let i = 0; i < times; i++) { await sessions[0]!.sweep(); for (const session of sessions) session.cleanup(); } };
          await sweeps(1);
          await repair(brain, kind, REPAIRED);
          await brain.engine.transaction(async (tx) => {
            await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
            const refused = await tx.executeRaw<{ id: string }>("SELECT id FROM persistence_requests WHERE operation='extract_facts' AND slug=$1 AND state<>'committed' ORDER BY sequence", [ALICE]);
            expect(refused).toHaveLength(sessions.length);
            for (const [i, { code, file: full }] of sessions.entries()) {
              await tx.executeRaw("UPDATE persistence_requests SET error_code=$1, error_message='An example refusal.', error_detail=NULL, page_id=CASE WHEN $3 THEN NULL ELSE page_id END WHERE id=$2::uuid", [code, refused[i]!.id, code === 'page_identity_changed']);
              const { pages: _pages, ...failure } = readCorpusFailure(full)!;
              writeFileSync(full + CORPUS_FAILURE_SUFFIX, JSON.stringify({ ...failure, last_code: code }));
            }
          });
          // Facts refused under an embedding setting wait until the process that refused them has stopped (#8526).
          await disposePersistenceConsumer(brain.engine);
          await sweeps(4);
          // Every refusal this build knows is tried again with the facts it kept, unpaid. Facts for a page that is another page
          // now are read again once, and a refusal this build does not know waits, unpaid too.
          const waiting = sessions.filter(session => !session.ingested());
          expect({ waiting: waiting.map(session => session.code), paid: modelCalls }).toEqual({ waiting: ['example_unknown'], paid: 3 * sessions.length - 1 });
          await expireFacts(brain.engine);
          for (let i = 0; i < 4 && !await waiting[0]!.sweep(); i++);
          expect({ ingested: waiting[0]!.ingested(), saved: await saved(brain), paid: modelCalls }).toEqual({ ingested: true, saved: slugs, paid: 3 * sessions.length + 2 });
        }, true), 240_000);
      }

      test('a session that keeps failing is kept through every retry the person asks for', () => onBrain(pages(page('Alice', COMMITMENT, UNREADABLE)), async (brain) => {
        extracting(ALICE);
        const session = oldSession(brain);
        for (let i = 0; i < 7; i++) {
          expect(await session.sweep()).toBe(false);
          await runSweep(brain.engine, ['--retry-failed', '--apply', '--json']);
          session.cleanup();
        }
        expect(modelCalls).toBe(kind === 'managed' ? 1 : 7);
      }, true), 240_000);

      test('a started session goes at the ordinary limit once extraction is turned off, and only then', () => onBrain(pages(page('Alice', COMMITMENT, UNREADABLE)), async (brain) => {
        extracting(ALICE);
        const session = oldSession(brain);
        expect(await session.sweep()).toBe(false);
        const pass = (extraction: CapabilityReport['extraction']) => runMaintenanceSweep(brain.engine, { sourceId: 'default', capabilities: { ...KEYED, extraction }, budgetMs: 120_000 });
        await pass({ available: false } as CapabilityReport['extraction']);
        expect(existsSync(session.file)).toBe(true);
        await brain.engine.setConfig('facts.extraction_enabled', 'false');
        session.cleanup();
        expect((await buildMemoryWritebackCheck(brain.engine)).details!.transcripts_kept).toBeUndefined();
        const kept = async (why: string) => { await pass(KEYED.extraction); expect({ why, kept: existsSync(session.file) }).toEqual({ why, kept: true }); };
        const config = existsSync(configPath()) ? JSON.parse(readFileSync(configPath(), 'utf8')) : {};
        const names = (dir: string) => writeFileSync(configPath(), JSON.stringify({ ...config, engine: brain.engine.kind, dream: { synthesize: { session_corpus_dir: dir } } }));
        const own = dirname(session.file), person = join(brain.root, '..', 'transcripts');
        renameSync(own, person);
        await brain.engine.setConfig('dream.synthesize.session_corpus_dir', person);
        const keptFor = async (why: string) => { await pass(KEYED.extraction); expect({ why, kept: existsSync(join(person, basename(session.file))) }).toEqual({ why, kept: true }); };
        await keptFor('the directory is named in the database alone, so it can be the folder of a person');
        names(person);
        await keptFor('the person chose the directory in config.json, so it holds their own files');
        renameSync(person, own);
        await brain.engine.setConfig('dream.synthesize.session_corpus_dir', own);
        names(own);
        const records = [CORPUS_FAILURE_SUFFIX, '.progress'].map(suffix => session.file + suffix).filter(path => existsSync(path)).map(path => [path, readFileSync(path, 'utf8')] as const);
        const [{ incarnation }] = await brain.engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'") as [{ incarnation: string }];
        for (const [path, text] of records) writeFileSync(path, text.replaceAll(incarnation, randomUUID()));
        await kept('another brain that shares the directory started it');
        for (const [path, text] of records) writeFileSync(path, text);
        writeFileSync(`${session.file}.in-progress`, '');
        await kept('a sweep is reading it');
        rmSync(`${session.file}.in-progress`);
        const resumed = new Proxy(brain.engine, { get: (target, key) => key !== 'executeRaw' ? Reflect.get(target, key, target) : async (sql: string, params?: unknown[]) => {
          if (sql.includes('AS incarnation, archived FROM sources')) { writeFileSync(`${session.file}.new`, 'The same session, resumed.'); renameSync(`${session.file}.new`, session.file); }
          return target.executeRaw(sql, params);
        } });
        const text = readFileSync(session.file), { atime, mtime } = statSync(session.file);
        await releaseStartedTranscripts(resumed, dirname(session.file), Date.now());
        expect(readFileSync(session.file, 'utf8')).toBe('The same session, resumed.');
        const restore = () => { writeFileSync(session.file, text); utimesSync(session.file, atime, mtime); };
        restore();
        const progress = `${session.file}.progress`, read = records.find(([path]) => path === progress)?.[1];
        const reading = { version: 1, generation: 1, turns: [], continuation: null, windows_done: 0, finished: null, totals: { inserted: 0, duplicate: 0, superseded: 0 }, entity_slugs: [], lease: { owner: 'example', at: Date.now() } };
        for (const [why, text] of [['nobody can tell what was read', 'not json'], ['a run has not finished with it', JSON.stringify(reading)]] as const) {
          writeFileSync(progress, text);
          await kept(why);
        }
        if (read === undefined) rmSync(progress); else writeFileSync(progress, read);
        let claimed = false;
        const turnedOn = new Proxy(brain.engine, { get: (target, key) => key !== 'getConfig' ? Reflect.get(target, key, target) : async (name: string) => {
          if (name !== 'facts.extraction_enabled') return target.getConfig(name);
          claimed = existsSync(`${session.file}.in-progress`);
          return 'true';
        } });
        await releaseStartedTranscripts(turnedOn, dirname(session.file), Date.now());
        expect({ claimed, kept: existsSync(session.file), released: !existsSync(`${session.file}.in-progress`) }).toEqual({ claimed: true, kept: true, released: true });
        await pass(KEYED.extraction);
        expect(existsSync(session.file)).toBe(false);
      }, true), 180_000);

      test('the delete command doctor prints for a kept session deletes it', () => onBrain(pages(page('Alice', COMMITMENT, UNREADABLE)), async (brain) => {
        extracting(ALICE);
        const session = oldSession(brain, "session of alice's example.txt");
        expect(await session.sweep()).toBe(false);
        const command = /To delete it unread: (rm '.*?\.txt')/.exec((await buildMemoryWritebackCheck(brain.engine)).message)![1]!;
        execFileSync('sh', ['-c', command]);
        expect(existsSync(session.file)).toBe(false);
        expect((await buildMemoryWritebackCheck(brain.engine)).details!.transcripts_kept).toBeUndefined();
      }, true), 180_000);

      test('a page whose timeline table has a row nobody can read is held back, though its body table holds only a note', () => {
        const text = SPLIT(NOTED, page('Alice', UNREADABLE));
        return onBrain({ [ALICE]: text }, async (brain) => {
          extracting(ALICE);
          expect({ ingested: await sweep(brain), saved: await saved(brain), file: file(brain) }).toEqual({ ingested: false, saved: [], file: text });
          expect(existsSync(join(brain.root, `${ALICE}.md.tmp`))).toBe(false);
          expect((await buildMemoryWritebackCheck(brain.engine)).message).toContain(`${ALICE} (the facts fence (timeline), row 3`);
        }, true);
      }, 180_000);

      test('a clean body table takes the fact while the timeline table holds a note', () => {
        const text = SPLIT(page('Alice', COMMITMENT), page('Alice', TICKET, '', NOTE));
        return onBrain({ [ALICE]: text }, async (brain) => {
          extracting(ALICE);
          expect({ ingested: await sweep(brain), saved: await saved(brain) }).toEqual({ ingested: true, saved: [ALICE] });
          expect(file(brain)).toContain(NOTE);
          expect(file(brain)).toContain(TICKET);
        });
      }, 180_000);

      test('a commitment found in mail is saved with its loop', () => onBrain({ [ALICE]: NOTED, 'emails/example': MAIL }, async (brain) => {
        configureGateway({ chat_model: 'anthropic:test-stub', env: { ANTHROPIC_API_KEY: 'test-key' } });
        await brain.engine.setConfig('loops.extraction_enabled', 'true');
        const promise = 'Send Alice the signed contract';
        __setChatTransportForTests(async () => ({ text: JSON.stringify({ commitments: [{ text: promise, direction: 'owed_by_me', counterparty_name: ALICE, counterparty_email: '',
          due_iso: '2026-11-20', quote: 'I will send the signed contract by Friday.' }], decisions_pending: [] }), blocks: [], stopReason: 'end',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:test-stub', providerId: 'anthropic' }));
        await runLoopsExtract(brain.engine, { slug: 'emails/example', sourceId: 'default' });
        expect(await brain.engine.executeRaw(`SELECT f.fact, f.entity_slug, f.source_markdown_slug FROM open_loops l LEFT JOIN facts f ON f.id=l.fact_id AND f.expired_at IS NULL WHERE l.source_id='default'`))
          .toEqual([{ fact: promise, entity_slug: ALICE, source_markdown_slug: ALICE }]);
        expectOtherLinesKept(NOTED, file(brain));
      }), 180_000);

      for (const [name, later] of LATER) {
        test(`a fact taken back with its connector item stays ended after ${name}`, () => onBrain({ [ALICE]: NOTED }, async (brain) => {
          expect(await retireFactsFromPage(brain.engine, { sourceId: 'default', slug: ITEM, reason: 'item changed', managed: kind === 'managed' })).toMatchObject({ retired: 1, failed: 0 });
          expect((await factAt(brain, 2)).ended).toBe(true);
          await later(brain, kind);
          expect((await factAt(brain, 2)).ended).toBe(true);
          expect((await factAt(brain, 1)).ended).toBe(false);
          if (kind === 'managed') await settleManagedGitEffects(brain.engine);
          const rows = parseFactsFence(file(brain)).facts;
          expect(rows.map(r => [r.rowNum, r.active])).toEqual([[1, true], [2, false]]);
          expectOtherLinesKept(NOTED, file(brain), [TICKET, 'Met at the spring workshop.']);
        }), 180_000);
      }

      for (const [title, row] of [['', CAT], [', though it says the same from another source', TICKET.replace(`| manual | ${ITEM} |`, '| chat |  |')]] as const) test(`a row that took the number of an ended fact is left alone${title}`, () => onBrain({ [ALICE]: NOTED }, async (brain) => {
        const { engine } = brain;
        const changed = NOTED.replace(TICKET, row);
        let edited = false;
        const edit = async () => {
          if (edited) return;
          edited = true;
          if (kind === 'managed') {
            const { revision } = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
            await operationsByName.put_page!.handler(brain.ctx, { slug: ALICE, content: changed, expected_revision: revision, request_id: randomUUID() });
            return settleManagedGitEffects(engine);
          }
          writeFileSync(join(brain.root, `${ALICE}.md`), changed);
          await importFromContent(engine, ALICE, changed, { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
        };
        if (kind === 'unmanaged') await edit();
        const racing = new Proxy(engine, { get(target, key) {
          const value = Reflect.get(target, key);
          if (key === 'readPageSnapshot' && !edited) return async (...args: Parameters<BrainEngine['readPageSnapshot']>) => { await edit(); return target.readPageSnapshot(...args); };
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        await retireFactsFromPage(racing, { sourceId: 'default', slug: ITEM, reason: 'item changed', managed: kind === 'managed', ctx: brain.ctx });
        if (kind === 'managed') await settleManagedGitEffects(engine);
        expect(file(brain)).toContain(row);
        expect(await stored(brain)).toContain(row);
      }), 180_000);

      if (kind === 'unmanaged') test('a replaced fact stays ended', () => onBrain({ [ALICE]: NOTED }, async (brain) => {
        const { id } = await factAt(brain, 2);
        expect(await forgetFactInFence(brain.engine, id, { sourceId: 'default', supersededBy: { rowNum: 1 } })).toMatchObject({ ok: true, path: 'fence' });
        await runExtractFacts(brain.engine, { sourceId: 'default' });
        expect((await factAt(brain, 2)).ended).toBe(true);
        expectOtherLinesKept(NOTED, file(brain), [TICKET]);
      }), 180_000);

      if (kind === 'unmanaged') for (const [layout, text] of [['alone', NOTED], ['above a timeline table with an unreadable row', SPLIT(NOTED, page('Alice', UNREADABLE))],
        ['in a table of rows only, above a timeline table with a note', SPLIT(page('Alice', COMMITMENT, TICKET), page('Alice', NOTE))]] as const) {
        test(`a row that took the number of a replaced fact is left alone (${layout})`, () => onBrain({ [ALICE]: NOTED }, async (brain) => {
          const { id } = await factAt(brain, 2);
          const changed = text.replace(TICKET, CAT);
          writeFileSync(join(brain.root, `${ALICE}.md`), changed);
          await importFromContent(brain.engine, ALICE, changed, { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
          await forgetFactInFence(brain.engine, id, { sourceId: 'default', supersededBy: { rowNum: 1 } });
          expect(file(brain)).toBe(changed);
          expect(await stored(brain)).toContain(CAT);
        }), 180_000);
      }

      if (kind === 'unmanaged') {
        const slug = 'memory/unattributed';
        const text = page('Memory', '| 1 | Alice asked for a refund | fact | 1 | world | medium | 2026-01-05 |  | manual | ' + ITEM + ' |  |  |  |  |  | people/alice-example |', '', NOTE)
          .replace(`${HEADER}\n${RULE}`, `${HEADER} claim_metric | claim_value | claim_unit | claim_period | attributed_to | entity |\n${RULE}---|---|---|---|---|---|`);
        test('a fact on a holding page is struck in its file and stays ended', () => onBrain({ [slug]: text }, async (brain) => {
          expect(await retireFactsFromPage(brain.engine, { sourceId: 'default', slug: ITEM, reason: 'item changed', managed: false })).toMatchObject({ retired: 1, failed: 0 });
          expect(file(brain, slug)).toContain('~~Alice asked for a refund~~');
          expect(file(brain, slug)).toContain(NOTE);
          expect(existsSync(join(brain.root, `${slug}.md.tmp`))).toBe(false);
          await runExtractFacts(brain.engine, { sourceId: 'default' });
          expect(await brain.engine.executeRaw('SELECT expired_at IS NOT NULL AS ended FROM facts WHERE source_markdown_slug=$1', [slug])).toEqual([{ ended: true }]);
        }), 180_000);
        test('a holding page row that says the same about someone else is left alone', () => onBrain({ [slug]: text }, async (brain) => {
          const changed = text.replace('people/alice-example', BOB).replace(ITEM, 'tickets/example-2');
          writeFileSync(join(brain.root, `${slug}.md`), changed);
          await importFromContent(brain.engine, slug, changed, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
          await retireFactsFromPage(brain.engine, { sourceId: 'default', slug: ITEM, reason: 'item changed', managed: false });
          expect(file(brain, slug)).toBe(changed);
        }), 180_000);
      }
    });
  }

  describe(`managed brain (${backend}): a connected agent and a table that holds a note`, () => {
    const onBrain = managed(databaseUrl);
    const PRIVATE = TICKET.replace('world', 'private');
    test('a connector ends its facts beside the note', () => onBrain({ [ALICE]: NOTED.replace(TICKET, CONTACT) }, async (brain) => {
      const { id } = await factAt(brain, 2);
      expect(await retireConnectorFacts(brain.engine, 'default', ALICE, { factSource: 'example-connector', factIds: [id], note: 'contact changed' })).toMatchObject({ facts_retired: 1, fence_struck: true });
      await settleManagedGitEffects(brain.engine);
      await runExtractFacts(brain.engine, { sourceId: 'default' });
      expect((await factAt(brain, 2)).ended).toBe(true);
      expect(parseFactsFence(file(brain)).facts.map(r => [r.rowNum, r.active])).toEqual([[1, true], [2, false]]);
      expectOtherLinesKept(NOTED.replace(TICKET, CONTACT), file(brain), [CONTACT]);
    }), 180_000);

    test('a note on the page of facts without a page of their own stops no save, forget, link or move there', async () => {
      const slug = 'memory/unattributed', carol = 'people/carol-example';
      const held = (n: number, claim: string, entity = '') => `| ${n} | ${claim} | fact | 1 | world | medium | 2026-01-05 |  | manual |  |  |  |  |  |  | ${entity} |`;
      const [forget, move] = [held(2, 'Alice asked for a refund', 'people/dave-example'), held(3, 'Carol plays chess', carol)];
      const text = page('Memory', forget, '', NOTE, move)
        .replace(`${HEADER}\n${RULE}`, `${HEADER} claim_metric | claim_value | claim_unit | claim_period | attributed_to | entity |\n${RULE}---|---|---|---|---|---|`);
      await onBrain({ [slug]: text, [BOB]: page('Bob') }, async (brain) => {
        const op = (name: string, params: Record<string, unknown>) => operationsByName[name]!.handler(brain.ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;
        const active = async (claim: string) => (await brain.engine.executeRaw<{ slug: string }>('SELECT source_markdown_slug AS slug FROM facts WHERE fact=$1 AND expired_at IS NULL', [claim])).map(row => row.slug);
        await op('remember', { fact: 'The office closes at six', provenance: 'manual', visibility: 'world', infer_entity: false });
        expect(await active('The office closes at six')).toEqual([slug]);
        await op('remember', { fact: 'Bob collects stamps', provenance: 'manual', visibility: 'world', infer_entity: false });
        expect(await active('Bob collects stamps')).toEqual([slug]);
        await op('remember', { fact: 'Bob collects stamps', entity: BOB, provenance: 'manual', visibility: 'world' });
        expect(await active('Bob collects stamps')).toEqual([BOB]);
        const [{ id }] = await brain.engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice asked for a refund'") as [{ id: number }];
        await op('forget', { fact_id: String(id) });
        expect(await active('Alice asked for a refund')).toEqual([]);
        await op('put_page', { slug: carol, content: '---\ntype: person\ntitle: Carol Example\n---\n\n# Carol Example\n' });
        await settleManagedGitEffects(brain.engine);
        expect(await moveHeldFacts(brain.engine, 'default')).toMatchObject({ moved: 1, unmovable: [], write_errors: 0 });
        expect(await active('Carol plays chess')).toEqual([carol]);
        await settleManagedGitEffects(brain.engine);
        const ended = parseFactsFenceFor(file(brain, slug), { slug }).facts.find(row => !row.active)!, drop = { row_num: ended.rowNum, entity: ended.entity ?? '', claim: ended.claim };
        const prepareDrop = (planned: typeof drop) => prepareFenceRowRetirement(brain.engine, { source_id: 'default', request_id: randomUUID(), operation: 'extract_facts', intent: { kind: 'managed_maintenance_page' } } as never,
          { engine: brain.engine.kind } as never, slug, { note: 'moved', rowNum: [], validUntil: null, drop: [planned] });
        for (const planned of [{ ...drop, claim: 'Carol plays go' }, { ...drop, entity: carol }]) await expect(prepareDrop(planned)).rejects.toMatchObject({ code: 'revision_conflict' });
        for (const now of [file(brain, slug), await stored(brain, slug)]) {
          expect(now).toContain(`\n\n${NOTE}\n`);
          expect(parseFactsFenceFor(now, { slug }).facts.filter(row => row.active).map(row => row.claim)).toEqual(['The office closes at six']);
        }
        await runExtractFacts(brain.engine, { sourceId: 'default' });
        expect(await Promise.all(['The office closes at six', 'Bob collects stamps', 'Alice asked for a refund', 'Carol plays chess'].map(active))).toEqual([[slug], [BOB], [], [carol]]);
      });
    }, 180_000);

    /** What the agent is told, with the parts that differ between any two requests taken out. */
    const told = (answer: unknown) => JSON.stringify(answer, (key, value) => value instanceof Error ? { ...value, message: value.message } : value)
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<id>').replace(/"(\w*(_ms|_at|bytes|sequence|id))":\d+/g, '"$1":0');
    const asAgent = async (table: string[], edit: (content: string) => string) => {
      const text = page('Alice', ...table);
      let result: { told: string; error: { message?: string } | null; text: string } | undefined;
      await onBrain({ [ALICE]: text }, async (brain) => {
        const remote = { ...brain.ctx, remote: true };
        const read = await operationsByName.get_page!.handler(remote, { slug: ALICE, include_content: true }) as { content: string; revision: string };
        expect(read.content).not.toContain(NOTE);
        expect(read.content).not.toContain('waiting on legal');
        let error: { message?: string } | null = null;
        const answer = await operationsByName.put_page!.handler(remote, { slug: ALICE, content: edit(read.content), expected_revision: read.revision, request_id: randomUUID() }).catch(e => { error = e; return e; });
        await settleManagedGitEffects(brain.engine);
        expect(await stored(brain)).toContain(table.join('\n'));
        result = { told: told(answer), error, text: file(brain) };
      });
      return result!;
    };
    const prose = (content: string) => content.replace('spring workshop.', 'spring workshop in May.');

    test('the page is saved when the agent sends the table back as it read it, and the answer does not tell of the note or a private row', async () => {
      const [shared, withPrivate] = [await asAgent([COMMITMENT, '', NOTE], prose), await asAgent([COMMITMENT, PRIVATE, '', NOTE], prose)];
      for (const { error, text } of [shared, withPrivate]) {
        expect(error).toBeNull();
        expect(text).toContain('workshop in May.');
      }
      expect(withPrivate.told).toBe(shared.told);
      expect(withPrivate.told).not.toMatch(/private|Lisbon|waiting on legal/i);
    }, 180_000);

    for (const [name, change] of [
      ['reworded', (content: string) => prose(content).replace('the deck by Friday', 'the deck by Monday')],
      ['taken out', (content: string) => prose(content).replace(/<!--- gbrain:facts:begin -->[\s\S]*<!--- gbrain:facts:end -->/, '')],
      ['given a guess at a hidden row', (content: string) => prose(content).replace(`\n${FACTS_FENCE_END}`, `\n${PRIVATE.replace('private', 'world')}\n${FACTS_FENCE_END}`)],
    ] as const) {
      test(`a table the agent changed is refused in plain words and nothing is lost (${name})`, async () => {
        const [shared, withPrivate] = [await asAgent([COMMITMENT, '', NOTE], change), await asAgent([COMMITMENT, PRIVATE, '', NOTE], change)];
        for (const { error, text } of [shared, withPrivate]) {
          expect(error?.message).toContain(`Page ${ALICE} was not saved: its Facts table contains a line gbrain cannot read as a fact`);
          expect(text).not.toContain('workshop in May.');
        }
        expect(withPrivate.told).toBe(shared.told);
        expect(withPrivate.told).not.toMatch(/private|hidden|Lisbon|waiting on legal/i);
      }, 180_000);
    }
  });

  // The page is saved before its facts are read again, as on a brain without a repo, so the index still names the connector's fact.
  for (const [table, lines] of [['that holds a note', [COMMITMENT, CONTACT, '', NOTE]], ['of rows only', [COMMITMENT, CONTACT]]] as const) {
    test(`unmanaged brain (${backend}): a connector leaves alone a row that took its fact's number, in a table ${table}`, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const brain = { engine } as Brain;
        const text = page('Alice', ...lines);
        await importFromContent(engine, ALICE, text, { noEmbed: true, sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default' });
        const { id } = await factAt(brain, 2);
        await importFromContent(engine, ALICE, text.replace(CONTACT, CAT), { noEmbed: true, sourceId: 'default' });
        const outcome = await retireConnectorFacts(engine, 'default', ALICE, { factSource: 'example-connector', factIds: [id], note: 'contact changed' }).catch(e => ({ refused: e.code }));
        expect(await stored(brain)).toContain(CAT);
        expect(outcome).toEqual({ refused: 'revision_conflict' });
        await runExtractFacts(engine, { sourceId: 'default' });
        expect(await engine.executeRaw("SELECT fact FROM facts WHERE row_num=2 AND expired_at IS NULL")).toEqual([{ fact: 'Alice adopted a cat' }]);
      } finally { await close(); }
    }, 180_000);
  }

  for (const [table, lines] of [['that holds a note', [TICKET, '', NOTE]], ['of rows only', [TICKET]]] as const) {
    test(`managed brain (${backend}): a row that took the number of a replaced fact is left alone, in a table ${table}`, async () => {
      const model = 'openai:text-embedding-3-large';
      configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-key' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array(1536).fill(0.01)) })) as never);
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        _resetWriteThroughCacheForTest();
        await engine.setConfig('embedding_model', model);
        await engine.setConfig('embedding_dimensions', '1536');
        await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${model}@1536`]: 0.95 }));
        const text = page('Alice', ...lines);
        await importFromContent(engine, ALICE, text, { noEmbed: true, sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default' });
        await importFromContent(engine, ALICE, text.replace(TICKET, CAT), { noEmbed: true, sourceId: 'default' });
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const written = await writeSingleFact(engine, 'default', { fact: "Alice's ticket is waiting on finance", provenance: 'example', entity: ALICE, visibility: 'world' });
        expect(written.status).toBe('superseded');
        const { facts } = parseFactsFence(await stored({ engine } as Brain));
        expect(facts.map(f => [f.rowNum, f.claim, f.active])).toEqual([[2, 'Alice adopted a cat', true], [3, "Alice's ticket is waiting on finance", true]]);
      } finally { await disposePersistenceConsumer(engine); __setEmbedTransportForTests(null); await close(); }
    }, 180_000);
  }

  describe(`managed brain (${backend}): a closed commitment in a facts table that holds a note`, () => {
    const onBrain = managed(databaseUrl);
    for (const remote of [false, true]) for (const [name, later] of LATER) {
      test(`stays ended after ${name} (remote=${remote})`, () => onBrain({ [ALICE]: NOTED }, async (brain) => {
        const { engine, ctx } = brain;
        const loop = await upsertOpenLoop(engine, { sourceId: 'default', dedupKey: 'commit:example', loopType: 'commitment_owed_by_me',
          summary: 'Send Alice the deck by Friday', evidence: [], threadId: 'example', pageSlug: ALICE, detector: 'llm_extract', factId: (await factAt(brain, 1)).id });
        expect(await operationsByName.loops_close!.handler({ ...ctx, remote }, { id: loop.id, status: 'done' })).toMatchObject({ closed: true, fact_expired: true });
        await later(brain, 'managed');
        expect({ ended: (await factAt(brain, 1)).ended, other: (await factAt(brain, 2)).ended }).toEqual({ ended: true, other: false });
        const text = await stored(brain);
        expect(parseFactsFence(text).facts.map(r => [r.rowNum, r.active])).toEqual([[1, false], [2, true]]);
        expectOtherLinesKept(NOTED.slice(NOTED.indexOf('## Facts')).trimEnd(), text, [COMMITMENT]);
      }), 180_000);
    }
  });
}

/** What a sweep does with a transcript of one turn whose extraction pays for a model call and then answers `extra`. */
async function onTranscript(run: (h: { full: string; attempt: (now: number, extra: object, repaired?: boolean) => Promise<string>; paid: () => number }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'facts-refusal-'));
  try {
    const full = join(home, 'session-example.txt');
    const raw = toCorpusText([{ role: 'user', text: 'Alice moved to Paris.' }]);
    writeFileSync(full, raw);
    let paid = 0;
    await run({ full, paid: () => paid, attempt: async (now, extra, repaired = false) => (await runCorpusWindows({ full, raw, fileStat: corpusFileStat(statSync(full)), maxWindows: 8, overBudget: () => false, signal: new AbortController().signal,
      failures: { fingerprint: 'example', now: () => now, repaired: async () => repaired }, extract: async () => {
        await invokeAI({ operation: 'extract', model: 'anthropic:test', kind: 'chat' }, async () => { paid++; return 'facts'; }, () => null);
        return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [], ...extra };
      } })).status });
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const keptAfterCleanup = (full: string) => { gcCorpusTurnFiles(dirname(full), 30 * 86_400_000, Date.now() + 100 * 86_400_000); return existsSync(full); };

test('a session waits unpaid for a table to be repaired, and five paid failures stop it without letting its transcript go', () => onTranscript(async ({ full, attempt, paid }) => {
  const pages = { fence_refused: 1, refused_fences: [{ slug: ALICE, where: 'the facts fence (body), row 3, at line 12' }] };
  for (let day = 0; day < 9; day++) expect(await attempt(day * 86_400_000, pages)).toBe('dead_lettered');
  expect({ paid: paid(), failure: readCorpusFailure(full), kept: keptAfterCleanup(full) }).toMatchObject({ paid: 1, failure: { count: 1, last_code: 'facts_refused' }, kept: true });
  for (let day = 10; day < 20; day++) await attempt(day * 86_400_000, { fence_refused: 1, refused_fences: [] }, true);
  expect({ paid: paid(), failure: readCorpusFailure(full), kept: keptAfterCleanup(full) }).toMatchObject({ paid: 5, failure: { count: 5, last_code: 'facts_write_failed' }, kept: true });
}));

test('after an upgrade retried a session an older build had stopped, five paid failures stop it again', () => onTranscript(async ({ full, attempt, paid }) => {
  await attempt(1, { refused: [{ slug: ALICE, code: 'revision_conflict', request_id: randomUUID() }] });
  writeFileSync(full + CORPUS_FAILURE_SUFFIX, JSON.stringify({ ...readCorpusFailure(full), count: 5, last_code: 'page_body_segmented', build: '0.0.0.1', held: true }));
  for (let day = 1; day < 13; day++) await attempt(day * 86_400_000, { fence_refused: 1, refused_fences: [] });
  expect({ paid: paid(), failure: readCorpusFailure(full), kept: keptAfterCleanup(full) }).toMatchObject({ paid: 6, failure: { count: 5, upgrade_retried: true }, kept: true });
}));

test('v0.60.882.0 neither deletes nor pays for a transcript this build recorded a failure of', () => onTranscript(async ({ full, attempt }) => {
  /** What v0.60.882.0 decides from a record: its `corpusFailureGate` for the same window, and its cleanup past the ceiling. */
  const before = () => {
    const record = JSON.parse(readFileSync(full + CORPUS_FAILURE_SUFFIX, 'utf8'));
    const rebuilt = record.last_code === 'page_body_segmented' && record.build !== '0.60.882.0' && record.upgrade_retried !== true;
    const rearms = !record.rearmed && record.fingerprint !== null && record.fingerprint !== 'the fingerprint of another environment';
    return { read: record.version === 1 && record.count >= 1, kept: record.held === true, pays: record.count < 5 || rebuilt || rearms };
  };
  const stopped = { read: true, kept: true, pays: false };
  const now = (own: object) => { expect(before()).toEqual(stopped); expect(readCorpusFailure(full)).toMatchObject(own); };
  await attempt(1, { refused: [{ slug: ALICE, code: 'revision_conflict', request_id: randomUUID() }] });
  now({ count: 1, rearmed: false });
  await resetCorpusFailure(full, readCorpusFailure(full)!);
  now({ count: 0, rearmed: false });
  await attempt(1, { fence_refused: 1, refused_fences: [{ slug: ALICE, where: 'the facts fence (body), row 3, at line 12' }] });
  now({ count: 1, last_code: 'facts_refused' });
  await attempt(2, { refused: [{ slug: ALICE, code: 'page_body_segmented', request_id: randomUUID() }] }, true);
  now({ count: 5, last_code: 'page_body_segmented', upgrade_retried: false });
}));

test('a refusal with no unreadable table is retried with a delay, not stopped at once', () => onTranscript(async ({ full, attempt }) => {
  expect(await attempt(1, { refused: [{ slug: ALICE, code: 'revision_conflict', request_id: randomUUID() }] })).toBe('backoff');
  expect(readCorpusFailure(full)).toMatchObject({ count: 1, last_code: 'revision_conflict' });
  expect(corpusRefusedPages([readCorpusFailure(full)!])).toBe('');
  expect(keptAfterCleanup(full)).toBe(true);
  expect(await attempt(2, {})).toBe('complete');
  expect(readCorpusFailure(full)).toBeNull();
}));

test('cleanup keeps a started transcript from an older build, whatever its records say, and drops one nobody has tried', () => onTranscript(async ({ full }) => {
  const untouched = { version: 1, generation: 1, turns: [], continuation: null, windows_done: 0, finished: null, totals: { inserted: 0, duplicate: 0, superseded: 0 }, entity_slugs: [], lease: null };
  for (const [suffix, text, kept] of [[CORPUS_FAILURE_SUFFIX, '{"version":1,"held":true}', true], [CORPUS_FAILURE_SUFFIX, 'not json', true], ['.progress', 'not json', true],
    ['.in-progress', '', true], ['.progress', JSON.stringify({ ...untouched, lease: { owner: 'example', at: 1 } }), true], ['.progress', JSON.stringify(untouched), false], ['.other', '', false]] as const) {
    writeFileSync(full, 'example');
    writeFileSync(full + suffix, text);
    expect({ suffix, text, kept: keptAfterCleanup(full) }).toEqual({ suffix, text, kept });
    rmSync(full + suffix);
  }
}));
