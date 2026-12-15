/**
 * C1 journal forget (k5): a remote forget reads under the remote provenance floor through typed engine members, as
 * trunk does. The tier pre-check (trust/supersede-handlers.ts guardRemoteForget) reads readRemoteForgetTier instead of
 * its own statement, and the Rust store serves the floor (store-members/remote-floor.ts storeRemoteFloor) for
 * readRemoteForgetTier, readForgetTarget, readLinkedFactCopies, hasHiddenFactCopy and readFactWithdrawalClaim.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote forget (the MCP stdio caller: remote, world-only, no member) of a world agent_written fact
 *    commits. A fact whose provenance page is private is not_found, with the same message on every engine: its tier
 *    is never disclosed, the fact stays active and no proposal is filed. A guarded tier (operator_curated) refuses
 *    with forget_requires_owner and files one proposal on the SQL engines. With remote private pages visible
 *    (excludePrivate false) the fact on the private page commits, and a guarded fact there refuses forget_requires_owner
 *    (the tier pre-check reads with no floor). A fact whose claim is active again on a private page refuses claim_linked
 *    (refuseForgetReachingOtherCopies). Called directly, the five floor reads agree on what the floor hides: a page
 *    private by an alias (unless visibility.honor_aliases is false), a world atom whose origin page names readers (for
 *    a restricted record or no record; an unrestricted record skips the origin test), a fact in an owner-only source,
 *    and, under the closed owner-only test (schema 300), an open fact beside an owner-only source, which the exact
 *    lineage (schema 350) shows. The same on PGLite, Postgres and Rust, except as named.
 *  - Regression: the tier pre-check sent raw SQL (supersede-handlers.ts:142), so every remote forget on a Rust brain
 *    stopped there (raw_sql); past it, each floor read refused by name (follow-up remote-floor).
 *  - Why existing coverage misses it: c1-forget-k4.test.ts pins the stop at :142; memory-mutation-reads.test.ts reads
 *    the members alone, outside a forget.
 *  - Seam: the floor-read cases set the caller record's schema version: the SQL arms' remote policy read in a test
 *    process carries none (the closed owner-only test), the Rust arm's carries 350. Otherwise none. Real engines and the real persistence consumer on a database-only source. Ids differ between arms, so
 *    facts are named by their text and an id in a message is replaced by `#N`.
 *
 * Named limits (Rust):
 *  - PRIVACY: a caller whose remote provenance floor carries terms the store does not model (a labelled-only caller,
 *    or a caller record that holds pending folder prefixes) refuses by name in storeRemoteFloor, and nothing is written.
 *  - A guarded tier stops before the proposal is filed: forgetRequiresOwner reads the fact's belief stream slugs as
 *    raw SQL (belief/writers.ts beliefStreamSlugs), and insertTrustProposal has no store member yet. The forget refuses
 *    (raw_sql) and the fact stays active.
 *  - With remote private pages visible (excludePrivate false), the write's page check reads the source's owner-only
 *    setting live (access/owner-only.ts sourceIsOwnerOnly), which the Rust engine refuses; an unreadable answer counts as
 *    owner-only, so the forget refuses page_not_found (fail closed) and the fact stays active. A guarded fact there stops
 *    earlier, at the belief stream read above (raw_sql).
 *  - A member caller (a member-bound credential or attested person) stops at its first own-page read
 *    (memory-mutations.ts ownMemberFactIds, raw SQL) before any floor read.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submitForgetMutation } from '../../src/core/persistence/memory-mutations.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { HONOR_ALIASES_KEY, REMOTE_PRIVATE_PAGES_KEY, __resetPrivateVisibilityCacheForTests, readHonorAliases, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

afterAll(() => resetGateway());
beforeEach(() => __resetPrivateVisibilityCacheForTests());
const { arms, resetArm } = parityArms(testBackends());
const BACKENDS = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust' as const] : [])];

const note = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: 'x', timeline: '', frontmatter });

const ENTITY = 'people/alice-example';
const FACT = 'Alice-example drinks green tea every morning';

/** Insert one world fact at `tier` (the transaction's declared write trust); its id. */
async function insert(engine: BrainEngine, row: { fact: string; page: string | null; tier: string; entity?: string | null; source?: string }, n: number): Promise<number> {
  const out = await engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
      [row.tier, row.tier, JSON.stringify({ channel: row.tier })]);
    return tx.insertFacts([{
      fact: row.fact, entity_slug: row.entity === undefined ? ENTITY : row.entity, source_markdown_slug: row.page, row_num: n, kind: 'fact',
      visibility: 'world', source: 'fence', valid_from: new Date(Date.UTC(2026, 6, 1 + n)),
    }] as never, { source_id: row.source ?? 'default' });
  });
  return Number(out.ids[0]!);
}

