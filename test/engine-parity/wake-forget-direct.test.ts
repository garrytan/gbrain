/**
 * BrainEngine parity — the Wakeshift watch, terms and forget members (engine-sql/jobs-wake.ts), called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: openWakeWatch, hasWakeTermsAcceptance, recordWakeTermsAcceptance, forgetWakeMember and
 *    forgetWakeCredential answer the same on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm
 *    with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine that answers one of these differently keeps two rows for one Wakeshift subscription, asks a
 *    principal to accept terms it accepted, leaves a removed principal's watch open, keeps its acceptance, or queues a
 *    forget of a user a bound member still watches under.
 *  - Seam: the engine members, called with the arm's engine. Rows are seeded through typed members only
 *    (openWakeWatch, recordWakeTermsAcceptance); they are read back through listWakeWatches, countPendingWakeForgets,
 *    claimWakeForgets and hasWakeTermsAcceptance. Watch ids are compared by the name of the watch they belong to; times
 *    are compared as instants.
 *  - Not covered: the callers (ops/wakeshift.ts, wakeshift/terms.ts, wakeshift/forget.ts), which still run their own
 *    statements.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WakePrincipalKind } from '../../src/core/engine-sql/jobs-wake.ts';

const { parityTest } = parityArms(testBackends());
async function refusal(run: () => Promise<unknown>) { try { await run(); return null; } catch (error) { const e = error as {code?: unknown; constraint?: unknown; constraint_name?: unknown}; return {code:e.code,constraint:e.constraint_name ?? e.constraint}; } }

const USER = (n: number) => n.toString(16).padStart(32, '0');
const VERSION = 'a1b2c3d4e5f60718';

const FIXTURE_NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const DEFAULT_EXPIRES_AT = new Date(FIXTURE_NOW_MS + 30 * 86_400_000).toISOString();
const EXTENDED_EXPIRES_AT_OFFSET = new Date(FIXTURE_NOW_MS + 60 * 86_400_000).toISOString().replace(/\.000Z$/, '+00:00');

type Watch = { kind: WakePrincipalKind; id: string; member: string | null; user: number; sub: string; target?: string; expires?: string };
const open = (engine: BrainEngine, w: Watch) => engine.openWakeWatch({
  event: 'gbrain.job.finished', target: w.target ?? 'job-1', targetRef: null, principalKind: w.kind, principalId: w.id, memberId: w.member,
  wakeUser: USER(w.user), wsSubscriptionId: w.sub, expiresAt: w.expires ?? DEFAULT_EXPIRES_AT,
});

async function watches(engine: BrainEngine, kind: WakePrincipalKind, id: string, member: string | null, names: Map<number, string>) {
  const rows = await engine.listWakeWatches({ principalKind: kind, principalId: id, memberId: member, scope: 'open_or_recent' });
  return rows.map(r => ({ watch: names.get(r.id) ?? 'unnamed', state: r.state, last_error: r.last_error, wake_user: r.wake_user,
    expires: new Date(r.expires_at as unknown as string).toISOString() })).sort((a, b) => a.watch.localeCompare(b.watch));
}

/** The pending forgets, as the users they forget (claimed, so the read changes nothing the case compares later). */
async function pendingForgets(engine: BrainEngine) {
  const pending = await engine.countPendingWakeForgets();
  const claimed = await engine.claimWakeForgets({ leaseSeconds: 60, limit: 50 });
  return { pending, users: claimed.map(c => c.wake_user).sort() };
}

