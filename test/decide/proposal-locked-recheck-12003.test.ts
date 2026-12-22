/**
 * #12003: accepting or undoing a supersede proposal re-checks both facts under
 * their row locks. A fact that moved to another person, source or visibility,
 * that changed a field the supersede reads, or that ended between preparation
 * and commit refuses with revision_conflict and writes nothing: the facts, the
 * page body, the file and the proposal stay as the change left them.
 *
 * Every change is forced after the action read the facts and before its
 * transaction starts: through the consumer's `prepared` fault point on a
 * managed brain, and by wrapping the action's transaction on an unmanaged one.
 * Also: an unchanged proposal is accepted and undone; a page rename keeps the
 * undo; a proposal accepted before the scope was recorded is undone unless that
 * could revive a moved or exposed fact; an owner-widened trust proposal is
 * undone; the two facts are locked in id order (Postgres); a less trusted fact
 * replaces a more trusted one only with the tiers the owner confirmed.
 * Serial per file: mutates GBRAIN_HOME, the persistence consumer and the fault hook.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { runProposalsCommand } from '../../src/commands/decide/proposals.ts';
import { runExtractFacts } from '../../src/core/cycle/extract-facts.ts';
import { parseFactsFence } from '../../src/core/facts-fence.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { getProposal, insertProposal } from '../../src/core/ai/decide/proposals-store.ts';
import { applyProposalAction, type ConfirmedTiers, type ProposalAction } from '../../src/core/facts/proposal-supersede.ts';
import { __resetCliRoutingForTests, installCliRouting } from '../../src/core/fix-routing.ts';
import '../../src/core/operations.ts';
import { maintenanceBeliefTransaction } from '../../src/core/belief/writers.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { __setConfirmationIoForTests } from '../../src/core/trust/confirm.ts';
import { setRowTier } from '../../src/core/trust/page-handlers.ts';
import { TRUST_PAIR_STORE } from '../../src/core/trust/supersede-handlers.ts';
import { insertTrustProposal } from '../../src/core/trust/proposals.ts';
import type { TrustTier } from '../../src/core/trust/tier.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from '../helpers/write-attribution.ts';

const backends = testBackends();
const engines = new Map<TestBackend, BrainEngine>();
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-12003-db-'));
let postgresUrl = '';
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir }); await engine.initSchema(); engines.set('pglite', engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.set('postgres', pg.engine); closePostgres = pg.close; postgresUrl = pg.databaseUrl;
  }
}, 120_000);
afterEach(() => installFaultHook(undefined));
afterAll(async () => {
  for (const engine of engines.values()) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.(); rmSync(dataDir, { recursive: true, force: true });
});

const SLUG = 'people/alice-example';
const PAGE = `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\n## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Alice leads research | fact | 1.0 | private | medium | 2026-01-01 |  | chat |  |
| 2 | Alice leads design | fact | 1.0 | private | medium | 2026-09-01 |  | chat |  |
<!--- gbrain:facts:end -->
`;

interface Brain {
  engine: BrainEngine; managed: boolean; sourceId: string; other: string; config: GBrainConfig; file: string; oldId: number; newId: number;
  /** A write another writer commits, as this brain's mode allows. */
  write(sql: string, params: unknown[]): Promise<void>;
  /** Everything an accept or undo may write. */
  state(): Promise<unknown>;
  propose(newId?: number, oldId?: number): Promise<number>;
}

