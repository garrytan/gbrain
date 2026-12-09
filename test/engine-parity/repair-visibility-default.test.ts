/**
 * Engine parity for the default preview of `gbrain repair visibility` (every class: facts, events, aliases, lineage),
 * which `gbrain repair --all` and `doctor --remediate` run on every brain.
 *
 * - An empty brain previews nothing, the same on every arm.
 * - An atom and a Life Chronicle event of a private origin, and a page private by a privacy alias alone, are listed the
 *   same on every arm, with the open twin in another source.
 * - The apply of those page items writes them the same on every arm, through the repair runner, the
 *   `gbrain repair visibility --apply --json` command and `gbrain repair --all --apply --json`; the printed JSON answers
 *   are byte-equal once ids, hashes and times are replaced by their shape.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { resolveRepairScope, type RepairResult } from '../../src/core/repair/core.ts';
import { repairRunner } from '../../src/core/repair/registry.ts';
import { runRepairCommand } from '../../src/commands/repair.ts';
import { runRemediate, runRemediationPlan } from '../../src/commands/doctor/remediate.ts';

import postgres from '#postgres';
import { deadlineBoundEngine, withStatementDeadline } from '../../src/core/statement-deadline.ts';
import { readDeadline, readDeadlineSignal } from '../../src/core/read-deadline.ts';
import { peoplePromotionsPendingCheck } from '../../src/commands/doctor/checks/people-promotions.ts';
import { capabilityRefusal, capabilityUnknownCheck } from '../../src/commands/doctor/budget.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());
const quiet = { info() {}, warn() {}, error() {} } as never;

function shape(result: RepairResult) {
  const { scope, ...rest } = result;
  return JSON.parse(JSON.stringify({ ...rest, scope: { brain_id: typeof scope.brain_id, source_ids: scope.source_ids } })
    .replace(/\b[0-9a-f]{64}\b/g, '<sha256>').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>'));
}
async function withHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-visibility-default-'));
  try { return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn); }
  finally { rmSync(home, { recursive: true, force: true }); }
}
const preview = async (engine: BrainEngine) =>
  shape(await (await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet })).run('visibility', await resolveRepairScope(engine), { explicit: true }));
/** The page items the apply writes: an alias-only private page and its private origin. */
async function seedPageItems(engine: BrainEngine): Promise<void> {
  await engine.putPage('notes/origin', note('Origin', { visibility: 'private' }), { sourceId: 'default' });
  await engine.putPage('notes/aliased', note('Aliased', { access: 'private' }), { sourceId: 'default' });
}
/** The stored frontmatter of the seeded pages after a run. */
async function pageLabels(engine: BrainEngine) {
  const out: Record<string, unknown> = {};
  for (const slug of ['notes/origin', 'notes/aliased']) out[slug] = (await engine.getPage(slug, { sourceId: 'default' }))?.frontmatter ?? null;
  return out;
}
/** What `run` prints with console.log, joined; the command's own output, not a re-rendering. */
async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await run(); } finally { console.log = log; }
  return lines.join('\n');
}
/** A printed JSON answer with the brain id, hashes, uuids, run ids and times replaced by their shape. */
function normalized(text: string): string {
  return text.replace(/\b[0-9a-f]{64}\b/g, '<sha256>').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g, '<time>').replace(/"(elapsed_ms|duration_ms|ms)":\s*\d+/g, '"$1":<n>');
}
const fence = (rows: string[]) => `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.join('\n')}
<!--- gbrain:facts:end -->`;
/** A private page whose facts fence holds a world row, and that row's fact (a world fact from a private source). */
async function seedFencedFact(engine: BrainEngine): Promise<number> {
  await engine.putPage('notes/diary', { type: 'note', title: 'Diary', timeline: '', frontmatter: { visibility: 'private' },
    compiled_truth: `Diary.\n\n## Facts\n\n${fence(['| 1 | Alice-example likes tea | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |'])}\n` });
  await engine.insertFacts([{ fact: 'Alice-example likes tea', entity_slug: null, kind: 'fact', visibility: 'world', source: 'fence',
    row_num: 1, source_markdown_slug: 'notes/diary', embedding: null } as never], { source_id: 'default' });
  return Number((await engine.listWorldFactsFromPrivateSources(['default'], null))[0]!.id);
}
const note = (title: string, frontmatter: Record<string, unknown> = {}, type = 'note') => ({ type: type as 'note', title, compiled_truth: `${title} body.`, timeline: '', frontmatter });