const settle = <T>(run: () => Promise<T>) => run().then(ok => ({ ok }), caught => {
  const e = caught as { code?: string; canonical?: string; message?: string } | null;
  return { error: { code: e?.code ?? 'no code', ...(e?.canonical ? { canonical: e.canonical } : {}), message: e?.message ?? String(caught) } };
});

/**
 * Runs `scenario` on `backend` with the context MCP stdio (`gbrain serve`, src/mcp/server.ts) dispatches with: a remote,
 * world-only caller with no token and no member, on the default source, inside the caller record dispatch opens for it
 * (remoteCallerAccess: on an unrestricted brain `restricted: false` with the brain's remote policy). `record` false
 * runs it outside any record (the floor's no-caller rendering).
 */
async function onArm<T>(backend: string, scenario: (ctx: OperationContext, engine: BrainEngine) => Promise<T>, record = true,
  setup?: (engine: BrainEngine) => Promise<void>) {
  const arm = arms().find(a => a.backend === backend)!;
  await resetArm(arm);
  const engine = arm.engine;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await registerLocalWriter(engine, 'cli');
  await engine.putPage('notes/open', note('Open'));
  await engine.putPage('notes/private', note('Private', { visibility: 'private' }));
  await setup?.(engine);
  __resetPrivateVisibilityCacheForTests();
  const ctx = { engine, remote: true, transport: 'stdio', admissionOrigin: 'interactive', takesHoldersAllowList: ['world'],
    sourceId: 'default', config: { engine: backend, embedding_disabled: true }, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  try {
    if (!record) return await scenario(ctx, engine);
    const access = await remoteCallerAccess(engine, undefined, undefined, 'stdio');
    return await withCallerAccess(access, () => scenario(ctx, engine));
  } finally { await disposePersistenceConsumer(engine).catch(() => {}); __resetPrivateVisibilityCacheForTests(); }
}

/** The forget's reply (expired, or the refusal with each fact id in its message as `#N`). */
async function forget(ctx: OperationContext, id: number): Promise<{ expired?: unknown; error?: Record<string, string> }> {
  const r = await settle(() => submitForgetMutation(ctx, 'forget', { id: String(id), request_id: randomUUID() }, 20_000));
  const ok = (r as { ok?: Record<string, unknown> }).ok;
  if (ok) return { expired: ok.expired };
  const error = (r as { error: { code: string; message: string } }).error;
  // Proposal ids come from a sequence the Postgres arm does not restart between tests, so `tpN` stands for any of them.
  return { error: { ...error, message: error.message.replace(/#\d+|"\d+"|\btp\d+\b/g, m => m.startsWith('"') ? '"N"' : m.startsWith('tp') ? 'tpN' : '#N') } };
}

/** Every fact on the two pages by text and page: whether it is active. */
async function factsOf(engine: BrainEngine) {
  const on = async (page: string) => (await engine.listFactsForPage('default', page)).map(f => ({ fact: f.fact, page, active: f.expired_at == null }));
  return [...await on('notes/open'), ...await on('notes/private')];
}

/** The forget proposals the SQL engines filed; the Rust store keeps no proposal table yet (listTrustProposals refuses). */
async function proposals(engine: BrainEngine, backend: string) {
  return backend === 'rust' ? 'n/a' : (await engine.listTrustProposals({ status: 'all', action: 'forget' })).length;
}

const refusedOn = (member: string, what: string, capability = 'facts') => ({ error: { code: 'engine_capability_missing',
  message: `This brain's engine does not support ${member} (${what}) yet (it needs the ${capability} capability), so nothing ran.` } });

for (const backend of BACKENDS) {
  test(`forget ${backend}: a remote forget of a world agent_written fact commits`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const id = await insert(engine, { fact: FACT, page: 'notes/open', tier: 'agent_written' }, 1);
      return { reply: await forget(ctx, id), facts: await factsOf(engine) };
    });
    expect(out).toEqual({ reply: { expired: true }, facts: [{ fact: FACT, page: 'notes/open', active: false }] });
  }, 120_000);

  for (const record of [true, false]) test(`forget ${backend}: a fact on a private page is not_found ${record ? 'in the stdio caller record' : 'outside a caller record'}, with no tier disclosed and nothing written`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      // operator_curated: were the floor not applied, the tier pre-check would disclose it as forget_requires_owner.
      const id = await insert(engine, { fact: FACT, page: 'notes/private', tier: 'operator_curated' }, 1);
      return { reply: await forget(ctx, id), facts: await factsOf(engine), proposals: await proposals(engine, backend) };
    }, record);
    expect(out).toEqual({
      reply: { error: { code: 'not_found', message: 'No fact with id "N".' } },
      facts: [{ fact: FACT, page: 'notes/private', active: true }],
      proposals: backend === 'rust' ? 'n/a' : 0,
    });
  }, 120_000);

  test(`forget ${backend}: a guarded tier ${backend === 'rust' ? 'stops before the proposal is filed' : 'refuses forget_requires_owner with one proposal'}`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const id = await insert(engine, { fact: FACT, page: 'notes/open', tier: 'operator_curated' }, 1);
      return { reply: await forget(ctx, id), facts: await factsOf(engine), proposals: await proposals(engine, backend) };
    });
    const reply: { error: Record<string, string> } = backend === 'rust'
      ? { error: { code: 'engine_capability_missing', message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." } }
      : { error: { code: 'scope_denied', canonical: 'forget_requires_owner',
        message: 'forget_requires_owner: fact #N is operator_curated; an agent cannot forget it. Proposal tpN asks the owner.' } };
    expect(out).toEqual({
      reply,
      facts: [{ fact: FACT, page: 'notes/open', active: true }],
      proposals: backend === 'rust' ? 'n/a' : 1,
    });
  }, 120_000);

  test(`forget ${backend}: with remote private pages visible, the fact on the private page ${backend === 'rust' ? 'refuses page_not_found (fail closed)' : 'commits'}`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const id = await insert(engine, { fact: FACT, page: 'notes/private', tier: 'agent_written' }, 1);
      return { reply: await forget(ctx, id), facts: await factsOf(engine) };
    }, true, engine => engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible'));
    expect(out).toEqual(backend === 'rust'
      ? { reply: { error: { code: 'page_not_found', message: 'Page not found.' } }, facts: [{ fact: FACT, page: 'notes/private', active: true }] }
      : { reply: { expired: true }, facts: [{ fact: FACT, page: 'notes/private', active: false }] });
  }, 120_000);

  test(`forget ${backend}: with remote private pages visible, a guarded fact on the private page ${backend === 'rust' ? 'stops before the proposal is filed' : 'refuses forget_requires_owner with one proposal'}`, async () => {
    // The tier pre-check reads without the floor here (excludePrivate false), so it sees the guarded tier; on Rust the
    // guard then stops at the belief stream read (raw SQL), before the page check.
    const out = await onArm(backend, async (ctx, engine) => {
      const id = await insert(engine, { fact: FACT, page: 'notes/private', tier: 'operator_curated' }, 1);
      return { reply: await forget(ctx, id), facts: await factsOf(engine), proposals: await proposals(engine, backend) };
    }, true, engine => engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible'));
    const reply: { error: Record<string, string> } = backend === 'rust'
      ? { error: { code: 'engine_capability_missing', message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." } }
      : { error: { code: 'scope_denied', canonical: 'forget_requires_owner',
        message: 'forget_requires_owner: fact #N is operator_curated; an agent cannot forget it. Proposal tpN asks the owner.' } };
    expect(out).toEqual({ reply, facts: [{ fact: FACT, page: 'notes/private', active: true }], proposals: backend === 'rust' ? 'n/a' : 1 });
  }, 120_000);

  test(`forget ${backend}: a claim also active on a private page refuses claim_linked and writes nothing`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const id = await insert(engine, { fact: FACT, page: 'notes/open', tier: 'agent_written' }, 1);
      await insert(engine, { fact: FACT, page: 'notes/private', tier: 'agent_written' }, 2);
      return { reply: await forget(ctx, id), facts: await factsOf(engine) };
    });
    expect(out).toEqual({
      reply: { error: { code: 'invalid_params', message: 'claim_linked: the same claim as fact #N is active elsewhere in this brain. Forgetting #N would withdraw it there too, so nothing was forgotten.' } },
      facts: [{ fact: FACT, page: 'notes/open', active: true }, { fact: FACT, page: 'notes/private', active: true }],
    });
  }, 120_000);

  test(`forget ${backend}: a member caller ${backend === 'rust' ? 'stops at its own-page read' : 'withdraws a shared fact about itself'}`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const id = await insert(engine, { fact: 'Bob-example walks to work', page: 'notes/open', tier: 'agent_written', entity: 'people/bob-example' }, 1);
      const reply = await withCallerAccess({ identity: ['member:bob-example'] }, () => forget(ctx, id));
      const facts = (await engine.listFactsByEntity('default', 'people/bob-example', { activeOnly: false })).map(f => ({ fact: f.fact, active: f.expired_at == null }));
      return { reply, facts };
    });
    expect(out).toEqual(backend === 'rust'
      ? { reply: { error: { code: 'engine_capability_missing', message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." } },
        facts: [{ fact: 'Bob-example walks to work', active: true }] }
      : { reply: { expired: true }, facts: [{ fact: 'Bob-example walks to work', active: false }] });
  }, 120_000);
}

