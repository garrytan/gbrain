/**
 * C1 journal reads on the timeline-add and forget paths: a timeline entry reads its source's kind
 * (persistence/semantic-pages.ts, to mark the bullet on a page a connector regenerates), an edit of a page with a
 * takes fence checks its new rows against the stored takes (persistence/canonical-projections.ts, the collision
 * pre-check) and clears the grade of a take whose claim it changes in place (the same file, in publication), and a
 * forget reads its source's write row (persistence/memory-mutations.ts submitForgetMutation).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm a timeline entry on a page in a connector-kind source stores the materialized marker
 *    above its bullet and a plain source stores the bare bullet; the same entry again is a skipped duplicate. An edit
 *    whose takes fence gives a stored database-only take another claim refuses with take_row_collision and leaves the
 *    take and the page unchanged; an edit that keeps the stored take passes. A page created with a takes fence is
 *    stored; after both takes are graded in the database, an edit that changes take 1's claim in place drops take 1's
 *    grade and take 2 (same claim) keeps its grade. A page created with a takes fence that carries resolution cells stores
 *    each graded row's grade and leaves the open row ungraded. A forget of an unknown id is not_found
 *    with the same message and suggestion, and a forget on an archived source is refused
 *    as inactive (sourceInactive: source_changed, the same message and suggestion). None of these reads, the grade
 *    clear or the fence grade write reaches executeRaw from a persistence module (nor does the held-fence check the collision edit makes first).
 *  - Regression: the three reads were raw statements (`engine.executeRaw`), which the Rust engine refuses: a timeline
 *    entry stopped in preparation with engine_capability_missing, a page created with a takes fence stopped in
 *    publication at the grade clear (and, with resolution cells, at the fence grade write), and a forget of any id answered unavailable (raw_sql) where the SQL engines
 *    answered not_found.
 *  - Why existing coverage misses it: source-write-row-direct.test.ts and c1-take-match.test.ts prove the members
 *    (readSourceWriteRow, matchTakeRows) and take-resolution-writes-direct.test.ts proves clearChangedTakeResolutions
 *    and writeFenceTakeResolutions, not the writes that call them, and those writes still sent their own statements.
 *  - Seam: none. Real engines and the real persistence consumer; a database-only source on every arm, so the
 *    write-through answer is the same database-only answer everywhere. Generated ids and times are left out.
 *
 * Strict: a typed engine_capability_missing from any call fails the case, except the one named stop below, which the
 * Rust arm pins with its exact message. A negative control proves the `sent` filter still sees a raw read whose
 * direct caller is a persistence module.
 *
 * Named stop (Rust, merged tree): the keep edit and the claim edit pass createVersion's preimage option (carry's
 * store-members/versions.ts serves it) and stop at the next raw read, trust/page-write.ts recordAgentPageLowering's
 * `SELECT trust_tier FROM pages`, left raw until after the bake-off. On Rust the grade clear is reached by the create
 * only; its clearing is proven at member level.
 *
 * Named gaps (Rust, journal): the newest-timeline-entry read a flagged entry makes (semantic-pages.ts, gate verdict
 * 'flag' only), forget's file-backed page check (behind facts/withdrawal.ts planFactWithdrawal, which still refuses),
 * and the two remote member reads in forget (the fact read under the caller's policy and the fact's entity read) stay
 * raw statements.
 */
import { afterAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { submitForgetMutation } from '../../src/core/persistence/memory-mutations.ts';
import { liveRevision } from '../../src/core/persistence/sync-page-fault.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

afterAll(() => resetGateway());
const { arms, resetArm } = parityArms(testBackends());
const BACKENDS = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust' as const] : [])];

/** The statements these writes sent through executeRaw before they used the typed members. */
const RAW = ["SELECT config->>'kind' AS kind FROM sources WHERE id=$1", "SELECT incarnation,archived,local_path,config->>'kind' AS kind,config->>'role' AS role FROM sources WHERE id=$1", 'JOIN jsonb_to_recordset($2::text::jsonb) AS n(row_num integer,claim text,kind text,holder text)',
  "SELECT 1 FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND held_reason='fence_absent'",
  'AND k.resolved_at IS NOT NULL AND k.claim IS DISTINCT FROM n.claim', 'UPDATE takes k SET resolved_at='];

const SELF = basename(import.meta.path);
/** The prior-take read an edit makes when the prior takes fence does not parse (a raw statement still, named below). */
const UNPARSED_PRIOR = 'SELECT row_num FROM takes WHERE page_id=$1';

/** The error a call ends with: its code, message and suggestion; a typed refusal is a parity failure. */
function failure(caught: unknown) {
  const e = caught as { code?: string; message?: string; suggestion?: string } | null;
  if (e?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${e.message}`);
  return { code: e?.code ?? 'no code', message: e?.message ?? String(caught), suggestion: e?.suggestion ?? null };
}
const settle = <T>(run: () => Promise<T>) => run().then(ok => ({ ok }), caught => ({ error: failure(caught) }));
/** Like settle, but a typed refusal is kept as the named stop it is (only the Rust keep edit, below). */
const settleStop = <T>(run: () => Promise<T>) => run().then(ok => ({ ok }), caught =>
  (caught as { code?: string } | null)?.code === 'engine_capability_missing' ? { stop: (caught as Error).message } : { error: failure(caught) });

/** Runs `scenario` on `backend` with a local CLI context on `sourceId`; the raw statements it sent are returned too. */
async function onArm<T>(backend: string, sourceId: string, scenario: (ctx: OperationContext, engine: BrainEngine) => Promise<T>, heads = RAW) {
  const arm = arms().find(a => a.backend === backend)!;
  await resetArm(arm);
  const engine = arm.engine;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await registerLocalWriter(engine, 'cli');
  const ctx = { engine, remote: false, sourceId, config: { engine: backend, embedding_disabled: true }, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  // A typed member on the SQL engines sends the same text through executeRaw from engine-sql/, so a statement counts as
  // sent by the write only when its direct caller (the first frame with a file after this spy) is under persistence/.
  // A statement a persistence arrow returns as a tail call to pipelined() (page-state/transactions.ts) has no frame of
  // its own, so pipelined's frames are passed over and its caller counts.
  const texts: string[] = [];
  const real = engine.executeRaw;
  const raw = spyOn(engine, 'executeRaw').mockImplementation(function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
    const caller = (new Error().stack ?? '').split('\n').slice(1).find(line => line.includes('(/') && !line.includes(SELF) && !line.includes('/src/core/page-state/transactions.ts:'));
    if (caller?.includes('/src/core/persistence/')) texts.push(String(args[0]));
    return real.apply(this, args);
  } as BrainEngine['executeRaw']);
  try {
    const value = await scenario(ctx, engine);
    return { value, sent: texts.filter(text => heads.some(head => text.includes(head))), unparsedPrior: texts.filter(text => text === UNPARSED_PRIOR).length };
  } finally {
    raw.mockRestore();
    await disposePersistenceConsumer(engine).catch(() => {});
  }
}

const put = (ctx: OperationContext, sourceId: string, slug: string, content: string) => submitPageMutation(ctx, {
  operation: 'put_page', params: { slug, content, source_id: sourceId, request_id: randomUUID(), force: true }, waitMs: 30_000 });
const status = (reply: unknown) => ({ status: (reply as { status?: unknown }).status ?? null, reason: (reply as { reason?: unknown }).reason ?? null });

const KEEP_STOP = "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.";
/** The negative control's statement: a raw read sent directly from a persistence module (sync-page-fault.ts liveRevision). */
const LIVE_REVISION = 'SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2';
for (const backend of testBackends()) {
  test(`negative control ${backend}: a raw read whose direct caller is a persistence module shows in sent`, async () => {
    const out = await onArm(backend, 'default', (_ctx, engine) => liveRevision(engine, 'default', { pageId: null, slug: 'notes/absent' }), [LIVE_REVISION]);
    expect(out).toEqual({ sent: [LIVE_REVISION], unparsedPrior: 0, value: null });
  }, 120_000);
}

const PAGE = '---\ntitle: Plan\ntype: note\n---\nThe widget-co renewal plan.\n';
for (const backend of BACKENDS) {
  test(`timeline entry ${backend}: a connector-kind source stores the materialized marker and a plain source does not`, async () => {
    const out = await onArm(backend, 'default', async (ctx, engine) => {
      const timeline: Record<string, unknown> = {};
      for (const [sourceId, config] of [['conn-src', { kind: 'slack' }], ['plain-src', {}]] as const) {
        await createSource(engine, backend as never, sourceId, config);
        await put(ctx, sourceId, 'notes/plan', PAGE);
        const add = () => submitPageMutation({ ...ctx, sourceId } as OperationContext, { operation: 'add_timeline_entry', waitMs: 30_000,
          params: { slug: 'notes/plan', date: '2026-01-02', summary: 'Signed the widget-co renewal', source_id: sourceId, request_id: randomUUID() } });
        const first = await settle(async () => status(await add()));
        const again = await settle(async () => status(await add()));
        const stored = (await engine.getPage('notes/plan', { sourceId }))?.timeline ?? null;
        timeline[sourceId] = { first, again, stored: stored?.replace(/v1 [0-9a-f]+ -->/, 'v1 HASH -->') ?? null };
      }
      return timeline;
    });
    const bullet = '- **2026-01-02** | manual — Signed the widget-co renewal';
    expect(out).toEqual({ sent: [], unparsedPrior: 0, value: {
      'conn-src': { first: { ok: { status: 'ok', reason: null } }, again: { ok: { status: 'skipped', reason: 'duplicate' } }, stored: `## Timeline\n\n<!-- gbrain:materialized v1 HASH -->\n${bullet}` },
      'plain-src': { first: { ok: { status: 'ok', reason: null } }, again: { ok: { status: 'skipped', reason: 'duplicate' } }, stored: `## Timeline\n\n${bullet}` },
    } });
  }, 120_000);

  test(`takes fence edit ${backend}: a fence row colliding with a stored take refuses and an edit without one ${backend === 'rust' ? 'stops at its named stop' : 'passes'}`, async () => {
    const fence = (rows: string[]) => ['<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source |',
      '|---|-------|------|-----|--------|-------|--------|', ...rows, '<!--- gbrain:takes:end -->'].join('\n');
    const row = (n: number, claim: string) => `| ${n} | ${claim} | take | brain | 0.5 | 2026-07 | notes |`;
    const page = (body: string) => `---\ntitle: Example\ntype: project\n---\n${body}\n`;
    const out = await onArm(backend, 'default', async (ctx, engine) => {
      await put(ctx, 'default', 'projects/example', page('Draft.'));
      const id = (await engine.readPageSnapshot('projects/example', { sourceId: 'default' }))!.page.id;
      await engine.addTakesBatch([{ page_id: id, row_num: 2, claim: 'Database-only claim', kind: 'take', holder: 'brain' }]);
      const takes = async () => (await engine.listTakes({ page_id: id } as never)).map(t => ({ row_num: t.row_num, claim: t.claim }));
      const body = async () => (await engine.getPage('projects/example', { sourceId: 'default' }))?.compiled_truth.split('\n')[0] ?? null;
      const collide = await settle(async () => status(await put(ctx, 'default', 'projects/example', page(`Edited.\n\n${fence([row(2, 'New claim')])}`))));
      const afterCollide = { takes: await takes(), body: await body() };
      const keep = await (backend === 'rust' ? settleStop : settle)(async () => status(await put(ctx, 'default', 'projects/example', page('Kept.'))));
      return { collide, afterCollide, keep, afterKeep: { takes: await takes(), body: await body() } };
    });
    const COLLISION_WHY = 'Row number(s) 2 of the takes fence are already used by a different stored take that is not in the fence. Renumber the new row, or add the stored take back to the fence.';
    const COLLISION = `Fence stored_row_collision: in the takes fence (body), row 2. ${COLLISION_WHY}`;
    const stored = [{ row_num: 2, claim: 'Database-only claim' }];
    expect(out.value).toEqual({
      collide: { error: { code: 'take_row_collision', message: COLLISION,
        suggestion: `The content itself was refused, so resubmitting it unchanged refuses again. ${COLLISION_WHY} Then submit the corrected content with a new request_id.` } },
      afterCollide: { takes: stored, body: 'Draft.' },
      // Named stop (Rust): the keep edit passes createVersion's preimage option and stops at trust/page-write.ts
      // recordAgentPageLowering's raw tier read; the publication rolls back, so nothing is written.
      ...backend === 'rust' ? { keep: { stop: KEEP_STOP }, afterKeep: { takes: stored, body: 'Draft.' } }
        : { keep: { ok: { status: 'created_or_updated', reason: null } }, afterKeep: { takes: stored, body: 'Kept.' } } });
    expect(out.sent).toEqual([]);
    // canonical-projections.ts reads the prior page's stored take rows only when its takes fence does not parse: never here.
    expect(out.unparsedPrior).toBe(0);
  }, 120_000);

  test(`graded take claim edit ${backend}: a claim changed in place drops its grade and a same-claim row keeps it${backend === 'rust' ? ', up to the named stop' : ''}`, async () => {
    const fence = (first: string) => ['<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source |',
      '|---|-------|------|-----|--------|-------|--------|', `| 1 | ${first} | bet | brain | 0.6 | 2026-07 | manual |`,
      '| 2 | A second graded take | bet | brain | 0.4 | 2026-07 | manual |', '<!--- gbrain:takes:end -->'].join('\n');
    const page = (first: string) => `---\ntitle: Graded\ntype: concept\n---\nGraded takes.\n\n${fence(first)}\n`;
    const out = await onArm(backend, 'default', async (ctx, engine) => {
      const create = await settle(async () => status(await put(ctx, 'default', 'concepts/graded', page('The first graded take'))));
      const id = (await engine.readPageSnapshot('concepts/graded', { sourceId: 'default' }))!.page.id;
      for (const row of [1, 2]) await maintenanceTransaction(engine, tx => tx.resolveTake(id, row, { quality: 'correct', source: 'grader note', resolvedBy: 'system' }));
      const takes = async () => (await engine.listTakes({ page_id: id } as never)).sort((a, b) => a.row_num - b.row_num).map(t => ({ row_num: t.row_num, claim: t.claim,
        quality: t.resolved_quality, source: t.resolved_source, by: t.resolved_by }));
      const edit = await (backend === 'rust' ? settleStop : settle)(async () => status(await put(ctx, 'default', 'concepts/graded', page('The first take, edited'))));
      return { create, edit, takes: await takes() };
    });
    const graded = { quality: 'correct' as const, source: 'grader note', by: 'system' };
    const second = { row_num: 2, claim: 'A second graded take', ...graded };
    expect(out).toEqual({ sent: [], unparsedPrior: 0, value: {
      create: { ok: { status: 'created_or_updated', reason: null } },
      // Named stop (Rust): the edit stops at trust/page-write.ts recordAgentPageLowering's raw tier read, as the keep
      // edit above does; nothing is written, so both grades stay.
      ...backend === 'rust' ? { edit: { stop: KEEP_STOP }, takes: [{ row_num: 1, claim: 'The first graded take', ...graded }, second] }
        : { edit: { ok: { status: 'created_or_updated', reason: null } },
          takes: [{ row_num: 1, claim: 'The first take, edited', quality: null, source: null, by: null }, second] } } });
  }, 120_000);

  test(`resolved fence create ${backend}: a takes fence with resolution cells stores each row's grade through the typed write`, async () => {
    const fence = ['<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by |',
      '|---|-------|------|-----|--------|-------|--------|----------|---------|----------|-------|------|----|',
      '| 1 | A take graded in the fence | bet | brain | 0.6 | 2026-07 | manual | 2026-08-01 | correct | grader note | 42 | USD | system |',
      '| 2 | A take left open | bet | brain | 0.4 | 2026-07 | manual |  |  |  |  |  |  |', '<!--- gbrain:takes:end -->'].join('\n');
    const out = await onArm(backend, 'default', async (ctx, engine) => {
      const create = await settle(async () => status(await put(ctx, 'default', 'concepts/fence-graded', `---\ntitle: Fence graded\ntype: concept\n---\nGraded in the fence.\n\n${fence}\n`)));
      const id = (await engine.readPageSnapshot('concepts/fence-graded', { sourceId: 'default' }))!.page.id;
      const takes = (await engine.listTakes({ page_id: id } as never)).sort((a, b) => a.row_num - b.row_num).map(t => ({ row_num: t.row_num,
        resolved: t.resolved_at != null, quality: t.resolved_quality, outcome: t.resolved_outcome, source: t.resolved_source,
        value: t.resolved_value, unit: t.resolved_unit, by: t.resolved_by }));
      return { create, takes };
    });
    expect(out).toEqual({ sent: [], unparsedPrior: 0, value: {
      create: { ok: { status: 'created_or_updated', reason: null } },
      takes: [{ row_num: 1, resolved: true, quality: 'correct', outcome: true, source: 'grader note', value: 42, unit: 'USD', by: 'system' },
        { row_num: 2, resolved: false, quality: null, outcome: null, source: null, value: null, unit: null, by: null }] } });
  }, 120_000);

  test(`forget ${backend}: an unknown id is not_found and an archived source is refused as inactive`, async () => {
    const unknown = await onArm(backend, 'default', ctx => settle(() => submitForgetMutation(ctx, 'forget', { id: '999', request_id: randomUUID() }, 20_000)));
    const archived = await onArm(backend, 'arch-src', async (ctx, engine) => {
      await createSource(engine, backend as never, 'arch-src');
      await archiveSource(engine, backend as never, 'arch-src');
      return settle(() => submitForgetMutation(ctx, 'forget', { id: '999', request_id: randomUUID(), source_id: 'arch-src' }, 20_000));
    });
    expect({ unknown, archived }).toEqual({
      unknown: { sent: [], unparsedPrior: 0, value: { error: { code: 'not_found', message: 'No fact with id "999".', suggestion: 'Ids come from remember/recall. Recall the entity first to find the right fact.' } } },
      archived: { sent: [], unparsedPrior: 0, value: { error: { code: 'source_changed', message: 'The write source is not active.',
        suggestion: 'Source arch-src is archived or missing, so nothing was saved. Write to an active source, or ask the user to restore arch-src.' } } },
    });
  }, 120_000);
}
