/**
 * carbon 7: a materialized-timeline marker line (`<!-- gbrain:materialized v1 <12-hex> -->`) stands directly above its
 * bullet. When that bullet cites a page the reader cannot read, the marker is part of the hidden block: a remote read
 * must not show it (its hash is a 48-bit digest of [date, hidden slug, summary] and its presence says a hidden bullet
 * exists), and a member's write must keep the marker and its bullet together, once. A marker above a visible bullet
 * still round-trips, and the trusted local caller reads the same bytes as before.
 */
import { expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { Page } from '../../src/core/types.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { materializedMarker } from '../../src/core/timeline-marker.ts';
import { createSource, parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'work';
const ALICE = 'alice-example';
const TOKEN = 'hidden-marker-token';
const SLUG = 'notes/marker-ledger';
const HIDDEN_SRC = 'meetings/private-marker-huddle';

const SECRET = 'zqmarkerhiddensummary';
const HIDDEN_DATE = '2025-06-19';
const HIDDEN_MARKER = materializedMarker({ date: HIDDEN_DATE, source: HIDDEN_SRC, summary: `${SECRET} remark` });
const HIDDEN_HASH = /gbrain:materialized v1 ([0-9a-f]{12})/.exec(HIDDEN_MARKER)![1]!;
const HIDDEN_BULLET = `- **${HIDDEN_DATE}** | ${HIDDEN_SRC} — ${SECRET} remark`;
const HIDDEN_DETAIL = '  zqmarkerhiddendetail';
const HIDDEN_BLOCK = `${HIDDEN_MARKER}\n${HIDDEN_BULLET}\n${HIDDEN_DETAIL}`;

const PUBLIC_DATE = '2025-06-18';
const PUBLIC_MARKER = materializedMarker({ date: PUBLIC_DATE, source: 'notes/open', summary: 'public control' });
const PUBLIC_BLOCK = `${PUBLIC_MARKER}\n- **${PUBLIC_DATE}** | notes/open — public control`;
const AFTER_BULLET = '- **2025-06-20** | notes/open — after control';
const TIMELINE = [PUBLIC_BLOCK, HIDDEN_BLOCK, AFTER_BULLET].join('\n');

const SECTION_SLUG = 'notes/marker-section';
const SECTION_TRUTH = `Intro.\n\n## Plan\n\nOld plan text.\n${HIDDEN_BLOCK}\n\n## Other\n\nOther text.`;

type MemberAuth = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function memberAuth(engine: BrainEngine): Promise<MemberAuth> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: TOKEN, scopes: ['read', 'write'], sourceGrant: [SOURCE], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: TOKEN, principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: SOURCE,
    allowedSources: [SOURCE], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as MemberAuth;
}

async function seed(engine: BrainEngine): Promise<void> {
  await createSource(engine, engine.kind as never, SOURCE);
  await engine.putPage(HIDDEN_SRC, { type: 'meeting', title: 'Private marker huddle', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never, { sourceId: SOURCE });
  await engine.putPage(SLUG, { type: 'note', title: 'Marker ledger', compiled_truth: 'Public prose.', timeline: TIMELINE,
    frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
  await engine.putPage(SECTION_SLUG, { type: 'note', title: 'Marker section', compiled_truth: SECTION_TRUTH, timeline: '',
    frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth?: MemberAuth) {
  const out = await dispatchToolCall(engine, name, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: SOURCE, takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: SOURCE });
  const chunks = out.content.map(c => c.text);
  return { isError: out.isError === true, text: chunks.join('\n'), json: chunks[0] ?? '' };
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

parityTest('a remote get_page shows no marker line above a hidden citation bullet; a marker above a visible bullet stays', {
  methods: ['putPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const content = (JSON.parse(read.json) as { content: string }).content;
  const local = await call(engine, 'get_page', { slug: SLUG, include_content: true });
  const localContent = (JSON.parse(local.json) as { content: string }).content;
  const seen = {
    hiddenHash: read.text.includes(HIDDEN_HASH),
    hiddenText: read.text.includes(SECRET),
    publicMarkerKept: content.includes(`${PUBLIC_MARKER}\n- **${PUBLIC_DATE}** | notes/open — public control\n${AFTER_BULLET}`),
    afterKept: content.includes(AFTER_BULLET),
    localBlock: localContent.includes(`${PUBLIC_BLOCK}\n${HIDDEN_BLOCK}\n${AFTER_BULLET}`),
  };
  expect(seen).toEqual({ hiddenHash: false, hiddenText: false, publicMarkerKept: true, afterKept: true, localBlock: true });
  return seen;
});

parityTest('an edit_page edit by a member keeps a hidden citation bullet and the marker above it together, once', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const out = await call(engine, 'edit_page', { slug: SLUG, source_id: SOURCE, expected_revision: (JSON.parse(read.json) as { revision: string }).revision,
    edits: [{ old_text: 'public control\n' + AFTER_BULLET, new_text: 'public control\n- **2025-06-19** | notes/open — inserted between\n' + AFTER_BULLET }] }, auth);
  expect({ isError: out.isError, hash: out.text.includes(HIDDEN_HASH) }).toEqual({ isError: false, hash: false });
  const timeline = ((await engine.getPage(SLUG, {})) as Page).timeline ?? '';
  const result = { block: count(timeline, HIDDEN_BLOCK), markers: count(timeline, HIDDEN_MARKER), bulletUnmarked: count(timeline, `\n${HIDDEN_BULLET}`) - count(timeline, `${HIDDEN_MARKER}\n${HIDDEN_BULLET}`),
    inserted: timeline.includes('inserted between'), publicMarker: count(timeline, PUBLIC_MARKER) };
  expect(result).toEqual({ block: 1, markers: 1, bulletUnmarked: 0, inserted: true, publicMarker: 1 });
  return result;
});

parityTest('a put_page by a member without the hidden bullet restores it with its marker, once', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const body = JSON.parse(read.json) as { revision: string; content: string };
  const out = await call(engine, 'put_page', { slug: SLUG, source_id: SOURCE, expected_revision: body.revision,
    content: body.content.replace('after control', 'after control v2') }, auth);
  expect({ isError: out.isError, hash: out.text.includes(HIDDEN_HASH) }).toEqual({ isError: false, hash: false });
  const timeline = ((await engine.getPage(SLUG, {})) as Page).timeline ?? '';
  const result = { block: count(timeline, HIDDEN_BLOCK), markers: count(timeline, HIDDEN_MARKER), edited: timeline.includes('after control v2') };
  expect(result).toEqual({ block: 1, markers: 1, edited: true });
  return result;
});

parityTest('a section replace by a member keeps a hidden citation bullet with its marker, once', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SECTION_SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  expect(read.text.includes(HIDDEN_HASH)).toBe(false);
  const out = await call(engine, 'edit_page', { slug: SECTION_SLUG, source_id: SOURCE, expected_revision: (JSON.parse(read.json) as { revision: string }).revision,
    section: { heading: 'Plan', mode: 'replace', content: 'New plan text.' } }, auth);
  expect({ isError: out.isError, hash: out.text.includes(HIDDEN_HASH) }).toEqual({ isError: false, hash: false });
  const stored = ((await engine.getPage(SECTION_SLUG, {})) as Page).compiled_truth ?? '';
  const result = { block: count(stored, HIDDEN_BLOCK), markers: count(stored, HIDDEN_MARKER), oldGone: !stored.includes('Old plan text.'),
    inPlan: /## Plan\n[^#]*zqmarkerhiddensummary[^#]*## Other/.test(stored), other: stored.includes('Other text.') };
  expect(result).toEqual({ block: 1, markers: 1, oldGone: true, inPlan: true, other: true });
  return result;
});
