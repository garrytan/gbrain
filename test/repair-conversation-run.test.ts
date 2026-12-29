/**
 * `gbrain repair conversation-run`: what one run of `gbrain extract-conversation-facts` saved is taken back as a group and
 * can be put back. A paid run over thousands of old conversations may only start when its result can be removed again.
 *
 * Protects, on an unmanaged and a managed brain (PGLite, and Postgres when DATABASE_URL is set):
 * - the preview changes nothing and counts what goes and what stays, with the reason;
 * - what the owner confirmed, corrected or built on stays, as do facts from before and after the run;
 * - a fact the run had replaced comes back with its slot, and one an older gbrain made a take from stays with its take;
 * - takes, pages and their files are byte for byte the same;
 * - the conversations are read again afterwards, and the same facts are saved again;
 * - a stopped take-back goes on, and an undo restores every row and page as it was;
 * - a sentence forgotten or corrected since stays gone and is named, and a fact the run made private stays private and is named;
 * - a remote reader no longer finds the facts; only one model's or one source's facts can be chosen.
 * Seams: the extractor is injected (no model call). Synthetic data only.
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
import type { BrainEngine } from '../src/core/engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PAGE_EMBED_CAP_KEY } from '../src/core/page-embedding-budget.ts';
import { PAGE_DERIVATION_CAP_KEY } from '../src/core/page-spend.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { databaseInstant } from '../src/core/repair/conversation-run.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { chatDays, chatPage, extract as read, turns } from './helpers/conversation-facts-incremental-cases.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ACME = 'companies/acme-example', ALICE = 'people/alice-example';
const PLAN = 'meetings/2026-01-10-plan', PRICE = 'meetings/2026-02-10-price', OTHER = 'meetings/2025-12-10-other';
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

const slugOf = (title: string) => ({ Plan: PLAN, Price: PRICE, Other: OTHER })[title] ?? `meetings/${title.toLowerCase()}`;

/** One extraction run: `claims` is what the model finds in each conversation. Returns the conversations it was asked about. */
async function extract({ engine }: World, claims: Record<string, Claim[]>, opts: { force?: boolean; slugs?: string[] } = {}): Promise<string[]> {
  const asked: string[] = [];
  const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: opts.slugs ?? Object.keys(claims), sleepMs: 0, overrideDisabled: true, noEmbed: true, force: opts.force,
    extractor: async ({ turnText }) => {
      const slug = slugOf(turnText.match(/notes of (\S+)/)![1]!);
      asked.push(slug);
      return (claims[slug] ?? []).map(claim => ({ kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high', ...claim }) as ExtractedFact);
    } });
  expect(result.failed_pages).toEqual([]);
  return asked;
}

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
  WHERE pipeline='conversation_facts' AND occurrence_id > -1000 AND page_id=(SELECT id FROM pages WHERE slug=$1) ORDER BY 1`, [slug])).map(row => Number(row.id));

/** A take an older gbrain made from saved facts, by itself. */
const madeIntoTake = (engine: BrainEngine, ...claims: Claim[]) => fixture(engine, async () => {
  const [take] = await engine.executeRaw<{ id: number }>("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) SELECT id, 1, $2, 'fact', 'self', 0.9 FROM pages WHERE slug=$1 RETURNING id", [ACME, claims[0]!.fact]);
  await engine.executeRaw('UPDATE facts SET consolidated_at=now(), consolidated_into=$1 WHERE fact=ANY($2::text[]) AND expired_at IS NULL', [take!.id, text(...claims)]);
});

/** The reading records of one conversation, whole. */
const reading = async (engine: BrainEngine, slug: string) => engine.executeRaw(`SELECT to_jsonb(d) AS row FROM page_segment_derivations d
  WHERE pipeline='conversation_facts' AND page_id=(SELECT id FROM pages WHERE slug=$1) ORDER BY occurrence_id`, [slug]);
/** Takes a run back and undoes that: the reading records of `slug` change, and are as they were afterwards. */
async function thereAndBack(world: World, slug: string, window: string[]): Promise<void> {
  const before = [await reading(world.engine, slug), (await state(world)).facts];
  const taken = await approve(world, await repair(world, window));
  expect(taken.outcomes).toEqual({ taken_back: 1 });
  expect(await reading(world.engine, slug)).not.toEqual(before[0]!);
  expect((await approve(world, await repair(world, ['--undo', taken.details!.id]))).outcomes).toEqual({ restored: 1 });
  expect([await reading(world.engine, slug), (await state(world)).facts]).toEqual(before);
}

interface Result { affected: number; residuals: Record<string, number>; applied: number; apply_command: string; outcomes?: Record<string, number>; details?: Record<string, any>; failed?: unknown[]; warnings?: string[]; stopped?: { reason: string; message: string } }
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
  await madeIntoTake(engine, revenue(30, '2026-03-01', 1));
  return { since, until };
}

for (const backend of testBackends()) for (const kind of ['unmanaged', 'managed'] as const) describe(`[${backend}, ${kind}] a conversation extraction run`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const world = (run: (w: World) => Promise<void>) => () => brain(kind, databaseUrl, run);

  test('is taken back as a group, is read again later, and leaves the rest', world(async w => {
    const { engine } = w;
    const { since, until } = await lived(w);
    const before = await state(w);

    const preview = await repair(w, ['--since', since, '--until', until]);
    expect(preview.residuals).toMatchObject({ facts: 2, conversations: 2, done_marks: 2, kept: 4, kept_owner_confirmed: 1, kept_corrected: 1, kept_open_loop: 1, kept_made_into_a_take: 1, given_back: 2 });
    expect(JSON.stringify(preview.details!.examples)).toContain('you confirmed or edited it');
    expect(JSON.stringify(preview.details!.examples)).toContain('an older gbrain made a take from it');
    expect(await state(w)).toEqual(before);

    const done = await approve(w, preview);
    expect(done).toMatchObject({ applied: 1, outcomes: { taken_back: 1 } });
    expect(done.details).toMatchObject({ undo_command: `gbrain repair conversation-run --undo ${done.details!.id}`, taken_back: { facts: 2, done_marks: 2, given_back: 2 } });
    expect((await activeFacts(engine, true)).sort()).toEqual([...text(LEAD, revenue(10, '2026-01-01', 1), revenue(8, '2025-12-01', 1), revenue(30, '2026-03-01', 1), CONFIRMED, USED, LATER, CORRECTED, TABLED, NOTED), 'Alice-example lives in Porto.'].sort());
    expect(await engine.executeRaw("SELECT dimension, value FROM facts WHERE fact=$1 AND expired_at IS NULL", [LEAD.fact])).toEqual([{ dimension: 'role', value: 'sales lead' }]);
    const { facts: _facts, ...pages } = before;
    expect(await state(w)).toMatchObject(pages);
    const recalled = await operationsByName.recall!.handler({ ...w.ctx, remote: true } as OperationContext, { entity: ACME }) as unknown;
    expect(JSON.stringify(recalled)).not.toContain('$20,000');
    expect(JSON.stringify(recalled)).toContain('$25,000');

    // Nothing is left of the run; the same conversations are read again and may say the same.
    const nothing = await repair(w, ['--since', since, '--until', until]);
    expect(nothing.residuals).toMatchObject({ facts: 0, conversations: 0, kept: 4 });
    expect(await approve(w, nothing)).toMatchObject({ applied: 0 });
    expect(await extract(w, { [PLAN]: [{ ...LEAD, value: 'head of sales' }, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] }, { slugs: [PLAN, PRICE] })).toEqual([PLAN, PRICE]);
    expect(await engine.executeRaw("SELECT value FROM facts WHERE fact=$1 AND expired_at IS NULL", [LEAD.fact])).toEqual([{ value: 'head of sales' }]);
    expect(await extract(w, {}, { slugs: [PLAN, PRICE] })).toEqual([]);
  }), 240_000);

  test('is put back by an undo, row for row, and can be taken back once more', world(async w => {
    const { engine } = w;
    const { since, until } = await lived(w);
    const before = await state(w);
    const taken = await approve(w, await repair(w, ['--since', since, '--until', until]));
    const gone = await activeFacts(engine);
    const undo = await repair(w, ['--undo', taken.details!.id]);
    expect(undo.residuals).toMatchObject({ facts: 2, conversations: 2, done_marks: 2, older_facts_replaced_again: 2 });
    expect(await approve(w, undo)).toMatchObject({ applied: 1, outcomes: { restored: 1 } });
    if (w.root) await settleManagedGitEffects(engine);
    expect(await state(w)).toEqual(before);
    expect(await extract(w, {}, { slugs: [PLAN, PRICE] })).toEqual([]);
    await expect(repair(w, ['--undo', taken.details!.id])).rejects.toMatchObject({ code: 'invalid_params' });

    // The requests of the first take-back are not replayed for the second.
    await approve(w, await repair(w, ['--since', since, '--until', until]));
    expect(await activeFacts(engine)).toEqual(gone);
  }), 240_000);

  test('goes on where it was stopped, and so does its undo', world(async w => {
    const { engine } = w;
    const titles = Array.from({ length: 27 }, (_, i) => `Talk-${i}`);
    for (const title of titles) await put(w, slugOf(title), transcript(title));
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, Object.fromEntries(titles.map(title => [slugOf(title), [{ fact: `Alice-example gave the talk ${title}.`, entity_slug: ALICE }]])));
    const until = await databaseInstant(engine), before = await state(w);
    const count = async () => (await activeFacts(engine)).length;

    const preview = await repair(w, ['--since', since, '--until', until]);
    expect(preview).toMatchObject({ affected: 2, residuals: { facts: 27, conversations: 27 } });
    const first = await approve(w, preview, ['--limit', '1']);
    expect([first.applied, await count()]).toEqual([1, 2]);
    // An extraction pays for a conversation between the stopped pass and the next one.
    const read = (await engine.executeRaw<{ slug: string }>(`SELECT source_markdown_slug AS slug FROM facts WHERE source='${RUN}' AND expired_at IS NOT NULL ORDER BY id LIMIT 1`))[0]!.slug;
    await Bun.sleep(5);
    expect(await extract(w, { [read]: [LATER] })).toEqual([read]);
    expect((await approve(w, preview)).applied).toBe(1);
    expect(await activeFacts(engine)).toEqual(text(LATER));

    const undo = await repair(w, ['--undo', first.details!.id]);
    expect(undo.residuals).toMatchObject({ facts: 26, conversations: 26, conversations_read_again: 1 });
    expect((await approve(w, undo, ['--limit', '1'])).applied).toBe(1);
    expect(await count()).toBe(26);
    expect((await approve(w, undo)).applied).toBe(1);
    expect(await count()).toBe(27);
    const restored = new Set((await state(w)).facts.map(({ row }) => JSON.stringify(row)));
    expect(before.facts.filter(({ row }) => !restored.has(JSON.stringify(row))).every(({ row }) => (row as { source_markdown_slug: string }).source_markdown_slug === read)).toBe(true);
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

  test('what was built on a fact stays, and what the run read of a page it stopped in is read again', world(async w => {
    const { engine } = w;
    const [older] = await fixture(engine, async () => (await engine.insertFacts([{ fact: 'Alice-example prefers calls.', kind: 'fact', entity_slug: ALICE, visibility: 'world', source: 'mcp:remember', row_num: 910, source_markdown_slug: PLAN }], { source_id: 'default' })).ids);
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD, LATER, USED, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] });
    await madeIntoTake(engine, revenue(30, '2026-03-01', 1), revenue(20, '2026-02-01', 1));
    await fixture(engine, async () => {
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) SELECT 'pages', p.id::text, 'facts', f.id::text FROM pages p, facts f WHERE p.slug=$1 AND f.fact=$2`, [ALICE, LATER.fact]);
      await engine.executeRaw('UPDATE facts SET expired_at=now(), superseded_by=(SELECT id FROM facts WHERE fact=$2 AND expired_at IS NULL) WHERE id=$1', [older, USED.fact]);
      await engine.executeRaw(`INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state)
        SELECT id, 'conversation_facts', 1, 1, decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 'done' FROM pages WHERE slug=$1`, [OTHER]);
      // Reading of the same page that was saved before the run.
      await engine.executeRaw(`INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, created_at)
        SELECT id, 'conversation_facts', n, 1, decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 'done', now() - interval '1 day' FROM pages, unnest(ARRAY[2,-1]) AS n WHERE slug=$1`, [OTHER]);
    });
    const preview = await repair(w, ['--since', since]);
    expect(preview.residuals).toMatchObject({ facts: 1, conversations: 3, kept: 4, kept_page_built_on_it: 1, kept_replaces_a_fact: 1, kept_made_into_a_take: 2 });
    await approve(w, preview);
    expect((await activeFacts(engine)).sort()).toEqual(text(LATER, USED, revenue(20, '2026-02-01', 1), revenue(30, '2026-03-01', 1)).sort());
    expect(await engine.executeRaw('SELECT active FROM takes')).toEqual([{ active: true }]);
    expect((await engine.executeRaw<{ id: number }>("SELECT occurrence_id AS id FROM page_segment_derivations WHERE pipeline='conversation_facts' AND occurrence_id > -1000")).map(row => Number(row.id)).sort()).toEqual([-1, 2]);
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

      await thereAndBack(w, slug, ['--since', since, '--until', until]);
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

  test('after an undo a long conversation that grows is not paid for again, and reading done in between stays', world(async w => {
    const { engine } = w;
    if (w.root) return;
    await fixture(engine, async () => { for (const key of [PAGE_EMBED_CAP_KEY, PAGE_DERIVATION_CAP_KEY]) await engine.setConfig(key, 'off'); });
    const slug = 'conversations/2025-01-01-undone', body = chatDays(0, 100, 1);
    await put(w, slug, chatPage('Undone', body));
    const since = await databaseInstant(engine, { floor: true });
    const first = (await read(engine, slug)).calls;
    await thereAndBack(w, slug, ['--since', since]);
    await put(w, slug, chatPage('Undone', `${body}\n\n${chatDays(100, 2, 1)}`));
    const grown = (await read(engine, slug)).calls;
    expect([grown.length > 0, grown.length < 10, grown.filter(text => first.includes(text))]).toEqual([true, true, []]);

    const short = 'conversations/2025-01-01-between';
    await put(w, short, chatPage('Between', chatDays(0, 4, 2)));
    const run = await databaseInstant(engine, { floor: true });
    await expect(read(engine, short, { abortAfter: 2 })).rejects.toThrow('aborted');
    const facts = (await activeFacts(engine)).length;
    const taken = await approve(w, await repair(w, ['--since', run]));
    expect((await activeFacts(engine)).length).toBe(facts - 2);
    await records(engine, short, [[0, await databaseInstant(engine)]]);
    const between = (await reading(engine, short)).filter(({ row }) => (row as { occurrence_id: number }).occurrence_id === 0);
    await approve(w, await repair(w, ['--undo', taken.details!.id]));
    expect((await activeFacts(engine)).length).toBe(facts);
    expect([between.length, await reading(engine, short)]).toEqual([1, between]);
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
    await thereAndBack(w, slug, middle);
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
    // No fact of this run is saved yet, only what it read.
    await thereAndBack(w, slug, replaced);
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

  test('of an erased conversation nothing comes back, neither by an undo nor as an older fact; of a deleted one it does', world(async w => {
    const { engine } = w;
    const remove = async (slug: string) => submitPageMutation(w.ctx, { operation: 'delete_page', params: { slug, request_id: randomUUID(), expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision } });
    const erase = async (slug: string) => {
      await remove(slug);
      if (w.root) await settleManagedGitEffects(engine);
      expect((await purgeDeletedPagesCoordinated(engine, 0)).slugs).toEqual([slug]);
    };
    await extract(w, { [PLAN]: [LEAD], [PRICE]: [LATER], [OTHER]: [CORRECTED] });
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [USED], [PRICE]: [CONFIRMED], [OTHER]: [NOTED] }, { force: true });
    await erase(OTHER);
    const taken = await approve(w, await repair(w, ['--since', since]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, LATER).sort());

    const undo = ['--undo', taken.details!.id];
    const early = await repair(w, undo);
    await erase(PRICE);
    const preview = await repair(w, undo);
    expect(preview.residuals).toMatchObject({ facts: 1, conversations: 1, older_facts_replaced_again: 1 });
    await remove(PLAN);
    expect(early.apply_command).not.toBe(preview.apply_command);
    await approve(w, early);
    expect(await activeFacts(engine)).toEqual(text(USED));
    await expect(repair(w, undo)).rejects.toMatchObject({ code: 'invalid_params' });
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

  test('an older fact comes back beside one that stays and differs only in a sign', world(async w => {
    const { engine } = w;
    const down: Claim = { fact: 'Sales of acme-example changed by -5% in March.', entity_slug: ACME }, up: Claim = { ...down, fact: 'Sales of acme-example changed by 5% in March.' };
    await extract(w, { [PLAN]: [down] });
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [up, LATER] }, { force: true });
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [up.fact]);
    await fixture(engine, () => setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }));
    const preview = await repair(w, ['--since', since]);
    expect(preview.residuals).toMatchObject({ facts: 1, kept_owner_confirmed: 1, given_back: 1 });
    await approve(w, preview);
    expect((await activeFacts(engine)).sort()).toEqual(text(down, up).sort());
  }), 120_000);

  test('a sentence forgotten or corrected after the run does not come back, whatever subject or private mark the older fact has', world(async w => {
    const { engine } = w;
    const visibility = (value: string) => engine.setConfig('facts.default_visibility', value);
    const say = (name: string): Claim => ({ fact: `Alice-example moved the ${name} to Friday.` });
    const [forgotten, corrected, replaced, copied, kept, elsewhere, late] = ['launch', 'review', 'dinner', 'lunch', 'call', 'visit', 'demo'].map(say) as [Claim, Claim, Claim, Claim, Claim, Claim, Claim];
    const active = async (claim: Claim) => (await engine.executeRaw<{ id: number }>(`SELECT id::int FROM facts WHERE fact=$1 AND source='${RUN}' AND expired_at IS NULL`, [claim.fact])).map(row => row.id);
    const forget = async (claim: Claim) => operationsByName.forget_fact!.handler(w.ctx, { id: (await active(claim))[0], reason: 'wrong' });
    const supersede = async (claim: Claim, by: string) => {
      const [id] = await active(claim);
      await fixture(engine, async () => {
        const [next] = (await engine.insertFacts([{ fact: by, kind: 'fact', entity_slug: ALICE, visibility: 'world', source: 'mcp:remember', row_num: 900 + id!, source_markdown_slug: PLAN }], { source_id: 'default' })).ids;
        await engine.executeRaw('UPDATE facts SET expired_at=now(), superseded_by=$2 WHERE id=$1', [id, next]);
      });
    };
    // Forgotten about someone else before the run: the older fact of this conversation was alive when the run came.
    await extract(w, { [PRICE]: [{ ...elsewhere, entity_slug: ACME }] });
    await forget(elsewhere);
    await visibility('private');
    await extract(w, { [PLAN]: [forgotten, { ...corrected, entity_slug: 'Bob Example' }, replaced, copied, kept, { ...elsewhere, entity_slug: ALICE }, late] });
    const old = (await engine.executeRaw<{ visibility: string }>(`SELECT DISTINCT visibility FROM facts WHERE source='${RUN}' AND expired_at IS NULL`));
    expect(old).toEqual([{ visibility: 'private' }]);
    await visibility('world');
    await Bun.sleep(5);
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [forgotten, corrected, replaced, copied, kept, late].map(claim => ({ ...claim, entity_slug: ALICE })) }, { force: true });
    const until = await databaseInstant(engine);
    await forget(forgotten);
    await operationsByName.correct!.handler(w.ctx, { rule: 'Never say that the review moved.', entity: ALICE, provenance: 'my notes', fact_id: String((await active(corrected))[0]) });
    await supersede(replaced, 'Alice-example cancelled the dinner.');
    await supersede(copied, copied.fact);

    const preview = await repair(w, ['--since', since, '--until', until]);
    expect(preview.residuals).toMatchObject({ facts: 2, given_back: 4, not_given_back: 3 });
    const listed = (preview.details!.examples as Array<{ title: string; examples: string[] }>).find(group => group.title.startsWith('Older facts that stay gone'))!.examples;
    expect(listed.map(line => line.replace(/^\S+ /, '')).sort()).toEqual([`${forgotten.fact} (forgotten)`, `${corrected.fact} (forgotten)`, `${replaced.fact} (corrected)`].sort());
    const taken = await approve(w, preview);
    expect((await activeFacts(engine)).sort()).toEqual(text(copied, kept, elsewhere, late).sort());

    // Forgotten after the take-back: an undo does not bring the run's own copy back either.
    await forget(late);
    await approve(w, await repair(w, ['--undo', taken.details!.id]));
    expect(await activeFacts(engine)).toEqual(text(kept));
    expect(await engine.executeRaw("SELECT 1 FROM facts WHERE write_origin ? 'taken_back'")).toEqual([]);
  }), 120_000);

  test('an older fact the run made private comes back private and is named, and an undo restores everything', world(async w => {
    const { engine } = w;
    const marks = async () => Object.fromEntries((await engine.executeRaw<{ fact: string; visibility: string }>(`SELECT fact, visibility FROM facts WHERE source='${RUN}' AND expired_at IS NULL`)).map(row => [row.fact, row.visibility]));
    await extract(w, { [PLAN]: [LEAD, CONFIRMED], [OTHER]: [LATER] });
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [CONFIRMED.fact]);
    await fixture(engine, () => setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }));
    await engine.setConfig('facts.default_visibility', 'private');
    const before = await state(w);
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD, CONFIRMED] }, { force: true });
    const until = await databaseInstant(engine), during = await state(w);
    await Bun.sleep(5);
    // Another run makes this one private, so the list leaves it out.
    await extract(w, { [OTHER]: [LATER] }, { force: true });
    const live = await marks();
    expect(live).toEqual({ [LEAD.fact]: 'private', [CONFIRMED.fact]: 'private', [LATER.fact]: 'private' });
    const preview = await repair(w, ['--since', since, '--until', until]);
    expect(preview.residuals).toMatchObject({ made_private: 2 });
    const named = (preview.details!.examples as Array<{ title: string; examples: string[] }>).find(group => group.title.includes('stay private'))!.examples;
    expect(named.map(line => line.replace(/^\S+ /, '')).sort()).toEqual(text(LEAD, CONFIRMED).sort());
    expect(preview.warnings!.join(' ')).toContain('gbrain repair open-facts');
    const taken = await approve(w, preview);
    expect(await marks()).toEqual(live);
    const plan = (rows: Record<string, unknown>[]) => rows.map(({ row }) => row as Record<string, unknown>).filter(row => row.source_markdown_slug === PLAN && row.source === RUN);
    const bare = ({ write_origin: _, visibility: __, ...row }: Record<string, unknown>) => row;
    const wasLive = plan(before.facts), ids = new Set(wasLive.map(row => row.id));
    expect(plan((await state(w)).facts).filter(row => ids.has(row.id)).map(bare)).toEqual(wasLive.map(bare));
    await approve(w, await repair(w, ['--undo', taken.details!.id]));
    expect(plan((await state(w)).facts)).toEqual(plan(during.facts));

    // The command the preview names opens them, with their ids in a file.
    const again = await repair(w, ['--since', since, '--until', until]);
    await approve(w, again);
    const list = join(process.env.GBRAIN_HOME!, 'ids.txt');
    writeFileSync(list, named.map(line => line.match(/#(\d+) /)![1]).join('\n'));
    const command = again.warnings!.join(' ').match(/gbrain repair (open-facts .*--ids-file) <file>/)![1]!.replace('<source>', 'default').split(' ');
    const open = async (args: string[]) => (JSON.parse((await capture(() => runRepairCommand(engine, [...command, list, ...args, '--json']))).out) as { results: Result[] }).results[0]!;
    await open(['--apply', '--expect', (await open([])).apply_command.match(/--expect ([0-9a-f]+)/)![1]!]);
    expect(await marks()).toEqual({ ...live, [LEAD.fact]: 'world', [CONFIRMED.fact]: 'world' });
  }), 120_000);

  test('what a facts table struck out counts from when it was written, whatever date it names', world(async w => {
    const { engine } = w;
    const [earlier, past] = [{ fact: 'Alice-example has a blue bike.' }, { fact: 'Alice-example rents an office.' }];
    const table = (title: string, rows: Array<{ claim: Claim; struck?: string; validUntil?: string }>) => `---\ntitle: ${title}\ntype: person\n---\n\n${title}.\n\n## Facts\n\n${renderFactsTable(rows.map(({ claim, struck, validUntil }, i) => (
      { rowNum: i + 1, claim: claim.fact, kind: 'fact' as const, confidence: 0.9, visibility: 'world' as const, notability: 'medium' as const, source: 'my notes', active: !struck, ...(struck ? { context: struck } : {}), ...(validUntil ? { validUntil } : {}) })))}\n`;
    const berlin = { claim: { fact: 'Alice-example lives in Berlin.' } };
    // Struck out before the run, on the same day: the conversation said it again afterwards, so its fact comes back.
    await put(w, ACME, table('Acme Example', [{ claim: earlier }]));
    if (w.root) await settleManagedGitEffects(engine);
    await put(w, ACME, table('Acme Example', [{ claim: earlier, struck: 'forgotten: wrong' }]));
    await fixture(engine, () => engine.executeRaw('DELETE FROM fact_withdrawals'));
    await extract(w, { [PLAN]: [CORRECTED, USED, past, earlier, LATER].map(claim => ({ ...claim, entity_slug: null })) });
    await put(w, ALICE, table('Alice Example', [{ claim: CORRECTED }, { claim: USED }, { claim: past }, berlin]));
    await Bun.sleep(5);
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD] }, { force: true });
    if (w.root) await settleManagedGitEffects(engine);
    await put(w, ALICE, table('Alice Example', [{ claim: CORRECTED, struck: 'superseded by #4' }, { claim: USED, struck: 'forgotten: wrong' }, { claim: past, struck: 'ended', validUntil: '2026-01-31' }, berlin]));
    const preview = await repair(w, ['--since', since]);
    expect(preview.residuals).toMatchObject({ facts: 1, given_back: 2, not_given_back: 3 });
    await approve(w, preview);
    expect((await activeFacts(engine)).sort()).toEqual(text(earlier, LATER).sort());
  }), 120_000);

  test('a sentence made private since does not come back open, neither by the take-back nor by its undo', world(async w => {
    const { engine } = w;
    const save = async (claim: Claim, visibility: 'world' | 'private', row_num: number) => Number((await engine.insertFacts([{ fact: claim.fact, kind: 'fact', entity_slug: ALICE, visibility, source: 'mcp:remember', row_num, source_markdown_slug: ALICE }], { source_id: 'default' })).ids[0]);
    const makePrivate = (claim: Claim, row: number) => fixture(engine, async () => {
      const [open] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact=$1 AND source='mcp:remember' AND expired_at IS NULL", [claim.fact]);
      await engine.executeRaw('UPDATE facts SET expired_at=now(), superseded_by=$2 WHERE id=$1', [open!.id, await save(claim, 'private', row)]);
    });
    await extract(w, { [PLAN]: [CORRECTED, LATER] });
    await fixture(engine, async () => { await save(CORRECTED, 'world', 901); await save(USED, 'world', 902); });
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD] }, { force: true });
    await fixture(engine, () => engine.executeRaw(`UPDATE facts SET fact=$1 WHERE source='${RUN}' AND fact=$2`, [USED.fact, LEAD.fact]));
    await Bun.sleep(5);
    await makePrivate(CORRECTED, 903);
    const preview = await repair(w, ['--since', since]);
    expect(preview.residuals).toMatchObject({ facts: 1, given_back: 1, not_given_back: 1 });
    const taken = await approve(w, preview);
    expect(await activeFacts(engine)).toEqual(text(LATER));
    await Bun.sleep(5);
    await makePrivate(USED, 904);
    await approve(w, await repair(w, ['--undo', taken.details!.id]));
    expect(await activeFacts(engine)).toEqual([]);
  }), 120_000);

  test('an undo sees a later reading of a conversation where only older facts came back', world(async w => {
    const { engine } = w;
    await extract(w, { [PLAN]: [CONFIRMED, LATER] });
    const since = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [CONFIRMED] }, { force: true });
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [CONFIRMED.fact]);
    await fixture(engine, () => setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }));
    await fixture(engine, () => engine.executeRaw(`DELETE FROM facts WHERE source LIKE '${RUN}:%'`));
    const taken = await approve(w, await repair(w, ['--since', since]));
    expect((await activeFacts(engine)).sort()).toEqual(text(CONFIRMED, LATER).sort());
    expect(await engine.executeRaw("SELECT 1 FROM facts WHERE write_origin ? 'taken_back' AND NOT write_origin->'taken_back' ? 'at'")).toEqual([]);
    await Bun.sleep(5);
    await extract(w, { [PLAN]: [LEAD] }, { force: true });
    expect((await repair(w, ['--undo', taken.details!.id])).residuals).toMatchObject({ conversations: 0, conversations_read_again: 1 });
  }), 120_000);

  test('two take-backs are undone in reverse order, and saves of the owner in between stay', world(async w => {
    const { engine } = w;
    const first = await databaseInstant(engine, { floor: true });
    await extract(w, { [PLAN]: [LEAD, USED, revenue(20, '2026-02-01', 0.6)], [PRICE]: [revenue(30, '2026-03-01', 0.95)] });
    const second = await databaseInstant(engine);
    await Bun.sleep(5);
    await extract(w, { [PLAN]: [LATER] }, { force: true });
    expect((await activeFacts(engine)).sort()).toEqual(text(LATER, revenue(30, '2026-03-01', 1)).sort());
    const newer = await approve(w, await repair(w, ['--since', second]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, USED, revenue(20, '2026-02-01', 1), revenue(30, '2026-03-01', 1)).sort());
    const all = await approve(w, await repair(w, ['--since', first]));
    expect(await activeFacts(engine)).toEqual([]);

    // The owner saves the page again and forgets one of the taken-back claims.
    if (w.root) await settleManagedGitEffects(engine);
    await put(w, PLAN, `${transcript('Plan')}\nMy own later note.\n`);
    await operationsByName.remember!.handler(w.ctx, { fact: USED.fact, entity: ALICE, provenance: 'my notes' });
    const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [USED.fact]);
    await operationsByName.forget_fact!.handler(w.ctx, { id: Number(id), reason: 'wrong' });

    const early = await repair(w, ['--undo', newer.details!.id]);
    expect(early).toMatchObject({ affected: 0, residuals: { conversations: 0, conversations_taken_back_again: 1 } });
    await approve(w, await repair(w, ['--undo', all.details!.id]));
    expect((await activeFacts(engine)).sort()).toEqual(text(LEAD, revenue(20, '2026-02-01', 1), revenue(30, '2026-03-01', 1)).sort());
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

