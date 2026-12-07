import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { memberClaimOf, withMemberClaim } from '../src/core/member-claim.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';

let engine: PGLiteEngine;
const reader = <T>(claim: any, fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [], hidePrivate: true }, () => withMemberClaim(claim, fn)));
const claim = { clientId: 'repair1-client', sourceId: 'default', allowedSources: ['default'] };
const invoke = (member: string, ...args: unknown[]) => {
  const method = async function(this: any, ...a: unknown[]) { return this[member](...a); };
  return remoteMemberPolicy(engine, member, method)(...args);
};
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine?.disconnect(); });

test('empty grant retrieval integration: deny-all event must refuse and store no row', async () => {
  const slug = 'notes/repair1-public';
  await engine.putPage(slug, { type: 'note', title: 'Public example', compiled_truth: 'Public body', timeline: '', frontmatter: {} });
  const event = (id: string) => ({ id, client_id: 'repair1-client', op: 'query', pages: [{ source_id: 'default', slug, content_hash: null, rank: 0, cited: true }], links: [] });
  const positiveId = 'ans_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  await reader(claim, () => invoke('insertRetrievalEvents', [event(positiveId)]));
  expect(await engine.readRetrievalEvent(positiveId)).not.toBeNull();
  const id = 'ans_01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const deny = memberClaimOf({ auth: { clientId: 'repair1-client', allowedSources: [] }, sourceId: 'default' });
  const outcome = await reader(deny, () => invoke('insertRetrievalEvents', [event(id)])).then(() => 'accepted', (e: any) => e.code);
  const stored = await engine.readRetrievalEvent(id);
  console.log('EMPTY_GRANT', JSON.stringify({ claimAllowed: deny.allowedSources, outcome, stored: stored !== null }));
  expect({ outcome, stored: stored !== null }).toEqual({ outcome: 'permission_denied', stored: false });
});

test('explicit empty claim retrieval consumer: deny-all must refuse with no side write', async () => {
  const id = 'ans_01ARZ3NDEKTSV4RRFFQ69G5FAX';
  const slug = 'notes/repair1-explicit-empty';
  await engine.putPage(slug, { type: 'note', title: 'Explicit empty example', compiled_truth: 'Public body', timeline: '', frontmatter: {} });
  const event = { id, client_id: 'repair1-client', op: 'query', pages: [{ source_id: 'default', slug, content_hash: null, rank: 0, cited: true }], links: [] };
  const outcome = await reader({ ...claim, allowedSources: [] }, () => invoke('insertRetrievalEvents', [event])).then(() => 'accepted', (e: any) => e.code);
  const stored = await engine.readRetrievalEvent(id);
  console.log('EXPLICIT_EMPTY_CONSUMER', JSON.stringify({ outcome, stored: stored !== null }));
  expect({ outcome, stored: stored !== null }).toEqual({ outcome: 'permission_denied', stored: false });
  // An event that names no page or link stores nothing for a deny-all claim either.
  const bare = { ...event, id: 'ans_01ARZ3NDEKTSV4RRFFQ69G5FAY', pages: [] };
  const bareOutcome = await reader({ ...claim, allowedSources: [] }, () => invoke('insertRetrievalEvents', [bare])).then(() => 'accepted', (e: any) => `${e.code}:${e.reason}`);
  expect({ bareOutcome, stored: (await engine.readRetrievalEvent(bare.id)) !== null }).toEqual({ bareOutcome: 'permission_denied:source_out_of_scope', stored: false });
  // A claim with no allowlist (null) is not an empty grant: its readable event is stored.
  const open = { ...event, id: 'ans_01ARZ3NDEKTSV4RRFFQ69G5FAZ' };
  await reader({ ...claim, allowedSources: null }, () => invoke('insertRetrievalEvents', [open]));
  expect(await engine.readRetrievalEvent(open.id)).not.toBeNull();
});

test('trust floor runtime: both empty fact-id reads should reach their existing floor-aware guard', async () => {
  const outcomes: Record<string, unknown> = {};
  for (const member of ['listFactHoldingRefs', 'listFactSourcePages']) {
    outcomes[member] = await reader({ ...claim, minTrust: 'agent_written' }, () => invoke(member, [])).then(value => ({ value }), (e: any) => ({ code: e.code, reason: e.reason }));
  }
  console.log('FLOOR_RUNTIME', JSON.stringify(outcomes));
  expect(outcomes).toEqual({ listFactHoldingRefs: { value: [] }, listFactSourcePages: { value: [] } });
});