describe('engine parity: gbrain repair visibility default preview', () => {

  parityTest('visibility default preview (all classes) on an empty brain answers the same on every arm', {
    methods: ['listWorldFactsFromPrivateSources', 'listConceptLineageRows'], timeout: 60_000,
  }, async (engine) => withHome(async () => {
    const out = await preview(engine);
    expect(out.affected).toBe(0);
    return out;
  }));

  parityTest('visibility default preview lists an atom, a chronicle event and an alias-only page of a private origin, and the open twin, the same on every arm', {
    methods: ['putPage', 'insertSource', 'listWorldFactsFromPrivateSources', 'listConceptLineageRows'], timeout: 60_000,
  }, async (engine) => withHome(async () => {
    await engine.putPage('notes/origin', note('Origin', { visibility: 'private' }), { sourceId: 'default' });
    await engine.putPage('notes/aliased', note('Aliased', { access: 'private' }), { sourceId: 'default' });
    await engine.putPage('atoms/one', note('Atom', { source_slug: 'notes/origin', visibility: 'world' }, 'atom'), { sourceId: 'default' });
    await engine.putPage('events/one', note('Event', { captured_via: 'life-chronicle:example', event: { depth: 'notes/origin' } }, 'event'), { sourceId: 'default' });
    await engine.insertSource({ id: 'other-example', name: 'other-example', local_path: null, config: {} });
    await engine.putPage('notes/aliased', note('Twin', { visibility: 'world' }), { sourceId: 'other-example' });
    const out = await preview(engine);
    const listed = (out.listing as Array<{ item: string }>).map(entry => entry.item).sort();
    expect(listed).toEqual(['default:atoms/one', 'default:events/one', 'default:notes/aliased'].sort());
    expect((out.residuals as Record<string, number>).open_twins).toBe(1);
    return out;
  }));
  parityTest('visibility apply of the page items writes them on every arm', {
    methods: ['putPage', 'listWorldFactsFromPrivateSources', 'listConceptLineageRows', 'listPageRefsByIds'], timeout: 90_000,
  }, async (engine) => withHome(async () => {
    await seedPageItems(engine);
    const previewed = await (await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet })).run('visibility', await resolveRepairScope(engine), { explicit: true });
    const applied = await (await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet })).run('visibility', await resolveRepairScope(engine), { explicit: true, expect: previewed.preview_hash! });
    return { applied: shape(applied), pages: await pageLabels(engine) };
  }));

  parityTest('CLI: gbrain repair visibility --apply --json prints the same answer on every arm', {
    methods: ['putPage', 'listWorldFactsFromPrivateSources', 'listPageRefsByIds'], timeout: 90_000,
  }, async (engine) => withHome(async () => {
    await seedPageItems(engine);
    const preview = JSON.parse(await printed(() => runRepairCommand(engine, ['visibility', '--json']))) as { results: Array<{ preview_hash?: string }> };
    const hash = preview.results[0]!.preview_hash!;
    const applied = await printed(() => runRepairCommand(engine, ['visibility', '--apply', '--expect', hash, '--json']));
    const answer = { preview: normalized(JSON.stringify(preview)), applied: normalized(applied), pages: await pageLabels(engine) };
    expect((JSON.parse(applied) as { mode: string }).mode).toBe('apply');
    return answer;
  }));

  parityTest('CLI: gbrain repair --all --apply --json reaches the visibility apply and prints the same answer on every arm', {
    methods: ['putPage', 'listWorldFactsFromPrivateSources', 'listPageRefsByIds'], timeout: 120_000,
  }, async (engine) => withHome(async () => {
    await seedPageItems(engine);
    const applied = await printed(() => runRepairCommand(engine, ['--all', '--apply', '--json']));
    const results = (JSON.parse(applied) as { results: Array<{ kind: string }> }).results;
    expect(results.map(r => r.kind)).toContain('visibility');
    return { applied: normalized(applied), pages: await pageLabels(engine) };
  }));

  parityTest('visibility apply rewrites a fenced world fact of a private page as private, the same on every arm', {
    methods: ['putPage', 'insertFacts', 'listWorldFactsFromPrivateSources', 'readFactLiveVisibility'], timeout: 90_000,
  }, async (engine) => withHome(async () => {
    const factId = await seedFencedFact(engine);
    const preview = JSON.parse(await printed(() => runRepairCommand(engine, ['visibility', '--json']))) as { results: Array<{ preview_hash?: string }> };
    const applied = await printed(() => runRepairCommand(engine, ['visibility', '--apply', '--expect', preview.results[0]!.preview_hash!, '--json']));
    const page = await engine.getPage('notes/diary', { sourceId: 'default' });
    const stored = await engine.readFactLiveVisibility(factId);
    const answer = { applied: normalized(applied), fenceRowPrivate: /\| 1 \| Alice-example likes tea \| fact \| 1\.0 \| private \|/.test(page?.compiled_truth ?? ''),
      worldLeft: (await engine.listWorldFactsFromPrivateSources(['default'], null)).length, storedPrivate: stored?.visibility === 'private' || stored?.live === false };
    expect({ fenceRowPrivate: answer.fenceRowPrivate, worldLeft: answer.worldLeft, storedPrivate: answer.storedPrivate })
      .toEqual({ fenceRowPrivate: true, worldLeft: 0, storedPrivate: true });
    return answer;
  }));

  parityTest('doctor --remediate --include-repairs runs the visibility apply and writes the page items the same on every arm', {
    methods: ['putPage', 'listWorldFactsFromPrivateSources', 'listPageRefsByIds', 'listPendingPeoplePromotionReceipts'], timeout: 180_000,
  }, async (engine) => withHome(async () => {
    await seedPageItems(engine);
    const plan = JSON.parse(await printed(() => runRemediationPlan(engine, ['--no-embed', '--json']))) as { plan_hash?: string; repair_steps?: Array<{ kind: string }> };
    expect((plan.repair_steps ?? []).map(step => step.kind)).toContain('visibility');
    const ran = await printed(() => runRemediate(engine, ['--include-repairs', '--no-embed', '--yes', '--expect', plan.plan_hash!, '--json']));
    const repairs = ((JSON.parse(ran) as { repairs?: Array<{ kind: string; status: string; applied?: number }> }).repairs ?? [])
      .map(step => ({ kind: step.kind, status: step.status, applied: step.applied ?? null }));
    const visibility = repairs.filter(step => step.kind === 'visibility');
    expect(visibility.map(step => step.status)).toEqual(['completed']);
    return { repairs, pages: await pageLabels(engine) };
  }));
});

