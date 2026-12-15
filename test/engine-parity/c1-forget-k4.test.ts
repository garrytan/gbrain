/**
 * C1 journal forget (k4): the last statements a local `gbrain forget` sent itself go through typed engine members, as
 * trunk does: the file-backed page read (memory-mutations.ts, hasLiveFileBackedPage), the forget reason note on each
 * expired fact (forget-prepare.ts, appendFactForgetReason) and the similar active facts after it (facts/similar-active.ts,
 * listSimilarActiveFacts). people/purge.ts dropWithdrawnLabels skips the label table on a Rust brain, as trunk does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: hasLiveFileBackedPage says whether a live page among the slugs has a source file; appendFactForgetReason
 *    appends its note to the fact's context after ' | ', or sets it on an empty context, only in its own source;
 *    listSimilarActiveFacts ranks the same-model active neighbours of the fact's entity and visibility, nearest first.
 *    A forget with a reason that expires two copies of a claim notes the reason on each copy, and its reply carries
 *    `similar_active` with the close neighbour that stays active. A withdrawal of a claim on an inline page commits the
 *    page at a new revision. With sync.write_through off, a forget of a claim on a page with a source file refuses
 *    (sync_write_through_off) and a forget of a claim on a database-only page commits. The same on PGLite, Postgres and
 *    Rust. On Rust, appendFactForgetReason refuses a fact id that is not an integer by name.
 *  - Regression: the forget sent these statements itself (`executeRaw`), which the Rust engine refuses: a forget on a
 *    Rust brain stopped at the file-backed page read (raw_sql) and, on its own leg, at the label table probe.
 *  - Why existing coverage misses it: c1-forget-withdrawal.test.ts forgets without a reason and without embeddings, and
 *    c1-withdrawal-pages.test.ts stops on Rust before the page block.
 *  - Seam: none. Real engines and the real persistence consumer on a database-only source. Ids differ between arms, so
 *    facts are named by their text and pages by slug.
 *
 * Named limit (Rust): a remote forget from an OAuth client stops at the client's grant read (persistence/authority.ts
 * readOAuthClientWriteGrant, which needs the persistence_journal capability). The Rust store now reads under the remote
 * provenance floor (store-members/remote-floor.ts), so the forget passes its tier read (trust/supersede-handlers.ts),
 * which used to refuse as raw_sql, and stops at that grant read instead. The last case pins that stop and that nothing
 * is written.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submitForgetMutation, submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { recordFactWithdrawal } from '../../src/core/facts/withdrawal.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

afterAll(() => resetGateway());
const { parityTest, arms, resetArm } = parityArms(testBackends());
const BACKENDS = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust' as const] : [])];

const note = (title: string, frontmatter: Record<string, unknown> = {}, source_path?: string) =>
  ({ type: 'note' as const, title, compiled_truth: 'x', timeline: '', frontmatter, ...(source_path ? { source_path } : {}) });

/** A 1536-wide vector with `head` in the first slots. */
function vec(...head: number[]): Float32Array {
  const v = new Float32Array(1536);
  head.forEach((x, i) => { v[i] = x; });
  return v;
}

/** Insert one fact in a transaction whose write trust settings declare the operator tier; its id. */
async function insert(engine: BrainEngine, row: { fact: string; entity: string | null; page: string | null; sourceId?: string; context?: string }, n: number): Promise<number> {
  const out = await engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
      ['operator_curated', 'operator_curated', JSON.stringify({ channel: 'operator_curated' })]);
    return tx.insertFacts([{
      fact: row.fact, entity_slug: row.entity, source_markdown_slug: row.page, row_num: n, kind: 'fact',
      visibility: 'world', source: 'fence', valid_from: new Date(Date.UTC(2026, 6, 1)),
      ...(row.context !== undefined ? { context: row.context } : {}),
    }] as never, { source_id: row.sourceId ?? 'default' });
  });
  return Number(out.ids[0]!);
}

