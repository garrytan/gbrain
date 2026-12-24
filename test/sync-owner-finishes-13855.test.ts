/**
 * #13855, #13753: a `gbrain sync` handed to the process that holds a PGLite brain ends like one that runs by itself.
 *
 * The handed sync is many short slices (`runAuthenticatedSyncSlice`). The slice that ends the run derives the links of
 * every page the run imported and does the steps a managed sync does after its import (a refused `remember` is saved, a
 * stray `slug:` line is healed, a decision committed elsewhere is applied), once; the slices before it do none of them.
 * Links a step had no time for stay owed, are counted over the whole run, and the next sync goes on with them.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { performSync, type SyncResult } from '../src/commands/sync.ts';
import { performOwnerSlice } from '../src/commands/sync/perform.ts';
import { decisionId, decisionPath, serializeDecision } from '../src/core/entities/identity-decisions.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { runAuthenticatedSyncSlice } from '../src/core/persistence/sync-administration.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { syncAdmissionStatus } from '../src/core/persistence/sync-admission.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncTail, recordPassTail, SYNC_TAIL_REST } from '../src/core/persistence/sync-tail-record.ts';
import { drainSyncTailBacklog, runSyncTail } from '../src/core/persistence/sync-tail.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { dropOriginIndex } from './helpers/origin-index.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const commit = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  git(root, 'add', '--', ...Object.keys(files)); git(root, 'commit', '-q', '-m', 'edit notes');
};
/** `count` notes, each linking to the next. */
const ring = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [`notes/n${i}.md`, `---\ntitle: Note ${i}\ntype: note\n---\n\nSee [[notes/n${(i + 1) % count}]].\n`]));
const linked = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(DISTINCT p.id)::int AS n FROM pages p
  JOIN links l ON l.from_page_id=p.id WHERE p.slug LIKE 'notes/n%'`))[0]!.n);

/** The engine with a first page read that outlasts `budgetMs`, so a tail derives that page only; `answer` replaces what the reads return. */
const slowFirst = (engine: BrainEngine, budgetMs: number, answer?: () => null) => {
  let reads = 0;
  return new Proxy(engine, { get(target, prop, receiver) {
    // A transaction engine inherits from this proxy, so the read runs on whichever engine it was called on.
    if (prop === 'readPageSnapshot') return async function (this: BrainEngine, ...args: unknown[]) {
      if (reads++ === 0) await Bun.sleep(budgetMs + 200);
      return answer ? answer() : (target.readPageSnapshot as (...a: unknown[]) => unknown).apply(this, args);
    };
    return Reflect.get(target, prop, receiver);
  } }) as unknown as BrainEngine;
};

type Sync = (engine: BrainEngine, root: string) => Promise<{ result: SyncResult; calls: number }>;
const options = { sourceId: 'default', noPull: true, noEmbed: true };
const direct: Sync = async engine => ({ result: await performSync(engine, options), calls: 1 });
const slice = async (engine: BrainEngine, root: string) => {
  const registration = await registerLocalWriter(engine, 'cli');
  return await withVerifiedLocalRegistration(engine, { id: registration.id, credential: registration.credential, lane: 'cli' } as never,
    () => runAuthenticatedSyncSlice(engine, { options, cwd: root, timeoutSeconds: 120 })) as unknown as SyncResult;
};
const handed: Sync = async (engine, root) => {
  for (let calls = 1; calls <= 40; calls++) {
    const result = await slice(engine, root);
    if (result.status !== 'partial') return { result, calls };
  }
  throw new Error('the handed sync did not end');
};

afterEach(() => installFaultHook(undefined));

describe('links of a sync handed to the server (#13855)', () => {
  test('a run of several slices derives the links of every page it imported, also when that takes longer than a slice', () => managedBrain(async ({ engine, root }) => {
    commit(root, ring(30));
    let steps = 0;
    installFaultHook(async point => { if (point === 'sync:tail_started') { steps++; await Bun.sleep(1_100); } });
    const { result, calls } = await handed(engine, root);
    expect(calls).toBeGreaterThan(1);
    expect(steps).toBe(1);
    expect(result).toMatchObject({ status: 'first_sync', tail: { status: 'done', underived: 0 } });
    expect(await linked(engine)).toBe(30);
    expect(await readSyncTail(engine, 'default')).toBeNull();
  }, { setup }), 180_000);

  test('links cut short are counted over the whole run and the next sync makes the rest', () => managedBrain(async ({ engine, root }) => {
    commit(root, ring(30));
    installFaultHook(point => { if (point === 'sync:tail_started') throw new Error('no links yet'); });
    const { calls } = await handed(engine, root);
    expect(calls).toBeGreaterThan(1);
    installFaultHook(undefined);
    expect(await linked(engine)).toBe(0);
    // The first page outlasts the budget, so one page of the thirty gets its links.
    const cut = await runSyncTail(slowFirst(engine, 1_000), 'default', { budgetMs: 1_000 });
    expect(cut).toMatchObject({ status: 'truncated', underived: 29, whole_source: true, links: { pages: 1 } });
    expect(cut?.notice?.why).toContain('29 page(s) of the source not yet derived');
    expect(cut?.notice?.why).toContain('the next sync of this source, which goes on with them');
    const { result } = await handed(engine, root);
    // The next step takes the 29 left, not the one that is done.
    expect(result).toMatchObject({ tail: { status: 'done' }, links: { pages: 29 } });
    expect(await linked(engine)).toBe(30);
    expect(await readSyncTail(engine, 'default')).toBeNull();
    expect((await handed(engine, root)).result.status).toBe('up_to_date');
  }, { setup }), 180_000);

  test('a run that ends with nothing left to stamp still makes the links of its earlier slices', () => managedBrain(async ({ engine, root }) => {
    commit(root, { 'seed.md': '---\ntitle: Seed\n---\n\nA first note.\n' });
    await handed(engine, root);
    await engine.setConfig('sync.include_working_tree', 'true');
    // Notes in the working tree leave HEAD where it was, so the last slice finds the source at its commit already.
    for (const [path, text] of Object.entries(ring(5))) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
    // Without --no-embed: an opt-out keeps the run open, and its last slice then stamps the source anew.
    const bounds = { maxPages: 5, maxMs: 60_000 }, options = { sourceId: 'default', noPull: true };
    expect(await performOwnerSlice(engine, options, bounds)).toMatchObject({ status: 'partial', added: 5 });
    expect(await performOwnerSlice(engine, options, bounds)).toMatchObject({ status: 'up_to_date', links: { pages: 5 } });
    expect(await linked(engine)).toBe(5);
    expect(await readSyncTail(engine, 'default')).toBeNull();
  }, { setup }), 180_000);

  test('a sync that only goes on with what an earlier one left says how many pages are still without links', () => managedBrain(async ({ engine, root }) => {
    commit(root, ring(3));
    await performSync(engine, { ...options, noExtract: true });
    await recordPassTail(engine, 'default', SYNC_TAIL_REST, { changed: 0, extract: true, resumed: true });
    await recordPassTail(engine, 'default', randomUUID(), { changed: 0, extract: true, since: new Date().toISOString() });
    const tail = await runSyncTail(slowFirst(engine, 1_000), 'default', { budgetMs: 1_000 });
    expect(tail).toMatchObject({ status: 'truncated', underived: 2, whole_source: true });
    expect(await readSyncTail(engine, 'default')).toMatchObject([{ run_id: SYNC_TAIL_REST }]);
  }, { setup }), 180_000);

  test('a reminder whose first pages can never get links is dropped after a second try', () => managedBrain(async ({ engine, root }) => {
    commit(root, ring(3));
    await performSync(engine, { ...options, noExtract: true });
    await recordPassTail(engine, 'default', SYNC_TAIL_REST, { changed: 0, extract: true, resumed: true });
    const gone = () => slowFirst(engine, 1_000, () => null);
    expect(await runSyncTail(gone(), 'default', { budgetMs: 1_000 })).toMatchObject({ links: { pages: 0, reached: 1 } });
    expect(await readSyncTail(engine, 'default')).toMatchObject([{ run_id: SYNC_TAIL_REST, stalled: true }]);
    await runSyncTail(gone(), 'default', { budgetMs: 1_000 });
    expect(await readSyncTail(engine, 'default')).toBeNull();
  }, { setup }), 180_000);

  test('a refresh whose link step is skipped, fails or dies leaves the reminder to the next sync', () => managedBrain(async ({ engine, root }) => {
    commit(root, ring(3));
    await performSync(engine, { ...options, noExtract: true });
    await recordPassTail(engine, 'default', SYNC_TAIL_REST, { changed: 0, extract: true, resumed: true });
    // The refresh spends this share later, once its lock is released; until then the pages are still owed.
    const tail = await runSyncTail(engine, 'default', { deferBacklog: true });
    expect(await readSyncTail(engine, 'default')).toMatchObject([{ run_id: SYNC_TAIL_REST }]);
    expect(await linked(engine)).toBe(0);
    // Out of time before the first page, because another source took it all.
    await drainSyncTailBacklog(engine, 'default', { ...tail!.backlog!, deadlineAtMs: Date.now() - 1 });
    expect(await readSyncTail(engine, 'default')).toMatchObject([{ run_id: SYNC_TAIL_REST }]);
    await drainSyncTailBacklog(engine, 'default', tail!.backlog!);
    expect(await linked(engine)).toBe(3);
    expect(await readSyncTail(engine, 'default')).toBeNull();
  }, { setup }), 180_000);

  test('a refresh does not keep a reminder for pages whose links can never be made', () => managedBrain(async ({ engine }) => {
    await recordPassTail(engine, 'default', randomUUID(), { changed: 0, extract: true, resumed: true });
    const stuck = new Proxy(engine, { get: (target, prop, receiver) => prop === 'countStalePagesForExtraction' ? async () => 1_001
      : prop === 'listStalePagesForExtraction' ? async () => [] : Reflect.get(target, prop, receiver) }) as unknown as BrainEngine;
    const tail = await runSyncTail(stuck, 'default', { deferBacklog: true });
    await drainSyncTailBacklog(stuck, 'default', tail!.backlog!);
    expect(await readSyncTail(engine, 'default')).toBeNull();
  }, { setup }), 180_000);
});

describe('the last slice of a handed sync', () => {
  const heldFile = { 'investors/fund-a.md': '---\ntitle: "Fund A"\ntype: company\nslug: fund-a\n---\nFund A invests in example companies.\n' };
  const holds = async (engine: BrainEngine) => (await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds.length ?? 0;

  test('ends in time: a step that would start late is left to the next sync', () => managedBrain(async ({ engine, root }) => {
    commit(root, heldFile);
    // A sync starts no step in the last 15 seconds before its deadline; the links outlast this one.
    const endsAt = Date.now() + 20_000;
    installFaultHook(async point => { if (point === 'sync:tail_started') await Bun.sleep(Math.max(0, endsAt - Date.now()) + 200); });
    expect(await performOwnerSlice(engine, options, { maxPages: 25, maxMs: 1_000, totalMs: 20_000 })).toMatchObject({ status: 'first_sync' });
    expect(await readSyncTail(engine, 'default')).not.toBeNull();
    expect(await holds(engine)).toBe(1);
    installFaultHook(undefined);
    await handed(engine, root);
    expect(await holds(engine)).toBe(0);
    expect(await readSyncTail(engine, 'default')).toBeNull();
  }, { setup }), 180_000);
});

const slug = 'people/owner-example';
const put = (ctx: OperationContext, page: string, title: string) => submitPageMutation(ctx, { operation: 'put_page', params: { slug: page, request_id: randomUUID(),
  content: `---\ntype: person\ntitle: ${title}\n---\n\nBody.\n` } });
const decision = () => {
  const members = ['people/alice-e-example', 'people/alice-example'].map(page => ({ source_id: 'default', slug: page }));
  return { [decisionPath(decisionId(members))]: serializeDecision({ verdict: 'different', members, group_id: null, entity_id: null, canonical: null,
    decided_by: 'owner', decided_at: '2026-12-01T00:00:00.000Z' } as never) };
};
const refusal = (ctx: OperationContext, fact: string) => submitRememberMutation(ctx, { fact, entity: slug, provenance: 'test', visibility: 'world' })
  .then(() => null, (error: { reason?: string }) => error.reason ?? 'refused');
const facts = async (engine: BrainEngine) => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE entity_slug=$1 AND expired_at IS NULL ORDER BY id', [slug])).map(row => row.fact);

for (const [lane, sync] of [['by itself', direct], ['handed to the server', handed]] as const) describe(`the steps after the import, ${lane} (#13753)`, () => {
  test('a remember refused while its page waited for import is saved once', () => managedBrain(async ({ engine, ctx, root }) => {
    await put(ctx, slug, 'Owner'); await settleManagedGitEffects(engine);
    commit(root, { [`${slug}.md`]: readFileSync(join(root, `${slug}.md`), 'utf8').replace('Body.', 'Body.\n\nA line from an editor.') });
    expect(await refusal(ctx, 'Owner prefers async updates')).toBe('pending_import');
    await sync(engine, root);
    expect(await facts(engine)).toEqual(['Owner prefers async updates']);
    expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toContain('A line from an editor.');
    await sync(engine, root);
    expect(await facts(engine)).toEqual(['Owner prefers async updates']);
  }, { setup }), 180_000);

  test('a remember refused while sync held its page is saved once the file is repaired', () => managedBrain(async ({ engine, ctx, root }) => {
    await put(ctx, slug, 'Owner'); await settleManagedGitEffects(engine);
    commit(root, { [`${slug}.md`]: '---\ntype: person\ntitle: [unclosed\n---\n\nBody.\n' });
    await sync(engine, root);
    expect(await refusal(ctx, 'Owner prefers mornings')).not.toBeNull();
    commit(root, { [`${slug}.md`]: '---\ntype: person\ntitle: Owner\n---\n\nBody.\n\nRepaired.\n' });
    await sync(engine, root);
    expect(await facts(engine)).toEqual(['Owner prefers mornings']);
  }, { setup }), 180_000);

  test('a file held only for a slug: line that names no page is healed and indexed', () => managedBrain(async ({ engine, root }) => {
    commit(root, { 'investors/fund-a.md': '---\ntitle: "Fund A"\ntype: company\nslug: fund-a\n---\nFund A invests in example companies.\n' });
    await sync(engine, root);
    expect((await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? []).toEqual([]);
    expect((await engine.readPageSnapshot('investors/fund-a', { sourceId: 'default' }))?.page.title).toBe('Fund A');
  }, { setup }), 180_000);

  test('a decision about two people committed on another machine is applied', () => managedBrain(async ({ engine, ctx, root }) => {
    await put(ctx, 'people/alice-example', 'Alice Example'); await put(ctx, 'people/alice-e-example', 'Alice E. Example'); await settleManagedGitEffects(engine);
    commit(root, decision());
    await sync(engine, root);
    expect((await engine.listIdentityDecisions()).decisions.map(decision => decision.verdict)).toEqual(['different']);
  }, { setup }), 180_000);

  test('none of them happens while sync is paused', () => managedBrain(async ({ engine, ctx, root }) => {
    await put(ctx, 'people/alice-example', 'Alice Example'); await put(ctx, 'people/alice-e-example', 'Alice E. Example'); await settleManagedGitEffects(engine);
    await sync(engine, root);
    await engine.setConfig('sync.admission', 'classify_only');
    commit(root, decision());
    const result = lane === 'by itself' ? await performSync(engine, options) : await slice(engine, root);
    expect(result).toMatchObject({ status: 'partial', reason: 'admission_paused' });
    expect((await engine.listIdentityDecisions()).decisions).toEqual([]);
    // Nothing new to import: the sync is up to date, and still paused.
    await engine.setConfig('sync.admission', 'normal');
    await sync(engine, root);
    git(root, 'rm', '-q', '-r', '.gbrain/identity'); git(root, 'commit', '-q', '-m', 'withdraw the decision');
    await performManagedSync(engine, options);
    await engine.setConfig('sync.admission', 'classify_only');
    expect((await sync(engine, root)).result.status).toBe('up_to_date');
    expect((await engine.listIdentityDecisions()).decisions).toHaveLength(1);
    await engine.setConfig('sync.admission', 'normal');
    await sync(engine, root);
    expect((await engine.listIdentityDecisions()).decisions).toEqual([]);
  }, { setup }), 180_000);

  test('a sync that may delete nothing leaves a duplicate page alone, and merges it once deletes are allowed', () => managedBrain(async ({ engine, root }) => {
    commit(root, ring(3));
    await sync(engine, root);
    await dropOriginIndex(engine);
    const [first] = await engine.executeRaw<{ compiled_truth: string; trust_tier: string }>("SELECT compiled_truth, trust_tier::text AS trust_tier FROM pages WHERE slug='notes/n0'");
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', $1, true)", [first!.trust_tier]);
      await tx.putPage('notes/copy', { type: 'note', title: 'Note 0', compiled_truth: first!.compiled_truth, timeline: '', frontmatter: {}, content_hash: randomUUID() }, { sourceId: 'default' });
      await tx.executeRaw("UPDATE pages SET source_path='notes/n0.md' WHERE source_id='default' AND slug='notes/copy'");
    }, TEST_WRITE_ATTRIBUTION));
    commit(root, { 'notes/n1.md': '---\ntitle: Note 1\ntype: note\n---\n\nEdited.\n' });
    const deleted = async () => (await engine.executeRaw<{ gone: boolean }>("SELECT deleted_at IS NOT NULL AS gone FROM pages WHERE slug='notes/copy'"))[0]!.gone;
    await engine.setConfig('sync.admission', 'imports_only');
    expect((await sync(engine, root)).result).toMatchObject({ status: 'synced', origin_twins_resolved: { skipped: 'deletes_paused', twins_merged: 0 } });
    expect(await deleted()).toBe(false);
    // Paused while the merge waits for its turn: it stops before it publishes.
    let stopped = 0, inForce: boolean | null = null;
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:prepared' || stopped) return;
      const [row] = await engine.executeRaw<{ kind: string }>("SELECT intent->>'kind' AS kind FROM persistence_requests WHERE request_id=$1::uuid", [detail.requestId]);
      if (row?.kind === 'managed_maintenance_resolve_origin_twin') {
        stopped++;
        await engine.setConfig('sync.admission', 'imports_only');
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        inForce = (await syncAdmissionStatus(engine, 'default', source!.incarnation)).effective;
      }
    });
    await engine.setConfig('sync.admission', 'normal');
    expect((await sync(engine, root)).result).toMatchObject({ origin_twins_resolved: { twins_merged: 0, failed: 0, left_by_reason: { deletes_paused: 1 } } });
    expect(stopped).toBe(1);
    // `sync status` doesn't call the pause effective while the merge is still on its way.
    expect(inForce as boolean | null).toBe(false);
    installFaultHook(undefined);
    expect(await deleted()).toBe(false);
    await engine.setConfig('sync.admission', 'normal');
    await sync(engine, root);
    expect(await deleted()).toBe(true);
  }, { setup }), 180_000);
});