/** Plain backend cases bypass parity's accepted-refusal bookkeeping; none of the seven canonical cases change. */
const receiptBackends = [...testBackends(), ...(rustArmRequested() ? ['rust' as const] : [])];
async function withReceiptEngine<T>(backend: 'pglite' | 'postgres' | 'rust', run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  if (backend === 'rust') {
    const opened = await openRustBrain();
    try { return await run(opened.engine); }
    finally { try { await opened.engine.disconnect(); } finally { removeBrainDir(opened.dir); } }
  }
  if (backend === 'postgres') {
    const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2, { collation: 'en_US' });
    try { return await run(opened.engine); } finally { await opened.close(); }
  }
  const engine = new PGLiteEngine();
  try { await engine.connect({ engine: 'pglite' }); await engine.initSchema(); return await run(engine); }
  finally { await engine.disconnect(); }
}
// Frozen master19 doctor SELECT, independent of the new shared implementation. Do not normalize timestamps/order.
const receiptOracle = (engine: BrainEngine, sourceIds: readonly string[] | null) => engine.executeRaw<{
  id: string; source_id: string; candidate_id: string; digest: string; step: string; updated_at: string;
}>(`SELECT id, source_id, candidate_id, digest, step, updated_at::text AS updated_at FROM people_promotion_receipts
        WHERE state = 'pending' AND ($1::text[] IS NULL OR source_id = ANY($1::text[])) ORDER BY updated_at LIMIT 50`, [sourceIds]);