describe('engine parity: Wakeshift watch, terms and forget members, called directly', () => {
  parityTest('openWakeWatch returns one id for one open Wakeshift subscription and takes its new expiry, and a new subscription gets its own row', {
    methods: ['openWakeWatch', 'listWakeWatches'],
  }, async (engine) => {
    const first = await open(engine, { kind: 'oauth_client', id: 'client-a', member: null, user: 1, sub: 'ws-1' });
    const again = await open(engine, { kind: 'oauth_client', id: 'client-a', member: null, user: 1, sub: 'ws-1', expires: EXTENDED_EXPIRES_AT_OFFSET });
    const other = await open(engine, { kind: 'oauth_client', id: 'client-a', member: null, user: 1, sub: 'ws-2', target: 'job-2' });
    const names = new Map([[first, 'first'], [other, 'other']]);
    const out = {
      sameId: again === first,
      otherId: other !== first,
      rows: await watches(engine, 'oauth_client', 'client-a', null, names),
      refusedEvent: await refusal(() => engine.openWakeWatch({ event: 'not-an-event', target: 't', targetRef: null, principalKind: 'oauth_client', principalId: 'client-a',
        memberId: null, wakeUser: USER(2), wsSubscriptionId: 'ws-3', expiresAt: DEFAULT_EXPIRES_AT })),
    };
    expect(out.sameId).toBe(true);
    expect(out.rows.length).toBe(2);
    expect(out.refusedEvent).toEqual({ code: '23514', constraint: 'wake_subscriptions_event_check' });
    return out;
  });

  parityTest('recordWakeTermsAcceptance records an acceptance once, and hasWakeTermsAcceptance reads it for that principal and version only', {
    methods: ['recordWakeTermsAcceptance', 'hasWakeTermsAcceptance'],
  }, async (engine) => {
    const before = await engine.hasWakeTermsAcceptance('member:m-1', VERSION);
    await engine.recordWakeTermsAcceptance('member:m-1', VERSION);
    await engine.recordWakeTermsAcceptance('member:m-1', VERSION);
    expect(await refusal(() => engine.recordWakeTermsAcceptance('member:m-invalid', 'NOT-HEX'))).toEqual({ code: '23514', constraint: 'wake_terms_acceptances_terms_version_check' });
    expect(await engine.hasWakeTermsAcceptance('member:m-', `1${VERSION}`)).toBe(false);
    const out = {
      before,
      after: await engine.hasWakeTermsAcceptance('member:m-1', VERSION),
      otherVersion: await engine.hasWakeTermsAcceptance('member:m-1', 'ffffffffffffffff'),
      otherPrincipal: await engine.hasWakeTermsAcceptance('member:m-2', VERSION),
    };
    expect(out).toEqual({ before: false, after: true, otherVersion: false, otherPrincipal: false });
    return out;
  });

  parityTest('forgetWakeMember ends the member\'s open watches, queues one forget per user it watched under and drops its acceptances, and a second call ends and queues nothing new', {
    methods: ['openWakeWatch', 'recordWakeTermsAcceptance', 'forgetWakeMember', 'hasWakeTermsAcceptance', 'listWakeWatches', 'countPendingWakeForgets', 'claimWakeForgets'],
  }, async (engine) => {
    const a = await open(engine, { kind: 'oauth_client', id: 'client-m', member: 'm-1', user: 10, sub: 'ws-a' });
    const b = await open(engine, { kind: 'oauth_client', id: 'client-m', member: 'm-1', user: 11, sub: 'ws-b' });
    const c = await open(engine, { kind: 'oauth_client', id: 'client-m', member: 'm-1', user: 10, sub: 'ws-c' });
    const keep = await open(engine, { kind: 'oauth_client', id: 'client-m', member: 'm-2', user: 12, sub: 'ws-d' });
    const names = new Map([[a, 'a'], [b, 'b'], [c, 'c'], [keep, 'keep']]);
    await engine.recordWakeTermsAcceptance('member:m-1', VERSION);
    await engine.recordWakeTermsAcceptance('member:m-2', VERSION);
    const first = await engine.forgetWakeMember('m-1');
    const second = await engine.forgetWakeMember('m-1');
    const out = {
      first, second,
      unknown: await engine.forgetWakeMember('m-nobody'),
      removed: await watches(engine, 'oauth_client', 'client-m', 'm-1', names),
      kept: await watches(engine, 'oauth_client', 'client-m', 'm-2', names),
      terms: { removed: await engine.hasWakeTermsAcceptance('member:m-1', VERSION), kept: await engine.hasWakeTermsAcceptance('member:m-2', VERSION) },
      forgets: await pendingForgets(engine),
    };
    expect(out.first).toEqual({ ended: 3, queued: 2 });
    expect(out.second.queued).toBe(0);
    return out;
  });

  parityTest('forgetWakeCredential ends every open watch of the credential, queues forgets only for its member-less watches, matches a token id in lower case and drops its acceptances', {
    methods: ['openWakeWatch', 'recordWakeTermsAcceptance', 'forgetWakeCredential', 'hasWakeTermsAcceptance', 'listWakeWatches', 'countPendingWakeForgets', 'claimWakeForgets'],
  }, async (engine) => {
    const token = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
    const t1 = await open(engine, { kind: 'legacy_token', id: token, member: null, user: 20, sub: 'ws-t1' });
    const t2 = await open(engine, { kind: 'legacy_token', id: token, member: 'm-9', user: 21, sub: 'ws-t2' });
    const k1 = await open(engine, { kind: 'oauth_client', id: 'client-k', member: null, user: 22, sub: 'ws-k1' });
    const names = new Map([[t1, 't1'], [t2, 't2'], [k1, 'k1']]);
    await engine.recordWakeTermsAcceptance(`legacy_token:${token}`, VERSION);
    await engine.recordWakeTermsAcceptance('oauth_client:client-k', VERSION);
    const out = {
      token: await engine.forgetWakeCredential('legacy_token', token.toUpperCase()),
      tokenAgain: await engine.forgetWakeCredential('legacy_token', token),
      clientOtherCase: await engine.forgetWakeCredential('oauth_client', 'CLIENT-K'),
      tokenWatches: [...await watches(engine, 'legacy_token', token, null, names), ...await watches(engine, 'legacy_token', token, 'm-9', names)],
      clientWatches: await watches(engine, 'oauth_client', 'client-k', null, names),
      terms: { token: await engine.hasWakeTermsAcceptance(`legacy_token:${token}`, VERSION), client: await engine.hasWakeTermsAcceptance('oauth_client:client-k', VERSION) },
      forgets: await pendingForgets(engine),
    };
    expect(out.token).toEqual({ ended: 2, queued: 1 });
    expect(out.clientOtherCase).toEqual({ ended: 0, queued: 0 });
    return out;
  });
});
