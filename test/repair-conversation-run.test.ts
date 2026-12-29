/**
 * `gbrain repair conversation-run`: what one run of `gbrain extract-conversation-facts` saved is taken back as a group and
 * can be put back. A paid run over thousands of old conversations may only start when its result can be removed again.
 *
 * Protects, on an unmanaged and a managed brain (PGLite, and Postgres when DATABASE_URL is set):
 * - the preview changes nothing and counts what goes and what stays, with the reason;
 * - what the owner confirmed, corrected or built on stays, as do facts from before and after the run;
 * - a fact the run had replaced comes back with its slot, and one a run's fact had ended is open again;
 * - the takes made from the run's facts are struck through, and the page's own text is byte for byte the same;
 * - the conversations are read again afterwards, and the same facts and takes are saved again;
 * - a stopped take-back goes on, and an undo restores every row and page as it was;
 * - a remote reader no longer finds the facts; only one model's or one source's facts can be chosen.
 * Seams: the extractor is injected (no model call); embeddings are fixture vectors. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { runExtractConversationFacts, runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { PAGE_EMBED_CAP_KEY } from '../src/core/page-embedding-budget.ts';
import { PAGE_DERIVATION_CAP_KEY } from '../src/core/page-spend.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { wholeBodySnapshot } from '../src/core/persistence/segmented-apply.ts';
import { databaseInstant } from '../src/core/repair/conversation-run.ts';
import { renderTakesFence, type ParsedTake } from '../src/core/takes-fence.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { chatDays, chatPage, extract as read, turns } from './helpers/conversation-facts-incremental-cases.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ACME = 'companies/acme-example', ALICE = 'people/alice-example';
const PLAN = 'meetings/2026-01-10-plan', PRICE = 'meetings/2026-02-10-price', OTHER = 'meetings/2025-12-10-other';
const VECTOR = '[' + [1, ...Array(1535).fill(0)].join(',') + ']';
const RUN = 'cli:extract-conversation-facts';

interface World { engine: BrainEngine; ctx: OperationContext; root: string | null }
type Claim = Partial<ExtractedFact> & { fact: string };

const revenue = (value: number, day: string, confidence: number): Claim => ({ fact: `Acme-example has a monthly revenue of $${value},000.`, entity_slug: ACME, confidence,
  claim_metric: 'mrr', claim_value: value * 1000, claim_unit: 'USD', claim_period: 'monthly', valid_from: new Date(`${day}T00:00:00Z`) });
/** The owner's own dated facts of the same number: one in the page's facts table, one only in the database. */
const TABLED = revenue(12, '2026-01-20', 0.5), NOTED = revenue(25, '2026-02-15', 0.5);
const LEAD: Claim = { fact: 'Alice-example leads sales at acme-example.', entity_slug: ALICE, dimension: 'role', value: 'sales lead' };
const CONFIRMED: Claim = { fact: 'Alice-example started at acme-example in the spring.', entity_slug: ALICE };
const CORRECTED: Claim = { fact: 'Alice-example lives in Lisbon.', entity_slug: ALICE };
const USED: Claim = { fact: 'Alice-example prefers written updates.', entity_slug: ALICE };
const LATER: Claim = { fact: 'Alice-example joined the board of acme-example.', entity_slug: ALICE };

const transcript = (title: string) => ['---', `title: ${title}`, 'type: meeting', 'date: 2026-02-10', '---',
  `**Alice Example:** Can you send me the notes of ${title} before the review?`, '**Owner Example:** Yes, I will send them on Thursday with the appendix.',
  '**Alice Example:** Good. I review plans on Mondays, so that works.', ''].join('\n');
const ACME_TEXT = ['---', 'title: Acme Example', 'type: company', '---', '', '# Acme Example', '', 'My own words about acme-example,   with odd  spacing.', '', '- a list item', '* another one', '', '## Facts', '',
  renderFactsTable([{ rowNum: 1, claim: TABLED.fact, kind: 'fact', confidence: 0.5, visibility: 'world', notability: 'medium', validFrom: '2026-01-20', source: 'my notes', active: true,
    claimMetric: 'mrr', claimValue: 12000, claimUnit: 'USD', claimPeriod: 'monthly' }]), ''].join('\n');

/** Runs `run` on an unmanaged or a managed brain; a managed one keeps its pages in a Git checkout. */
async function brain(kind: 'unmanaged' | 'managed', databaseUrl: string | undefined, run: (world: World) => Promise<void>): Promise<void> {
  const prepare = async (world: World) => {
    await world.engine.setConfig('facts.default_visibility', 'world');
    await world.engine.setConfig('embedding_disabled', 'true');
    for (const [slug, content] of [[PLAN, transcript('Plan')], [PRICE, transcript('Price')], [OTHER, transcript('Other')], [ACME, ACME_TEXT], [ALICE, '---\ntitle: Alice Example\ntype: person\n---\n\nAlice.\n']] as const) await put(world, slug, content);
    await run(world);
  };
  if (kind === 'managed') {
    return managedBrain(({ engine, ctx, root }) => prepare({ engine, ctx, root }), { databaseUrl, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } });
  }
  const home = mkdtempSync(join(tmpdir(), 'gbrain-conversation-run-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await prepare({ engine, root: null, ctx: { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
          logger: { info() {}, warn() {}, error() {} } } as OperationContext });
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