for (const backend of receiptBackends) {
  test(`direct doctor receipt health succeeds without an accepted refusal (${backend})`, async () => {
    await withReceiptEngine(backend, async engine => {
      // Rust reports the named loss, not a healthy zero. Owner: 9.4 -> 5b-07 (C1=false doctor).
      // Engineering-only pin expires end of December 15, 2026 PST; no merge clearance.
      if (backend === 'rust') {
        let error: unknown;
        try { await peoplePromotionsPendingCheck(engine); } catch (caught) { error = caught; }
        const refusal = capabilityRefusal(error);
        expect(refusal).not.toBeNull();
        if (!refusal) throw new Error('missing native receipt storage must refuse');
        expect(capabilityUnknownCheck('people_promotions_pending', refusal).details?.health).toBe('unknown');
        return;
      }
      const check = await peoplePromotionsPendingCheck(engine);
      expect([check.name, check.status, check.details?.pending]).toEqual(['people_promotions_pending', 'ok', 0]);
      expect(check.message).toBe(backend === 'rust' ? 'No people promote receipts.' : 'Every people promote settled.');
      expect(check.details).toEqual(backend === 'rust' ? { pending: 0 } : {
        pending: 0, receipts: [], docs: 'docs/guides/people-from-chats.md#unsettled-promotes',
      });
    });
  }, 120_000);

  if (backend !== 'rust') {
    test(`typed pending receipts preserve SQL filters, cap, fields and absence (${backend})`, async () => {
      await withReceiptEngine(backend, async engine => {
        expect(await engine.listPendingPeoplePromotionReceipts(null)).toEqual([]);
        await engine.insertSource({ id: 'receipt-other', name: 'receipt-other', local_path: null, config: {} });
        await engine.executeRaw(`INSERT INTO people_promotion_receipts
          (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, step, plan, updated_at)
          SELECT 'receipt-' || n, CASE WHEN n % 2 = 0 THEN 'default' ELSE 'receipt-other' END,
            'historical-incarnation', 'candidate-' || n, 'digest-' || n, 'create', 'people/private-name-example',
            CASE WHEN n = 54 THEN 'committed' WHEN n = 55 THEN 'undone' WHEN n = 56 THEN 'invalidated' ELSE 'pending' END,
            'moves', '{"private_name":"private-name-example"}'::jsonb,
            '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second' FROM generate_series(1, 56) AS n`);
        for (const sourceIds of [null, [], ['default'], ['receipt-other'], ['unknown'], ['default', 'default']] as const) {
          const actual = await engine.listPendingPeoplePromotionReceipts(sourceIds);
          expect(actual).toEqual(await receiptOracle(engine, sourceIds));
          expect(actual).not.toBeNull();
          for (const row of actual!) {
            expect(Object.keys(row).sort()).toEqual(['candidate_id', 'digest', 'id', 'source_id', 'step', 'updated_at']);
            for (const value of Object.values(row)) expect(typeof value).toBe('string');
          }
        }
        const rows = await engine.listPendingPeoplePromotionReceipts(null);
        expect(rows?.length).toBe(50);
        expect([rows?.[0]?.id, rows?.[49]?.id]).toEqual(['receipt-1', 'receipt-50']);
        expect(await engine.listPendingPeoplePromotionReceipts([])).toEqual([]);
        const check = await peoplePromotionsPendingCheck(engine, ['default']);
        expect([check.status, check.details?.pending]).toEqual(['warn', 26]);
        expect(check.details?.receipts).toEqual(await receiptOracle(engine, ['default']));
        expect(check.message).toContain('gbrain people undo receipt-2');
        expect(JSON.stringify(check)).not.toContain('private-name-example');
        // Own disposable brain only: absence and malformed storage must remain different outcomes.
        await engine.executeRaw('ALTER TABLE people_promotion_receipts RENAME TO receipt_fixture_saved');
        try {
          expect(await engine.listPendingPeoplePromotionReceipts(null)).toBeNull();
          expect(await peoplePromotionsPendingCheck(engine)).toEqual({
            name: 'people_promotions_pending', status: 'ok', details: { pending: 0 }, message: 'No people promote receipts.',
          });
          await engine.executeRaw('CREATE TABLE people_promotion_receipts (id text)');
          try {
            await expect(engine.listPendingPeoplePromotionReceipts(null)).rejects.toMatchObject({ code: '42703' });
            expect((await peoplePromotionsPendingCheck(engine)).details?.pending).toBe('unknown');
          } finally { await engine.executeRaw('DROP TABLE people_promotion_receipts'); }
        } finally { await engine.executeRaw('ALTER TABLE receipt_fixture_saved RENAME TO people_promotion_receipts'); }
      });
    }, 120_000);
  } else {
    test('typed Rust receipts keep health unknown until native storage exists', async () => {
      await withReceiptEngine('rust', async engine => {
        for (const sourceIds of [null, [], ['default'], ['unknown']] as const) {
          await expect(engine.listPendingPeoplePromotionReceipts(sourceIds)).rejects.toMatchObject({ code: 'engine_capability_missing' });
        }
        await expect(peoplePromotionsPendingCheck(engine)).rejects.toMatchObject({ code: 'engine_capability_missing' });
        await engine.disconnect();
        await expect(engine.listPendingPeoplePromotionReceipts(null)).rejects.toMatchObject({ code: 'engine_closed' });
      });
    }, 120_000);
  }
}