async function withBrain(backend: TestBackend, managed: boolean, run: (b: Brain) => Promise<void>): Promise<void> {
  const engine = engines.get(backend)!;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-12003-'));
  const root = join(dir, 'brain'); mkdirSync(root);
  const sourceId = `recheck-${randomUUID().slice(0, 8)}`, other = `${sourceId}-other`;
  const config = { engine: engine.kind, embedding_disabled: true } as GBrainConfig;
  const enable = (on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
  try {
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_AUDIT_DIR: join(dir, 'audit') }, async () => {
      await enable(false);
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2),($3,$3,NULL)', [sourceId, root, other]);
      await engine.setConfig('sync.write_through', 'true');
      const file = join(root, `${SLUG}.md`);
      if (managed) {
        await claimWorktree(engine, sourceId, root);
        const ctx = { engine, sourceId, remote: false as const, config, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
        await submitPageMutation(ctx as never, { operation: 'put_page', params: { slug: SLUG, content: PAGE, request_id: randomUUID() } });
        await disposePersistenceConsumer(engine);
        await enable(true);
      } else {
        mkdirSync(join(root, 'people')); writeFileSync(file, PAGE);
        await importFromContent(engine, SLUG, PAGE, { noEmbed: true, sourceId });
        await runExtractFacts(engine, { slugs: [SLUG], sourceId });
      }
      const seeded = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 ORDER BY row_num', [sourceId]);
      const [oldId, newId] = seeded.map(r => Number(r.id));
      let pair = 0;
      const b: Brain = {
        engine, managed, sourceId, other, config, file, oldId: oldId!, newId: newId!,
        async write(sql, params) {
          await engine.transaction(tx => managed
            ? withCoordinatedWrite(tx, [sourceId, other], () => tx.executeRaw(sql, params), TEST_WRITE_ATTRIBUTION) : tx.executeRaw(sql, params));
        },
        async state() {
          const facts = await engine.executeRaw(`SELECT id::int AS id, source_id, entity_slug, visibility, fact, trust_tier, expired_at::text, valid_from::text, valid_until::text,
            superseded_by::int AS superseded_by, row_num, source_markdown_slug, source FROM facts WHERE source_id IN ($1,$2) ORDER BY id`, [sourceId, other]);
          const pages = await engine.executeRaw('SELECT compiled_truth, content_hash FROM pages WHERE source_id=$1 ORDER BY slug', [sourceId]);
          const decide = await engine.executeRaw('SELECT id::int AS id, status, before_state, after_state FROM decide_proposals WHERE source_id=$1 ORDER BY id', [sourceId]);
          const trust = await engine.executeRaw('SELECT id::int AS id, status, after_state FROM trust_proposals WHERE source_id=$1 ORDER BY id', [sourceId]);
          return { facts, pages, decide, trust, file: readFileSync(file, 'utf-8') };
        },
        async propose(n = newId!, o = oldId!) {
          return (await insertProposal(engine, { source_id: sourceId, sweep_id: `sweep-${sourceId}`, pair_index: pair++, new_fact_id: n, old_fact_id: o,
            direction: 'new_supersedes_old', p_supersede: 0.8, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'jev-1.13.0' }))!;
        },
      };
      await run(b);
    });
  } finally {
    installFaultHook(undefined);
    await disposePersistenceConsumer(engine);
    await enable(false);
    rmSync(dir, { recursive: true, force: true });
  }
}

type Store = Parameters<typeof applyProposalAction>[4];
/**
 * Runs the action with `change` committed once it has read both facts and before its transaction starts, or (`located`)
 * once it has only read which page the old fact is on.
 */
async function actWithChange(b: Brain, id: number, action: ProposalAction, change: () => Promise<void>, store?: Store, at: 'planned' | 'located' = 'planned') {
  let fired = 0;
  const fire = async () => { if (fired++ === 0) await change(); };
  if (b.managed) {
    installFaultHook(async (point, detail) => { if (point === (at === 'planned' ? 'consumer:prepared' : 'consumer:preparing') && detail.operation === 'decide_proposal') await fire(); });
    try { return await applyProposalAction(b.engine, id, action, b.config, store); }
    finally { installFaultHook(undefined); expect(fired).toBeGreaterThan(0); }
  }
  const engine = b.engine, { executeRaw, transaction } = engine;
  const restore = () => { delete (engine as Partial<BrainEngine>).executeRaw; delete (engine as Partial<BrainEngine>).transaction; };
  let reads = 0;
  engine.executeRaw = async function (this: BrainEngine, sql: string, ...rest: unknown[]) {
    const pairRead = /SELECT id, source_id, entity_slug, visibility, fact,[^]*FROM facts WHERE id = /.test(sql);
    const rows = await (executeRaw as (...args: unknown[]) => Promise<unknown>).call(this, sql, ...rest);
    if (pairRead && ++reads === 1 && at === 'located') { restore(); await fire(); }
    return rows;
  } as typeof executeRaw;
  engine.transaction = async function (this: BrainEngine, ...args: unknown[]) {
    // The first read picks the page lock; the next two are the facts the plan is made from.
    if (reads >= 3) { restore(); await fire(); }
    return (transaction as (...args: unknown[]) => unknown).call(this, ...args);
  } as typeof transaction;
  try { return await applyProposalAction(b.engine, id, action, b.config, store); }
  finally { restore(); expect(fired).toBe(1); }
}