async function put({ engine, ctx }: World, slug: string, content: string): Promise<void> {
  const current = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content, ...(current ? { expected_revision: current.revision } : {}) } });
}

/** One extraction run: `claims` is what the model finds in each conversation. Returns the conversations it was asked about. */
async function extract({ engine }: World, claims: Record<string, Claim[]>, opts: { force?: boolean; slugs?: string[] } = {}): Promise<string[]> {
  const asked: string[] = [];
  const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: opts.slugs ?? Object.keys(claims), sleepMs: 0, overrideDisabled: true, noEmbed: true, force: opts.force,
    extractor: async ({ turnText }) => {
      const slug = Object.entries({ Plan: PLAN, Price: PRICE, Other: OTHER }).find(([title]) => turnText.includes(`notes of ${title}`))![1];
      asked.push(slug);
      return (claims[slug] ?? []).map(claim => ({ kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high', ...claim }) as ExtractedFact);
    } });
  expect(result.failed_pages).toEqual([]);
  return asked;
}

const wholeText = async (engine: BrainEngine) => (await wholeBodySnapshot(engine, await engine.readPageSnapshot(ACME, { sourceId: 'default' }), 'test'))!.page.compiled_truth!;

/** Runs `fn` with managed mode off: fixture rows no command writes in this shape. */
async function fixture<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<T> {
  const [row] = await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1');
  if (!row?.enabled) return fn();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try { return await fn(); } finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
}

/** Reading records of one conversation: each id with when it was first and last written. */
const records = (engine: BrainEngine, slug: string, rows: Array<[id: number, created: string, updated?: string]>) => fixture(engine, async () => {
  for (const [id, created, updated] of rows) await engine.executeRaw(`INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, created_at, updated_at)
    SELECT id, 'conversation_facts', $2, 1, decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 'partial', $3::text::timestamptz, $4::text::timestamptz FROM pages WHERE slug=$1`, [slug, id, created, updated ?? created]);
});
const recorded = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ id: number }>(`SELECT occurrence_id AS id FROM page_segment_derivations
  WHERE pipeline='conversation_facts' AND page_id=(SELECT id FROM pages WHERE slug=$1) ORDER BY 1`, [slug])).map(row => Number(row.id));

async function consolidate(world: World) {
  const { engine } = world;
  await fixture(engine, () => engine.executeRaw(`UPDATE facts SET embedding=$1::vector, embedded_at=now(), embedding_model='openai:text-embedding-3-large', embedded_text_hash=md5(fact)
    WHERE entity_slug=$2 AND embedding IS NULL`, [VECTOR, ACME]));
  const result = await runPhaseConsolidate(engine, { sourceId: 'default', minOldestAgeMs: 0, minFactsPerBucket: 2 });
  expect(result.status).toBe('ok');
  if (world.root) await settleManagedGitEffects(engine);
}

interface Result { affected: number; residuals: Record<string, number>; applied: number; apply_command: string; outcomes?: Record<string, number>; details?: Record<string, any>; warnings?: string[]; stopped?: { reason: string; message: string } }
async function capture(run: () => Promise<unknown>): Promise<{ out: string; err: string; exitCode: number | string | undefined }> {
  const lines: string[] = [], errors: string[] = [];
  const { log, error } = console;
  const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);
  const previous = process.exitCode;
  process.exitCode = 0;
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(' ')); };
  process.stdout.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try { await run(); return { out: lines.join('\n'), err: errors.join('\n'), exitCode: process.exitCode }; }
  finally { console.log = log; console.error = error; process.stdout.write = stdout; process.stderr.write = stderr; process.exitCode = previous ?? 0; _resetCliExitVerdictForTests(); }
}
async function repair({ engine }: World, args: string[]): Promise<Result> {
  const { out } = await capture(() => runRepairCommand(engine, ['conversation-run', ...args, '--json']));
  return (JSON.parse(out) as { results: Result[] }).results[0]!;
}
/** Runs the apply command a preview printed, with the user's consent. */
const approve = (world: World, preview: Result, extra: string[] = []) =>
  repair(world, [...preview.apply_command.replace(/^gbrain repair conversation-run /, '').split(' ').filter(arg => arg !== '--yes'), '--yes', ...extra]);

/** The facts that count now; without `all`, only those of an extraction. */
const activeFacts = async (engine: BrainEngine, all = false) => (await engine.executeRaw<{ fact: string }>(
  `SELECT fact FROM facts WHERE expired_at IS NULL AND CASE WHEN $1::boolean THEN source NOT LIKE '${RUN}:%' ELSE source='${RUN}' END ORDER BY id`, [all])).map(row => row.fact);
const text = (...claims: Claim[]) => claims.map(claim => claim.fact);
const pageText = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;
/** Every fact, take and page body, without the stamps of when and by which request a row was last written. */
async function state({ engine, root }: World) {
  const facts = await engine.executeRaw<Record<string, unknown>>("SELECT to_jsonb(f) - 'embedding' - 'last_written_at' - 'last_write_request_id' AS row FROM facts f ORDER BY id");
  const takes = await engine.executeRaw<Record<string, unknown>>("SELECT to_jsonb(t) - 'embedding' - 'updated_at' - 'last_written_at' - 'last_write_request_id' AS row FROM takes t ORDER BY id");
  return { facts, takes, page: await pageText(engine, ACME), ...(root ? { file: fileText(root) } : {}) };
}
/** The page's file; gbrain's own `ingested_at` stamp moves among gbrain's other stamps whenever a page is saved, so its line is left out. */
const fileText = (root: string) => readFileSync(join(root, `${ACME}.md`), 'utf8').replace(/^ingested_at: .*\n/m, '');