if (BACKENDS.includes('rust')) {
  test('forget rust: a labelled-only caller refuses by name in the remote floor and writes nothing (PRIVACY named limit)', async () => {
    const out = await onArm('rust', async (ctx, engine) => {
      const id = await insert(engine, { fact: FACT, page: 'notes/open', tier: 'agent_written' }, 1);
      const before = { facts: await factsOf(engine), withdrawn: await engine.isFactWithdrawn('default', 'world', FACT, ENTITY, null) };
      // A labelled-only audience (a group chat of two members): no one member, so no own-page read; its floor adds the
      // labelled-only conjunct the store does not model.
      const reply = await withCallerAccess({ labelledOnly: true, audienceIdentities: [['member:alice-example'], ['member:bob-example']] },
        () => forget(ctx, id));
      const after = { facts: await factsOf(engine), withdrawn: await engine.isFactWithdrawn('default', 'world', FACT, ENTITY, null) };
      return { reply, before, after };
    });
    expect(out.reply).toEqual(refusedOn('readRemoteForgetTier', 'a remote provenance floor the store does not model (a labelled-only caller or a caller record with pending folder prefixes)'));
    expect(out.after).toEqual(out.before);
    expect(out.before).toEqual({ facts: [{ fact: FACT, page: 'notes/open', active: true }], withdrawn: false });
  }, 120_000);
}

