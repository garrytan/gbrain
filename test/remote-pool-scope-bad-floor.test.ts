/**
 * A bad trust floor in a pool read's arguments, from a caller whose key has a trust floor (Gemini review MUST-3, ruled by the coordinator).
 *
 * 1. Protects: every read of the fact pool that takes a floor in its arguments (listPooledFactRows, listSlotRows,
 *    listPoolEntityPairs, listPoolUnbackedKeys, listCallOffCueFacts, listFactsForRelevance, listNearestFacts,
 *    countUncomparableFacts, matchSavedFacts) refuses a `minTrust` that names no trust tier the way `searchKeyword`
 *    does: the same error code, reason, suggestion, hint and detail, and the same message once the read's own name is
 *    swapped in ("permission_denied: its trust floor names no trust tier"). The refusal comes before any read of the
 *    engine, and also when the scope names no source the key holds (the read would answer nothing). A valid floor and
 *    no floor run as before (the floor reaches the engine raised to the key's), and a call with no key floor is unchanged.
 * 2. Fails on: a pool scope that strips an unknown `minTrust` before the trust floor looks at it, so the read runs
 *    (or answers empty) instead of refusing.
 * 3. Seam: none below remoteMemberPolicy (the served call path); a stub engine that records every touch. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';

const CLAIM = { clientId: 'client-a', sourceId: 'default', allowedSources: ['default'] as string[] | null, minTrust: 'agent_written' as string | undefined };
const SCOPE = { sourceId: 'default', worldOnly: true, excludePrivate: true };
const sc = (minTrust?: unknown, extra: Record<string, unknown> = {}) => ({ ...SCOPE, ...extra, ...(minTrust === undefined ? {} : { minTrust }) });

/** One call shape per pool read: its arguments with `minTrust` (or none) set where the read takes it. */
const POOL: Record<string, (minTrust?: unknown, extra?: Record<string, unknown>) => unknown[]> = {
  listPooledFactRows: (m, x) => [sc(m, x), undefined, [1]],
  listSlotRows: (m, x) => [sc(m, x), {}],
  listPoolEntityPairs: (m, x) => [sc(m, x), {}],
  listPoolUnbackedKeys: (m, x) => [sc(m, x), ['k'], 5],
  listCallOffCueFacts: (m, x) => [sc(m, x), [{ source_id: 'default', entity_slug: 'people/a-example' }]],
  listFactsForRelevance: (m, x) => [{ arm: 'keyword', limit: 5, scope: sc(m, x) }],
  listNearestFacts: (m, x) => [{ embedding: [0.1], limit: 5, scope: sc(m, x) }],
  countUncomparableFacts: (m, x) => [{ scope: sc(m, x) }],
  matchSavedFacts: (m, x) => [{ sources: [(x?.sourceId as string | undefined) ?? 'default'], terms: ['fact'], pats: [null], cue: 'x', supersede: false, excludePrivate: true, worldOnly: true, ...(m === undefined ? {} : { minTrust: m }) }],
};
const BAD = [['bogus', 'a word that names no tier'], [null, 'null'], ['', 'an empty text'], [7, 'a number']] as const;

type Out = { code: string; reason?: string; message?: string; suggestion?: string; hint?: string; detail?: string } | 'ran';
const engine = () => {
  const touched: string[] = [];
  const e = new Proxy({ getConfig: async () => { touched.push('getConfig'); return null; } }, {
    get: (t, key) => (key in t ? (t as never)[key] : (touched.push(String(key)), async () => [])),
  });
  return { e, touched };
};

async function call(member: string, args: unknown[], claim: typeof CLAIM | Omit<typeof CLAIM, 'minTrust'> = CLAIM) {
  const { e, touched } = engine();
  const seen: unknown[][] = [];
  const method = async (...a: unknown[]) => { seen.push(a); return []; };
  const out: Out = await withRemoteCaller(true, () => withMemberClaim(claim as never, () => (async () => remoteMemberPolicy(e as never, member, method)(...args))()
    .then((): Out => 'ran', (err: Record<string, string>): Out => ({ code: err.code!, reason: err.reason, message: err.message, suggestion: err.suggestion, hint: err.hint, detail: err.detail }))));
  return { out, ran: seen.length, seen, touched };
}
/** An outcome with the member's own name replaced, so the pool read compares byte for byte with searchKeyword's. */
const generic = (o: Out, member: string): Out => (o === 'ran' ? o : JSON.parse(JSON.stringify(o).split(member).join('MEMBER')));

describe('a pool read refuses a trust floor that names no tier, as searchKeyword does', () => {
  test('the reference: searchKeyword refuses a bogus floor with the trust floor refusal', async () => {
    const r = await call('searchKeyword', ['term', { minTrust: 'bogus' }]);
    expect(r.out).toMatchObject({ code: 'permission_denied', reason: 'read_out_of_scope', message: expect.stringContaining('its trust floor names no trust tier') });
    expect(r.ran).toBe(0);
  });

  for (const [member, args] of Object.entries(POOL)) {
    test(`${member}: every bad floor refuses with searchKeyword's bytes and reads nothing`, async () => {
      const got: Record<string, unknown> = {};
      for (const [bad, label] of BAD) {
        const ref = await call('searchKeyword', ['term', { minTrust: bad }]);
        const pool = await call(member, args(bad));
        got[label] = { same: generic(pool.out, member), ref: generic(ref.out, 'searchKeyword'), ran: pool.ran, touched: pool.touched };
        // A scope that names no source the key holds would answer nothing: it still refuses.
        const none = await call(member, args(bad, { sourceId: 'not-granted' }));
        got[`${label} (no granted source)`] = { same: generic(none.out, member), ran: none.ran, touched: none.touched };
      }
      const expected: Record<string, unknown> = {};
      for (const [bad, label] of BAD) {
        const ref = generic((await call('searchKeyword', ['term', { minTrust: bad }])).out, 'searchKeyword');
        expect(ref).not.toBe('ran');
        expected[label] = { same: ref, ref, ran: 0, touched: [] };
        expected[`${label} (no granted source)`] = { same: ref, ran: 0, touched: [] };
      }
      expect(got).toEqual(expected);
    });
  }

  test('a bad floor from a key with no floor, a valid floor and no floor run as before', async () => {
    for (const [member, args] of Object.entries(POOL)) {
      const unfloored = await call(member, args('bogus'), { clientId: 'client-a', sourceId: 'default', allowedSources: ['default'] });
      expect({ member, out: unfloored.out }).toEqual({ member, out: 'ran' });
      for (const asked of [undefined, 'external_untrusted', 'user_confirmed']) {
        const r = await call(member, args(asked));
        expect({ member, out: r.out, ran: r.ran }).toEqual({ member, out: 'ran', ran: 1 });
        const floor = JSON.stringify(r.seen[0]).match(/"minTrust":"(\w+)"/)?.[1];
        expect({ member, floor }).toEqual({ member, floor: asked === 'user_confirmed' ? 'user_confirmed' : 'agent_written' });
      }
    }
  });
});