/** The action refuses with the preparation conflict and leaves exactly what the other writer committed. */
async function expectRefused(b: Brain, id: number, action: ProposalAction, change: () => Promise<void>, store?: Store, at?: 'planned' | 'located') {
  let left: unknown;
  const error = await actWithChange(b, id, action, async () => { await change(); left = await b.state(); }, store, at).then(r => r, e => e) as { code?: string };
  expect(await b.state()).toEqual(left);
  expect(error).toBeInstanceOf(Error);
  expect(error.code).toBe('revision_conflict');
}

type Change = [name: string, sql: string, value: string | number];
const SCOPE: Change[] = [
  ['person', 'entity_slug = $2', 'people/bob-example'], ['source', 'source_id = $2', 'OTHER'], ['visibility', 'visibility = $2', 'world'],
];
const PLAN_FIELDS: Change[] = [
  ['valid_from', 'valid_from = $2::timestamptz', '2026-05-05T00:00:00Z'], ['page', 'source_markdown_slug = $2', 'people/carol-example'],
  ['row number', 'row_num = $2', 9], ['provenance', 'source = $2', 'manual'],
];
const apply = (b: Brain, id: number, [, sql, value]: Change) => b.write(`UPDATE facts SET ${sql} WHERE id = $1`, [id, value === 'OTHER' ? b.other : value]);

/** Runs `check` for each change of each fact, putting the fact back in between, so one brain serves them all. */
async function forEachChange(b: Brain, changes: Change[], check: (id: number, side: 'old' | 'new', change: Change) => Promise<void>) {
  for (const [side, id] of [['old', b.oldId], ['new', b.newId]] as const) for (const change of changes) {
    const [f] = await b.engine.executeRaw<Record<string, unknown>>('SELECT source_id, entity_slug, visibility, valid_from::text, source_markdown_slug, row_num, source FROM facts WHERE id = $1', [id]);
    try { await check(id, side, change); } catch (error) { throw new Error(`${side} fact, ${change[0]} changed: ${(error as Error).message}`, { cause: error }); }
    await b.write(`UPDATE facts SET source_id = $2, entity_slug = $3, visibility = $4, valid_from = $5::timestamptz, source_markdown_slug = $6, row_num = $7, source = $8 WHERE id = $1`,
      [id, f!.source_id, f!.entity_slug, f!.visibility, f!.valid_from, f!.source_markdown_slug, f!.row_num, f!.source]);
  }
}
/** A recorded state as gbrain wrote it before #12003. */
function withoutScope(state: object): object {
  const copy = structuredClone(state) as Record<'old' | 'new', Record<string, unknown>>;
  for (const key of ['source_id', 'entity_slug', 'visibility']) { delete copy.old[key]; delete copy.new[key]; }
  return copy;
}
const accepted = async (b: Brain) => {
  const id = await b.propose();
  expect((await applyProposalAction(b.engine, id, 'accept', b.config)).status).toBe('accepted');
  return id;
};
/** Runs `gbrain --brain work-brain decide proposals ...`. */
async function runCli(b: Brain, args: string[]): Promise<{ exit: number; out: string }> {
  const lines: string[] = [], log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  installCliRouting(() => ({ brain: 'work-brain', source: b.other }));
  try { return { exit: await runProposalsCommand(b.engine, args), out: lines.join('\n') }; } finally { console.log = log; __resetCliRoutingForTests(); }
}
const oldFact = async (b: Brain) => (await b.engine.executeRaw<{ expired_at: unknown; superseded_by: unknown }>('SELECT expired_at, superseded_by::int AS superseded_by FROM facts WHERE id=$1', [b.oldId]))[0];

