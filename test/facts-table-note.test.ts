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
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CapabilityReport } from '../src/core/capability.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { runSweep } from '../src/commands/sweep.ts';
import { performSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence } from '../src/core/facts-fence.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { retireFactsFromPage } from '../src/core/facts/retire.ts';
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
async function sweep({ engine, root }: Brain): Promise<boolean> {
  const corpus = join(root, '..', 'transcripts');
  mkdirSync(corpus, { recursive: true });
  await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
  const transcript = join(corpus, 'session-example.txt');
  if (!existsSync(transcript)) writeFileSync(transcript, toCorpusText([{ role: 'user', text: 'Alice and Bob told me they moved to Paris.' }, { role: 'assistant', text: 'Noted.' }]));
  await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 120_000, batchLimit: 20 });
  return existsSync(transcript + CORPUS_INGESTED_SUFFIX);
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
const LATER: Array<[string, (brain: Brain) => Promise<void>]> = [
  ['the next edit of the page', async (brain) => {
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
          for (const [, later] of LATER.slice(1)) await later(brain);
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
            for (let i = 0; i < 6; i++) expect({ ingested: await sweep(brain), saved: await saved(brain), file: file(brain) }).toEqual({ ingested: false, saved: [...others], file: text });
            expect(modelCalls).toBe(1);
            const out = await operationsByName.extract_facts!.handler(brain.ctx, { turn_text: 'Alice said she moved to Paris again.', session_id: 'example' }).catch(error => ({ refused: error.reason }));
            expect(out).toMatchObject(kind === 'unmanaged' ? { fence_refused: 1 } : { refused: others.length ? [{ slug: ALICE }] : 'target_fence_malformed' });
            const check = await buildMemoryWritebackCheck(brain.engine);
            expect(check).toMatchObject({ status: 'warn', details: { corpus_failed_windows: { stopped: 1, held: 1, last_codes: { facts_refused: 1 } } } });
            expect(check.message).toContain('gbrain sweep --retry-failed --apply');
            if (kind === 'managed') return;
            const repaired = text.replace(`${UNREADABLE}\n`, '');
            writeFileSync(join(brain.root, `${ALICE}.md`), repaired);
            await importFromContent(brain.engine, ALICE, repaired, { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
            await runSweep(brain.engine, ['--retry-failed', '--apply', '--json']);
            expect({ ingested: await sweep(brain), saved: await saved(brain), modelCalls }).toEqual({ ingested: true, saved: [...slugs], modelCalls: 3 });
            expectOtherLinesKept(repaired, file(brain));
          }, true);
        }, 180_000);
      }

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
          await later(brain);
          expect((await factAt(brain, 2)).ended).toBe(true);
          expect((await factAt(brain, 1)).ended).toBe(false);
          if (kind === 'managed') await settleManagedGitEffects(brain.engine);
          const rows = parseFactsFence(file(brain)).facts;
          expect(rows.map(r => [r.rowNum, r.active])).toEqual([[1, true], [2, false]]);
          expectOtherLinesKept(NOTED, file(brain), [TICKET, 'Met at the spring workshop.']);
        }), 180_000);
      }

      test('a replaced fact stays ended', () => onBrain({ [ALICE]: NOTED }, async (brain) => {
        if (kind === 'managed') return;
        const { id } = await factAt(brain, 2);
        expect(await forgetFactInFence(brain.engine, id, { sourceId: 'default', supersededBy: { rowNum: 1 } })).toMatchObject({ ok: true, path: 'fence' });
        await runExtractFacts(brain.engine, { sourceId: 'default' });
        expect((await factAt(brain, 2)).ended).toBe(true);
        expectOtherLinesKept(NOTED, file(brain), [TICKET]);
      }), 180_000);
    });
  }

  describe(`managed brain (${backend}): a closed commitment in a facts table that holds a note`, () => {
    const onBrain = managed(databaseUrl);
    for (const remote of [false, true]) for (const [name, later] of LATER) {
      test(`stays ended after ${name} (remote=${remote})`, () => onBrain({ [ALICE]: NOTED }, async (brain) => {
        const { engine, ctx } = brain;
        const loop = await upsertOpenLoop(engine, { sourceId: 'default', dedupKey: 'commit:example', loopType: 'commitment_owed_by_me',
          summary: 'Send Alice the deck by Friday', evidence: [], threadId: 'example', pageSlug: ALICE, detector: 'llm_extract', factId: (await factAt(brain, 1)).id });
        expect(await operationsByName.loops_close!.handler({ ...ctx, remote }, { id: loop.id, status: 'done' })).toMatchObject({ closed: true, fact_expired: true });
        await later(brain);
        expect({ ended: (await factAt(brain, 1)).ended, other: (await factAt(brain, 2)).ended }).toEqual({ ended: true, other: false });
        const text = await stored(brain);
        expect(parseFactsFence(text).facts.map(r => [r.rowNum, r.active])).toEqual([[1, false], [2, true]]);
        expectOtherLinesKept(NOTED.slice(NOTED.indexOf('## Facts')).trimEnd(), text, [COMMITMENT]);
      }), 180_000);
    }
  });
}
