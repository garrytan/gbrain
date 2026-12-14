/**
 * LINKS-A step 2 (c): the reads `gbrain sources writer retry-effects` makes (persistence/effect-retry.ts
 * retryParkedEffects), moved from raw `executeRaw` text into engine-sql/effect-retry.ts and served by the Rust store
 * (store-members/effect-retry.ts). The request by journal id and by client request id, the effects a retry tracks and
 * the effect row it locks are compared across PGLite, Postgres and Rust, row shape included. The retry itself is then
 * run on every arm: its reads are now typed members, so the arm stops (or completes) at the same later boundary.
 */
import { expect, test } from 'bun:test';
import { parityArms, rustArmTally, sorted } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { retryParkedEffects } from '../../src/core/persistence/effect-retry.ts';
import { setEngineHostId } from '../../src/core/persistence/identity.ts';

const { parityTest } = parityArms(testBackends());
const RUST_REQUEUE_STOP = "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.";
const HOST = 'c0490000-0000-4000-8000-000000000045';
const TOKEN = 'c0490000-0000-4000-8000-000000000044';
const client = (n: number) => `c0490000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A row as a value every arm can compare: every column, with what differs per run as its type (a Date, a minted uuid,
 * the row id: a Postgres sequence is not reset between cases) and a number as text. Each arm hands a bigint column
 * back as a different JS type (PGLite a number, Postgres a BigInt, Rust a string); every caller reads it with Number().
 */
function shape(row: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!row) return null;
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) =>
    [key, key === 'id' ? 'id' : value instanceof Date ? 'Date' : typeof value === 'number' || typeof value === 'bigint' ? String(value)
      : typeof value === 'string' && UUID.test(value) && !value.startsWith('c0490000') ? 'uuid' : value]));
}
/** A retry outcome with the writer-admin state hash (it covers per-run ids) as its type. */
const unhashed = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (_key, v) => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? 'sha256' : v));
/** The effect row minus the per-run columns: kind, state, code, data and attempts. */
const effectFacts = (effect: object) => {
  const row = effect as Record<string, unknown>;
  return { kind: row.kind, state: row.state, error_code: row.error_code, data: row.data, attempts: Number(row.attempts) };
};

async function request(e: BrainEngine, clientId: string, principal = 'retry-fixture', kinds: string[] = ['git', 'embedding', 'links', 'withdrawal-mirror']) {
  const source = (await e.readSourceMembership('default'))!;
  const keys = ['brain', `principal:local_cli:${principal}`];
  await e.lockPersistenceCounters(keys);
  const row = await e.insertWriteRequest({ principalKind: 'local_cli', principalId: principal, requestId: clientId, operation: 'put_page', sourceId: 'default',
    sourceIncarnation: source.incarnation, slug: 'notes/retry', pageId: null, worktreeId: null, topologyGeneration: null, digest: 'e'.repeat(64),
    intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
    admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null });
  if (kinds.length) {
    await e.transaction(tx => tx.insertPublicationEffects({ requestId: row.id, sourceId: 'default', sourceIncarnation: source.incarnation, worktreeId: null,
      revision: null, effects: kinds.map(kind => ({ kind, data: kind === 'git' ? { relative_path: 'notes/retry.md' } : {} })) }));
  }
  return row.id;
}

/** Claims every queued effect once and settles it as `plan` names (by request row id and kind). */
async function settleAll(e: BrainEngine, plan: (requestId: string, kind: string) => { park?: Record<string, unknown>; fail?: string } | 'complete') {
  for (;;) {
    const next = await e.selectClaimableEffect<{ id: string }>(HOST, []);
    if (!next) return;
    const row = (await e.stampEffectClaim<{ id: string; kind: string; request_id: string }>({ id: next.id, token: TOKEN, ownerJson: '{"fixture":true}' }))!;
    const step = plan(String(row.request_id), row.kind);
    if (step === 'complete') await e.completeEffectRow({ id: row.id, token: TOKEN, outcomeJson: '{}' });
    else if (step.park) await e.parkEffectRow({ id: row.id, token: TOKEN, dataJson: JSON.stringify(step.park) });
    else await e.failEffectRow({ id: row.id, token: TOKEN, reason: step.fail! });
  }
}

async function fixture(e: BrainEngine) {
  const a = await request(e, client(1));
  const b = await request(e, client(2), 'retry-fixture', ['git', 'embedding']);
  const c = await request(e, client(3), 'retry-fixture', ['links']);
  await settleAll(e, (id, kind) => {
    if (id === a) {
      if (kind === 'git') return { park: { relative_path: 'notes/retry.md', parked: [{ slug: 'notes/retry', code: 'git_auth' }] } };
      if (kind === 'embedding') return { fail: 'source_changed' };
      if (kind === 'links') return { fail: 'links_boom' };
      return 'complete';
    }
    if (id === b) return kind === 'git' ? { fail: 'git_lock' } : { park: { parked: [{ slug: 'notes/retry', code: 'embed_down' }] } };
    return 'complete';
  });
  return { a, b, c };
}

parityTest('a request reads back by journal id and by client request id, every column, and a second principal makes the id ambiguous',
  { methods: ['readSourceRequestById', 'listSourceRequestsByRequestId'] }, async e => {
    const one = await request(e, client(11), 'retry-fixture', []);
    const byId = await e.readSourceRequestById('default', one);
    const byClient = await e.listSourceRequestsByRequestId('default', client(11));
    expect(byId?.id).toBe(one);
    expect(byClient.map(r => r.id)).toEqual([one]);
    const missing = { id: await e.readSourceRequestById('default', client(99)), client: await e.listSourceRequestsByRequestId('default', client(99)),
      otherSource: await e.readSourceRequestById('other-source', one) };
    expect(missing).toEqual({ id: null, client: [], otherSource: null });
    const two = await request(e, client(11), 'retry-second', []);
    const ambiguous = await e.listSourceRequestsByRequestId('default', client(11));
    expect(sorted(ambiguous.map(r => r.id), x => x)).toEqual(sorted([one, two], x => x));
    return { byId: shape(byId as never), byClient: byClient.map(r => shape(r as never)), missing, ambiguous: ambiguous.length };
  });

/** A call's value, or its refusal's code and message: an arm that refuses differently diverges. */
const settled = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value === null ? null : 'row' } : { code: out.code, message: out.message };
};

parityTest('a request id is read as the ::uuid cast reads it: other spellings match, a non-uuid refuses 22P02 with the Postgres message',
  { methods: ['readSourceRequestById', 'listSourceRequestsByRequestId', 'listRetryTrackedEffects'] }, async e => {
    const one = await request(e, client(12), 'retry-fixture', ['links']);
    const spellings = [one.toUpperCase(), `{${one}}`, one.replace(/-/g, '')];
    const out = {
      byId: await Promise.all(spellings.map(id => settled(() => e.readSourceRequestById('default', id)))),
      byClient: await Promise.all([client(12).toUpperCase(), `{${client(12)}}`].map(id => settled(async () => (await e.listSourceRequestsByRequestId('default', id))[0] ?? null))),
      tracked: await settled(async () => (await e.listRetryTrackedEffects(one.toUpperCase(), false, [])).length),
      bad: await Promise.all([() => e.readSourceRequestById('default', 'not-a-uuid'), () => e.listSourceRequestsByRequestId('default', 'not-a-uuid'),
        () => e.listRetryTrackedEffects('not-a-uuid', false, []), () => e.readSourceRequestById('default', `${client(12)}0`)].map(settled)),
    };
    expect(out.byId).toEqual(spellings.map(() => ({ value: 'row' })));
    expect(out.byClient).toEqual([{ value: 'row' }, { value: 'row' }]);
    expect(out.bad[0]).toEqual({ code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' });
    return out;
  });

parityTest('the effects a retry tracks: parked Git, failed links and source_changed embedding, parked embedding, and a failed Git code only when named',
  { methods: ['listRetryTrackedEffects', 'parkEffectRow', 'failEffectRow'] }, async e => {
    const { a, b, c } = await fixture(e);
    const list = async (id: string, parkedOnly: boolean, codes: string[] = []) => (await e.listRetryTrackedEffects(id, parkedOnly, codes)).map(effectFacts);
    const out = {
      a: await list(a, false), aParked: await list(a, true),
      b: await list(b, false), bParked: await list(b, true), bParkedNamed: await list(b, true, ['git_lock']), bParkedOther: await list(b, true, ['git_auth']),
      c: await list(c, false), missing: await list(client(98), false),
    };
    expect(out.a.map(r => r.kind)).toEqual(['embedding', 'git', 'links']);
    expect(out.aParked.map(r => r.kind)).toEqual(['git']);
    expect(out.b.map(r => r.kind)).toEqual(['embedding', 'git']);
    expect(out.bParked).toEqual([]);
    expect(out.bParkedNamed.map(r => r.error_code)).toEqual(['git_lock']);
    expect({ other: out.bParkedOther, c: out.c, missing: out.missing }).toEqual({ other: [], c: [], missing: [] });
    const rows = (await e.listRetryTrackedEffects(a, false, [])).map(r => shape(r as never));
    return { out, rows };
  });

parityTest('the effect row a retry locks reads back whole inside a transaction; a missing id is null; an id the bigint cast refuses refuses the same',
  { methods: ['lockEffectRow'] }, async e => {
    const { a } = await fixture(e);
    const [tracked] = await e.listRetryTrackedEffects(a, true, []);
    const locked = await e.transaction(tx => tx.lockEffectRow(tracked!.id));
    expect(String(locked!.id)).toBe(String(tracked!.id));
    expect(effectFacts(locked as never)).toEqual(effectFacts(tracked as never));
    const lock = (id: string | number) => settled(() => e.transaction(tx => tx.lockEffectRow(id)));
    const ids = {
      spelled: await lock(` +${String(tracked!.id)} `), number: await lock(Number(tracked!.id)), missing: await lock('987654321'),
      bad: await lock('x'), fraction: await lock('1.5'), empty: await lock(''), range: await lock('9223372036854775808'), max: await lock('9223372036854775807'),
    };
    expect(ids.bad).toEqual({ code: '22P02', message: 'invalid input syntax for type bigint: "x"' });
    expect({ spelled: ids.spelled, number: ids.number, missing: ids.missing }).toEqual({ spelled: { value: 'row' }, number: { value: 'row' }, missing: { value: null } });
    return { locked: shape(locked as never), ids };
  });

parityTest('the effect row lock inside a read-only transaction refuses 25006, as SELECT FOR UPDATE does, for a present and a missing row',
  { methods: ['lockEffectRow'] }, async (e, b) => {
    const { a } = await fixture(e);
    const [tracked] = await e.listRetryTrackedEffects(a, true, []);
    const readOnly = (id: string) => settled(() => b === 'pglite'
      ? e.transaction(async tx => { await tx.executeRaw('SET TRANSACTION READ ONLY'); return tx.lockEffectRow(id); })
      : e.transaction(tx => tx.lockEffectRow(id), { readOnly: true }));
    const out = { present: await readOnly(String(tracked!.id)), missing: await readOnly('987654321') };
    const refusal = { code: '25006', message: 'cannot execute SELECT FOR UPDATE in a read-only transaction' };
    expect(out).toEqual({ present: refusal, missing: refusal });
    return out;
  });

/** A thrown refusal as a value, so each arm's stop is compared. */
const outcome = (run: () => Promise<unknown>) => run().then(value => ({ ok: true, value }), (err: { code?: string; message: string }) => ({ ok: false, code: err.code, message: err.message }));

parityTest('retry-effects on every arm: no tracked effect returns null, a dry run previews each tracked effect, and a writer the brain no longer authorizes is refused',
  { methods: ['readSourceRequestById', 'listSourceRequestsByRequestId', 'listRetryTrackedEffects', 'lockEffectRow'] }, async e => {
    const { a, c } = await fixture(e);
    setEngineHostId(e, HOST);
    const none = await outcome(() => retryParkedEffects(e, 'default', client(3), true));
    const unknown = await outcome(() => retryParkedEffects(e, 'default', client(97), true));
    const byInternal = await outcome(() => retryParkedEffects(e, 'default', client(3), true, { internalId: c }));
    const dry = await outcome(() => retryParkedEffects(e, 'default', client(1), true));
    const real = await outcome(() => retryParkedEffects(e, 'default', client(1), false, { internalId: a }));
    const after = (await e.readRequestEffects(a)).map(r => ({ kind: r.kind, state: r.state, error_code: r.error_code, recovering: r.recovering }));
    expect({ none: none.ok && (none as { value: unknown }).value, unknown: unknown.ok && (unknown as { value: unknown }).value, byInternal: byInternal.ok && (byInternal as { value: unknown }).value })
      .toEqual({ none: null, unknown: null, byInternal: null });
    expect({ dry: dry.ok, real: real.ok, code: (real as { code?: string }).code }).toEqual({ dry: true, real: false, code: 'permission_denied' });
    // PARITY M-c: an effect id is a number on PGLite, a BigInt on Postgres and a string on Rust. The --json output bytes
    // carry no effect id (nor any value of its type), so they match on every arm; a BigInt anywhere would throw here.
    // The --expected-state digest is per-engine already (it is masked for every comparison in this file).
    const dryJson = JSON.stringify(unhashed((dry as { value: unknown }).value));
    const parsed = JSON.parse(dryJson) as { effects: object[] };
    expect({ top: 'id' in parsed, effects: parsed.effects.length, effectIds: parsed.effects.filter(effect => 'id' in effect).length })
      .toEqual({ top: false, effects: parsed.effects.length, effectIds: 0 });
    expect(parsed.effects.length).toBeGreaterThan(0);
    return unhashed({ none, unknown, byInternal, dry, dryJson, real, after: sorted(after, r => String(r.kind)) });
  });

parityTest('a real retry under the owner host requeues the parked Git effect; the Rust arm stops at the requeue write, which it does not serve',
  { methods: ['readSourceRequestById', 'listRetryTrackedEffects', 'lockEffectRow'] }, async (e, b) => {
    const { a } = await fixture(e);
    setEngineHostId(e, HOST);
    const result = await retryParkedEffects(e, 'default', client(1), false, { internalId: a, ownerHost: true }).catch((error: { code?: string; message: string }) => {
      // The Rust arm's stop, pinned: the requeue UPDATE is raw SQL the store does not serve. Every read before it was served.
      if (b === 'rust') expect({ code: error.code, message: error.message }).toEqual({ code: 'engine_capability_missing', message: RUST_REQUEUE_STOP });
      throw error;
    });
    const after = sorted((await e.readRequestEffects(a)).map(r => ({ kind: r.kind, state: r.state, error_code: r.error_code, recovering: r.recovering })), r => String(r.kind));
    expect(after.find(r => r.kind === 'git')!.state).toBe('queued');
    const [git] = (await e.listRetryTrackedEffects(a, true, [])).map(effectFacts);
    expect({ state: git!.state, retried: (git!.data as { retried?: number }).retried, parked: 'parked' in (git!.data as object) }).toEqual({ state: 'queued', retried: 1, parked: false });
    return unhashed({ result, after, git });
  });

test('the Rust arm compares or stops each case of this file, diverging on none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-effect-retry.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 6, refused: 1, diverged: 0 });
});
