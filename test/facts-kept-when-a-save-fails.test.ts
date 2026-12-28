/**
 * On a managed brain the facts of a saved note are extracted by a paid model call and then written to the pages they are
 * about, under request ids made from the note's own write. A save that failed once (a full disk, a statement timeout past
 * its retries) or that lost its page to other notes read at the same moment used to answer every later run with that same
 * old refusal, so the facts were never saved although nothing was wrong with them.
 *
 * Protects, on a real managed brain (PGLite, and Postgres when DATABASE_URL is set):
 * - the next run of the job saves the fact, on its page and in its file, with no second model call and no second copy;
 * - it does so when another page of the same note took its fact, when that page refused it for a reason of its own, when the
 *   failed save was already a second try, and for a part of a session file, whose later parts are read too;
 * - nothing is written over an edit of the page's file that no sync has read: the facts wait for it;
 * - a save that keeps failing is tried three times at once and then after longer waits, not on every run;
 * - a job waits in the queue for those later tries and uses up no attempt, so the facts arrive by themselves;
 * - notes read at the same moment all keep their facts, on one person's page and on the page for facts about nobody;
 * - a claim forgotten in between stays forgotten, and a call with its own request_id keeps its recorded outcome.
 * Seams: the failure is raised by a trigger on one page's write; the model is a stub. Synthetic data only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runFactsPipeline, type FactsBackstopCtx } from '../src/core/facts/backstop.ts';
import { resetHeldDerivedCoverageForJobRetry } from '../src/core/facts/durable-coverage.ts';
import { FACT_WITHDRAWN_MESSAGE } from '../src/core/facts/withdrawal.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { prepareManagedFactsSession, publishManagedFacts } from '../src/core/persistence/facts-maintenance.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { PERSISTENCE_PROTOCOL_PREDICATE } from '../src/core/persistence/protocol.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { spoolPath } from './helpers/corpus-spool.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const ALICE = 'people/alice-example', ACME = 'companies/acme-example', NOTE = 'chats/planning', NOBODY = 'memory/unattributed';
const CLAIM_ALICE = 'Alice-example owns the synthetic onboarding checklist.';
const CLAIM_ACME = 'Acme-example runs the synthetic onboarding pilot.';
const TEXT = 'Notes from a synthetic planning chat about the onboarding checklist, the pilot and the launch date, kept for this test.';
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
const DISK_FULL = { sqlstate: '53100', text: 'could not extend file: No space left on device', code: 'storage_error' };
const TIMEOUT = { sqlstate: '57014', text: 'canceling statement due to statement timeout', code: 'write_interrupted' };

afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

async function put(ctx: ManagedBrain['ctx'], slug: string, type: string): Promise<string> {
  const requestId = randomUUID();
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: requestId, content: `---\ntype: ${type}\ntitle: Example\n---\n${TEXT} (${slug})\n` } });
  const [write] = await ctx.engine.executeRaw<{ id: string }>('SELECT id FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
  return write!.id;
}

/** The model finds what claims(text) says; returns the texts it was sent. */
async function model(engine: BrainEngine, claims: (text: string) => Array<{ fact: string; entity: string | null }>): Promise<string[]> {
  const asked: string[] = [];
  configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
  __setChatTransportForTests(async (request): Promise<ChatResult> => {
    const text = String(request.messages[0]!.content);
    asked.push(text);
    return { text: JSON.stringify({ facts: claims(text).map(claim => ({ ...claim, kind: 'fact', confidence: 0.9, notability: 'high' })) }), blocks: [], stopReason: 'end',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' };
  });
  await engine.setConfig('facts.extraction_enabled', 'true');
  await engine.setConfig('embedding_disabled', 'true');
  return asked;
}

/** Runs run while every write of the page slug ends in cause. */
async function whileFailing(engine: BrainEngine, slug: string, run: () => Promise<unknown>, cause = DISK_FULL): Promise<void> {
  await engine.executeRaw(`CREATE OR REPLACE FUNCTION test_failing_write() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION '${cause.text}' USING ERRCODE='${cause.sqlstate}'; END $fn$`);
  await engine.executeRaw(`CREATE TRIGGER test_failing_write BEFORE INSERT OR UPDATE ON pages FOR EACH ROW WHEN (NEW.slug = '${slug}') EXECUTE FUNCTION test_failing_write()`);
  try { await run(); } finally { await engine.executeRaw('DROP TRIGGER test_failing_write ON pages'); }
}

/** The facts-absorb job of a note, as its page write queues it; each call is one more run of it. `retry` is what `gbrain jobs retry` resets. */
async function noteJob({ engine, ctx }: ManagedBrain, slug = NOTE): Promise<(() => Promise<unknown>) & { retry: () => Promise<unknown> }> {
  const write = await put(ctx, slug, 'meeting');
  const note = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const signal = new AbortController().signal;
  const job = { id: 1, name: 'facts-absorb', attempts_made: 0, signal, deadlineAtMs: null, shutdownSignal: signal,
    data: { slug, sourceId: 'default', source: 'mcp:put_page', sessionId: `put_page:${slug}`, visibility: 'private',
      persistence_request_id: write, page_id: note.page.id, revision: note.revision },
    updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as unknown as MinionJobContext;
  return Object.assign(() => makeFactsAbsorbHandler(engine)(job), { retry: () => resetHeldDerivedCoverageForJobRetry(engine, job as unknown as Record<string, unknown>) });
}

const session = ({ engine, ctx }: ManagedBrain, requestId?: string): FactsBackstopCtx => ({ engine, sourceId: 'default', source: 'mcp:extract_facts', sessionId: 'session-1',
  mode: 'inline', remote: false, visibility: 'private', operationContext: ctx, ...(requestId ? { requestId } : {}) });

/** How a run ended: the facts it reports saved, or the message it failed with. */
const outcome = (run: Promise<unknown>) => run.then(result => (result as { inserted?: number }).inserted, error => String((error as Error).message));
const receipts = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ state: string; error_code: string | null }>(
  "SELECT state, error_code FROM persistence_requests WHERE operation='extract_facts' AND slug=$1 ORDER BY sequence", [slug])).map(row => row.error_code ?? row.state);