if (testBackends().includes('postgres')) {
  test('typed people receipts preserve owner-only Postgres permissions and RLS', async () => {
    const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2, { collation: 'en_US' });
    const engine = opened.engine;
    const role = `gbrain_test_receipts_${randomUUID().replaceAll('-', '')}`;
    let created = false;
    try {
      await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
      created = true;
      await engine.executeRaw(`INSERT INTO people_promotion_receipts
        (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, plan)
        VALUES ('owner-receipt', 'default', '1', 'candidate', 'digest', 'create', 'people/private-name-example', 'pending', '{}'::jsonb)`);
      expect((await engine.listPendingPeoplePromotionReceipts(null))?.map(row => row.id)).toEqual(['owner-receipt']);
      await expect(engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        await tx.listPendingPeoplePromotionReceipts(null);
      })).rejects.toMatchObject({ code: '42501' });
      // Test-only SELECT grant, no policy: row security must still hide the owner's real positive receipt.
      await engine.executeRaw(`GRANT SELECT ON people_promotion_receipts TO ${role}`);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        const identity = await tx.executeRaw<{ rolsuper: boolean; rolbypassrls: boolean; rls: boolean }>(
          `SELECT rolsuper, rolbypassrls, row_security_active('people_promotion_receipts') AS rls FROM pg_roles WHERE rolname = current_user`);
        expect(identity).toEqual([{ rolsuper: false, rolbypassrls: false, rls: true }]);
        expect(await tx.listPendingPeoplePromotionReceipts(null)).toEqual([]);
        expect(await tx.listPendingPeoplePromotionReceipts(['default'])).toEqual([]);
      });
      expect((await engine.listPendingPeoplePromotionReceipts(null))?.length).toBe(1);
    } finally {
      if (created) {
        await engine.executeRaw(`REVOKE ALL ON people_promotion_receipts FROM ${role}`);
        await engine.executeRaw(`DROP ROLE ${role}`);
      }
      await opened.close();
    }
  }, 120_000);
}

if (testBackends().includes('postgres')) {
test('new receipt read keeps the doctor deadline and releases its blocked Postgres connection', async () => {
  const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2, { collation: 'en_US' });
  const locker = postgres(opened.databaseUrl, { max: 1, prepare: false });
  const inspector = postgres(opened.databaseUrl, { max: 1, prepare: false });
  let release!: () => void;
  let ready!: () => void;
  const released = new Promise<void>(r => { release = r; });
  const locked = new Promise<void>(r => { ready = r; });
  const fallback = setTimeout(() => release(), 2_000);
  const held = locker.begin(async sql => {
    await sql.unsafe('LOCK TABLE people_promotion_receipts IN ACCESS EXCLUSIVE MODE');
    ready();
    await released;
  });
  try {
    await locked;
    const engine = opened.engine;
    // Observe the existing deadline API at its own preparation boundary without replacing SQL/native behavior.
    const seen: Array<{ deadlineAt: number | undefined; signal: boolean }> = [];
    const target = engine as unknown as { preparationRead: (...args: unknown[]) => Promise<unknown> };
    const real = target.preparationRead;
    target.preparationRead = function (...args: unknown[]) {
      seen.push({ deadlineAt: readDeadline(), signal: !!readDeadlineSignal() });
      return real.apply(this, args);
    };
    try {
      const startedAt = Date.now();
      const scope = { startedAt, deadlineAt: startedAt + 400, expired: false };
      await expect(withStatementDeadline(scope, () => deadlineBoundEngine(engine).listPendingPeoplePromotionReceipts(null)))
        .rejects.toBeDefined();
      expect(seen).toEqual([{ deadlineAt: scope.deadlineAt, signal: true }]);
      expect(scope.expired).toBe(true);
      // Native cancellation must discard the blocked read while the other connection STILL holds the lock.
      const waiting = await inspector.unsafe(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
      expect(waiting[0]?.n).toBe(0);
    } finally { target.preparationRead = real; }
  } finally {
    clearTimeout(fallback);
    release();
    await held;
    await inspector.end();
    await locker.end();
    await opened.close();
  }
}, 120_000);
}
