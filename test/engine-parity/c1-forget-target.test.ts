/**
 * C1 census (forget-prepare.ts:111): the reads that decide what a forget, or a remember that replaces a fact, may
 * reach go through the typed members (engine-sql/memory-mutation-reads.ts): readForgetTarget, isFactEntityUnbacked,
 * readLinkedFactCopies, hasHiddenFactCopy and ownerReachesFact. A Rust brain then answers `remember` with `replaces`
 * instead of refusing raw SQL at forget-prepare.ts:111.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the exported wrappers keep their signatures and send Postgres the statements they sent through executeRaw
 *    (the master copies below are the removed code, verbatim), with the same results and the same refusal messages, for
 *    every form: any or world visibility, the remote floor, FOR UPDATE, an owner with and without a member identity, and
 *    every entity / unbacked / linked / hidden / remote / floor combination of refuseForgetReachingOtherCopies. One form
 *    differs in text alone: readForgetTarget on a member's own page binds the slug twice ($3 and $4, params
 *    [id, source, own, own, member:x]) where the raw text reused $3 (pinned by memory-mutation-reads-sql-pin.test.ts).
 *    The wrappers call the member on the receiver they are given, so inside a transaction the read (and its FOR UPDATE)
 *    runs on the transaction.
 *  - Regression: readForgetTarget sent raw SQL, so `gbrain remember` with `replaces` on a Rust brain refused with
 *    engine_capability_missing (raw_sql) before it wrote anything.
 *  - Why existing coverage misses it: memory-mutation-reads.test.ts and the SQL pin prove the members, not the wrappers
 *    that forget and remember call, and those wrappers still sent their own statements.
 *  - Seam: the recording case runs PostgresEngine on the recording fake (no database). The arm case uses real engines;
 *    spyOn records the members' arguments without replacing them.
 *
 * Named limits (Rust, src/core/rust-engine/store-members/memory-mutation-reads.ts): a read under the remote provenance
 * floor refuses (readForgetTarget without ownPage :28, readLinkedFactCopies :49, hasHiddenFactCopy always :56), and
 * ownerReachesFact refuses an owner bound to a member (:64). Each is engine_capability_missing naming the member and the
 * follow-up; before, each refused as raw_sql.
 */
