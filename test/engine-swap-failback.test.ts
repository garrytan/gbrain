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
import { readSwapRecord, REAL_FS, writeSwapRecord } from '../src/commands/engine-swap-world/record.ts';
import { readGraduationRow, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import {
  FAILBACK_ACCEPTED_LOSSES, planFailback, runFailback, verifyFailback, type FailbackDeps,
} from '../src/core/engine-swap/failback.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { canonical } from '../src/core/engine-swap/failback-read.ts';
import { alignTimestamps } from './helpers/failback-world.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openFailbackWorld, openPglite, RUN, writeAfterSwap, type FailbackArm, type FailbackWorld } from './helpers/failback-world.ts';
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

/** The Rust stand-in with a seam on its page-ref listing, the first read of every full comparison. */
interface RefsHook { calls: number; onRefs: ((call: number) => Promise<void>) | null }
function tapped(rust: BrainEngine, hook: RefsHook): BrainEngine {
  return new Proxy(rust, { get(target, prop) {
    if (prop === 'listAllPageRefs') {
      return async (...args: unknown[]) => { hook.calls++; await hook.onRefs?.(hook.calls); return (target.listAllPageRefs as (...a: unknown[]) => unknown)(...args); };
    }
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}
const refsHook = (): RefsHook => ({ calls: 0, onRefs: null });
const armed = (hook: RefsHook, onRefs: (call: number) => Promise<void>): void => { hook.calls = 0; hook.onRefs = onRefs; };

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
      // Failback is a replay, not new authorship: high-trust rows and their
      // JSON origins must survive the primary's write triggers unchanged.
      await w.rust.transaction(tx => withTrustPromotion(tx, 'user_confirmed', async () => {
        await tx.executeRaw(`UPDATE facts SET trust_tier = 'user_confirmed', write_origin = $1::text::jsonb WHERE fact = 'Alice prefers mornings'`,
          [JSON.stringify({ channel: 'test', imported: true })]);
        await tx.executeRaw(`UPDATE takes SET trust_tier = 'operator_curated', write_origin = $1::text::jsonb WHERE claim = 'It will grow'`,
          [JSON.stringify({ channel: 'test', imported: true })]);
      }));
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
      expect((await w.primary.executeRaw<{ trust_tier: string; write_origin: unknown }>(
        `SELECT trust_tier, write_origin FROM facts WHERE fact = 'Alice prefers mornings'`))[0]).toEqual({ trust_tier: 'user_confirmed', write_origin: { channel: 'test', imported: true } });
      expect((await w.primary.executeRaw<{ trust_tier: string; write_origin: unknown }>(
        `SELECT trust_tier, write_origin FROM takes WHERE claim = 'It will grow'`))[0]).toEqual({ trust_tier: 'operator_curated', write_origin: { channel: 'test', imported: true } });
      expect(await w.primary.getConfig('example.setting')).toBe('after');
      expect((await w.primary.listOpenLoops()).map(l => l.summary)).toEqual(['Send the deck']);
      // Authority is back on the old engine, the fence is gone, and the graduation row closed the run.
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
      expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
      expect(readSwapRecord(w.deps.recordPath)!.failback!.state).toBe('succeeded');
      await w.primary.putPage('notes/after-failback', { type: 'note', title: 'After', compiled_truth: 'Writes work again.', timeline: '' });
    }, 180_000);

    // MIG-10: JSON member names that are also Object.prototype names are ordinary own data and must survive comparison and replay.
    scenario('a page failback rewrites keeps the old primary body as a page version, as the plan promises', undefined, async w => {
      await writeAfterSwap(w.rust);
      expect(await w.primary.getVersions('people/alice-example')).toEqual([]);
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect((await w.primary.getPage('people/alice-example'))!.compiled_truth).toBe('Alice now runs acme-example.');
      // One version, holding the body the old primary had before the copy overwrote it.
      const versions = await w.primary.getVersions('people/alice-example');
      expect(versions.map(v => v.compiled_truth)).toEqual(['Alice runs widget-co.']);
      // A page created on Rust has no earlier primary body to keep; a page removed on Rust is deleted outright.
      expect(await w.primary.getVersions('companies/acme-example')).toEqual([]);
    }, 180_000);

    scenario('a page soft-deleted on Rust is carried as a soft delete and can be restored; a page purged on Rust is deleted outright', undefined, async w => {
      const gone = { sourceId: 'default', includeDeleted: true };
      await w.rust.softDeletePage('notes/old-example', { sourceId: 'default' });
      await w.rust.deletePage('companies/widget-co', { sourceId: 'default' });
      const deletedAt = (await w.rust.getPage('notes/old-example', gone))!.deleted_at;
      expect(deletedAt).toBeTruthy();
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      // Soft delete: the row stays, with the Rust deleted_at; ordinary reads do not see it.
      const row = await w.primary.getPage('notes/old-example', gone);
      expect(row).not.toBeNull();
      expect(new Date(row!.deleted_at as never).getTime()).toBe(new Date(deletedAt as never).getTime());
      expect(await w.primary.getPage('notes/old-example', { sourceId: 'default' })).toBeNull();
      // Its page version is kept, and the soft delete is undoable on the old primary.
      expect((await w.primary.getVersions('notes/old-example', { sourceId: 'default' })).map(v => v.compiled_truth)).toEqual(['Removed on Rust later.']);
      expect(await w.primary.restorePage('notes/old-example', { sourceId: 'default' })).toBe(true);
      const back = await w.primary.getPage('notes/old-example', { sourceId: 'default' });
      expect(back!.compiled_truth).toBe('Removed on Rust later.');
      expect((await w.primary.getChunksWithEmbeddings('notes/old-example', { includeUnsealed: true })).map(c => c.chunk_text)).toEqual(['Removed on Rust later.']);
      // Purge: absent on Rust, soft-deleted form included, so the primary row goes.
      expect(await w.primary.getPage('companies/widget-co', gone)).toBeNull();
    }, 180_000);

    scenario('a page that exists on Rust only as a soft delete is listed and carried, with no primary row before', undefined, async w => {
      const gone = { sourceId: 'default', includeDeleted: true };
      // Made after the swap and deleted before failback: the old primary never had it.
      await w.rust.putPage('notes/made-then-deleted', { type: 'note', title: 'notes/made-then-deleted', compiled_truth: 'Made and removed on Rust.', timeline: '', frontmatter: { tags: [] } });
      await w.rust.softDeletePage('notes/made-then-deleted', { sourceId: 'default' });
      const deletedAt = (await w.rust.getPage('notes/made-then-deleted', gone))!.deleted_at;
      expect(deletedAt).toBeTruthy();
      expect(await w.primary.getPage('notes/made-then-deleted', gone)).toBeNull();
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      const row = await w.primary.getPage('notes/made-then-deleted', gone);
      expect(row).not.toBeNull();
      expect(new Date(row!.deleted_at as never).getTime()).toBe(new Date(deletedAt as never).getTime());
      expect(await w.primary.getPage('notes/made-then-deleted', { sourceId: 'default' })).toBeNull();
      // Undoable on the old primary, like a page that was there before the swap.
      expect(await w.primary.restorePage('notes/made-then-deleted', { sourceId: 'default' })).toBe(true);
      expect((await w.primary.getPage('notes/made-then-deleted', { sourceId: 'default' }))!.compiled_truth).toBe('Made and removed on Rust.');
    }, 180_000);

    scenario('raw JSON with a __proto__ member is compared, copied back and verified as own data', undefined, async w => {
      const special = JSON.parse('{"__proto__":"example","n":1,"nested":{"__proto__":{"deep":true},"constructor":"c","toString":"t"}}');
      await w.rust.putRawData('people/alice-example', 'test-feed', special);
      await alignTimestamps(w.primary, w.rust);
      // The primary holds {a:1}; the only difference is data the old normalization could not represent.
      const before = await verifyFailback(w.rust, w.primary);
      expect(before.mismatches).toContainEqual({ part: 'pages.raw', key: 'default/people/alice-example' });
      // A sole-property difference: the primary holds the same object without the __proto__ member.
      const sole = JSON.parse('{"__proto__":"example"}');
      await w.rust.putRawData('companies/widget-co', 'sole-feed', sole);
      await withGraduationRun(w.primary, RUN, tx => tx.putRawData('companies/widget-co', 'sole-feed', {}));
      await alignTimestamps(w.primary, w.rust);
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toContainEqual({ part: 'pages.raw', key: 'default/companies/widget-co' });
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      // Independent of the comparison's own normalization: the destination's stored JSON text, read by SQL.
      const stored = await w.primary.executeRaw<{ slug: string; source: string; data: string }>(
        `SELECT p.slug, r.source, r.data::text AS data FROM raw_data r JOIN pages p ON p.id = r.page_id WHERE r.source IN ('test-feed', 'sole-feed') ORDER BY p.slug, r.source`);
      const byKey = new Map(stored.map(r => [`${r.slug}/${r.source}`, JSON.parse(r.data)]));
      expect(Object.hasOwn(byKey.get('people/alice-example/test-feed'), '__proto__')).toBe(true);
      const alice = byKey.get('people/alice-example/test-feed') as Record<string, any>;
      expect(Object.getOwnPropertyDescriptor(alice, '__proto__')!.value).toBe('example');
      expect(alice.n).toBe(1);
      expect(Object.getOwnPropertyDescriptor(alice.nested, '__proto__')!.value).toEqual({ deep: true });
      expect([alice.nested.constructor, alice.nested.toString]).toEqual(['c', 't']);
      expect(Object.hasOwn(byKey.get('companies/widget-co/sole-feed'), '__proto__')).toBe(true);
      expect((byKey.get('companies/widget-co/sole-feed') as Record<string, unknown>)['__proto__']).toBe('example');
    }, 180_000);

    // MIG-07: the copy writes the diff the plan approved; a write that lands on Rust after the approval never replays.
    const windowFact = refsHook();
    scenario('a fact added on Rust after the plan was approved is not replayed', ({ rust }) => ({ rust: tapped(rust, windowFact) }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      // The 2nd full comparison after approval is the one a reread-before-copy would copy from.
      armed(windowFact, async call => {
        if (call === 2) await w.rust.insertFact({ fact: 'Added in the window', entity_slug: 'companies/acme-example', source: 'test' }, { source_id: 'default' });
      });
      await expectRefused(inHome(w, () => runFailback(w.deps, plan.plan_hash)), 'failback_mismatch');
      const facts = await w.primary.listFactsKeyset('default', null, { activeOnly: false });
      expect(facts.map(f => f.fact)).not.toContain('Added in the window');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, 180_000);

    const windowPage = refsHook();
    scenario('a page changed on Rust after the plan was approved is not replayed', ({ rust }) => ({ rust: tapped(rust, windowPage) }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      armed(windowPage, async call => {
        if (call === 2) await w.rust.putPage('companies/widget-co', { type: 'note', title: 'companies/widget-co', compiled_truth: 'Changed in the window.', timeline: '', frontmatter: { tags: [] } });
      });
      await expectRefused(inHome(w, () => runFailback(w.deps, plan.plan_hash)), 'failback_mismatch');
      expect((await w.primary.getPage('companies/widget-co'))!.compiled_truth).toBe('A company.');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, 180_000);

    // MIG-08: a stop after the route was restored leaves a state the run itself can resume.
    const finalRead = refsHook();
    scenario('a final comparison that throws after the route was restored resumes to succeeded', ({ rust }) => ({ rust: tapped(rust, finalRead) }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      armed(finalRead, async () => { if (configEngine(w) === arm.previous.engine) throw new Error('final read failed'); });
      const stopped = await inHome(w, () => runFailback(w.deps, plan.plan_hash)).then(() => null, (e: unknown) => e);
      expect((stopped as Error).message).toBe('final read failed');
      // The old engine is configured and still fenced: the state the run must be able to resume from.
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect(readSwapRecord(w.deps.recordPath)!.failback!.state).not.toBe('succeeded');
      finalRead.onRefs = null;
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
      expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
    }, 180_000);

    const journal = { failSwitched: false };
    scenario('a journal write that fails after the route was restored resumes to succeeded', () => ({
      fs: { ...REAL_FS, write: (fd: number, data: Uint8Array) => {
        if (journal.failSwitched && Buffer.from(data).toString('utf8').includes('"state": "switched"')) throw new Error('disk full');
        return REAL_FS.write(fd, data);
      } },
    }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      journal.failSwitched = true;
      const stopped = await inHome(w, () => runFailback(w.deps, plan.plan_hash)).then(() => null, (e: unknown) => e);
      expect((stopped as Error).message).toBe('disk full');
      expect(configEngine(w)).toBe(arm.previous.engine);
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      journal.failSwitched = false;
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
      expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
    }, 180_000);

    scenario('a run stopped before the route was restored resumes and reverifies before it releases the fence', ({ rust }) => ({ rust: tapped(rust, finalRead) }), async w => {
      await writeAfterSwap(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      armed(finalRead, async () => { if (configEngine(w) === arm.previous.engine) throw new Error('final read failed'); });
      await inHome(w, () => runFailback(w.deps, plan.plan_hash)).then(() => null, () => null);
      // A write that reached Rust while the old route was configured: the resume must refuse it, not release the fence.
      finalRead.onRefs = null;
      await w.rust.setConfig('example.setting', 'written-after-restore');
      await expectRefused(inHome(w, () => runFailback(w.deps, plan.plan_hash)), 'failback_mismatch');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect(configEngine(w)).toBe('rust');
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

    // MIG-12: two pages with identical chunks but opposite projection freshness (sealed or not) are not equal, and failback copies the freshness.
    const sealedOf = async (e: BrainEngine): Promise<boolean> => (await e.executeRaw<{ s: boolean }>(
      `SELECT COALESCE(knowledge_revision IS NOT NULL AND text_projection_revision::text = knowledge_revision::text, false) AS s FROM pages WHERE slug = 'people/alice-example'`))[0]!.s;
    // The primary is fenced at cutover, so its write goes through the run's own custody.
    const REV = `'00000000-0000-4000-8000-0000000000a1'::uuid`;
    const seal = (e: BrainEngine, on: boolean) => withGraduationRun(e, RUN, async tx => {
      await tx.executeRaw(`UPDATE pages SET knowledge_revision = ${REV} WHERE slug = 'people/alice-example'`);
      await tx.executeRaw(`UPDATE pages SET text_projection_revision = ${on ? REV : 'NULL'} WHERE slug = 'people/alice-example'`);
    });
    for (const [name, rustSealed] of [['sealed on Rust, unsealed on the old primary', true], ['unsealed on Rust, sealed on the old primary', false]] as const) {
      scenario(`identical chunks, ${name}: the plan names the page and failback makes the freshness agree`, undefined, async w => {
        await seal(w.rust, rustSealed); await seal(w.primary, !rustSealed);
        expect([await sealedOf(w.rust), await sealedOf(w.primary)]).toEqual([rustSealed, !rustSealed]);
        const check = await verifyFailback(w.rust, w.primary);
        expect(check.ok).toBe(false);
        expect(check.mismatches.map(m => `${m.part} ${m.key}`)).toEqual(['pages.chunks default/people/alice-example']);
        const plan = await inHome(w, () => planFailback(w.deps));
        expect(plan.pages).toMatchObject({ changed: 1, added: 0, removed: 0 });
        const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
        expect(done.failback!.state).toBe('succeeded');
        expect([await sealedOf(w.rust), await sealedOf(w.primary)]).toEqual([rustSealed, rustSealed]);
        expect((await verifyFailback(w.rust, w.primary)).ok).toBe(true);
      }, 180_000);
    }

    if (arm.name === 'Postgres') scenario('an otherwise matching brain with only an unverifiable fact purge keeps Rust authority', undefined, async w => {
      // The ICU primary has differing fingerprint code points. This tombstone deliberately has no live fact: the
      // reverse guard must refuse on the purge itself, not because a current fact happens to be affected.
      await withGraduationRun(w.primary, RUN, tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
        `INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, reason)
          VALUES ('default', 'world', '*', $1, 'engine-swap reverse probe')`, ['a'.repeat(64)])));
      const plan = await inHome(w, () => planFailback(w.deps));
      const error = await expectRefused(inHome(w, () => runFailback(w.deps, plan.plan_hash)), 'fingerprint_semantics_differ');
      expect(error.message).toContain('1 purged fact tombstone(s) cannot be checked');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, 180_000);
  });
}

// MIG-10: the canonical form keeps JSON members named like Object.prototype members as own data, at every depth.
describe('failback canonical form keeps special JSON member names', () => {
  test('__proto__, constructor and toString round-trip as own properties, nested and in arrays', () => {
    const raw = '{"__proto__":{"x":1},"constructor":{"prototype":2},"toString":"s","list":[{"__proto__":"a","n":1}],"n":1}';
    const text = canonical(JSON.parse(raw));
    const back = JSON.parse(text);
    expect(Object.keys(back).sort()).toEqual(['__proto__', 'constructor', 'list', 'n', 'toString']);
    expect(Object.hasOwn(back, '__proto__')).toBe(true);
    expect(Object.hasOwn(back.list[0], '__proto__')).toBe(true);
    expect(back.list[0]['__proto__']).toBe('a');
    // Two values that differ only in a __proto__ member have different canonical forms.
    expect(canonical(JSON.parse('{"__proto__":"example"}'))).not.toBe(canonical({}));
    expect(canonical(JSON.parse('{"__proto__":{"a":1},"n":1}'))).not.toBe(canonical(JSON.parse('{"__proto__":{"a":2},"n":1}')));
  });
});