const saved = async (engine: BrainEngine) => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY fact')).map(row => row.fact);

for (const backend of testBackends()) describe(`[${backend}] facts whose save failed`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl });
  /** A source whose record is Git: a fact about nobody is a row of a page of its own. */
  const gitBrain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(async world => {
    await world.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await run(world);
  }, { databaseUrl, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } });

  for (const cause of [DISK_FULL, TIMEOUT]) test(`a note (${cause.code}): the next run saves the fact on its page and in its file, with one model call in all`, () => brain(async world => {
    const { engine, ctx, root } = world;
    await engine.setConfig('persistence.max_transient_retries', '0');
    await put(ctx, ALICE, 'person');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = await noteJob(world);
    await whileFailing(engine, ALICE, () => outcome(run()), cause);
    expect(await receipts(engine, ALICE)).toEqual([cause.code]);
    expect(await saved(engine)).toEqual([]);
    expect(await outcome(run())).toBe(1);
    await outcome(run());
    expect(await saved(engine)).toEqual([CLAIM_ALICE]);
    expect(readFileSync(join(root, `${ALICE}.md`), 'utf8').split(CLAIM_ALICE)).toHaveLength(2);
    expect(await receipts(engine, ALICE)).toEqual([cause.code, 'committed']);
    expect(asked).toHaveLength(1);
  }), 180_000);

  test('a note about two pages: the page whose save failed gets its fact, the other keeps one copy', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    await put(ctx, ACME, 'company');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }, { fact: CLAIM_ACME, entity: ACME }]);
    const run = await noteJob(world);
    await whileFailing(engine, ALICE, () => outcome(run()));
    expect(await saved(engine)).toEqual([CLAIM_ACME]);
    expect(await outcome(run())).toBe(2);
    expect(await saved(engine)).toEqual([CLAIM_ACME, CLAIM_ALICE]);
    expect(await receipts(engine, ACME)).toEqual(['committed']);
    expect(asked).toHaveLength(1);
  }), 180_000);

  test('a file somebody edited and no sync has read: the facts wait, no try is spent, and `gbrain jobs retry` saves them once it matches again', () => brain(async world => {
    const { engine, ctx, root } = world;
    await put(ctx, ALICE, 'person');
    await put(ctx, ACME, 'company');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = await noteJob(world);
    await whileFailing(engine, ALICE, () => outcome(run()));
    const file = join(root, `${ALICE}.md`), before = readFileSync(file, 'utf8');
    writeFileSync(file, before + '\nA line somebody added by hand.\n');
    for (let i = 0; i < 4; i++) expect(typeof await outcome(run())).toBe('string');
    expect(await receipts(engine, ALICE)).toEqual(['storage_error']);
    expect(readFileSync(file, 'utf8')).toContain('A line somebody added by hand.');
    writeFileSync(file, before);
    expect(await outcome(run())).toContain('gbrain jobs retry');
    await run.retry();
    expect(await outcome(run())).toBe(1);
    expect(await saved(engine)).toEqual([CLAIM_ALICE]);
    expect(asked).toHaveLength(1);
  }), 180_000);

  test('a note whose other page refuses its fact for good: the page whose save failed still gets its own', () => brain(async world => {
    const { engine, ctx, root } = world;
    await put(ctx, ALICE, 'person');
    await put(ctx, ACME, 'company');
    await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }, { fact: CLAIM_ACME, entity: ACME }]);
    const run = await noteJob(world);
    writeFileSync(join(root, `${ACME}.md`), 'Something else entirely, not read by any sync.\n');
    await whileFailing(engine, ALICE, () => outcome(run()));
    expect([await receipts(engine, ALICE), await receipts(engine, ACME)]).toEqual([['storage_error'], ['source_changed']]);
    await outcome(run());
    expect(await saved(engine)).toEqual([CLAIM_ALICE]);
    expect(readFileSync(join(root, `${ACME}.md`), 'utf8')).toBe('Something else entirely, not read by any sync.\n');
  }), 180_000);

  test('a note whose other page has a facts table nobody can read: the page whose save failed still gets its own', () => brain(async world => {
    const { engine, ctx, root } = world;
    await put(ctx, ALICE, 'person');
    await put(ctx, ACME, 'company');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }, { fact: CLAIM_ACME, entity: ACME }]);
    const table = `${TEXT}\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim |\n|---|---|\n| x | broken |\n<!--- gbrain:facts:end -->\n`;
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw('UPDATE pages SET compiled_truth=replace(compiled_truth, $1, $2) WHERE slug=$3', [TEXT, table, ACME]), TEST_WRITE_ATTRIBUTION));
    const file = join(root, `${ACME}.md`);
    writeFileSync(file, readFileSync(file, 'utf8').replace(TEXT, table));
    const run = await noteJob(world);
    await whileFailing(engine, ALICE, () => outcome(run()));
    expect([await receipts(engine, ALICE), await receipts(engine, ACME)]).toEqual([['storage_error'], ['invalid_params']]);
    await outcome(run());
    expect(await saved(engine)).toEqual([CLAIM_ALICE]);
    expect(asked).toHaveLength(1);
  }), 180_000);

  test('a save that failed on its second try, after another note had taken the page first, is made again too', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = await noteJob(world);
    const read = engine.readPageSnapshot;
    let step = 0;
    engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<typeof read>[1]) {
      const page = await read.call(this, slug, opts);
      if (slug !== ALICE || !new Error().stack?.includes(step === 0 ? 'publishManagedFacts' : 'readmitMovedFacts') || step > 1) return page;
      if (step++ === 0) await submitPageMutation(ctx, { operation: 'put_page', params: { slug: ALICE, request_id: randomUUID(), expected_revision: page!.revision,
        content: `---\ntype: person\ntitle: Example\n---\n${TEXT} (written again)\n` } });
      else await engine.executeRaw(`CREATE TRIGGER test_failing_write BEFORE INSERT OR UPDATE ON pages FOR EACH ROW WHEN (NEW.slug = '${ALICE}') EXECUTE FUNCTION test_failing_write()`);
      return page;
    }) as typeof read;
    await whileFailing(engine, ACME, async () => {});
    try { await outcome(run()); } finally {
      delete (engine as { readPageSnapshot?: unknown }).readPageSnapshot;
      await engine.executeRaw('DROP TRIGGER IF EXISTS test_failing_write ON pages');
    }
    expect(await receipts(engine, ALICE)).toEqual(['revision_conflict', 'storage_error']);
    expect(await outcome(run())).toBe(1);
    expect(await saved(engine)).toEqual([CLAIM_ALICE]);
    expect(asked).toHaveLength(1);
  }), 180_000);

  test('facts about nobody in particular are saved too, on the page another session made in the meantime', () => gitBrain(async world => {
    const { engine } = world;
    const asked = await model(engine, text => [{ fact: text.includes('Another session.') ? 'The synthetic team orders lunch at noon.' : 'The synthetic meeting takes place upstairs.', entity: null }]);
    await whileFailing(engine, NOBODY, () => outcome(runFactsPipeline(TEXT, session(world))));
    expect(await receipts(engine, NOBODY)).toEqual(['storage_error']);
    expect(await outcome(runFactsPipeline(`${TEXT} Another session.`, session(world)))).toBe(1);
    expect(await outcome(runFactsPipeline(TEXT, session(world)))).toBe(1);
    const page = (await engine.readPageSnapshot(NOBODY, { sourceId: 'default' }))!.page.compiled_truth;
    for (const claim of ['The synthetic meeting takes place upstairs.', 'The synthetic team orders lunch at noon.']) expect(page).toContain(claim);
    expect(asked).toHaveLength(2);
  }), 180_000);

  test('a session file: the part whose save failed and the part after it are saved, each read by the model once', () => brain(async world => {
    const { engine, ctx, root } = world;
    await put(ctx, ALICE, 'person');
    const part = (text: string) => /\bT\d\d\b/.exec(text.slice(text.indexOf('<turn>')))![0];
    const claim = (name: string) => `Alice-example planned part ${name} of the synthetic launch.`;
    const asked = await model(engine, text => [{ fact: claim(part(text)), entity: ALICE }]);
    const corpus = join(root, '..', 'sessions');
    mkdirSync(corpus);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    writeFileSync(spoolPath(corpus, 'planning.txt'), toCorpusText(['T00', 'T01'].map((name, i) => ({ role: i ? 'assistant' as const : 'user' as const,
      text: `${name} `.padEnd(5_000, 'planning detail words\n') }))));
    const sweep = async () => {
      await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 120_000, log: () => {} });
      await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state IN ('queued','running','recovering') LIMIT 1")).length === 0,
        { timeoutMs: 30_000, label: 'fact requests settled' });
    };
    await whileFailing(engine, ALICE, sweep);
    expect(await receipts(engine, ALICE)).toEqual(['storage_error']);
    await sweep();
    expect(await saved(engine)).toEqual([claim('T00'), claim('T01')]);
    expect(asked.map(part)).toEqual(['T00', 'T01']);
  }), 180_000);

  test('a save that keeps failing: three tries at once, one a run, then after longer waits, eight in all', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = () => outcome(runFactsPipeline(TEXT, session(world)));
    const later = (hours: number) => engine.executeRaw(
      `UPDATE persistence_requests SET completed_at=completed_at-($1::double precision*interval '1 hour') WHERE state='failed' AND ${PERSISTENCE_PROTOCOL_PREDICATE}`, [hours]);
    await whileFailing(engine, ALICE, async () => {
      for (const count of [1, 2, 3, 4, 4, 4]) { await run(); expect(await receipts(engine, ALICE)).toHaveLength(count); }
      let count = 4;
      for (const hours of [1, 6, 36, 168, 168]) {
        await later(hours - 0.1);
        await run();
        expect(await receipts(engine, ALICE)).toHaveLength(count);
        await later(0.2);
        await run();
        await run();
        expect(await receipts(engine, ALICE)).toHaveLength(++count);
      }
      await later(1_000);
      await run();
      expect(await receipts(engine, ALICE)).toHaveLength(9);
    });
    expect(asked).toHaveLength(1);
  }), 240_000);

  test('a job whose save still fails after the quick tries waits for the later ones without using an attempt', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = await noteJob(world);
    const end = async () => {
      const error = await run().then(() => null, (e: Error) => e);
      return error instanceof JobDeferredError ? `waits ${Math.round(error.retryInMs / 3_600_000)}h (${error.reason})` : error ? 'failed' : 'saved';
    };
    const later = (hours: number) => engine.executeRaw(
      `UPDATE persistence_requests SET completed_at=completed_at-($1::double precision*interval '1 hour') WHERE state='failed' AND ${PERSISTENCE_PROTOCOL_PREDICATE}`, [hours]);
    const ends: string[] = [];
    await whileFailing(engine, ALICE, async () => {
      for (const hours of [0, 0, 0, 0, 1.1, 6.1, 36.1, 168.1, 168.1]) { await later(hours); ends.push(await end()); }
    });
    expect(ends).toEqual(['failed', 'failed', 'failed', 'waits 1h (save_failed)', 'waits 6h (save_failed)', 'waits 36h (save_failed)', 'waits 168h (save_failed)', 'waits 168h (save_failed)', 'failed']);
    expect(await receipts(engine, ALICE)).toHaveLength(9);
    expect(asked).toHaveLength(1);
  }), 240_000);

  test('a job that waited for its next save saves the fact once storage works again', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    const asked = await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = await noteJob(world);
    await whileFailing(engine, ALICE, async () => { for (let i = 0; i < 4; i++) await outcome(run()); });
    expect(await run().then(() => null, (e: Error) => e)).toBeInstanceOf(JobDeferredError);
    expect(await saved(engine)).toEqual([]);
    await engine.executeRaw(`UPDATE persistence_requests SET completed_at=completed_at-interval '61 minutes' WHERE state='failed' AND ${PERSISTENCE_PROTOCOL_PREDICATE}`);
    await run();
    expect(await saved(engine)).toEqual([CLAIM_ALICE]);
    expect(asked).toHaveLength(1);
  }), 180_000);

  test('a claim forgotten before the save is made again stays forgotten', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const run = await noteJob(world);
    await whileFailing(engine, ALICE, () => outcome(run()));
    const { id } = await writeSingleFact(engine, 'default', { fact: CLAIM_ALICE, entity: ALICE, visibility: 'private', provenance: 'synthetic', remote: false });
    await operationsByName.forget_fact!.handler(ctx, { id, request_id: randomUUID() });
    await outcome(run());
    expect(await saved(engine)).toEqual([]);
  }), 180_000);

  test('a call with its own request_id keeps its recorded outcome', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    await model(engine, () => [{ fact: CLAIM_ALICE, entity: ALICE }]);
    const requestId = randomUUID();
    await whileFailing(engine, ALICE, () => outcome(runFactsPipeline(TEXT, session(world, requestId))));
    expect(typeof await outcome(runFactsPipeline(TEXT, session(world, requestId)))).toBe('string');
    expect(await receipts(engine, ALICE)).toEqual(['storage_error']);
    expect(await saved(engine)).toEqual([]);
  }), 180_000);

  /** Several notes read at the same moment, each with one fact about entity; the model's answer is given. */
  async function together({ engine, ctx }: ManagedBrain, claims: string[], entity: string | null) {
    const notes: Array<() => Promise<unknown>> = [];
    for (const [n, claim] of claims.entries()) {
      const slug = `meetings/note-${n}`, write = await put(ctx, slug, 'meeting');
      const note = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const backstop: FactsBackstopCtx = { engine, sourceId: 'default', source: 'mcp:put_page', sessionId: null, persistenceRequestId: write, operationContext: ctx };
      notes.push(async () => {
        const prepared = Object.assign((await prepareManagedFactsSession(backstop, { turnText: note.page.compiled_truth, pageSlug: slug }))!, { reportRefusals: true, entityMoveRetry: true });
        return publishManagedFacts(engine, prepared, backstop, [{ fact: claim, kind: 'fact', source: 'mcp:put_page', entity_slug: entity, confidence: 0.9, notability: 'high', embedding: null }], 'private', slug);
      });
    }
    return Promise.all(notes.map(note => outcome(note())));
  }

  test('eight notes about one person read at the same moment all keep their fact', () => brain(async world => {
    const { engine, ctx } = world;
    await put(ctx, ALICE, 'person');
    const claims = Array.from({ length: 8 }, (_, n) => `Alice-example confirmed synthetic item number ${n}.`);
    expect(await together(world, claims, ALICE)).toEqual(claims.map(() => 1));
    expect(await saved(engine)).toEqual(claims);
    const page = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page.compiled_truth;
    for (const claim of claims) expect(page.split(claim)).toHaveLength(2);
  }), 180_000);

  test('four notes with a fact about nobody, read at the same moment before the page for those exists, all keep it', () => gitBrain(async world => {
    const claims = Array.from({ length: 4 }, (_, n) => `The garden shed needs synthetic part number ${n}.`);
    expect(await together(world, claims, null)).toEqual(claims.map(() => 1));
    const page = (await world.engine.readPageSnapshot(NOBODY, { sourceId: 'default' }))!.page.compiled_truth;
    for (const claim of claims) expect(page.split(claim)).toHaveLength(2);
  }), 180_000);

  const promise = (engine: BrainEngine, fact: string) => writeSingleFact(engine, 'default', { fact, kind: 'commitment', entity: ALICE, visibility: 'private', provenance: 'email thread (synthetic)', remote: false });

  test('six promises by one person, found in mail at the same moment, are all kept', () => brain(async ({ engine, ctx }) => {
    await put(ctx, ALICE, 'person');
    const claims = Array.from({ length: 6 }, (_, n) => `Alice-example will send synthetic quote number ${n}.`);
    expect(await Promise.all(claims.map(claim => promise(engine, claim).then(result => result.status, error => String(error.message))))).toEqual(claims.map(() => 'inserted'));
    expect(await saved(engine)).toEqual(claims);
  }), 180_000);

  test('a promise forgotten while its save is made again is answered as forgotten, not as saved', () => brain(async ({ engine, ctx }) => {
    await put(ctx, ALICE, 'person');
    const read = engine.readPageSnapshot;
    let step = 0, busy = false;
    engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<typeof read>[1]) {
      const page = await read.call(this, slug, opts);
      if (busy || slug !== ALICE || step > 1 || !/publishManagedFacts|readmitMovedFacts/.test(new Error().stack ?? '')) return page;
      busy = true;
      try {
        if (step++ === 0) expect((await promise(engine, CLAIM_ALICE)).status).toBe('inserted');
        else {
          const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [CLAIM_ALICE]);
          await operationsByName.forget_fact!.handler(ctx, { id: Number(row!.id), request_id: randomUUID() });
        }
      } finally { busy = false; }
      return page;
    }) as typeof read;
    const second = await promise(engine, CLAIM_ALICE).catch(error => error).finally(() => { delete (engine as { readPageSnapshot?: unknown }).readPageSnapshot; });
    expect(step).toBe(2);
    expect(second.message).toBe(FACT_WITHDRAWN_MESSAGE);
    expect(await saved(engine)).toEqual([]);
  }), 180_000);
});