import { afterAll, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { MEMBER_PAGE_PREFIX, onOwnedMemoryPageSql } from '../../src/core/access/member-facts.ts';
import { unbackedEntitySql } from '../../src/core/facts/withdrawal-schema.ts';
import { ownerReadPolicyFragment, readPolicyFragment, remoteProvenanceFloorSql } from '../../src/core/search/private-visibility.ts';
import { verbError } from '../../src/core/ops/contract.ts';
import { ownerReachesFact, readForgetTarget, refuseForgetReachingOtherCopies, type OwnerReader } from '../../src/core/persistence/forget-prepare.ts';
import { submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { makeFakeSql } from '../helpers/fake-postgres-sql.ts';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

afterAll(() => resetGateway());
const { arms, resetArm } = parityArms(testBackends());

type ForgetTarget = { id: number; entity_slug: string | null };

// Master 1859a45849 src/core/persistence/forget-prepare.ts, verbatim except the receiver's name: the raw reads.
async function masterRefuse(tx: BrainEngine, sourceId: string, fact: ForgetTarget, remote: boolean, excludePrivate: boolean): Promise<void> {
  const id = fact.id;
  const unbacked = fact.entity_slug !== null && (await tx.executeRaw<{ unbacked: boolean }>(
    `SELECT ${unbackedEntitySql('u')} AS unbacked FROM facts u WHERE u.id=$1 AND u.source_id=$2`, [id, sourceId]))[0]?.unbacked === true;
  if (fact.entity_slug === null || unbacked) {
    const linked = await tx.executeRaw<{ id: number; entity_slug: string }>(`SELECT l.id,l.entity_slug FROM facts u
      JOIN facts l ON l.source_id=u.source_id AND l.visibility=u.visibility AND l.entity_slug IS NOT NULL AND l.entity_slug IS DISTINCT FROM u.entity_slug AND l.id<>u.id
        AND l.expired_at IS NULL AND (l.valid_until IS NULL OR l.valid_until > now())
        AND gbrain_fact_fingerprint(l.fact)=gbrain_fact_fingerprint(u.fact)
      WHERE u.id=$1 AND u.source_id=$2 AND ($3::boolean=false OR l.visibility='world')${excludePrivate ? ` AND ${remoteProvenanceFloorSql('l')}` : ''}
      ORDER BY l.id LIMIT 5`, [id, sourceId, remote]);
    if (linked.length) {
      const named = linked.map(row => `#${row.id} (${row.entity_slug})`).join(', ');
      throw verbError('invalid_params',
        `claim_linked: fact #${id} was saved ${unbacked ? `on the name tag ${fact.entity_slug}, which has no page` : 'without an entity'}, and the same claim is active as ${named}. Forgetting #${id} would withdraw those facts too, so nothing was forgotten.`,
        `Keep the linked ${linked.length === 1 ? 'fact' : 'facts'}: the copy without an entity needs no cleanup (remember the claim with entity and replaces: "${id}" retires it). To withdraw the claim everywhere, forget ${linked.map(row => `#${row.id}`).join(', ')} first, then #${id}.`);
    }
  }
  if (!excludePrivate) return;
  const hidden = await tx.executeRaw(`SELECT 1 FROM facts u
    JOIN facts l ON l.source_id=u.source_id AND l.visibility=u.visibility AND l.id<>u.id
      AND (u.entity_slug IS NULL OR ${unbackedEntitySql('u')} OR l.entity_slug=u.entity_slug)
      AND l.expired_at IS NULL AND (l.valid_until IS NULL OR l.valid_until > now())
      AND gbrain_fact_fingerprint(l.fact)=gbrain_fact_fingerprint(u.fact)
    WHERE u.id=$1 AND u.source_id=$2 AND NOT (${remoteProvenanceFloorSql('l')}) LIMIT 1`, [id, sourceId]);
  if (!hidden.length) return;
  throw verbError('invalid_params',
    `claim_linked: the same claim as fact #${id} is active elsewhere in this brain. Forgetting #${id} would withdraw it there too, so nothing was forgotten.`,
    'Keep the fact. To withdraw the claim everywhere, ask the user to forget it on the brain host.');
}

async function masterOwnerReaches(engine: BrainEngine, id: number, sourceId: string, owner: OwnerReader): Promise<boolean> {
  const page = `(${ownerReadPolicyFragment('pp', owner.identity, owner.satisfied)} AND ${readPolicyFragment('pp', owner.identity, true, owner.satisfied)})`;
  return (await engine.executeRaw(`SELECT 1 FROM facts WHERE id=$1 AND source_id=$2 AND NOT ${onOwnedMemoryPageSql('facts')}
    AND NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id=facts.source_id AND pp.slug IN (facts.source_markdown_slug, facts.entity_slug) AND NOT ${page})`, [id, sourceId])).length > 0;
}

async function masterTarget(engine: BrainEngine, id: number, sourceId: string, remote: boolean, excludePrivate: boolean, lock = false, ownPage: string | null = null) {
  const [fact] = await engine.executeRaw<ForgetTarget>(`SELECT id,entity_slug,source_markdown_slug,row_num,expired_at,trust_tier FROM facts
    WHERE id=$1 AND source_id=$2 AND ${ownPage ? `visibility='private' AND source_markdown_slug=$3 AND EXISTS (SELECT 1 FROM pages member_page
      WHERE member_page.source_id=facts.source_id AND member_page.slug=$3 AND member_page.deleted_at IS NULL AND member_page.page_readers && ARRAY[$4::text])`
    : `($3::boolean=false OR visibility='world')${excludePrivate ? ` AND ${remoteProvenanceFloorSql('facts')}` : ''}`}${lock ? ' FOR UPDATE' : ''}`,
  ownPage ? [id, sourceId, ownPage, `member:${ownPage.slice(MEMBER_PAGE_PREFIX.length)}`] : [id, sourceId, remote]);
  return fact ?? null;
}

type Answers = { unbacked?: boolean; linked?: boolean; hidden?: boolean; target?: boolean };
type Sent = { text: string; params: unknown[] };

/** Runs `fn` on a recording PostgresEngine whose fake answers each forget read as `answers` says; what it sent and returned. */
async function recorded(answers: Answers, fn: (engine: BrainEngine) => Promise<unknown>) {
  const fake = makeFakeSql((s: { text: string }) => {
    if (s.text.includes('AS unbacked')) return [{ unbacked: !!answers.unbacked }];
    if (s.text.startsWith('SELECT l.id,l.entity_slug')) return answers.linked ? [{ id: 7, entity_slug: 'people/alice-example' }] : [];
    if (s.text.startsWith('SELECT 1 FROM facts u')) return answers.hidden ? [{ '?column?': 1 }] : [];
    if (s.text.startsWith('SELECT id,entity_slug')) return answers.target ? [{ id: 5, entity_slug: 'people/alice-example', source_markdown_slug: null, row_num: null, expired_at: null, trust_tier: 'operator_curated' }] : [];
    if (s.text.startsWith('SELECT 1 FROM facts WHERE')) return answers.target ? [{ '?column?': 1 }] : [];
    return [];
  });
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  let result: unknown = null;
  let error: string | null = null;
  try { result = (await fn(engine)) ?? null; } catch (e) { error = `${(e as { code?: string }).code ?? ''}|${(e as Error).message}|${(e as { suggestion?: string }).suggestion ?? ''}`; }
  const sent: Sent[] = fake.statements().map((s: Sent) => ({ text: s.text, params: s.params }));
  return { sent, result, error };
}

const OWN = 'memory/members/alice-example';

/** The member form of the own-page target read: the raw text reused $3; the member binds the slug again as $4. */
function memberOwnPageForm(master: Sent): Sent {
  expect(master.text).toContain('member_page.slug=$3 AND member_page.deleted_at IS NULL AND member_page.page_readers && ARRAY[$4::text])');
  const [id, sourceId, own, member] = master.params;
  return { text: master.text.replace('member_page.slug=$3', 'member_page.slug=$4').replace('ARRAY[$4::text]', 'ARRAY[$5::text]'), params: [id, sourceId, own, own, member] };
}

test('the forget wrappers send the statements master sent, with the same results and refusals, in every form', async () => {
  const cases: Array<{ label: string; answers: Answers; now: (e: BrainEngine) => Promise<unknown>; master: (e: BrainEngine) => Promise<unknown>; ownPage?: boolean }> = [];
  for (const target of [false, true]) for (const remote of [false, true]) for (const floor of [false, true]) for (const lock of [false, true]) {
    cases.push({ label: `target found=${target} remote=${remote} floor=${floor} lock=${lock}`, answers: { target },
      now: e => readForgetTarget(e, 5, 'src-a', remote, floor, lock), master: e => masterTarget(e, 5, 'src-a', remote, floor, lock) });
    cases.push({ label: `own page found=${target} remote=${remote} floor=${floor} lock=${lock}`, answers: { target }, ownPage: true,
      now: e => readForgetTarget(e, 5, 'src-a', remote, floor, lock, OWN), master: e => masterTarget(e, 5, 'src-a', remote, floor, lock, OWN) });
  }
  const owners: OwnerReader[] = [{ identity: [], satisfied: [] }, { identity: ['member:alice-example', 'user:alice@example.com'], satisfied: ['rule-1'] }];
  for (const target of [false, true]) for (const owner of owners) {
    cases.push({ label: `owner reach found=${target} identity=${owner.identity.length}`, answers: { target },
      now: e => ownerReachesFact(e, 5, 'src-a', owner), master: e => masterOwnerReaches(e, 5, 'src-a', owner) });
  }
  for (const entity of [null, 'people/bob-example']) for (const unbacked of [false, true]) for (const linked of [false, true]) for (const hidden of [false, true]) for (const remote of [false, true]) for (const floor of [false, true]) {
    const fact = { id: 5, entity_slug: entity };
    cases.push({ label: `copies entity=${entity} unbacked=${unbacked} linked=${linked} hidden=${hidden} remote=${remote} floor=${floor}`, answers: { unbacked, linked, hidden },
      now: e => refuseForgetReachingOtherCopies(e, 'src-a', fact, remote, floor), master: e => masterRefuse(e, 'src-a', fact, remote, floor) });
  }
  const tally = { cases: 0, statements: 0, ownPage: 0, refusals: 0 };
  for (const c of cases) {
    const now = await recorded(c.answers, c.now);
    const master = await recorded(c.answers, c.master);
    const expected = c.ownPage ? { ...master, sent: master.sent.map(memberOwnPageForm) } : master;
    expect({ label: c.label, ...now }).toEqual({ label: c.label, ...expected });
    tally.cases++; tally.statements += now.sent.length; tally.ownPage += c.ownPage ? 1 : 0; tally.refusals += now.error ? 1 : 0;
  }
  expect(tally).toEqual({ cases: 100, statements: 136, ownPage: 16, refusals: 34 });
});

const failure = (caught: unknown) => `${(caught as { code?: unknown }).code ?? 'no code'}: ${(caught as Error).message}`;
const settle = (run: () => Promise<unknown>) => run().then(value => ({ ok: value ?? null }), caught => ({ error: failure(caught) }));

test('remember with replaces, and the forget reads in a transaction, answer on every engine', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    await registerLocalWriter(engine, 'cli');
    const ctx = { engine, remote: false, sourceId: 'default', config: { engine: arm.backend, embedding_disabled: true }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    const target = spyOn(engine, 'readForgetTarget');
    const raw = spyOn(engine, 'executeRaw');
    let outcome: Record<string, unknown> = {};
    try {
      const first = await submitRememberMutation(ctx, { fact: 'Alice prefers green tea', entity: 'people/alice-example', content_origin: 'user_said', provenance: 'parity' }, 20_000);
      const oldId = Number((first as { id?: unknown }).id);
      const second = await settle(() => submitRememberMutation(ctx, { fact: 'Alice prefers black coffee', entity: 'people/alice-example', content_origin: 'user_said', provenance: 'parity', replaces: oldId }, 20_000));
      const shown = (r: { ok?: unknown; error?: string }) => r.error ? r : { status: (r.ok as { status?: unknown }).status, replaced: (r.ok as { superseded_fact_id?: unknown }).superseded_fact_id === String(oldId) || (r.ok as { superseded_fact_id?: unknown }).superseded_fact_id === oldId };
      const asks = target.mock.calls.map(([spec]) => ({ ...spec, id: spec.id === oldId ? 'old' : spec.id }));
      // The same reads as a forget's validate step runs them: on the transaction, the target locked.
      const inTx = await settle(() => engine.transaction(async tx => {
        const row = await readForgetTarget(tx, oldId, 'default', false, false, true);
        await refuseForgetReachingOtherCopies(tx, 'default', { id: oldId, entity_slug: row?.entity_slug ?? null }, false, false);
        return { found: Number(row?.id) === oldId, entity: row?.entity_slug ?? null, expired: row?.expired_at !== null };
      }));
      const reach = await settle(() => ownerReachesFact(engine, oldId, 'default', { identity: [], satisfied: [] }));
      const floor = await settle(async () => Number((await readForgetTarget(engine, oldId, 'default', true, true))?.id) === oldId);
      const hidden = await settle(() => refuseForgetReachingOtherCopies(engine, 'default', { id: oldId, entity_slug: 'people/alice-example' }, true, true));
      const memberOwner = await settle(() => ownerReachesFact(engine, oldId, 'default', { identity: ['member:alice-example'], satisfied: [] }));
      // None of the five forget reads reaches executeRaw any more (their leading text, as master sent them).
      const FORGET_READS = ['SELECT id,entity_slug,source_markdown_slug,row_num,expired_at,trust_tier FROM facts', 'SELECT l.id,l.entity_slug FROM facts u', 'SELECT 1 FROM facts u', 'SELECT 1 FROM facts WHERE id=$1'];
      const forgetRaw = raw.mock.calls.map(([text]) => String(text)).filter(text => text.includes(' AS unbacked FROM facts u') || FORGET_READS.some(head => text.startsWith(head)));
      outcome = { first: (first as { status?: unknown }).status, second: shown(second), asks, inTx, reach, floor, hidden, memberOwner, forgetRaw };
    } catch (caught) {
      outcome = { error: failure(caught) };
    } finally {
      target.mockRestore();
      raw.mockRestore();
      await disposePersistenceConsumer(engine).catch(() => {});
    }
    ran.push(arm.backend);
    outcomes.push({ backend: arm.backend, outcome });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(ran.includes('rust')).toBe(rustArmRequested());
  const refused = (member: string, what: string) =>
    ({ error: `engine_capability_missing: This brain's engine does not support ${member} (${what}) yet (it needs the facts capability), so nothing ran.` });
  const FLOOR = 'a remote provenance floor (follow-up remote-floor)';
  const asks = [{ id: 'old', sourceId: 'default', worldOnly: false, remoteFloor: false, lock: false, ownPage: null }];
  // The replaced fact is expired by the supersede; the reads still find it (a forget names expired facts too).
  const answered = { first: 'inserted', second: { status: 'superseded', replaced: true }, asks, inTx: { ok: { found: true, entity: 'people/alice-example', expired: true } },
    reach: { ok: true }, floor: { ok: true }, hidden: { ok: null }, memberOwner: { ok: true }, forgetRaw: [] };
  // Rust: remember with replaces now lands; the floor reads and a member-bound owner stop with named refusals (named limits).
  const rust = { ...answered, floor: refused('readForgetTarget', FLOOR), hidden: refused('hasHiddenFactCopy', FLOOR),
    memberOwner: refused('ownerReachesFact', 'an owner bound to a member (follow-up owner-reach-policy)') };
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: backend === 'rust' ? rust : answered })));
}, 120_000);