/**
 * The five floor reads, called directly, for fact `t` (on the scenario's page or source) and fact `s` (the same claim
 * with no entity, on notes/open): readRemoteForgetTier, readForgetTarget and readFactWithdrawalClaim of `t`;
 * readLinkedFactCopies of `s` (lists `t` when the floor shows it) and hasHiddenFactCopy of `s` (true when it hides `t`).
 */
async function floorReads(engine: BrainEngine, t: number, s: number | null, sourceId: string) {
  return {
    tier: await engine.readRemoteForgetTier({ factId: t, sourceId, remoteFloor: true }),
    target: (await engine.readForgetTarget({ id: t, sourceId, worldOnly: true, remoteFloor: true, lock: false, ownPage: null })) !== null,
    claim: (await engine.readFactWithdrawalClaim({ id: t, sourceId, worldOnly: true, memberPage: null, remoteFloor: true })) !== null,
    ...(s === null ? {} : {
      linked: (await engine.readLinkedFactCopies({ id: s, sourceId, worldOnly: true, remoteFloor: true })).length,
      hidden: await engine.hasHiddenFactCopy({ id: s, sourceId }),
    }),
  };
}

const SHOWN = { tier: 'agent_written', target: true, claim: true };
const HIDDEN = { tier: null, target: false, claim: false };
const pair = (shown: boolean): Awaited<ReturnType<typeof floorReads>> => shown ? { ...SHOWN, linked: 1, hidden: false } : { ...HIDDEN, linked: 0, hidden: true };
const withCopy = async (engine: BrainEngine, page: string) => ({
  t: await insert(engine, { fact: FACT, page, tier: 'agent_written' }, 1),
  s: await insert(engine, { fact: FACT, page: 'notes/open', tier: 'agent_written', entity: null }, 2), sourceId: 'default' });