/**
 * A brain with an earlier extraction, the run to take back, and work of the owner on top: returns the run's window.
 * The run read PLAN again (which replaced its older facts) and PRICE for the first time.
 */
async function lived(world: World): Promise<{ since: string; until: string }> {
  const { engine } = world;
  await extract(world, { [PLAN]: [LEAD, revenue(10, '2026-01-01', 0.5)], [OTHER]: [revenue(8, '2025-12-01', 0.5)] });
  await fixture(engine, () => engine.insertFact({ ...NOTED, kind: 'fact', visibility: 'world', source: 'mcp:remember' }, { source_id: 'default' }));
  await Bun.sleep(5);
  const since = await databaseInstant(engine, { floor: true });
  await extract(world, { [PLAN]: [{ ...LEAD, value: 'head of sales' }, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95), CONFIRMED, CORRECTED, USED] }, { force: true });
  const until = await databaseInstant(engine);
  await Bun.sleep(5);
  const id = async (claim: Claim) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [claim.fact]))[0]!.id);
  const [confirmed, corrected, used] = [await id(CONFIRMED), await id(CORRECTED), await id(USED)];
  await fixture(engine, async () => {
    expect(await setRowTier(engine, { table: 'facts', id: confirmed, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
    const { ids: [newer] } = await engine.insertFacts([{ fact: 'Alice-example lives in Porto.', kind: 'fact', entity_slug: ALICE, visibility: 'world', source: 'mcp:remember', row_num: 900, source_markdown_slug: PRICE }], { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET superseded_by=$1 WHERE id=$2', [newer, corrected]);
    await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id) VALUES ('default', 'updates', 'commitment_owed_by_me', 'Write updates', 'manual', $1)`, [used]);
    await engine.insertFacts([{ ...LATER, kind: 'fact', visibility: 'world', source: 'mcp:remember', row_num: 901, source_markdown_slug: PRICE }], { source_id: 'default' });
  });
  await consolidate(world);
  return { since, until };
}

for (const backend of testBackends()) for (const kind of ['unmanaged', 'managed'] as const) describe(`[${backend}, ${kind}] a conversation extraction run`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const world = (run: (w: World) => Promise<void>) => () => brain(kind, databaseUrl, run);

  test('is taken back as a group, is read again later, and leaves the rest', world(async w => {
    const { engine } = w;
    const { since, until } = await lived(w);
    const before = await state(w);
    // Only a managed brain writes the takes consolidation makes into the page.
    if (w.root) expect(before.page).toContain('| Acme-example has a monthly revenue of $30,000. |');

    const preview = await repair(w, ['--since', since, '--until', until]);
    expect(preview.residuals).toMatchObject({ facts: 3, conversations: 2, done_marks: 2, kept: 3, kept_owner_confirmed: 1, kept_corrected: 1, kept_open_loop: 1, given_back: 2, takes_struck: 1, facts_reopened: 2 });
    expect(JSON.stringify(preview.details!.examples)).toContain('you confirmed or edited it');
    expect(await state(w)).toEqual(before);

    const done = await approve(w, preview);
    expect(done).toMatchObject({ applied: 2, outcomes: { taken_back: 2 } });
    expect(done.details).toMatchObject({ undo_command: `gbrain repair conversation-run --undo ${done.details!.id}`, taken_back: { facts: 3, done_marks: 2, given_back: 2, takes: 1 } });
    expect((await activeFacts(engine, true)).sort()).toEqual([...text(LEAD, revenue(10, '2026-01-01', 1), revenue(8, '2025-12-01', 1), CONFIRMED, USED, LATER, CORRECTED, TABLED, NOTED), 'Alice-example lives in Porto.'].sort());
    expect(await engine.executeRaw("SELECT dimension, value FROM facts WHERE fact=$1 AND expired_at IS NULL", [LEAD.fact])).toEqual([{ dimension: 'role', value: 'sales lead' }]);
    // The run's numbers had ended two of the owner's facts: one is open again, one now ends at the next fact that stays.
    expect(await engine.executeRaw("SELECT fact, to_char(valid_until AT TIME ZONE 'UTC','YYYY-MM-DD') AS ends, consolidated_at FROM facts WHERE fact=ANY($1::text[]) ORDER BY id", [text(TABLED, NOTED)]))
      .toEqual([{ fact: TABLED.fact, ends: '2026-02-15', consolidated_at: null }, { fact: NOTED.fact, ends: null, consolidated_at: null }]);
    expect(await engine.executeRaw('SELECT claim, active FROM takes')).toEqual([{ claim: revenue(30, '2026-03-01', 1).fact, active: false }]);
    const struck = (await state(w)).page;
    expect(struck).toBe(before.page.replace('| Acme-example has a monthly revenue of $30,000. |', () => '| ~~Acme-example has a monthly revenue of $30,000.~~ |').replace('| 2026-01-20 | 2026-02-01 |', '| 2026-01-20 | 2026-02-15 |'));
    if (w.root) { await settleManagedGitEffects(engine); expect(fileText(w.root)).toBe(before.file!.replace('Acme-example has a monthly revenue of $30,000.', () => '~~Acme-example has a monthly revenue of $30,000.~~').replace('| 2026-01-20 | 2026-02-01 |', '| 2026-01-20 | 2026-02-15 |')); }
    const recalled = await operationsByName.recall!.handler({ ...w.ctx, remote: true } as OperationContext, { entity: ACME }) as unknown;
    expect(JSON.stringify(recalled)).not.toContain('$30,000');
    expect(JSON.stringify(recalled)).toContain('$25,000');

    // Nothing is left of the run; the same conversations are read again and may say the same.
    const nothing = await repair(w, ['--since', since, '--until', until]);
    expect(nothing.residuals).toMatchObject({ facts: 0, conversations: 0, kept: 3 });
    expect(await approve(w, nothing)).toMatchObject({ applied: 0 });
    expect(await extract(w, { [PLAN]: [{ ...LEAD, value: 'head of sales' }, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] }, { slugs: [PLAN, PRICE] })).toEqual([PLAN, PRICE]);
    expect(await engine.executeRaw("SELECT value FROM facts WHERE fact=$1 AND expired_at IS NULL", [LEAD.fact])).toEqual([{ value: 'head of sales' }]);
    await consolidate(w);
    expect(await engine.executeRaw('SELECT claim, active FROM takes ORDER BY id')).toEqual([{ claim: revenue(30, '2026-03-01', 1).fact, active: false }, { claim: revenue(30, '2026-03-01', 1).fact, active: true }]);
    expect(await extract(w, {}, { slugs: [PLAN, PRICE] })).toEqual([]);
  }), 240_000);

  test('is put back by an undo, row for row, also after either one was stopped', world(async w => {
    const { engine } = w;
    const { since, until } = await lived(w);
    const before = await state(w);
    const preview = await repair(w, ['--since', since, '--until', until]);
    const first = await approve(w, preview, ['--limit', '1']);
    expect(first).toMatchObject({ applied: 1 });
    expect((await engine.executeRaw('SELECT 1 FROM takes WHERE active')).length).toBe(1);
    expect(await approve(w, preview)).toMatchObject({ applied: 1 });
    expect((await engine.executeRaw('SELECT 1 FROM takes WHERE active')).length).toBe(0);

    const undo = await repair(w, ['--undo', first.details!.id]);
    expect(undo.residuals).toMatchObject({ facts: 3, conversations: 2, done_marks: 2, takes: 1 });
    expect(await approve(w, undo, ['--limit', '1'])).toMatchObject({ applied: 1 });
    expect(await approve(w, undo)).toMatchObject({ applied: 1, outcomes: { restored: 1 } });
    if (w.root) await settleManagedGitEffects(engine);
    expect(await state(w)).toEqual(before);
    expect(await extract(w, {}, { slugs: [PLAN, PRICE] })).toEqual([]);
    await expect(repair(w, ['--undo', first.details!.id])).rejects.toMatchObject({ code: 'invalid_params' });
  }), 240_000);

  test('an undo leaves a conversation that was read again', world(async w => {
    const since = await databaseInstant(w.engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD], [PRICE]: [USED] });
    const taken = await approve(w, await repair(w, ['--since', since]));
    await extract(w, { [PLAN]: [LATER] });
    const undo = await repair(w, ['--undo', taken.details!.id]);
    expect(undo.residuals).toMatchObject({ facts: 1, conversations: 1, conversations_read_again: 1 });
    await approve(w, undo);
    expect((await activeFacts(w.engine)).sort()).toEqual(text(LATER, USED).sort());
  }), 120_000);

  test('a fact that changed after the preview stays, and a wrong or unapproved apply changes nothing', world(async w => {
    const { engine } = w;
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD, CONFIRMED] });
    const preview = await repair(w, ['--since', since]);
    const flags = ['conversation-run', '--since', preview.details!.since, '--until', preview.details!.until];
    await expect(capture(() => runRepairCommand(engine, [...flags, '--apply', '--expect', 'f'.repeat(64), '--yes', '--json']))).rejects.toMatchObject({ code: 'preview_changed' });
    const refused = await capture(() => runRepairCommand(engine, [...flags, '--apply', '--expect', preview.apply_command.match(/--expect ([0-9a-f]+)/)![1]!, '--json']));
    expect(refused.exitCode).toBe(3);
    expect(JSON.parse(refused.out)).toMatchObject({ code: 'confirmation_required', effects: ['destructive'] });
    expect(await activeFacts(engine)).toEqual(text(LEAD, CONFIRMED));
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [CONFIRMED.fact]);
    await fixture(engine, () => setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }));
    await approve(w, preview);
    expect(await activeFacts(engine)).toEqual(text(CONFIRMED));
  }), 120_000);

  test('what was built on a fact or a take stays, and what the run read of a page it stopped in is read again', world(async w => {
    const { engine } = w;
    const [older] = await fixture(engine, async () => (await engine.insertFacts([{ fact: 'Alice-example prefers calls.', kind: 'fact', entity_slug: ALICE, visibility: 'world', source: 'mcp:remember', row_num: 910, source_markdown_slug: PLAN }], { source_id: 'default' })).ids);
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD, LATER, USED, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] });
    await consolidate(w);
    await fixture(engine, async () => {
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) SELECT 'pages', p.id::text, 'facts', f.id::text FROM pages p, facts f WHERE p.slug=$1 AND f.fact=$2`, [ALICE, LATER.fact]);
      await engine.executeRaw('UPDATE facts SET expired_at=now(), superseded_by=(SELECT id FROM facts WHERE fact=$2 AND expired_at IS NULL) WHERE id=$1', [older, USED.fact]);
      await engine.executeRaw("UPDATE takes SET resolved_at=now(), resolved_outcome=true, resolved_quality='correct', resolved_by='owner'");
      await engine.executeRaw(`INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state)
        SELECT id, 'conversation_facts', 1, 1, decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 'done' FROM pages WHERE slug=$1`, [OTHER]);
      // Reading of the same page that was saved before the run.
      await engine.executeRaw(`INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, created_at)
        SELECT id, 'conversation_facts', n, 1, decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 'done', now() - interval '1 day' FROM pages, unnest(ARRAY[2,-1]) AS n WHERE slug=$1`, [OTHER]);
    });
    const preview = await repair(w, ['--since', since]);
    expect(preview.residuals).toMatchObject({ facts: 1, conversations: 3, kept: 4, kept_page_built_on_it: 1, kept_replaces_a_fact: 1, kept_take_decided: 2, takes_struck: 0 });
    await approve(w, preview);
    expect((await activeFacts(engine)).sort()).toEqual(text(LATER, USED, revenue(20, '2026-02-01', 1), revenue(30, '2026-03-01', 1)).sort());
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: true }]);
    expect((await engine.executeRaw<{ id: number }>("SELECT occurrence_id AS id FROM page_segment_derivations WHERE pipeline='conversation_facts'")).map(row => Number(row.id)).sort()).toEqual([-1, 2]);
  }), 120_000);

  test('reading of an earlier or a later run stays, whatever it only passed over', world(async w => {
    const { engine } = w;
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD], [PRICE]: [LATER] });
    const until = await databaseInstant(engine);
    await Bun.sleep(5);
    const after = await databaseInstant(engine), before = '2026-01-01T00:00:00.000Z';
    // The fact of PLAN was found in section 4, which grew after the run: it stays without the window of that fact (the next test). Section 3 was read before and passed over in the run.
    await fixture(engine, () => engine.executeRaw(`UPDATE facts SET source_window=jsonb_build_object('occurrence_id',4,'window_ordinal',0,'window_text_sha',repeat('0',64)) WHERE fact=$1`, [LEAD.fact]));
    await records(engine, PLAN, [[1, before], [2, since], [3, before, since], [4, since, after], [5, after], [6, since, after]]);
    // Read whole: a section saved by the run, and progress that went on after it.
    await records(engine, PRICE, [[-1, since], [0, since, after]]);
    await records(engine, OTHER, [[-1, after], [0, after], [1, after], [2, since]]);
    await fixture(engine, () => engine.executeRaw(`UPDATE facts SET write_origin=write_origin || '{"model":"test:a"}'::jsonb WHERE fact=$1`, [LEAD.fact]));

    await approve(w, await repair(w, ['--since', since, '--until', until, '--model', 'test:a']));
    expect(await activeFacts(engine)).toEqual(text(LATER));
    expect([await recorded(engine, PLAN), await recorded(engine, PRICE), await recorded(engine, OTHER)]).toEqual([[1, 2, 3, 4, 5, 6], [-1, 0], [-1, 0, 1, 2]]);

    await approve(w, await repair(w, ['--since', since, '--until', until]));
    expect(await activeFacts(engine)).toEqual([]);
    expect([await recorded(engine, PLAN), await recorded(engine, PRICE), await recorded(engine, OTHER)]).toEqual([[1, 3, 4, 5, 6], [0], [-1, 0, 1]]);
  }), 120_000);

  test('of a long conversation, exactly the text of the taken-back facts is paid for again', world(async w => {
    const { engine } = w;
    // A managed brain reads a conversation that grew whole again, so it has no sections to keep.
    if (w.root) return;
    await fixture(engine, async () => { for (const key of [PAGE_EMBED_CAP_KEY, PAGE_DERIVATION_CAP_KEY]) await engine.setConfig(key, 'off'); });
    // The long page, more turns of its last day, and either nothing or new days after the run to take back.
    for (const grows of [false, true]) {
      const slug = `conversations/2025-01-01-long-${grows}`, facts = async () => (await engine.executeRaw<{ id: number; fact: string }>(
        'SELECT id, fact FROM facts WHERE source_markdown_slug=$1 AND source=$2 AND expired_at IS NULL ORDER BY fact', [slug, RUN])).map(row => ({ id: Number(row.id), fact: row.fact }));
      let body = chatDays(0, 100, 1);
      await put(w, slug, chatPage(`Long ${grows}`, body));
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
      const first = (await read(engine, slug)).calls;
      const kept = await facts();
      body += `\n\n${turns(99, 50, 60, 1)}`;
      await put(w, slug, chatPage(`Long ${grows}`, body));
      const since = await databaseInstant(engine);
      await Bun.sleep(5);
      const run = (await read(engine, slug)).calls;
      const until = await databaseInstant(engine);
      await Bun.sleep(5);
      let later: string[] = [];
      if (grows) {
        await put(w, slug, chatPage(`Long ${grows}`, `${body}\n\n${chatDays(100, 3, 1)}`));
        later = (await read(engine, slug)).calls;
      }
      const before = await facts();
      expect([first.length > 100, run.length > 0, run.length < 10, later.length > 0]).toEqual([true, true, true, grows]);

      await approve(w, await repair(w, ['--since', since, '--until', until]));
      const again = (await read(engine, slug)).calls;
      expect(again.filter(text => first.includes(text) || later.includes(text)).length).toBe(0);
      expect(again.sort().map(text => text.slice(0, 160))).toEqual(run.sort().map(text => text.slice(0, 160)));
      const after = await facts();
      expect(after.map(f => f.fact)).toEqual(before.map(f => f.fact));
      const ids = new Set(after.map(f => f.id));
      expect(before.filter(f => !ids.has(f.id)).length).toBe(again.length);
      expect(kept.filter(f => ids.has(f.id)).length).toBeGreaterThan(100);
    }
  }), 300_000);

  test('of a conversation several runs are still reading, only the sections of the run taken back are paid for again', world(async w => {
    const { engine } = w;
    const slug = 'conversations/2025-01-01-stopped';
    const progress = async () => (await engine.executeRaw<{ output: { segment_count: number; staged?: boolean; completed: Array<{ ordinal: number }> } }>(
      "SELECT output FROM page_segment_derivations WHERE pipeline='conversation_facts' AND occurrence_id=0 AND page_id=(SELECT id FROM pages WHERE slug=$1)", [slug])).map(row => row.output)[0]!;
    const stopped = async () => {
      const since = await databaseInstant(engine);
      await Bun.sleep(5);
      await expect(read(engine, slug, { abortAfter: 2 })).rejects.toThrow('aborted');
      const until = await databaseInstant(engine);
      await Bun.sleep(5);
      return ['--since', since, '--until', until];
    };
    const take = async (window: string[]) => approve(w, await repair(w, window));
    // A first reading: its facts are on the page while it goes on. Three stopped runs, and the one in the middle goes.
    await put(w, slug, chatPage('Stopped', chatDays(0, 4, 2)));
    const start = await databaseInstant(engine, { floor: true });
    await stopped();
    const middle = await stopped();
    await stopped();
    expect(await progress()).toMatchObject({ segment_count: 10, completed: [0, 1, 2, 3, 4, 5].map(ordinal => ({ ordinal })) });
    await take(middle);
    expect((await progress()).completed.map(section => section.ordinal)).toEqual([0, 1, 4, 5]);
    expect((await read(engine, slug)).calls.length).toBe(6);
    expect((await activeFacts(engine)).length).toBe(10);
    const whole = ['--since', start, '--until', await databaseInstant(engine)];

    // The page grew: its new reading is kept beside the old facts until it is whole.
    await put(w, slug, chatPage('Stopped', `${chatDays(0, 4, 2)}\n\n${chatDays(4, 2, 2)}`));
    await stopped();
    const replaced = await stopped();
    await stopped();
    const { segment_count: sections, staged } = await progress();
    expect([staged, (await progress()).completed.length]).toEqual([true, 6]);
    await take(replaced);
    expect((await progress()).completed.map(section => section.ordinal)).toEqual([0, 1, 4, 5]);
    await take(whole);
    expect(await activeFacts(engine)).toEqual([]);
    expect((await progress()).completed.map(section => section.ordinal)).toEqual([0, 1, 4, 5]);
    expect((await read(engine, slug)).calls.length).toBe(sections - 4);
    expect((await activeFacts(engine)).length).toBe(sections);
  }), 120_000);

  test('a conversation one run started and a later run finished is read again', world(async w => {
    const { engine } = w;
    const slug = 'conversations/2025-01-01-two-runs';
    await put(w, slug, chatPage('Two runs', chatDays(0, 4, 2)));
    const since = await databaseInstant(engine, { floor: true });
    await expect(read(engine, slug, { abortAfter: 2 })).rejects.toThrow('aborted');
    const until = await databaseInstant(engine);
    await Bun.sleep(5);
    const finished = (await read(engine, slug)).calls;
    const pieces = 2 + finished.length;
    expect([finished.length > 0, (await activeFacts(engine)).length, (await read(engine, slug)).calls]).toEqual([true, pieces, []]);
    const preview = await repair(w, ['--since', since, '--until', until]);
    expect(preview.residuals).toMatchObject({ facts: 2, conversations: 1, done_marks: 1 });
    const done = await approve(w, preview);
    expect((await activeFacts(engine)).length).toBe(finished.length);
    expect((await read(engine, slug)).calls.length).toBe(pieces);
    expect((await activeFacts(engine)).length).toBe(pieces);
    await expect(repair(w, ['--undo', done.details!.id])).resolves.toMatchObject({ residuals: { conversations: 0, conversations_read_again: 1 } });
  }), 120_000);

  test('the owner\'s entity page keeps its trust tier, and a step that can\'t write the page changes none of its rows', world(async w => {
    const { engine } = w;
    const { since, until } = await lived(w);
    const root = w.root ?? mkdtempSync(join(tmpdir(), 'gbrain-conversation-run-pages-'));
    const path = join(root, `${ACME}.md`), edited = '- a list item, edited in the file';
    if (!w.root) {
      // Consolidation writes no page of an unmanaged brain; a page and its file that show the take come from an export or a sync.
      const [take] = await engine.executeRaw<{ claim: string; weight: number }>('SELECT claim, weight FROM takes');
      const { page: shown } = (await engine.readPageSnapshot(ACME, { sourceId: 'default' }))!;
      await put(w, ACME, serializePageToMarkdown({ ...shown, compiled_truth: `${shown.compiled_truth}\n\n${renderTakesFence([{ rowNum: 1, claim: take!.claim, kind: 'fact', holder: 'self', weight: Number(take!.weight), active: true } as ParsedTake])}\n` }, []));
      expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: true }]);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      expect(await writePageThrough(engine, ACME, { sourceId: 'default' })).toMatchObject({ written: true });
    }
    const [{ id: pageId }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [ACME]);
    await fixture(engine, () => setRowTier(engine, { table: 'pages', id: Number(pageId), sourceId: 'default', tier: 'operator_curated', ceiling: 'operator_curated' }));
    const page = async () => (await engine.executeRaw("SELECT trust_tier, write_origin, frontmatter - 'ingested_at' AS frontmatter FROM pages WHERE slug=$1", [ACME]))[0];
    const now = async () => ({ ...await state({ ...w, root }), row: await page() });
    const before = await now();
    expect(before.row).toMatchObject({ trust_tier: 'operator_curated' });

    await records(engine, OTHER, [[0, since], [1, since]]);

    // The page's file holds an edit the database lacks.
    const preview = await repair(w, ['--since', since, '--until', until]);
    const saved = readFileSync(path, 'utf8');
    writeFileSync(path, saved.replace('- a list item', () => edited));
    const held = await approve(w, preview);
    expect(held).toMatchObject({ applied: 1, stopped: { reason: 'steps_left' } });
    expect(await now()).toMatchObject({ takes: before.takes, page: before.page, row: before.row! });
    expect(readFileSync(path, 'utf8')).toContain(edited);
    writeFileSync(path, saved);
    // An extraction pays for a conversation between the stopped pass and the next one; it has no fact yet.
    expect(await recorded(engine, OTHER)).toEqual([]);
    await records(engine, OTHER, [[0, await databaseInstant(engine)], [1, await databaseInstant(engine)]]);
    const taken = await approve(w, preview);
    expect(await recorded(engine, OTHER)).toEqual([0, 1]);
    expect(taken.stopped).toBeUndefined();
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: false }]);
    expect(await page()).toEqual(before.row!);
    expect(await engine.executeRaw("SELECT 1 FROM trust_proposals WHERE action='lower_page'")).toEqual([]);
    if (w.root) await settleManagedGitEffects(engine);

    const undo = await repair(w, ['--undo', taken.details!.id]);
    const struck = readFileSync(path, 'utf8');
    expect(struck).not.toBe(saved);
    writeFileSync(path, struck.replace('- a list item', () => edited));
    expect(await approve(w, undo)).toMatchObject({ applied: 1, stopped: { reason: 'steps_left' } });
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: false }]);
    writeFileSync(path, struck);
    expect((await approve(w, undo)).stopped).toBeUndefined();
    if (w.root) await settleManagedGitEffects(engine);
    expect(await now()).toEqual(before);

    // The same run is taken back a second time: the first requests are not replayed for it.
    await approve(w, await repair(w, ['--since', since, '--until', until]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, revenue(10, '2026-01-01', 1), revenue(8, '2025-12-01', 1), CONFIRMED, USED, CORRECTED).sort());
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: false }]);
    if (!w.root) rmSync(root, { recursive: true, force: true });
  }), 240_000);

  test('an undo keeps a given-back fact the owner has confirmed, and finds the rows of a page that was deleted and put back', world(async w => {
    const { engine } = w;
    await extract(w, { [PLAN]: [LEAD, LATER] });
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [USED] }, { force: true });
    const taken = await approve(w, await repair(w, ['--since', since]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LATER, LEAD).sort());
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [LEAD.fact]);
    await fixture(engine, async () => {
      await setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' });
      await engine.executeRaw('UPDATE facts SET row_num=NULL WHERE source_markdown_slug=$1 AND expired_at IS NOT NULL', [PLAN]);
    });
    await approve(w, await repair(w, ['--undo', taken.details!.id]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, USED).sort());
    expect(await engine.executeRaw("SELECT 1 FROM facts WHERE write_origin ? 'taken_back'")).toEqual([]);
  }), 120_000);

  test('an older fact ended by something else during the run is not given back', world(async w => {
    const { engine } = w;
    await extract(w, { [PLAN]: [LEAD] });
    const first = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [USED] }, { force: true });
    await approve(w, await repair(w, ['--since', first]));
    const since = await databaseInstant(engine, { floor: true });
    await Bun.sleep(5);
    await fixture(engine, () => engine.executeRaw('UPDATE facts SET expired_at=now() WHERE fact=$1', [LEAD.fact]));
    await extract(w, { [PRICE]: [LATER] });
    const preview = await repair(w, ['--since', since]);
    expect(preview.residuals).toMatchObject({ facts: 1, given_back: 0 });
    await approve(w, preview);
    expect(await activeFacts(engine)).toEqual([]);
  }), 120_000);

  test('a take is struck through on a page stored in segments, and its text stays', world(async w => {
    const { engine } = w;
    const filler = Array.from({ length: 14_000 }, (_, i) => `Line ${i} of my own long notes about acme-example, which I keep on this page.`).join('\n\n');
    await put(w, ACME, ACME_TEXT.replace('- a list item', () => `${filler}\n\n- a list item`));
    expect((await engine.readPageSnapshot(ACME, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] });
    await consolidate(w);
    const before = await wholeText(engine);
    const done = await approve(w, await repair(w, ['--since', since]));
    expect(done.outcomes).toEqual({ taken_back: 2 });
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: false }]);
    if (w.root) expect(before).toContain('| Acme-example has a monthly revenue of $30,000. |');
    const struck = await wholeText(engine);
    expect(struck === before.replace('| Acme-example has a monthly revenue of $30,000. |', () => '| ~~Acme-example has a monthly revenue of $30,000.~~ |').replace('| 2026-01-20 | 2026-02-01 |', '| 2026-01-20 |  |')).toBe(true);
    await approve(w, await repair(w, ['--undo', done.details!.id]));
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: true }]);
    expect(await wholeText(engine) === before).toBe(true);
  }), 180_000);

  test('two take-backs are undone in reverse order, and saves of the owner in between stay', world(async w => {
    const { engine } = w;
    const first = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD, USED, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] });
    await consolidate(w);
    const second = await databaseInstant(engine);
    await Bun.sleep(5);
    await extract(w, { [PLAN]: [LATER] }, { force: true });
    expect((await activeFacts(engine)).sort()).toEqual(text(LATER, revenue(30, '2026-03-01', 1)).sort());
    const newer = await approve(w, await repair(w, ['--since', second]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, USED, revenue(20, '2026-02-01', 1), revenue(30, '2026-03-01', 1)).sort());
    const all = await approve(w, await repair(w, ['--since', first]));
    expect(await activeFacts(engine)).toEqual([]);

    // The owner saves both pages again and forgets one of the taken-back claims.
    if (w.root) await settleManagedGitEffects(engine);
    await put(w, PLAN, `${transcript('Plan')}\nMy own later note.\n`);
    const { page } = (await engine.readPageSnapshot(ACME, { sourceId: 'default' }))!;
    await put(w, ACME, serializePageToMarkdown({ ...page, compiled_truth: page.compiled_truth!.replace('* another one', '* another one, changed') }, []));
    await operationsByName.remember!.handler(w.ctx, { fact: USED.fact, entity: ALICE, provenance: 'my notes' });
    const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [USED.fact]);
    await operationsByName.forget_fact!.handler(w.ctx, { id: Number(id), reason: 'wrong' });

    const early = await repair(w, ['--undo', newer.details!.id]);
    expect(early).toMatchObject({ affected: 0, residuals: { conversations: 0, conversations_taken_back_again: 1 } });
    await approve(w, await repair(w, ['--undo', all.details!.id]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, revenue(20, '2026-02-01', 1), revenue(30, '2026-03-01', 1)).sort());
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: true }]);
    expect(await pageText(engine, ACME)).toContain('* another one, changed');
    if (w.root) expect(await pageText(engine, ACME)).toContain('| Acme-example has a monthly revenue of $30,000. |');
    await approve(w, await repair(w, ['--undo', newer.details!.id]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LATER, revenue(30, '2026-03-01', 1)).sort());
  }), 120_000);

  test('only one model, and the command the extraction prints', world(async w => {
    const { engine } = w;
    await engine.setConfig('facts.extraction_model', 'openai:gpt-6.3-astra');
    await extract(w, { [PLAN]: [LEAD] });
    await engine.setConfig('facts.extraction_model', 'google:gemini-4-neon');
    await extract(w, { [PRICE]: [USED] });
    const preview = await repair(w, ['--since', '1h', '--model', 'google:gemini-4-neon']);
    expect(preview.residuals).toMatchObject({ facts: 1, conversations: 1, done_marks: 1 });
    expect(preview.details!.models).toEqual({ 'google:gemini-4-neon': 1 });
    await approve(w, preview);
    expect(await activeFacts(engine)).toEqual(text(LEAD));
    configureGateway({ chat_model: 'google:gemini-4-neon', env: { GOOGLE_GENERATIVE_AI_API_KEY: 'test-only' } });
    __setChatTransportForTests(async (): Promise<ChatResult> => ({ text: JSON.stringify({ facts: [{ fact: LATER.fact, entity: ALICE, kind: 'fact', confidence: 0.9, notability: 'high' }] }), blocks: [], stopReason: 'end',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'google:gemini-4-neon', providerId: 'google' }));
    try {
      const run = await capture(() => runExtractConversationFacts(engine, ['--source-id', 'default', '--slug', PRICE, '--override-disabled', '--json']));
      expect(run.err).toMatch(/To take back what this run saves, also if it is stopped: gbrain repair conversation-run --since \S+Z --source default/);
      const printed = JSON.parse(run.out).take_back_command as string;
      expect(printed).toMatch(/^gbrain repair conversation-run --since \S+Z --until \S+Z --source default$/);
      expect((await activeFacts(engine)).sort()).toEqual(text(LATER, LEAD).sort());
      await approve(w, await repair(w, printed.split(' ').slice(3)));
      expect(await activeFacts(engine)).toEqual(text(LEAD));
    } finally { __setChatTransportForTests(null); resetGateway(); }
  }), 120_000);
});