describe('C1 journal k4: the forget members', () => {
  parityTest('hasLiveFileBackedPage finds a live page with a source file among the slugs',
    { methods: ['putPage', 'softDeletePage', 'hasLiveFileBackedPage'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await engine.putPage('notes/filed', note('Filed', {}, 'notes/filed.md'));
      await engine.putPage('notes/unfiled', note('Unfiled'));
      await engine.putPage('notes/gone', note('Gone', {}, 'notes/gone.md'));
      await engine.softDeletePage('notes/gone');
      await engine.putPage('notes/elsewhere', note('Elsewhere', {}, 'notes/elsewhere.md'), { sourceId: 'other' });
      const has = (slugs: string[], source = 'default') => engine.hasLiveFileBackedPage(source, slugs);
      const out = {
        filed: await has(['notes/unfiled', 'notes/filed']),
        unfiled: await has(['notes/unfiled']),
        deleted: await has(['notes/gone']),
        otherSource: await has(['notes/elsewhere']),
        inOther: await has(['notes/elsewhere'], 'other'),
        none: await has([]),
      };
      expect(out).toEqual({ filed: true, unfiled: false, deleted: false, otherSource: false, inOther: true, none: false });
      return out;
    });

  parityTest('appendFactForgetReason notes the reason after the context, or as it, only in the fact\'s source',
    { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'insertFacts', 'listFactsForPage', 'appendFactForgetReason'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other-source-example');
      await engine.putPage('people/e-example', note('E'));
      await engine.putPage('notes/open', note('Open'));
      const plain = await insert(engine, { fact: 'Erin rows boats', entity: 'people/e-example', page: 'notes/open' }, 1);
      const noted = await insert(engine, { fact: 'Erin sails', entity: 'people/e-example', page: 'notes/open', context: 'from a call' }, 2);
      await engine.appendFactForgetReason(plain, 'default', 'forgotten: wrong');
      await engine.appendFactForgetReason(noted, 'default', 'forgotten: stale');
      await engine.appendFactForgetReason(noted, 'other-source-example', 'forgotten: elsewhere');
      const contexts = (await engine.listFactsForPage('default', 'notes/open'))
        .map(f => ({ fact: f.fact, context: (f as unknown as { context: string | null }).context ?? null }))
        .sort((a, b) => a.fact.localeCompare(b.fact));
      expect(contexts).toEqual([
        { fact: 'Erin rows boats', context: 'forgotten: wrong' },
        { fact: 'Erin sails', context: 'from a call | forgotten: stale' },
      ]);
      return contexts;
    });

  parityTest('listSimilarActiveFacts ranks the same-model active neighbours of the fact\'s entity and visibility, nearest first',
    { methods: ['insertFact', 'expireFact', 'listSimilarActiveFacts'] }, async (engine) => {
      const names = new Map<number, string>();
      const one = async (label: string, head: number[] | null, model: string, entity: string | null, visibility: 'private' | 'world' = 'private') => {
        const r = await engine.insertFact({ fact: label, entity_slug: entity, source: 'chat', visibility,
          ...head ? { embedding: vec(...head), embedding_model: model } : {} }, { source_id: 'default' });
        names.set(r.id, label);
        return r.id;
      };
      const anchor = await one('anchor', [1, 0], 'm1', 'people/a');
      await one('near', [1, 0.1], 'm1', 'people/a');
      await one('nearer', [1, 0.01], 'm1', 'people/a');
      await one('far', [0, 1], 'm1', 'people/a');
      await one('model', [1, 0], 'm2', 'people/a');
      await one('entity', [1, 0], 'm1', 'people/b');
      await one('world', [1, 0], 'm1', 'people/a', 'world');
      await engine.expireFact(await one('gone', [1, 0], 'm1', 'people/a'));
      const plain = await one('plain', null, 'm1', 'people/a');
      const q = async (factId: number, over: Partial<Parameters<BrainEngine['listSimilarActiveFacts']>[0]> = {}) => {
        const out = await engine.listSimilarActiveFacts({ sourceId: 'default', factId, remote: false, excludePrivate: false, minCosine: 0.9, limit: 10, ...over });
        return { anchor: out.anchor, rows: out.rows.map(r => ({ id: names.get(Number(r.id)) ?? '<unknown-id>', similarity: Math.round(Number(r.similarity) * 1000) / 1000 })) };
      };
      const out = {
        ranked: await q(anchor), limited: await q(anchor, { limit: 1 }), strict: await q(anchor, { minCosine: 1.5 }),
        remote: await q(anchor, { remote: true, minCosine: 0 }), noVector: await q(plain, { minCosine: 0 }), unknown: await q(anchor + 100_000, { minCosine: 0 }),
      };
      expect(out).toEqual({
        ranked: { anchor: { has_embedding: true, entity_slug: 'people/a' }, rows: [{ id: 'nearer', similarity: 1 }, { id: 'near', similarity: 0.995 }] },
        limited: { anchor: { has_embedding: true, entity_slug: 'people/a' }, rows: [{ id: 'nearer', similarity: 1 }] },
        strict: { anchor: { has_embedding: true, entity_slug: 'people/a' }, rows: [] },
        remote: { anchor: { has_embedding: true, entity_slug: 'people/a' }, rows: [] },
        noVector: { anchor: { has_embedding: false, entity_slug: 'people/a' }, rows: [] },
        unknown: { anchor: null, rows: [] },
      });
      return out;
    });
});

const settle = <T>(run: () => Promise<T>) => run().then(ok => ({ ok }), caught => {
  const e = caught as { code?: string; message?: string } | null;
  return { error: { code: e?.code ?? 'no code', message: e?.message ?? String(caught) } };
});

/** Runs `scenario` on `backend` with a CLI context on the default source (`remote` for an agent-facing caller). */
async function onArm<T>(backend: string, scenario: (ctx: OperationContext, engine: BrainEngine) => Promise<T>, remote = false) {
  const arm = arms().find(a => a.backend === backend)!;
  await resetArm(arm);
  const engine = arm.engine;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await registerLocalWriter(engine, 'cli');
  const ctx = { engine, remote, sourceId: 'default', config: { engine: backend, embedding_disabled: true }, dryRun: false,
    ...remote ? { transport: 'http', auth: { token: 'fixture', clientId: 'client-example', principal: { kind: 'oauth_client', id: 'client-example' }, scopes: ['read', 'write'], sourceId: 'default' } } : {},
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  try { return await scenario(ctx, engine); } finally { await disposePersistenceConsumer(engine).catch(() => {}); }
}

const ENTITY = 'people/alice-example';
const FACT = 'Alice-example drinks green tea every morning';

/** Every fact about ENTITY by text: whether it is active and its context. */
async function factsOf(engine: BrainEngine) {
  return (await engine.listFactsByEntity('default', ENTITY, { activeOnly: false }))
    .map(f => ({ fact: f.fact, active: f.expired_at == null, context: (f as unknown as { context: string | null }).context ?? null }))
    .sort((a, b) => a.fact < b.fact ? -1 : a.fact > b.fact ? 1 : Number(a.active) - Number(b.active) || String(a.context).localeCompare(String(b.context)));
}

for (const backend of BACKENDS) {
  test(`forget ${backend}: a reason notes each expired copy and the reply carries similar_active`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const a = await engine.insertFact({ fact: FACT, entity_slug: ENTITY, source: 'chat', visibility: 'world', embedding: vec(1, 0), embedding_model: 'm1' }, { source_id: 'default' });
      // A second copy of the claim (a fence row): the withdrawal expires both.
      await insert(engine, { fact: FACT, entity: ENTITY, page: null, context: 'from a call' }, 1);
      const near = await engine.insertFact({ fact: 'Alice-example drinks green tea most mornings', entity_slug: ENTITY, source: 'chat', visibility: 'world',
        embedding: vec(1, 0.01), embedding_model: 'm1' }, { source_id: 'default' });
      // An active fact about the same entity far below the similarity floor: not a candidate.
      await engine.insertFact({ fact: 'Alice-example avoids coffee', entity_slug: ENTITY, source: 'chat', visibility: 'world',
        embedding: vec(0, 1), embedding_model: 'm1' }, { source_id: 'default' });
      const r = await settle(() => submitForgetMutation(ctx, 'forget', { id: String(a.id), reason: 'outdated', request_id: randomUUID() }, 20_000));
      const ok = (r as { ok?: Record<string, unknown> }).ok;
      const similar = ok?.similar_active as { state: string; candidates: Array<{ fact_id: string; similarity: number }> } | undefined;
      return {
        reply: ok ? { expired: ok.expired, reason: ok.reason, state: (ok.write_request as { state?: unknown } | undefined)?.state ?? null } : r,
        similar: similar ? { state: similar.state, candidates: similar.candidates.map(c => ({ fact: c.fact_id === String(near.id) ? 'near' : c.fact_id, similarity: c.similarity })) } : null,
        facts: await factsOf(engine),
      };
    });
    expect(out).toEqual({
      reply: { expired: true, reason: 'outdated', state: 'committed' },
      similar: { state: 'checked', candidates: [{ fact: 'near', similarity: 1 }] },
      facts: [
        { fact: 'Alice-example avoids coffee', active: true, context: null },
        { fact: FACT, active: false, context: 'forgotten: outdated' },
        { fact: FACT, active: false, context: 'from a call | forgotten: outdated' },
        { fact: 'Alice-example drinks green tea most mornings', active: true, context: null },
      ],
    });
  }, 120_000);

  test(`withdrawal ${backend}: a claim on an inline page commits the page at a new revision`, async () => {
    const out = await onArm(backend, async (_ctx, engine) => {
      const fence = renderFactsTable([{ rowNum: 1, claim: FACT, visibility: 'world', kind: 'fact', confidence: 1, notability: 'medium', active: true }]);
      await engine.putPage('notes/inline', { type: 'note', title: 'n', compiled_truth: `Intro.\n\n${fence}\n`, timeline: '', frontmatter: {} });
      const before = String((await engine.getPage('notes/inline') as unknown as { knowledge_revision?: string }).knowledge_revision ?? '');
      const id = await insert(engine, { fact: FACT, entity: null, page: 'notes/inline' }, 1);
      const r = await settle(() => maintenanceTransaction(engine, tx => recordFactWithdrawal(tx, id, 'default', false)));
      const after = String((await engine.getPage('notes/inline') as unknown as { knowledge_revision?: string }).knowledge_revision ?? '');
      const ok = (r as { ok?: { withdrawn: boolean; pages: Array<{ slug: string; revision: string }> } }).ok;
      return { outcome: ok ? { withdrawn: ok.withdrawn, pages: ok.pages.map(p => ({ slug: p.slug, current: p.revision === after })) } : r,
        changed: before !== after, chunks: (await engine.getChunks('notes/inline')).length };
    });
    expect(out).toEqual({ outcome: { withdrawn: true, pages: [{ slug: 'notes/inline', current: true }] }, changed: true, chunks: 0 });
  }, 120_000);

  test(`forget ${backend}: with write-through off, a claim on a page with a source file refuses and one on a database-only page commits`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      await engine.setConfig('sync.write_through', 'false');
      await engine.putPage('notes/filed', note('Filed', {}, 'notes/filed.md'));
      await engine.putPage('notes/unfiled', note('Unfiled'));
      const filed = await insert(engine, { fact: FACT, entity: null, page: 'notes/filed' }, 1);
      const unfiled = await insert(engine, { fact: 'Alice-example walks to work', entity: null, page: 'notes/unfiled' }, 2);
      const forget = async (id: number) => {
        const r = await settle(() => submitForgetMutation(ctx, 'forget', { id: String(id), request_id: randomUUID() }, 20_000));
        const ok = (r as { ok?: Record<string, unknown> }).ok;
        return ok ? { expired: ok.expired } : r;
      };
      const facts = async () => (await engine.listFactsForPage('default', 'notes/filed')).concat(await engine.listFactsForPage('default', 'notes/unfiled'))
        .map(f => ({ fact: f.fact, active: f.expired_at == null })).sort((a, b) => a.fact.localeCompare(b.fact));
      return { filed: await forget(filed), unfiled: await forget(unfiled), facts: await facts() };
    });
    expect(out).toEqual({
      filed: { error: { code: 'unavailable', message: 'This brain has sync.write_through off, so forget cannot strike the claim in the page files that carry it.' } },
      unfiled: { expired: true },
      facts: [{ fact: FACT, active: true }, { fact: 'Alice-example walks to work', active: false }],
    });
  }, 120_000);

  test(`forget ${backend}: a remote forget ${backend === 'rust' ? 'passes the remote floor and stops at the OAuth client grant read' : 'of an unregistered client refuses'} and writes nothing`, async () => {
    const out = await onArm(backend, async (ctx, engine) => {
      const a = await engine.insertFact({ fact: FACT, entity_slug: ENTITY, source: 'chat', visibility: 'world' }, { source_id: 'default' });
      const r = await settle(() => submitForgetMutation(ctx, 'forget', { id: String(a.id), reason: 'outdated', request_id: randomUUID() }, 20_000));
      const ok = (r as { ok?: Record<string, unknown> }).ok;
      return { reply: ok ? { expired: ok.expired } : r, facts: await factsOf(engine),
        withdrawn: await engine.isFactWithdrawn('default', 'world', FACT, ENTITY, null) };
    }, true);
    // Every engine reads the tier and the target under the remote floor. The SQL engines go on and refuse the client this
    // case never registered; Rust stops at the grant read (named limit).
    const refusal = backend === 'rust'
      ? { code: 'engine_capability_missing', message: "This brain's engine does not support readOAuthClientWriteGrant yet (it needs the persistence_journal capability), so nothing ran." }
      : { code: 'permission_denied', message: 'The owning OAuth client is revoked or its source changed.' };
    expect(out).toEqual({ reply: { error: refusal }, facts: [{ fact: FACT, active: true, context: null }], withdrawn: false });
  }, 120_000);
}

if (BACKENDS.includes('rust')) {
  test('appendFactForgetReason rust: a fact id that is not an integer refuses by name and writes nothing', async () => {
    const out = await onArm('rust', async (_ctx, engine) => {
      const id = await insert(engine, { fact: FACT, entity: ENTITY, page: null }, 1);
      const r = await settle(() => engine.appendFactForgetReason(id + 0.5, 'default', 'forgotten: odd'));
      return { r, facts: await factsOf(engine) };
    });
    expect(out.r).toEqual({ error: { code: 'engine_capability_missing', message: expect.stringContaining('a fact id that is not an integer') } });
    expect(out.facts).toEqual([{ fact: FACT, active: true, context: null }]);
  }, 120_000);
}