/**
 * The caller record each floor case reads in: none (the floor's no-caller rendering), or a stdio caller record whose remote
 * policy carries `restricted` and schema version 350 (the owner-only test's function form) or 300 (its closed form). The
 * schema version is set, not read, because the arms' remote policy reads differ there in a test process.
 */
type FloorRecord = 'none' | 'v350' | 'v350-restricted' | 'v300';
type FloorReads = Awaited<ReturnType<typeof floorReads>>;
const FLOOR_CASES: Array<{ name: string; record: FloorRecord; setup: (engine: BrainEngine, backend: string) => Promise<{ t: number; s: number | null; sourceId: string }>; expected: FloorReads }> = [];
for (const record of ['none', 'v350'] as const) {
  FLOOR_CASES.push({ name: `a page private by an alias (access: private) hides the fact (${record})`, record, expected: pair(false),
    setup: async e => { await e.putPage('notes/aliased', note('Aliased', { access: 'private' })); return withCopy(e, 'notes/aliased'); } });
  FLOOR_CASES.push({ name: `with visibility.honor_aliases false the aliased page shows the fact (${record})`, record, expected: pair(true),
    setup: async e => { await e.setConfig(HONOR_ALIASES_KEY, 'false'); await e.putPage('notes/aliased', note('Aliased', { access: 'private' })); return withCopy(e, 'notes/aliased'); } });
}
const atomOfReadersPage = async (e: BrainEngine) => {
  await e.putPage('notes/readers', note('Readers', { readable_by: ['member:bob-example'] }));
  await e.putPage('atoms/a1', { type: 'atom' as never, title: 'A1', compiled_truth: 'x', timeline: '', frontmatter: { visibility: 'world', source_slug: 'notes/readers' } });
  return withCopy(e, 'atoms/a1');
};
FLOOR_CASES.push({ name: 'a world atom whose origin names readers shows the fact to an unrestricted record (v350)', record: 'v350', expected: pair(true), setup: atomOfReadersPage });
FLOOR_CASES.push({ name: 'a world atom whose origin names readers hides the fact from a restricted record (v350-restricted)', record: 'v350-restricted', expected: pair(false), setup: atomOfReadersPage });
FLOOR_CASES.push({ name: 'a world atom whose origin names readers hides the fact with no caller record (none)', record: 'none', expected: pair(false), setup: atomOfReadersPage });
const vault = (e: BrainEngine, backend: string) => createSource(e, backend as never, 'vault', { owner_only: true });
FLOOR_CASES.push({ name: 'a fact in an owner-only source is hidden (v350)', record: 'v350', expected: HIDDEN,
  setup: async (e, b) => { await vault(e, b); return { t: await insert(e, { fact: FACT, page: null, tier: 'agent_written', source: 'vault' }, 1), s: null, sourceId: 'vault' }; } });
for (const record of ['v350', 'v300'] as const) {
  FLOOR_CASES.push({ name: `an open fact beside an owner-only source is ${record === 'v350' ? 'shown by the exact lineage (v350)' : 'hidden by the closed test (v300)'}`, record,
    expected: record === 'v350' ? SHOWN : HIDDEN,
    setup: async (e, b) => { await vault(e, b); return { t: await insert(e, { fact: FACT, page: 'notes/open', tier: 'agent_written' }, 1), s: null, sourceId: 'default' }; } });
}

for (const backend of BACKENDS) for (const c of FLOOR_CASES) {
  test(`floor reads ${backend}: ${c.name}`, async () => {
    let ids = { t: 0, s: null as number | null, sourceId: 'default' };
    const out = await onArm(backend, async (_ctx, engine) => {
      // Dispatch reads the brain's visibility.honor_aliases into the process setting the floor renders from; a caller
      // record read does it too, so read it here for every record (with none, nothing else would).
      await readHonorAliases(engine);
      if (c.record === 'none') return floorReads(engine, ids.t, ids.s, ids.sourceId);
      const access = await remoteCallerAccess(engine, undefined, undefined, 'stdio');
      const restricted = c.record === 'v350-restricted';
      return withCallerAccess({ ...access, restricted, remotePolicy: { ...access.remotePolicy!, restricted, schemaVersion: c.record === 'v300' ? 300 : 350 } },
        () => floorReads(engine, ids.t, ids.s, ids.sourceId));
    }, false, async (engine) => { ids = await c.setup(engine, backend); });
    expect(out).toEqual(c.expected);
  }, 120_000);
}
