/**
 * The fact-id guard of a remote caller's engine member call (served/remote-fact-guard.ts) reads the brain's trust policy,
 * the caller credential's floor and the cancellation of the call in ONE readability pass.
 *
 * 1. Protects: a guarded fact-id read reads the facts and the trust policy once, not twice; the credential's trust floor
 *    reaches the one `factReadableUnder` check together with the brain's own floor (the strictest of the two); an unreadable
 *    trust policy refuses the call (`permission_denied`/`trust_policy_unreadable`) and reads nothing; a call cancelled while
 *    its last fact is checked is refused as cancelled and never reaches the member; an audit-row fact, a fact outside the
 *    grant and a call with no grant are refused; a readable fact answers as before.
 * 2. Fails on: a second readability pass that reads the facts and the policy again, a credential floor applied only by that
 *    second pass, a cancelled call that runs the member, a trust policy read that is swallowed.
 * 3. Seam: a stand-in for the engine's config read, fact rows and `factReadableUnder`; the served routes are in
 *    test/rust-served-member-trust-floor.serial.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { remoteFactIdGuard } from '../src/core/rust-engine/served/remote-fact-guard.ts';

const CLAIM: MemberClaim = { clientId: 'client-alice-example', sourceId: 'default', allowedSources: null };

interface Spy { configReads: string[]; rowReads: number; checks: Array<{ id: number; floor?: string }>; ran: number }

function setup(opts: { config?: Record<string, string | Error>; rows?: Array<{ id: number; source_id: string; source: string | null }>; readable?: (id: number) => boolean; onCheck?: () => void } = {}) {
  const spy: Spy = { configReads: [], rowReads: 0, checks: [], ran: 0 };
  const rows = opts.rows ?? [{ id: 1, source_id: 'default', source: 'user' }];
  const engine = {
    getConfig: async (key: string) => { spy.configReads.push(key); const v = opts.config?.[key]; if (v instanceof Error) throw v; return v ?? null; },
    listFactRowsByIds: async (grant: string[], ids: number[]) => { spy.rowReads++; return rows.filter(r => grant.includes(r.source_id) && ids.includes(r.id)); },
    factReadableUnder: async (spec: { id: number; eligibility: { floor?: string } }) => {
      spy.checks.push({ id: spec.id, ...(spec.eligibility.floor ? { floor: spec.eligibility.floor } : {}) });
      opts.onCheck?.();
      return opts.readable ? opts.readable(spec.id) : true;
    },
  } as unknown as BrainEngine;
  const member = async () => { spy.ran++; return 'answer'; };
  const guarded = remoteFactIdGuard(engine, 'readFactWrittenDates', member, () => true)!;
  return { spy, guarded };
}
const outcome = async (run: () => Promise<unknown>): Promise<string> => {
  try { return String(await run()); } catch (e) { const x = e as { code?: string; reason?: string; name?: string }; return x.name === 'AbortError' ? 'AbortError' : `${x.code}:${x.reason}`; }
};
const read = (guarded: (...a: unknown[]) => Promise<unknown>, ids: number[], claim: MemberClaim | null = CLAIM) =>
  claim ? withMemberClaim(claim, () => guarded(ids)) : guarded(ids);

describe('the fact-id guard\'s single readability pass', () => {
  test('a readable fact answers, and the facts and the trust policy are read once', async () => {
    const { spy, guarded } = setup();
    expect(await outcome(() => read(guarded, [1]))).toBe('answer');
    expect(spy.rowReads).toBe(1);
    expect(spy.configReads.filter(k => k === 'trust.read_policy').length).toBe(1);
    expect(spy.checks.length).toBe(1);
    expect(spy.ran).toBe(1);
  });

  test('the credential floor reaches the readability check, raised over the brain\'s own floor', async () => {
    const lowFloor = setup();
    await read(lowFloor.guarded, [1], { ...CLAIM, minTrust: 'agent_written' });
    expect(lowFloor.spy.checks).toEqual([{ id: 1, floor: 'agent_written' }]);
    const both = setup({ config: { 'trust.read_policy': 'filter' } });
    await read(both.guarded, [1], { ...CLAIM, minTrust: 'user_confirmed' });
    expect(both.spy.checks).toEqual([{ id: 1, floor: 'user_confirmed' }]);
    const none = setup({ config: { 'trust.read_policy': 'filter' } });
    await read(none.guarded, [1]);
    expect(none.spy.checks).toEqual([{ id: 1, floor: 'unknown' }]);
  });

  test('a trust policy that cannot be read refuses the call and nothing runs', async () => {
    const { spy, guarded } = setup({ config: { 'trust.read_policy': new Error('config unreadable') } });
    expect(await outcome(() => read(guarded, [1]))).toBe('permission_denied:trust_policy_unreadable');
    expect(spy.ran).toBe(0);
    expect(spy.checks.length).toBe(0);
    const floored = setup({ config: { 'trust.read_policy': new Error('config unreadable') } });
    expect(await outcome(() => read(floored.guarded, [1], { ...CLAIM, minTrust: 'agent_written' }))).toBe('permission_denied:trust_policy_unreadable');
    expect(floored.spy.ran).toBe(0);
  });

  test('a call cancelled while its last fact is checked is refused as cancelled and never runs the member', async () => {
    const controller = new AbortController();
    const { spy, guarded } = setup({ onCheck: () => controller.abort(new Error('client went away')) });
    expect(await outcome(() => withRequestSignal(controller.signal, () => read(guarded, [1])))).toBe('AbortError');
    expect(spy.ran).toBe(0);
  });

  test('an audit-row fact, a fact outside the grant, a missing fact and a call with no grant are refused', async () => {
    const auditSource = [...AUDIT_ROW_SOURCES][0]!;
    const auditRows = setup({ rows: [{ id: 1, source_id: 'default', source: auditSource }, { id: 2, source_id: 'default', source: 'user' }] });
    expect(await outcome(() => read(auditRows.guarded, [2, 1]))).toBe('permission_denied:read_out_of_scope');
    expect(await outcome(() => read(auditRows.guarded, [2]))).toBe('answer');
    expect(auditRows.spy.ran).toBe(1);
    const outside = setup({ rows: [{ id: 1, source_id: 'other-example', source: 'user' }] });
    expect(await outcome(() => read(outside.guarded, [1]))).toBe('permission_denied:read_out_of_scope');
    const missing = setup();
    expect(await outcome(() => read(missing.guarded, [1, 99]))).toBe('permission_denied:read_out_of_scope');
    const noGrant = setup();
    expect(await outcome(() => read(noGrant.guarded, [1], null))).toBe('permission_denied:read_out_of_scope');
    expect(await outcome(() => read(noGrant.guarded, [1], { ...CLAIM, allowedSources: [] }))).toBe('permission_denied:read_out_of_scope');
    expect([outside.spy.ran, missing.spy.ran, noGrant.spy.ran]).toEqual([0, 0, 0]);
  });

  test('a fact the engine does not admit refuses the call', async () => {
    const { spy, guarded } = setup({ rows: [{ id: 1, source_id: 'default', source: 'user' }, { id: 2, source_id: 'default', source: 'user' }], readable: id => id !== 2 });
    expect(await outcome(() => read(guarded, [1, 2]))).toBe('permission_denied:read_out_of_scope');
    expect(spy.ran).toBe(0);
  });
});
