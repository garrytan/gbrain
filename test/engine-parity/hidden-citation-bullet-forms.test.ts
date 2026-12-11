/**
 * The segment-read-failure check of a segmented page recognises every dated bullet form the source filter accepts, not
 * only `- **DATE** | `: a bullet in a CJK date form (with or without the dash) or a dashless bold ISO date, that follows
 * a one-byte gap and is cut before its slug, is rebuilt whole, so the hit drops when the cited page is hidden.
 * Controls: the same split citing a public page keeps the hit. Each case forces readSegmentTexts to throw.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SegmentChunkInput } from '../../src/core/page-body/types.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { flipInput, manifestRow, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/cedar-private';
const OPEN = 'notes/open';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
/** One stored chunk: its segment and its byte span there. */
type Spec = { seg: number; start: number; end: number };

afterEach(() => resetGateway());

const bytes = (s: string) => Buffer.from(s, 'utf8');
const at = (s: string, needle: string) => { const i = s.indexOf(needle); if (i < 0) throw new Error(`fixture: ${needle}`); return bytes(s.slice(0, i)).length; };

async function caller(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'bullet-forms-member-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  return { token: '', clientId: 'bullet-forms-member-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** Publish `segs` as generation 1 of `slug` with exactly the chunks `specs` name (document order). */
async function publish(engine: BrainEngine, slug: string, segs: string[], specs: Spec[], facts = false) {
  const texts = segs.map(segmentText);
  const { id: pageId } = await engine.createSegmentedPageShell(slug, { type: 'note', title: 'Cedar ledger', frontmatter: {} }, { sourceId: 'default' });
  const occ = await engine.allocateBodyOccurrenceIds(texts.length);
  const staging = stagingInput({ slug, pageId, mode: 'create' });
  const ordinals = new Map<number, number>();
  const chunks: SegmentChunkInput[] = specs.map(s => {
    const local = ordinals.get(s.seg) ?? 0;
    ordinals.set(s.seg, local + 1);
    const text = bytes(segs[s.seg]!).subarray(s.start, s.end).toString('utf8');
    return { chunk_text: text, chunk_source: 'compiled_truth', occurrence_id: occ[s.seg]!, local_ordinal: local,
      raw_byte_start: s.start, raw_byte_end: s.end, projected_byte_start: s.start, projected_byte_end: s.end } as SegmentChunkInput;
  });
  await engine.transaction(async tx => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', texts);
    let byteStart = 0;
    await tx.stageManifestRows(texts.map((text, seq) => {
      const row = { ...manifestRow({ pageId, occurrenceId: occ[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id }),
        ...(facts && seq === 0 ? { factsSlots: [{ proj_byte: 0, start: 0, end: 4 }] } : {}) };
      byteStart += text.body.byteLength;
      return row;
    }));
    await tx.stageSegmentChunks(pageId, 1, chunks);
  });
  await engine.transaction(async tx => {
    await tx.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
    await tx.setBodyStagingState(staging.id, 'committed');
  });
  await engine.sealSegmentedPage(pageId);
  return pageId;
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth: Caller) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
  return out.content.map(c => c.text).join('\n');
}


/** With the segment read failing: does the needle chunk reach the member, and does any hidden text? */
async function outcome(engine: BrainEngine, slug: string, member: Caller) {
  const read = engine.readSegmentTexts;
  engine.readSegmentTexts = async () => { throw new Error('forced segment read failure'); };
  try {
    const listed = await call(engine, 'get_chunks', { slug }, member);
    return { get_chunks: listed.includes('zqneedle'), leak: /zqsecret\d/.test(listed) };
  } finally {
    engine.readSegmentTexts = read;
  }
}

async function seed(engine: BrainEngine) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Cedar private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  return caller(engine);
}

const KEPT = { get_chunks: true, leak: false };
const DROPPED = { get_chunks: false, leak: false };

const FORMS: Array<{ name: string; lead: string }> = [
  { name: 'a dashed CJK date', lead: '- 2026年7月1日 | ' },
  { name: 'a dashless CJK date', lead: '2026年7月1日 | ' },
  { name: 'a dashless bold ISO date', lead: '**2026-07-01** | ' },
  { name: 'a dashless bold CJK date', lead: '**2026年7月1日** | ' },
];

/** seg0 ends inside a bullet header (`lead`), seg1 opens with the cited slug, then ' — ' and the bullet's text. */
const seg0 = (lead: string) => `# Cedar ledger\n\nPublic intro zqcedarcontrol and more public words here.\n\nSecond paragraph carries zqneedle once.\n${lead}`;
const seg1 = (slug: string) => `${slug} — ${slug === HIDDEN ? 'zqsecret301' : 'zqopen'} sits in the cited bullet\n\nMore public prose about the ledger zqlater.\n`;

/** Chunks of seg0 end at the trimmed trailing space; seg1 chunk 0 is the slug alone, chunk 1 starts after the 1-byte gap. */
function threeWay(lead: string, slug: string): Spec[] {
  const s0 = seg0(lead);
  const s1 = seg1(slug);
  const cut = at(s0, `\n${lead}`);
  return [
    { seg: 0, start: 0, end: cut },
    { seg: 0, start: cut + 1, end: bytes(s0).length - 1 },
    { seg: 1, start: 0, end: bytes(slug).length },
    { seg: 1, start: bytes(slug).length + 1, end: bytes(s1).length - 1 },
  ];
}

FORMS.forEach(({ name, lead }, n) => {
  parityTest(`the read fails and a hidden bullet in ${name} is cut over two segments: the hit drops`, {
    methods: ['getChunkWindows', 'readSegmentTexts'],
  }, async engine => {
    const member = await seed(engine);
    await publish(engine, `notes/forms-${n}`, [seg0(lead), seg1(HIDDEN)], threeWay(lead, HIDDEN));
    const got = await outcome(engine, `notes/forms-${n}`, member);
    expect(got).toEqual(DROPPED);
    return got;
  });

  parityTest(`control: the same split of ${name} citing a public page keeps the hit`, {
    methods: ['getChunkWindows', 'readSegmentTexts'],
  }, async engine => {
    const member = await seed(engine);
    await publish(engine, `notes/forms-open-${n}`, [seg0(lead), seg1(OPEN)], threeWay(lead, OPEN));
    const got = await outcome(engine, `notes/forms-open-${n}`, member);
    expect(got).toEqual(KEPT);
    return got;
  });
});
