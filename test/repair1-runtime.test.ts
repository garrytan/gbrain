import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { normalizeLoweredClaim } from '../src/core/facts/withdrawal-schema.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { sanitizeRemoteBody } from '../src/core/remote-body.ts';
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

test('withdrawal projection: ledger-only world withdrawal must not cross card or origin member', async () => {
  const slug = 'notes/repair1-withdrawal';
  const canary = 'withdrawn-ledger-only-canary';
  const body = 'Visible introduction.\n\n' + renderFactsTable([
    { rowNum: 1, claim: 'Kept world claim', kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
    { rowNum: 2, claim: canary, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
  ] as never);
  await engine.putPage(slug, { type: 'note', title: 'Withdrawal example', compiled_truth: body, timeline: '', frontmatter: {} });
  const pageId = Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
  const positive = await reader(claim, () => invoke('readLinkContextOriginPages', [pageId]));
  expect(JSON.stringify(positive)).toContain(canary);
  expect(await engine.insertFactWithdrawal('default', 'world', canary, '*', null)).toBe(true);
  const raw = await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE id=$1', [pageId]);
  expect(raw[0]!.compiled_truth).toContain(canary);
  const canonical = sanitizeRemoteBody((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth);
  expect(canonical).not.toContain(canary);
  expect(canonical).toContain('Kept world claim');
  const card = await reader(claim, () => invoke('readEntityCardRows', 'default', { slugs: [slug] }, {}));
  const origin = await reader(claim, () => invoke('readLinkContextOriginPages', [pageId]));
  const result = { cardLeaks: JSON.stringify(card).includes(canary), originLeaks: JSON.stringify(origin).includes(canary), canonicalLeaks: canonical.includes(canary), cardRows: (card as any[]).length, originRows: (origin as any[]).length };
  console.log('WITHDRAWAL', JSON.stringify(result));
  expect(result).toEqual({ cardLeaks: false, originLeaks: false, canonicalLeaks: false, cardRows: 1, originRows: 1 });
  // Byte-identical with the body a remote get_page shows the same caller (the overlaid page, sanitized).
  expect((origin as any[])[0].compiled_truth).toBe(canonical);
  expect((card as any[])[0].compiled_truth).toBe(canonical);
});

test('withdrawal projection: purge tombstones (page and subject-* marker) drop the row from both members, timeline too', async () => {
  const slug = 'notes/repair1-purge';
  const pagePurged = 'purged-on-this-page-canary';
  const globalPurged = 'purged-everywhere-canary';
  const fence = (rows: string[]) => renderFactsTable(rows.map((claim, i) => (
    { rowNum: i + 1, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true })) as never);
  await engine.putPage(slug, { type: 'note', title: 'Purge example', compiled_truth: 'Intro.\n\n' + fence(['Kept purge claim', pagePurged]),
    timeline: 'Timeline lead.\n\n' + fence([globalPurged, 'Kept timeline claim']), frontmatter: {} });
  const pageId = Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
  const hash = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim)).digest('hex');
  const purge = { sourceId: 'default', visibility: 'world', requestId: null, actor: 'repair1', reason: null };
  expect(await engine.insertFactPurge({ ...purge, subject: slug, factHash: hash(pagePurged) })).toBe(true);
  expect(await engine.insertFactPurge({ ...purge, subject: '*', factHash: hash(globalPurged) })).toBe(true);
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const canonical = { compiled_truth: sanitizeRemoteBody(page.compiled_truth), timeline: sanitizeRemoteBody(page.timeline ?? '') };
  expect(JSON.stringify(canonical)).not.toContain('canary');
  expect(canonical.compiled_truth).toContain('Kept purge claim');
  expect(canonical.timeline).toContain('Kept timeline claim');
  const origin = await reader(claim, () => invoke('readLinkContextOriginPages', [pageId])) as any[];
  const card = await reader(claim, () => invoke('readEntityCardRows', 'default', { slugs: [slug] }, {})) as any[];
  expect({ origin: JSON.stringify(origin).includes('canary'), card: JSON.stringify(card).includes('canary') }).toEqual({ origin: false, card: false });
  expect({ compiled_truth: origin[0].compiled_truth, timeline: origin[0].timeline }).toEqual(canonical);
  expect(card[0].compiled_truth).toBe(canonical.compiled_truth);
});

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

test('scalar source retrieval consumer: a readable page outside the scalar grant is refused', async () => {
  const id = 'ans_01ARZ3NDEKTSV4RRFFQ69G5FB0';
  await engine.executeRaw("INSERT INTO sources(id, name) VALUES('repair1-other', 'repair1-other')");
  await engine.putPage('notes/repair1-other', { type: 'note', title: 'Other source', compiled_truth: 'Public body', timeline: '', frontmatter: {} }, { sourceId: 'repair1-other' });
  const event = { id, client_id: 'repair1-client', op: 'query', pages: [{ source_id: 'repair1-other', slug: 'notes/repair1-other', content_hash: null, rank: 0, cited: true }], links: [] };
  const outcome = await reader({ ...claim, allowedSources: null }, () => invoke('insertRetrievalEvents', [event])).then(() => 'accepted', (e: any) => e.code);
  expect({ outcome, stored: (await engine.readRetrievalEvent(id)) !== null }).toEqual({ outcome: 'permission_denied', stored: false });
});

test('trust floor runtime: both empty fact-id reads should reach their existing floor-aware guard', async () => {
  const outcomes: Record<string, unknown> = {};
  for (const member of ['listFactHoldingRefs', 'listFactSourcePages']) {
    outcomes[member] = await reader({ ...claim, minTrust: 'agent_written' }, () => invoke(member, [])).then(value => ({ value }), (e: any) => ({ code: e.code, reason: e.reason }));
  }
  console.log('FLOOR_RUNTIME', JSON.stringify(outcomes));
  expect(outcomes).toEqual({ listFactHoldingRefs: { value: [] }, listFactSourcePages: { value: [] } });
});