for (const backend of backends) for (const managed of [true, false]) {
  describe(`${backend}, ${managed ? 'managed' : 'unmanaged'}`, () => {
    test('accept refuses when either fact changes before commit', () => withBrain(backend, managed, async b => {
      const id = await b.propose();
      await forEachChange(b, [...SCOPE, ...PLAN_FIELDS], (fact, _side, change) => expectRefused(b, id, 'accept', () => apply(b, fact, change)));
      expect((await applyProposalAction(b.engine, id, 'accept', b.config)).status).toBe('accepted');
    }), 120_000);

    test('accept refuses when the old fact moves to another page after its page was located', () => withBrain(backend, managed, async b => {
      await expectRefused(b, await b.propose(), 'accept', () => apply(b, b.oldId, ['page', 'source_markdown_slug = $2', 'people/carol-example']), undefined, 'located');
    }), 60_000);

    test('accept refuses when the new fact ends before commit', () => withBrain(backend, managed, async b => {
      const id = await b.propose();
      const until = new Date(Date.now() + 3_000);
      await b.write('UPDATE facts SET valid_until = $2::timestamptz WHERE id = $1', [b.newId, until.toISOString()]);
      await expectRefused(b, id, 'accept', async () => { while (Date.now() <= until.getTime()) await Bun.sleep(25); });
    }), 60_000);

    test('undo refuses when either fact moves before commit, or moved since the accept', () => withBrain(backend, managed, async b => {
      const id = await accepted(b);
      await forEachChange(b, SCOPE, (fact, _side, change) => expectRefused(b, id, 'undo', () => apply(b, fact, change)));
      await forEachChange(b, SCOPE, async (fact, side, change) => {
        await apply(b, fact, change);
        const left = await b.state();
        expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'refused', reason: `${side}_fact_changed` });
        expect(await b.state()).toEqual(left);
      });
      expect((await applyProposalAction(b.engine, id, 'undo', b.config)).status).toBe('undone');
    }), 120_000);

    test('undo refuses when the old fact moved to another page, before or while its page is located', () => withBrain(backend, managed, async b => {
      const id = await accepted(b);
      const move = (slug: string) => b.write('UPDATE facts SET source_markdown_slug=$2 WHERE id=$1', [b.oldId, slug]);
      let left: unknown;
      const refused = { id, action: 'undo' as const, status: 'refused' as const, reason: 'fence_changed' };
      expect(await actWithChange(b, id, 'undo', async () => { await move('people/carol-example'); left = await b.state(); }, undefined, 'located')).toEqual(refused);
      expect(await b.state()).toEqual(left);
      expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual(refused);
      expect(await b.state()).toEqual(left);
      if (!managed) await expectRefused(b, id, 'undo', () => move(SLUG), undefined, 'located');
      await move(SLUG);
      expect((await applyProposalAction(b.engine, id, 'undo', b.config)).status).toBe('undone');
    }), 60_000);

    if (!managed) test('a refused undo on the CLI shows both facts and how to save the old one again', () => withBrain(backend, managed, async b => {
      const id = await accepted(b);
      await apply(b, b.newId, SCOPE[0]!);
      const { exit, out } = await runCli(b, ['undo', String(id)]);
      expect(exit).toBe(1);
      expect(out).toContain(`proposal ${id}: undo refused (new_fact_changed)`);
      expect(out).toContain(`old #${b.oldId}: Alice leads research [people/alice-example, source ${b.sourceId}, private]`);
      expect(out).toContain(`new #${b.newId}: Alice leads design [people/bob-example, source ${b.sourceId}, private]`);
      expect(out).toContain('gbrain remember --brain work-brain --visibility private.');
    }), 60_000);

    test('accept refuses when the owner confirms the old fact before commit, or did since the last prompt', () => withBrain(backend, managed, async b => {
      const id = await b.propose();
      const tiers = async () => (await b.engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM facts WHERE id IN ($1,$2) ORDER BY id = $2', [b.oldId, b.newId])).map(r => r.trust_tier);
      const [before, fresh] = await tiers() as [TrustTier, TrustTier];
      expect(before).toBe(fresh);
      const raise = (tier: TrustTier) => setRowTier(b.engine, { table: 'facts', id: b.oldId, sourceId: b.sourceId, tier, ceiling: 'user_confirmed' }).then(changed => { expect(changed).toBe(true); });
      await expectRefused(b, id, 'accept', () => raise('operator_curated'));
      const left = await b.state();
      const refused = { id, action: 'accept' as const, status: 'refused' as const, reason: 'confirmation_required' };
      const accept = (confirmedTiers?: ConfirmedTiers) => applyProposalAction(b.engine, id, 'accept', b.config, undefined, { confirmedTiers });
      expect(await accept()).toEqual(refused);
      expect(await b.state()).toEqual(left);
      // The owner approved replacing a fact from their notes; it is confirmed by them now.
      const seen = { old: 'operator_curated' as const, new: fresh };
      expect(await tiers()).toEqual([seen.old, seen.new]);
      await raise('user_confirmed');
      const confirmed = await b.state();
      expect(await accept(seen)).toEqual(refused);
      expect(await accept({ old: 'user_confirmed', new: 'external_untrusted' })).toEqual(refused);
      expect(await b.state()).toEqual(confirmed);
      expect(await accept({ old: 'user_confirmed', new: fresh })).toEqual({ id, action: 'accept', status: 'accepted' });
      expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'undone' });
      expect(await tiers()).toEqual(['user_confirmed', fresh]);
    }), 60_000);

    test('the CLI accepts a tier-crossing proposal the owner confirms, and refuses when the old fact is confirmed after the prompt', () => withBrain(backend, managed, async b => {
      const id = await b.propose();
      const raise = (tier: TrustTier) => setRowTier(b.engine, { table: 'facts', id: b.oldId, sourceId: b.sourceId, tier, ceiling: 'user_confirmed' });
      await raise('operator_curated');
      const accept = async (atPrompt: () => Promise<unknown>) => {
        const input = new PassThrough(), output = new PassThrough();
        let prompt = '', answered = false;
        output.on('data', chunk => {
          prompt += String(chunk);
          const token = /Type (\S+) to confirm/.exec(prompt)?.[1];
          if (token && !answered) { answered = true; void atPrompt().then(() => input.write(`${token}\n`)); }
        });
        __setConfirmationIoForTests({ probe: { stdinIsTTY: true, stdoutIsTTY: true, env: { GBRAIN_INTERACTIVE: '1' } }, input, output, timeoutMs: 20_000 });
        try { return await runCli(b, ['accept', String(id)]); } finally { __setConfirmationIoForTests(null); }
      };
      const refused = await accept(() => raise('user_confirmed'));
      expect(refused.exit).toBe(1);
      expect(refused.out).toContain(`proposal ${id}: accept refused (confirmation_required)`);
      expect(refused.out).toContain(`run gbrain decide proposals accept ${id} --brain work-brain in a terminal`);
      expect(await oldFact(b)).toEqual({ expired_at: null, superseded_by: null });
      expect(await accept(async () => {})).toMatchObject({ exit: 0 });
      expect(await oldFact(b)).toMatchObject({ superseded_by: b.newId });
    }), 60_000);

    test('a proposal whose fact was deleted becomes stale', () => withBrain(backend, managed, async b => {
      const id = await b.propose();
      await b.write('DELETE FROM facts WHERE id=$1', [b.newId]);
      expect(await applyProposalAction(b.engine, id, 'accept', b.config)).toEqual({ id, action: 'accept', status: 'stale', reason: 'fact_missing' });
      expect((await getProposal(b.engine, id))!.status).toBe('stale');
    }), 60_000);

    test('undo still works when both facts moved to one new person, as a page rename does', () => withBrain(backend, managed, async b => {
      const id = await accepted(b);
      await b.write('UPDATE facts SET entity_slug=NULL WHERE id IN ($1,$2)', [b.oldId, b.newId]);
      expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'refused', reason: 'old_fact_changed' });
      await b.write("UPDATE facts SET entity_slug='people/alice-renamed' WHERE id IN ($1,$2)", [b.oldId, b.newId]);
      expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'undone' });
      expect(await oldFact(b)).toEqual({ expired_at: null, superseded_by: null });
    }), 60_000);

    test('an unchanged proposal is accepted and undone', () => withBrain(backend, managed, async b => {
      const facts = async () => ((await b.state()) as { facts: unknown }).facts;
      const rows = () => parseFactsFence(readFileSync(b.file, 'utf-8')).facts;
      const before = await facts(), table = rows();
      const id = await b.propose();
      expect(await actWithChange(b, id, 'accept', async () => {})).toEqual({ id, action: 'accept', status: 'accepted' });
      expect(((await facts()) as Array<{ id: number }>).find(f => f.id === b.oldId)).toMatchObject({ superseded_by: b.newId });
      expect(await actWithChange(b, id, 'undo', async () => {})).toEqual({ id, action: 'undo', status: 'undone' });
      expect(await facts()).toEqual(before);
      expect(rows()).toEqual(table);
    }), 60_000);

    test('a proposal accepted before the scope was recorded is undone while its pair matches, and refused when undo could revive a moved or exposed fact', () => withBrain(backend, managed, async b => {
      const id = await accepted(b);
      const [row] = await b.engine.executeRaw<{ before_state: string; after_state: string }>('SELECT before_state, after_state FROM decide_proposals WHERE id=$1', [id]);
      const legacy = (text: string) => JSON.stringify(withoutScope(JSON.parse(text)));
      await b.engine.executeRaw('UPDATE decide_proposals SET before_state=$2, after_state=$3 WHERE id=$1', [id, legacy(row!.before_state), legacy(row!.after_state)]);
      await forEachChange(b, SCOPE, async (fact, side, change) => {
        // Only the new fact became world: the old one undo revives is still private.
        if (side === 'new' && change[0] === 'visibility') return;
        await apply(b, fact, change);
        const left = await b.state();
        expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'refused', reason: 'pair_scope_changed' });
        expect(await b.state()).toEqual(left);
      });
      const ids = [b.oldId, b.newId];
      await b.write('UPDATE facts SET source_id=$3 WHERE id IN ($1,$2)', [...ids, b.other]);
      expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'refused', reason: 'pair_scope_changed' });
      await b.write('UPDATE facts SET source_id=$3 WHERE id IN ($1,$2)', [...ids, b.sourceId]);
      await b.write("UPDATE facts SET visibility='world' WHERE id=$1", [b.newId]);
      expect(await applyProposalAction(b.engine, id, 'undo', b.config)).toEqual({ id, action: 'undo', status: 'undone' });
      expect(await oldFact(b)).toEqual({ expired_at: null, superseded_by: null });
    }), 120_000);

    test('a trust proposal whose accept made the new fact world is still undone', () => withBrain(backend, managed, async b => {
      const pair = await b.engine.transaction(tx => {
        const insert = () => tx.executeRaw<{ id: number }>(`INSERT INTO facts(source_id, entity_slug, fact, source, visibility, valid_from)
          VALUES ($1,'people/dana-example','Dana keeps bees','chat','private','2026-01-01'), ($1,'people/dana-example','Dana keeps bees','chat','private','2026-02-01') RETURNING id`, [b.sourceId]);
        return managed ? withCoordinatedWrite(tx, [b.sourceId], insert, TEST_WRITE_ATTRIBUTION) : insert();
      });
      const [o, n] = pair.map(r => Number(r.id)).sort((x, y) => x - y);
      const { id } = await insertTrustProposal(b.engine, { action: 'supersede_fact', sourceId: b.sourceId, target: { table: 'facts', id: o! }, related: { table: 'facts', id: n! },
        proposer: 'fence', before: { guard: 'fence', old: { id: o, tier: 'unknown' }, new: { id: n, tier: 'unknown' }, visibility: { from: 'private', to: 'world' }, pageless: true } });
      const visibility = async () => (await b.engine.executeRaw<{ visibility: string }>('SELECT visibility FROM facts WHERE id=$1', [n]))[0]!.visibility;
      await expectRefused(b, id, 'accept', () => b.write("UPDATE facts SET entity_slug='people/bob-example' WHERE id=$1", [n]), TRUST_PAIR_STORE);
      await b.write("UPDATE facts SET entity_slug='people/dana-example' WHERE id=$1", [n]);
      expect((await applyProposalAction(b.engine, id, 'accept', b.config, TRUST_PAIR_STORE)).status).toBe('accepted');
      expect(await visibility()).toBe('world');
      expect(await applyProposalAction(b.engine, id, 'undo', b.config, TRUST_PAIR_STORE)).toEqual({ id, action: 'undo', status: 'undone' });
      expect(await visibility()).toBe('private');

      // The same proposal accepted before the scope was recorded: undo never brings back an old fact that became world.
      await b.engine.executeRaw("UPDATE trust_proposals SET status='pending' WHERE id=$1", [id]);
      expect((await applyProposalAction(b.engine, id, 'accept', b.config, TRUST_PAIR_STORE)).status).toBe('accepted');
      const [row] = await b.engine.executeRaw<{ after_state: unknown }>('SELECT after_state FROM trust_proposals WHERE id=$1', [id]);
      const after = (typeof row!.after_state === 'string' ? JSON.parse(row!.after_state) : row!.after_state) as { supersede: { before: object; after: object } };
      await b.engine.executeRaw('UPDATE trust_proposals SET after_state=$2::text::jsonb WHERE id=$1',
        [id, JSON.stringify({ ...after, supersede: { before: withoutScope(after.supersede.before), after: withoutScope(after.supersede.after) } })]);
      await b.write("UPDATE facts SET visibility='world' WHERE id=$1", [o]);
      const left = await b.state();
      expect(await applyProposalAction(b.engine, id, 'undo', b.config, TRUST_PAIR_STORE)).toEqual({ id, action: 'undo', status: 'refused', reason: 'pair_scope_changed' });
      expect(await b.state()).toEqual(left);
      await b.write("UPDATE facts SET visibility='private' WHERE id=$1", [o]);
      expect(await applyProposalAction(b.engine, id, 'undo', b.config, TRUST_PAIR_STORE)).toEqual({ id, action: 'undo', status: 'undone' });
    }), 60_000);

    test('accept and undo refuse when the proposal itself is decided before commit', () => withBrain(backend, managed, async b => {
      const id = await b.propose();
      await expectRefused(b, id, 'accept', async () => { await b.engine.executeRaw("UPDATE decide_proposals SET status='rejected' WHERE id=$1", [id]); });
      const other = await accepted(b);
      await expectRefused(b, other, 'undo', async () => { await b.engine.executeRaw("UPDATE decide_proposals SET status='undone' WHERE id=$1", [other]); });
    }), 60_000);

    if (backend === 'postgres') test('locks the two facts in id order, so a writer that locks them in id order never deadlocks with it', () => withBrain(backend, managed, async b => {
      const [low, high] = [b.oldId, b.newId].sort((x, y) => x - y);
      // The higher id is the old fact, so locking in old, new order would take it first.
      const id = await b.propose(low, high);
      const sql = postgres(postgresUrl, { max: 2, prepare: false });
      try {
        let accept!: Promise<unknown>;
        await sql.begin(async tx => {
          // This session finds a deadlock first and is its victim, so one fails the test instead of being retried by the coordinator.
          await tx`SET LOCAL deadlock_timeout = '10ms'`;
          await tx`SELECT id FROM facts WHERE id = ${low!} FOR UPDATE`;
          accept = applyProposalAction(b.engine, id, 'accept', b.config).catch(e => e);
          for (let waited = 0; ; waited += 25) {
            const blocked = await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM facts WHERE id%FOR UPDATE%'`;
            if (blocked.length) break;
            if (waited > 15_000) throw new Error('the accept never waited for the locked fact');
            await Bun.sleep(25);
          }
          await tx`SELECT id FROM facts WHERE id = ${high!} FOR UPDATE`;
        });
        expect(await accept).toEqual({ id, action: 'accept', status: 'accepted' });
      } finally { await sql.end(); }
    }), 60_000);

    if (backend === 'postgres' && !managed) test('an accept Postgres ends to resolve a deadlock changes nothing and says to run it again', () => withBrain(backend, managed, async b => {
      const [low, high] = [b.oldId, b.newId].sort((x, y) => x - y);
      const id = await b.propose();
      const before = await b.state();
      const sql = postgres(postgresUrl, { max: 2, prepare: false });
      try {
        let accept!: ReturnType<typeof runCli>;
        await sql.begin(async tx => {
          // The accept finds the deadlock first, so it is the one Postgres ends.
          await tx`SET LOCAL deadlock_timeout = '30s'`;
          await tx`SELECT id FROM facts WHERE id = ${high!} FOR UPDATE`;
          accept = runCli(b, ['accept', String(id)]);
          for (let waited = 0; ; waited += 25) {
            const blocked = await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM facts WHERE id%FOR UPDATE%'`;
            if (blocked.length) break;
            if (waited > 15_000) throw new Error('the accept never waited for the locked fact');
            await Bun.sleep(25);
          }
          await tx`SELECT id FROM facts WHERE id = ${low!} FOR UPDATE`;
        });
        const { exit, out } = await accept;
        expect(exit).toBe(1);
        expect(out).toContain('rolled back and nothing changed. Run it again.');
        expect(await b.state()).toEqual(before);
      } finally { await sql.end(); }
      expect((await applyProposalAction(b.engine, id, 'accept', b.config)).status).toBe('accepted');
    }), 60_000);

    if (backend === 'postgres' && !managed) test('a rename of the person that reaches the facts in another order never deadlocks with an accept', () => withBrain(backend, managed, async b => {
      // Conversation facts: their page is not the person's, so only the person's page key orders the two writers.
      for (const id of [b.newId, b.oldId]) {
        await b.write("UPDATE facts SET source='cli:extract-conversation-facts:v2', source_markdown_slug='conversations/chat-example' WHERE id=$1", [id]);
      }
      const id = await b.propose(b.oldId, b.newId);
      const sql = postgres(postgresUrl, { max: 2, prepare: false });
      const waiting = async (count: number) => {
        for (let waited = 0; ; waited += 25) {
          const blocked = await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (blocked.length >= count) return;
          if (waited > 15_000) throw new Error(`${blocked.length} of ${count} writers wait`);
          await Bun.sleep(25);
        }
      };
      try {
        let rename!: Promise<unknown>, accept!: Promise<unknown>;
        await sql.begin(async tx => {
          await tx`SELECT id FROM facts WHERE id = ${b.newId} FOR UPDATE`;
          rename = maintenanceBeliefTransaction(b.engine, { sourceId: b.sourceId, slugs: [SLUG, 'people/alice-renamed'], op: 'import_move' },
            t => t.updateSlug(SLUG, 'people/alice-renamed', { sourceId: b.sourceId })).then(() => 'renamed', e => e);
          await waiting(1);
          accept = applyProposalAction(b.engine, id, 'accept', b.config).catch(e => e);
          await waiting(2);
        });
        expect(await rename).toBe('renamed');
        expect(await accept).toMatchObject({ code: 'revision_conflict' });
      } finally { await sql.end(); }
    }), 60_000);
  });
}
