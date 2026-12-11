/**
 * SRF (ruling A2): when a segmented page's segment read fails, the hidden-citation resolver no longer drops every hit of
 * the page. It reads the page's stored chunk rows and keeps the hits only when the chunks tile each segment that has a
 * projection (first chunk at 0, overlaps allowed, a gap of at most 1 byte, no chunk_index hole) and no hidden citation
 * block shows in any chunk text or in a line rebuilt across a chunk boundary. Anything else drops the page's hits.
 *
 * Fixture: a hand-built segmented page (two truth segments, one fenced code chunk without a span) whose chunk spans the
 * cases set exactly, a private cited page, and a member who cannot read it. Each case forces readSegmentTexts to throw.
 * Kept: get_chunks (every arm) and assemble_evidence (in process) still deliver the needle chunk. Dropped: neither does.
 *
 * COST (ruling A): before any segment read, the resolver asks once per request whether the page's source holds any
 * page hidden from the caller (readAnyPageHiddenFromCaller). None: no citation can be hidden, so the hits stay with
 * no segment read. One or more, or a failed cheap read: the segment read (and the SRF path above) runs as before.
 */
import { afterEach, expect, spyOn } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SegmentChunkInput } from '../../src/core/page-body/types.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { citationReads } from '../../src/core/search/hidden-citation-chunks.ts';
import { hiddenSourceSlugs } from '../../src/core/timeline-source-blocks.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { flipInput, manifestRow, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/cedar-private';
const BULLET = `- **2025-06-18** | ${HIDDEN} — zqsecret301 sits in the hidden bullet`;
const PUBLIC_BULLET = '- **2025-06-17** | notes/open — zqopen public bullet';
const FENCE = '```ts\nconst zqfence = 1;\n```';
const seg0 = (bullet: string) => `# Cedar ledger\n\nPublic intro zqcedarcontrol and more public words here.\n\nSecond paragraph carries zqneedle once.\n${bullet}\n`;
const seg1 = (extra = '') => `## Later\n\nMore public prose about the ledger zqlater.\n${extra}${FENCE}\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
/** One stored chunk: its segment, its byte span there, and (for a fenced code chunk) no stored span. */
type Spec = { seg: number; start: number; end: number; text?: string; fenced?: true };

afterEach(() => resetGateway());

const bytes = (s: string) => Buffer.from(s, 'utf8');
const at = (s: string, needle: string) => { const i = s.indexOf(needle); if (i < 0) throw new Error(`fixture: ${needle}`); return bytes(s.slice(0, i)).length; };

async function caller(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'srf-member-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  return { token: '', clientId: 'srf-member-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** Publish `segs` as generation 1 of `slug` with exactly the chunks `specs` name (document order). */
async function publish(engine: BrainEngine, slug: string, segs: string[], specs: Spec[]) {
  const texts = segs.map(segmentText);
  const { id: pageId } = await engine.createSegmentedPageShell(slug, { type: 'note', title: 'Cedar ledger', frontmatter: {} }, { sourceId: 'default' });
  const occ = await engine.allocateBodyOccurrenceIds(texts.length);
  const staging = stagingInput({ slug, pageId, mode: 'create' });
  const ordinals = new Map<number, number>();
  const chunks: SegmentChunkInput[] = specs.map(s => {
    const local = ordinals.get(s.seg) ?? 0;
    ordinals.set(s.seg, local + 1);
    const text = s.text ?? bytes(segs[s.seg]!).subarray(s.start, s.end).toString('utf8');
    return { chunk_text: text, chunk_source: s.fenced ? 'fenced_code' : 'compiled_truth', occurrence_id: occ[s.seg]!, local_ordinal: local,
      raw_byte_start: s.start, raw_byte_end: s.end, ...(s.fenced ? {} : { projected_byte_start: s.start, projected_byte_end: s.end }) } as SegmentChunkInput;
  });
  await engine.transaction(async tx => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', texts);
    let byteStart = 0;
    await tx.stageManifestRows(texts.map((text, seq) => {
      const row = manifestRow({ pageId, occurrenceId: occ[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id });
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

/** The real chunker's layout: overlapping chunks, a 1-byte newline gap, a trimmed final newline, a fenced chunk. */
function layout(s0: string, s1: string): Spec[] {
  const b0 = bytes(s0).length;
  const c0End = at(s0, '\n\nSecond');
  const c1End = at(s0, '\n- **');
  return [
    { seg: 0, start: 0, end: c0End },
    { seg: 0, start: at(s0, 'and more'), end: c1End },
    { seg: 0, start: c1End + 1, end: b0 - 1 },
    { seg: 1, start: 0, end: bytes(s1).length - 1 },
    { seg: 1, start: at(s1, '```ts'), end: bytes(s1).length - 1, fenced: true },
  ];
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth: Caller) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
  return out.content.map(c => c.text).join('\n');
}

