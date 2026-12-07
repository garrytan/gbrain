/**
 * Failback after an engine swap (`gbrain engine swap --to pglite|postgres`, docs/guides/engine-swap.md#failback).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the way back from the Rust engine: every write made on Rust after the
 * swap reaches the old primary, the copy is verified by the same read calls on both engines before authority moves,
 * and nothing is written while another writer is active. (2) Fails when a changed, added or removed page, a tag, a
 * link, a timeline entry, a chunk, raw data, a fact, a take, an open loop, a file row, a config key or a source is not
 * copied back; when verification passes although a changed page was not copied; when failback switches authority
 * after a failed verification; when it writes while a writer is active; or when it runs without a succeeded swap.
 * (3) test/engine-swap-run.serial.test.ts runs the same round trip against the real Rust store (addon-gated); this file
 * runs everywhere. (4) Seam: a second PGLite engine stands in for the Rust engine. Failback reads the Rust side only
 * through BrainEngine read calls the Rust engine serves (src/core/rust-engine/members.ts), so any engine that serves
 * them exercises the same code. The primary is real PGLite, and real Postgres when DATABASE_URL is set (CI's Postgres
 * arm; locally PG17 with an ICU database). The route probe is injected; the config switch is real (GBRAIN_HOME).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OperationError } from '../src/core/ops/contract.ts';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord, writeSwapRecord } from '../src/core/engine-swap/record.ts';
import { restoreAuthority } from '../src/core/engine-swap/route.ts';
import { copyBack, diffBrains } from '../src/core/engine-swap/failback-copy.ts';
import { sealPageTextProjection } from '../src/core/page-state/text-seal.ts';
import { readGraduationRow, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import {
  FAILBACK_ACCEPTED_LOSSES, planFailback, runFailback, verifyFailback, type FailbackDeps,
} from '../src/core/engine-swap/failback.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { embeddingDims, openFailbackWorld, openPglite, RUN, vector, writeAfterSwap, type FailbackArm, type FailbackWorld } from './helpers/failback-world.ts';
import { withEnv } from './helpers/with-env.ts';

const URL_ = process.env.DATABASE_URL;

const arms: FailbackArm[] = [
  { name: 'PGLite', previous: { key: 'failback-pglite', engine: 'pglite', database_path: '/brains/old.pglite' }, open: openPglite },
];
if (URL_) {
  arms.push({ name: 'Postgres', previous: { key: 'failback-postgres', engine: 'postgres', database_path: '' },
    open: async () => { const r = await isolatedPersistencePostgres(URL_, 'instance', 4, { collation: 'icu-en-US' }); return { engine: r.engine, close: r.close }; } });
}

const inHome = <T>(w: FailbackWorld, fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: w.home }, fn);
const configEngine = (w: FailbackWorld): string => JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).engine;

async function expectRefused(p: Promise<unknown>, reason: string): Promise<OperationError> {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OperationError);
  expect((error as OperationError).code).toBe('engine_swap_refused');
  expect((error as OperationError).reason).toBe(reason);
  return error as OperationError;
}

for (const arm of arms) {
  describe(`failback to a ${arm.name} primary`, () => {
    /** One world per scenario, opened in beforeAll and closed in afterAll. */
    function scenario(name: string, over: ((e: { primary: BrainEngine; rust: BrainEngine }) => Partial<FailbackDeps>) | undefined, body: (w: FailbackWorld) => Promise<void>, timeout: number): void {
      describe(name, () => {
        let w: FailbackWorld;
        beforeAll(async () => { w = await openFailbackWorld(arm, over); }, 180_000);
        afterAll(async () => { await w?.close(); });
        test(name, () => body(w), timeout);
      });
    }

    scenario('the plan names the accepted losses with counts before anything is written', undefined, async w => {
      await writeAfterSwap(w.rust);
      const before = await verifyFailback(w.rust, w.primary);
      expect(before.ok).toBe(false);
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.target).toBe(arm.previous.engine);
      expect(plan.pages).toMatchObject({ changed: 1, added: 1, removed: 1 });
      expect(plan.losses.accepted.map(l => l.name)).toEqual([...FAILBACK_ACCEPTED_LOSSES]);
      expect(plan.losses.accepted.find(l => l.name === 'page_version_collapse')!.count).toBe(1);
      expect(plan.losses.accepted.find(l => l.name === 'new_row_ids')!.count).toBe(1);
      expect(plan.losses.not_carried_tables).toContain('page_versions');
      expect(plan.losses.not_carried_tables).not.toContain('pages');
      expect(plan.plan_hash).toMatch(/^[0-9a-f]{16}$/);
      // Read only: the primary still has the pre-swap page, the fence and the cutover row; config still names rust.
      expect((await w.primary.getPage('people/alice-example'))!.compiled_truth).toBe('Alice runs widget-co.');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect(configEngine(w)).toBe('rust');
    }, 120_000);

    scenario('swap, write on Rust, failback: every write is copied back and verified by the same reads on both engines', undefined, async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect(done.failback!.verify!.ok).toBe(true);
      const check = await verifyFailback(w.rust, w.primary);
      expect(check.mismatches).toEqual([]);
      expect(check.ok).toBe(true);
      expect((await w.primary.getPage('people/alice-example'))!.compiled_truth).toBe('Alice now runs acme-example.');
      expect(await w.primary.getTags('people/alice-example')).toEqual(['operator']);
      expect((await w.primary.getLinks('people/alice-example')).map(l => l.to_slug).sort()).toEqual(['companies/acme-example', 'companies/widget-co']);
      expect(await w.primary.getPage('notes/old-example')).toBeNull();
      expect((await w.primary.getTimeline('companies/acme-example')).map(t => t.summary)).toEqual(['Founded']);
      expect((await w.primary.getChunksWithEmbeddings('companies/acme-example', { includeUnsealed: true }))[0]!.chunk_text).toBe('Made after the swap.');
      expect((await w.primary.getRawData('companies/acme-example')).map(r => r.data)).toEqual([{ b: 2 }]);
      const facts = await w.primary.listFactsKeyset('default', null, { activeOnly: false });
      expect(facts.map(f => f.fact)).toEqual(['Alice prefers mornings']);
      expect(facts[0]!.expired_at).not.toBeNull();
      expect(await w.primary.getConfig('example.setting')).toBe('after');
      expect((await w.primary.listOpenLoops()).map(l => l.summary)).toEqual(['Send the deck']);
      // Authority is back on the old engine, the fence is gone, and the graduation row closed the run.
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
      expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
      expect(readSwapRecord(w.deps.recordPath)!.failback!.state).toBe('succeeded');
      await w.primary.putPage('notes/after-failback', { type: 'note', title: 'After', compiled_truth: 'Writes work again.', timeline: '' });
    }, 180_000);

    scenario('verification fails when a changed page is not copied back, and authority stays on Rust', ({ rust }) => ({
      // A write that lands on Rust after the copy and before the verification: the copy never saw it.
      beforeVerify: async () => {
        await rust.putPage('companies/widget-co', { type: 'note', title: 'companies/widget-co', compiled_truth: 'Changed after the copy.', timeline: '', frontmatter: { tags: [] } });
      },
    }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      const error = await expectRefused(inHome(w, () => runFailback(w.deps, plan.plan_hash)), 'failback_mismatch');
      expect(error.message).toContain('companies/widget-co');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect((await readGraduationRow(w.primary))!.state).toBe('cutover');
      const record = readSwapRecord(w.deps.recordPath)!;
      expect(record.failback!.state).toBe('copied');
      expect(record.failback!.error!.code).toBe('failback_mismatch');
    }, 180_000);

    scenario('a fact added on Rust after the swap refuses failback by name, before any write', undefined, async w => {
      await writeAfterSwap(w.rust);
      await w.rust.insertFact({ fact: 'Acme was founded after the swap', entity_slug: 'companies/acme-example', source: 'test' }, { source_id: 'default' });
      const error = await expectRefused(inHome(w, () => planFailback(w.deps)), 'failback_unavailable');
      expect(error.message).toContain('1 fact(s) were added on the Rust engine');
      expect(error.message).toContain('facts.event_type');
      expect((await w.primary.getPage('people/alice-example'))!.compiled_truth).toBe('Alice runs widget-co.');
      expect(configEngine(w)).toBe('rust');
    }, 120_000);

    scenario('a changed page with an image chunk refuses failback by name, before any write', undefined, async w => {
      await w.rust.upsertChunks('companies/widget-co', [{ chunk_index: 0, chunk_text: 'A company logo.', chunk_source: 'compiled_truth', modality: 'image' }]);
      const error = await expectRefused(inHome(w, () => planFailback(w.deps)), 'failback_unavailable');
      expect(error.message).toContain('companies/widget-co');
      expect(error.message).toContain('embedding_image');
      expect(configEngine(w)).toBe('rust');
    }, 120_000);

    scenario('failback refuses while a writer is active, before any write', () => ({ writers: async () => 'gbrain serve (pid 4242) holds the Rust store' }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback({ ...w.deps, writers: async () => null }));
      const error = await expectRefused(inHome(w, () => runFailback(w.deps, plan.plan_hash)), 'brain_in_use');
      expect(error.message).toContain('pid 4242');
      expect((await w.primary.getPage('people/alice-example'))!.compiled_truth).toBe('Alice runs widget-co.');
      expect(await w.primary.getPage('companies/acme-example')).toBeNull();
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect(readSwapRecord(w.deps.recordPath)!.failback).toBeUndefined();
    }, 120_000);

    // A stop after the config went back to the old engine and before the switch was recorded (a crash, or a read that
    // threw): the record says verified, the config names the old engine, and every later run used to refuse.
    scenario('a stop after the config went back and before the switch was recorded resumes to succeeded and drops the fence', undefined, async w => {
      await writeAfterSwap(w.rust);
      const record = readSwapRecord(w.deps.recordPath)!;
      await copyBack(w.primary, RUN, await diffBrains(w.rust, w.primary));
      const at = new Date('2026-11-24T21:00:00Z').toISOString();
      writeSwapRecord(w.deps.recordPath, { ...record, failback: { state: 'verified', plan_hash: 'stoppedplan', target: arm.previous.engine, started_at: at, updated_at: at, error: null } });
      await inHome(w, async () => restoreAuthority(record.switch!.previous, { runDir: w.deps.runDir, runId: RUN }));
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      // Read only runs work in that state too.
      expect((await inHome(w, () => planFailback(w.deps))).pages).toMatchObject({ changed: 0, added: 0, removed: 0 });
      const done = await inHome(w, () => runFailback(w.deps, 'stoppedplan'));
      expect(done.failback!.state).toBe('succeeded');
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
      expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      expect(readSwapRecord(w.deps.recordPath)!.failback!.state).toBe('succeeded');
    }, 180_000);

    // The Rust engine's tag writes do not touch a page's text seal; the stand-in's do, so the test seals it again, as Rust keeps it.
    const seal = async (e: BrainEngine, body: string): Promise<void> => {
      await e.sealChunks('people/alice-example', [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', embedding: vector(await embeddingDims(e), 3), model: 'test-model', token_count: 4 }], { sourceId: 'default' });
    };
    const revisions = async (e: BrainEngine) => (await e.executeRaw<{ k: string | null; t: string | null }>(
      `SELECT knowledge_revision::text AS k, text_projection_revision::text AS t FROM pages WHERE slug = 'people/alice-example'`))[0]!;

    scenario('a tag added on Rust to a sealed page leaves the page sealed on the old primary, and verification flags a seal that differs', undefined, async w => {
      await withGraduationRun(w.primary, RUN, tx => seal(tx, 'Alice runs widget-co.'));
      await seal(w.rust, 'Alice runs widget-co.');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      await w.rust.addTag('people/alice-example', 'vip');
      await sealPageTextProjection(w.rust, 'people/alice-example', 'default');
      const rust = await revisions(w.rust);
      expect(rust.t).toBe(rust.k);
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.pages).toMatchObject({ changed: 1, added: 0, removed: 0 });
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect(await w.primary.getTags('people/alice-example')).toEqual(['founder', 'vip']);
      const old = await revisions(w.primary);
      expect(old.t).not.toBeNull();
      expect(old.t).toBe(old.k);
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      // A seal that differs between the engines is a mismatch by name, not a pass.
      await withGraduationRun(w.primary, RUN, tx => tx.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE slug = 'people/alice-example'`));
      const check = await verifyFailback(w.rust, w.primary);
      expect(check.ok).toBe(false);
      expect(check.mismatches).toEqual([{ part: 'pages.sealed', key: 'default/people/alice-example' }]);
    }, 180_000);

    // A soft-deleted page keeps its dependent rows and its recovery window; a purged page leaves no trace.
    scenario('a page soft-deleted on Rust stays restorable on the old primary, and a page purged on Rust is gone from it', undefined, async w => {
      const scope = { sourceId: 'default' };
      const old = (slug: string) => ({ type: 'note' as const, title: slug, compiled_truth: `Before the swap: ${slug}.`, timeline: '', frontmatter: { tags: [] } });
      // Before the swap both engines held a soft-deleted page; after it, the Rust engine purged that page.
      await withGraduationRun(w.primary, RUN, tx => tx.putPage('notes/purged-example', old('notes/purged-example')));
      await w.rust.putPage('notes/purged-example', old('notes/purged-example'));
      await withGraduationRun(w.primary, RUN, async tx => {
        await tx.softDeletePages(['notes/purged-example'], scope);
      });
      await w.rust.softDeletePages(['notes/purged-example'], scope);
      const [stamp] = await w.rust.executeRaw<{ at: string }>(`SELECT deleted_at::text AS at FROM pages WHERE slug = 'notes/purged-example'`);
      await withGraduationRun(w.primary, RUN, tx => tx.executeRaw(`UPDATE pages SET deleted_at = $1::timestamptz WHERE slug = 'notes/purged-example'`, [stamp!.at]));
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      expect((await w.rust.purgeDeletedPages(0)).slugs).toEqual(['notes/purged-example']);
      // The page that was live at the swap and is soft-deleted on Rust now (writeAfterSwap).
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      // Soft-deleted on Rust: soft-deleted on the primary, every dependent row kept, and `gbrain restore` works.
      const kept = await w.primary.getPage('notes/old-example', { ...scope, includeDeleted: true });
      expect(kept).not.toBeNull();
      expect(kept!.deleted_at).not.toBeNull();
      expect(await w.primary.getPage('notes/old-example', scope)).toBeNull();
      const [rows] = await w.primary.executeRaw<{ chunks: number }>(`SELECT count(*)::int AS chunks FROM content_chunks WHERE page_id = $1`, [kept!.id]);
      expect(rows!.chunks).toBe(1);
      // Purged on Rust: gone from the primary, however it got there.
      expect(await w.primary.getPage('notes/purged-example', { ...scope, includeDeleted: true })).toBeNull();
      expect(await w.primary.restorePage('notes/old-example', scope)).toBe(true);
      expect((await w.primary.getPage('notes/old-example', scope))!.compiled_truth).toBe('Removed on Rust later.');
    }, 180_000);

    scenario('a write on Rust between the plan check and the copy is refused before anything is written', undefined, async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      // runFailback reads both engines to check the plan hash, then again before it copies; a write lands between the two.
      const listAll = w.rust.listAllPageRefs.bind(w.rust);
      let reads = 0;
      w.rust.listAllPageRefs = async () => {
        if (++reads === 2) await w.rust.putPage('notes/slipped-in', { type: 'note', title: 'Slipped in', compiled_truth: 'Written after the plan was checked.', timeline: '', frontmatter: { tags: [] } });
        return listAll();
      };
      const error = await inHome(w, () => runFailback(w.deps, plan.plan_hash)).then(() => null, (e: unknown) => e);
      w.rust.listAllPageRefs = listAll;
      expect((error as OperationError).code).toBe('preview_changed');
      expect(reads).toBe(2);
      // Nothing was written: the primary has none of the Rust edits, still fenced, and no failback state was recorded.
      expect((await w.primary.getPage('people/alice-example'))!.compiled_truth).toBe('Alice runs widget-co.');
      expect(await w.primary.getPage('notes/slipped-in')).toBeNull();
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect(configEngine(w)).toBe('rust');
      expect(readSwapRecord(w.deps.recordPath)!.failback).toBeUndefined();
    }, 180_000);

    scenario('failback refuses without a succeeded swap, and on a changed plan', undefined, async w => {
      const record = readSwapRecord(w.deps.recordPath)!;
      writeSwapRecord(w.deps.recordPath, { ...record, state: 'verified', switch: undefined });
      await expectRefused(inHome(w, () => planFailback(w.deps)), 'failback_unavailable');
      writeSwapRecord(w.deps.recordPath, record);
      const plan = await inHome(w, () => planFailback(w.deps));
      await writeAfterSwap(w.rust);
      const changed = await inHome(w, () => runFailback(w.deps, plan.plan_hash)).then(() => null, (e: unknown) => e);
      expect((changed as OperationError).code).toBe('preview_changed');
      expect(configEngine(w)).toBe('rust');
    }, 120_000);
  });
}