/** With the segment read failing: does the needle chunk reach the member (get_chunks; assemble_evidence in process)? */
async function outcome(engine: BrainEngine, slug: string, member: Caller) {
  const { chunks } = await engine.getChunkPage(slug, { sourceId: 'default', fromIndex: 0, limit: 50 });
  const needle = chunks.find(c => c.chunk_text.includes('zqneedle'))!;
  const fenced = chunks.find(c => c.chunk_source === 'fenced_code');
  const read = engine.readSegmentTexts;
  engine.readSegmentTexts = async () => { throw new Error('forced segment read failure'); };
  try {
    const listed = await call(engine, 'get_chunks', { slug }, member);
    const out: Record<string, boolean> = { get_chunks: listed.includes('zqneedle') };
    // A served Rust arm refuses a remote assemble_evidence (resolveFrozenHits is not a remote read there).
    if (!rustServedRequested()) {
      const evidence = async (id: number) => call(engine, 'assemble_evidence', { hits: [{ source_id: 'default', slug, chunk_id: id }] }, member);
      out.evidence = (await evidence(needle.id)).includes('zqneedle');
      out.evidence_fenced = fenced ? (await evidence(fenced.id)).includes('zqfence') : false;
    }
    out.leak = /zqsecret\d/.test(listed);
    return out;
  } finally {
    engine.readSegmentTexts = read;
  }
}

async function seed(engine: BrainEngine, hiddenPage = true) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  if (hiddenPage) await engine.putPage(HIDDEN, { type: 'meeting', title: 'Cedar private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  return caller(engine);
}

const kept = (): Record<string, boolean> => rustServedRequested() ? { get_chunks: true, leak: false } : { get_chunks: true, evidence: true, evidence_fenced: true, leak: false };
const dropped = (): Record<string, boolean> => rustServedRequested() ? { get_chunks: false, leak: false } : { get_chunks: false, evidence: false, evidence_fenced: false, leak: false };

parityTest('(a) the read fails on a page whose chunks overlap and leave only 1-byte gaps, with no hidden block: the hit stays', {
  methods: ['getChunkWindows', 'readSegmentTexts'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  await publish(engine, 'notes/srf-a', [s0, s1], layout(s0, s1));
  const got = await outcome(engine, 'notes/srf-a', member);
  expect(got).toEqual(kept());
  return got;
});

parityTest('(b) the read fails and two chunks leave a 2-byte gap: the hit drops', {
  methods: ['getChunkWindows'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  const specs = layout(s0, s1);
  specs[2] = { ...specs[2]!, start: specs[1]!.end + 2 };
  await publish(engine, 'notes/srf-b', [s0, s1], specs);
  const got = await outcome(engine, 'notes/srf-b', member);
  expect(got).toEqual(dropped());
  return got;
});

parityTest('(c) the read fails and the stored chunk_index has a hole: the hit drops', {
  methods: ['getChunkWindows'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  const pageId = await publish(engine, 'notes/srf-c', [s0, s1], layout(s0, s1));
  // A chunk row lost from the middle, its neighbour's span stretched over it, so only the index shows the hole.
  const reads = spyOn(citationReads, 'pages').mockImplementation(async (e, r, o) => (await e.getChunkWindows(r, o)).map(pg => {
    if (Number(pg.page_id) !== pageId || pg.chunks.length < 4) return pg;
    const chunks = pg.chunks.filter(c => c.chunk_index !== 2);
    const lost = pg.chunks.find(c => c.chunk_index === 2)!;
    return { ...pg, chunks: chunks.map(c => c.chunk_index === 1 ? { ...c, projected_byte_end: lost.projected_byte_end } : c) };
  }));
  try {
    const got = await outcome(engine, 'notes/srf-c', member);
    expect(got).toEqual(dropped());
    return got;
  } finally { reads.mockRestore(); }
});

parityTest('(d) the read fails and a hidden bullet is split across two overlapping chunks: the hit drops', {
  methods: ['getChunkWindows'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(BULLET); const s1 = seg1();
  const specs = layout(s0, s1);
  const header = at(s0, BULLET);
  // The first chunk ends inside the slug; the next starts at the slug, so neither chunk alone holds the header.
  specs[1] = { ...specs[1]!, end: header + 30 };
  specs[2] = { ...specs[2]!, start: header + 19 };
  const parts = [specs[1]!, specs[2]!].map(s => bytes(s0).subarray(s.start, s.end).toString('utf8'));
  const seen = await Promise.all(parts.map(t => hiddenSourceSlugs(engine, 'default', [t], async slug => slug === HIDDEN)));
  expect(seen.map(s => s.size)).toEqual([0, 0]);
  await publish(engine, 'notes/srf-d', [s0, s1], specs);
  const got = await outcome(engine, 'notes/srf-d', member);
  expect(got).toEqual(dropped());
  return got;
});

parityTest('(e) the read fails and a hidden bullet sits elsewhere on the page: the hit drops', {
  methods: ['getChunkWindows'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1(`${BULLET}\n`);
  await publish(engine, 'notes/srf-e', [s0, s1], layout(s0, s1));
  const got = await outcome(engine, 'notes/srf-e', member);
  expect(got).toEqual(dropped());
  return got;
});

parityTest('(f) the read fails and a segment with a projection has no chunks: the hit drops', {
  methods: ['getChunkWindows'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  await publish(engine, 'notes/srf-f', [s0, s1], layout(s0, s1).filter(s => s.seg === 0));
  const got = await outcome(engine, 'notes/srf-f', member);
  expect(got).toEqual(dropped());
  return got;
});

/** With the segment read working: does the needle reach the member, and did get_chunks read any segment text? */
async function costOutcome(engine: BrainEngine, slug: string, member: Caller, cheapFails = false) {
  let reads = 0;
  const read = engine.readSegmentTexts;
  const cheap = engine.readAnyPageHiddenFromCaller;
  engine.readSegmentTexts = async (...args) => { reads++; return read.apply(engine, args); };
  if (cheapFails) engine.readAnyPageHiddenFromCaller = async () => { throw new Error('forced cheap read failure'); };
  try {
    const listed = await call(engine, 'get_chunks', { slug }, member);
    const out: Record<string, boolean> = { get_chunks: listed.includes('zqneedle'), segment_read: reads > 0 };
    if (!rustServedRequested()) {
      const { chunks } = await engine.getChunkPage(slug, { sourceId: 'default', fromIndex: 0, limit: 50 });
      const needle = chunks.find(c => c.chunk_text.includes('zqneedle'))!;
      out.evidence = (await call(engine, 'assemble_evidence', { hits: [{ source_id: 'default', slug, chunk_id: needle.id }] }, member)).includes('zqneedle');
    }
    out.leak = /zqsecret\d/.test(listed);
    return out;
  } finally {
    engine.readSegmentTexts = read;
    engine.readAnyPageHiddenFromCaller = cheap;
  }
}

const costKept = (segment_read: boolean) => ({ get_chunks: true, segment_read, ...(rustServedRequested() ? {} : { evidence: true }), leak: false });
const costDropped = () => ({ get_chunks: false, segment_read: true, ...(rustServedRequested() ? {} : { evidence: false }), leak: false });

// readSegmentTexts is not declared: get_chunks must not call it here (only assemble_evidence does, off the served arms).
parityTest('(g) COST: no page of the source is hidden from the member: the hit stays and get_chunks reads no segment text', {
  methods: ['readAnyPageHiddenFromCaller'],
}, async engine => {
  const member = await seed(engine, false);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  await publish(engine, 'notes/cost-g', [s0, s1], layout(s0, s1));
  const got = await costOutcome(engine, 'notes/cost-g', member);
  expect(got).toEqual(costKept(false));
  return got;
});

parityTest('(h) COST: a page is hidden from the member but not cited: the segments are read and the hit stays', {
  methods: ['readAnyPageHiddenFromCaller', 'readSegmentTexts'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  await publish(engine, 'notes/cost-h', [s0, s1], layout(s0, s1));
  const got = await costOutcome(engine, 'notes/cost-h', member);
  expect(got).toEqual(costKept(true));
  return got;
});

parityTest('(i) COST: one hidden page, cited on the page: the segments are read and the hit drops', {
  methods: ['readAnyPageHiddenFromCaller', 'readSegmentTexts'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1(`${BULLET}\n`);
  await publish(engine, 'notes/cost-i', [s0, s1], layout(s0, s1));
  const got = await costOutcome(engine, 'notes/cost-i', member);
  expect(got).toEqual(costDropped());
  return got;
});

parityTest('(j) COST: the cheap read fails on a brain with no hidden page: the segments are read and the hit stays', {
  methods: ['readAnyPageHiddenFromCaller', 'readSegmentTexts'],
}, async engine => {
  const member = await seed(engine, false);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1();
  await publish(engine, 'notes/cost-j', [s0, s1], layout(s0, s1));
  const got = await costOutcome(engine, 'notes/cost-j', member, true);
  expect(got).toEqual(costKept(true));
  return got;
});

parityTest('(k) COST: the cheap read fails and the page cites a hidden page: the segments are read and the hit drops', {
  methods: ['readAnyPageHiddenFromCaller', 'readSegmentTexts'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1(`${BULLET}\n`);
  await publish(engine, 'notes/cost-k', [s0, s1], layout(s0, s1));
  const got = await costOutcome(engine, 'notes/cost-k', member, true);
  expect(got).toEqual(costDropped());
  return got;
});

/** neon MUST 2: the segment read answers without one blob (no throw): does the needle reach the member, and does the hidden bullet? */
async function missingBlobOutcome(engine: BrainEngine, slug: string, member: Caller, lost: Uint8Array) {
  const { chunks } = await engine.getChunkPage(slug, { sourceId: 'default', fromIndex: 0, limit: 50 });
  const needle = chunks.find(c => c.chunk_text.includes('zqneedle'))!;
  const fenced = chunks.find(c => c.chunk_source === 'fenced_code');
  const read = engine.readSegmentTexts;
  const hex = Buffer.from(lost).toString('hex');
  let dropped = 0;
  engine.readSegmentTexts = async (...args) => {
    const texts = await read.apply(engine, args);
    if (texts.delete(hex)) dropped++;
    return texts;
  };
  try {
    const listed = await call(engine, 'get_chunks', { slug }, member);
    const out: Record<string, boolean> = { get_chunks: listed.includes('zqneedle') };
    if (!rustServedRequested()) {
      const evidence = async (id: number) => call(engine, 'assemble_evidence', { hits: [{ source_id: 'default', slug, chunk_id: id }] }, member);
      out.evidence = (await evidence(needle.id)).includes('zqneedle');
      out.evidence_fenced = fenced ? (await evidence(fenced.id)).includes('zqfence') : false;
    }
    out.leak = /zqsecret\d/.test(listed);
    expect(dropped).toBeGreaterThan(0);
    return out;
  } finally {
    engine.readSegmentTexts = read;
  }
}

parityTest('(l) neon MUST 2: the segment read answers without the blob that holds a hidden bullet: the hit drops, as on a failed read', {
  methods: ['getChunkWindows', 'readSegmentTexts'],
}, async engine => {
  const member = await seed(engine);
  const s0 = seg0(PUBLIC_BULLET); const s1 = seg1(`${BULLET}\n`);
  await publish(engine, 'notes/srf-l', [s0, s1], layout(s0, s1));
  const got = await missingBlobOutcome(engine, 'notes/srf-l', member, segmentText(s1).sha256);
  expect(got).toEqual(dropped());
  return got;
});
