/**
 * The append precondition's tail read stays bounded (cost regression guard).
 *
 * 1. Protects: a small append to a segmented page computes its tail precondition from at most APPEND_TAIL_BYTES of
 *    segment text, whatever the region's segment count: the tail rows are one statement (ORDER BY seq DESC LIMIT 8,
 *    extended only when those 8 rows do not cover the tail window), every segment text is one batched
 *    readSegmentTexts call (never a statement per segment), and the hidden-citation tail guard — which exists to
 *    protect remote readers — runs for a remote caller only, never on a trusted local append. get_page body:'none''s
 *    tailDigest batches its prefix read the same way.
 * 2. Fails when: an append or a remote digest reads the whole region's segment text per append, issues one
 *    readSegmentTexts call per prefix segment, or runs the citation guard (and its whole-region scan) for a local
 *    append — each shown by counting readSegmentTexts calls and bytes through a wrapper, never by timing.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt). Work is counted, never timed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { conversationBody, conversationPage } from '../helpers/conversation-page.ts';
import { openAppendBrain, type AppendBrain } from '../helpers/append-brain.ts';
import { createSegmentedPage } from '../helpers/segmented-page.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { tailDigest } from '../../src/core/page-window/segmented.ts';
import { openSegmentedBody } from '../../src/core/page-body/read-range.ts';
import { prepareAppendMutation } from '../../src/core/persistence/page-append.ts';
import { APPEND_TAIL_BYTES } from '../../src/core/page-body/tail-digest.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const PAGE_A = 'notes/precondition-cost-a';
const PAGE_B = 'notes/precondition-cost-b';
const HIDDEN = 'notes/precondition-cost-private';
const PARENT = 'notes/precondition-cost-citation-parent';
const OWNER = 'cost-owner', UNLISTED = 'cost-unlisted';
/** One append's text: small on purpose — the precondition's cost must not depend on the page it appends to. */
const TEXT = conversationBody(2_000, { seed: 7 });

interface ReadStats { calls: number; bytes: number }

/** Counts readSegmentTexts calls and the segment bytes they return while `run` works. */
async function measured(brain: AppendBrain, run: () => Promise<unknown>): Promise<ReadStats> {
  const stats: ReadStats = { calls: 0, bytes: 0 };
  const engine = brain.engine as unknown as { readSegmentTexts: BrainEngine['readSegmentTexts'] };
  const original = engine.readSegmentTexts;
  engine.readSegmentTexts = async (sourceId: string, sha256s: readonly Uint8Array[]) => {
    stats.calls++;
    const texts = await original.call(brain.engine, sourceId, sha256s);
    for (const bytes of texts.values()) stats.bytes += bytes.length;
    return texts;
  };
  try { await run(); } finally { engine.readSegmentTexts = original; }
  return stats;
}

for (const kind of testBackends()) {
  describe(`append precondition cost (${kind})`, () => {
    let brain: AppendBrain;
    let writerId = 'cost-fixture';
    let unlisted: { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
    const pageId = async (slug: string) => Number((await brain.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]))[0]!.id);
    const isSegmented = async (slug: string) =>
      ((await brain.engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug=$1', [slug]))[0]!.body_storage) === 'segmented';
    /** The truth region's stored bytes: what an unbounded precondition scan would read. */
    const regionBytes = async (slug: string) => Number((await brain.engine.executeRaw<{ n: string }>(
      `SELECT COALESCE(sum(byte_len),0)::text AS n FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL AND region='truth'`, [await pageId(slug)]))[0]!.n);

    /** One prepared append (the precondition runs inside it), with its readSegmentTexts traffic counted. */
    const measureAppend = async (slug: string, remote: boolean, as: { id: string; ownerWrite?: string } = { id: writerId, ownerWrite: `member:${OWNER}` }): Promise<ReadStats> => {
      const snapshot = (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const [source] = await brain.engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
      const authority = { version: 1 as const, principal: { kind: 'legacy_token' as const, id: as.id }, remote,
        sourceId: 'default', sourceIncarnation: source!.incarnation, scopes: ['write'], operations: null, slugPrefixes: null, ...(as.ownerWrite ? { ownerWrite: as.ownerWrite } : {}) };
      const row = { id: randomUUID(), principal_kind: 'legacy_token', principal_id: as.id, request_id: randomUUID(), operation: 'append_page',
        source_id: 'default', source_incarnation: source!.incarnation, page_id: Number(snapshot.page.id), slug, worktree_id: null,
        topology_generation: null, digest: 'cost-test', intent: { kind: 'append_page', text: TEXT, region: 'truth', separator: 'auto', preconditions: {} },
        authority, sequence: 1, state: 'preparing', execution_token: null };
      return measured(brain, () => prepareAppendMutation(brain.engine, row as never, { engine: kind, embedding_disabled: true } as never));
    };

    beforeAll(async () => {
      brain = await openAppendBrain(kind);
      for (const member of [OWNER, UNLISTED]) await addMember(brain.engine, member);
      await setOwner(brain.engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      await brain.engine.putPage(HIDDEN, { type: 'note', title: 'Private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
      const ownerToken = await mintLegacyToken(brain.engine, { name: 'cost measure writer', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(brain.engine, { kind: 'token', id: ownerToken.id }, { member: OWNER });
      writerId = ownerToken.id;
      const m = await mintLegacyToken(brain.engine, { name: 'cost unlisted writer', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(brain.engine, { kind: 'token', id: m.id }, { member: UNLISTED });
      unlisted = { token: m.token, principal: { kind: 'legacy_token', id: m.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      // Two pages of different sizes (so different segment counts) with clean, citation-free tails.
      await brain.seed(PAGE_A, conversationPage(2_100_000, { seed: 11 }));
      await brain.seed(PAGE_B, conversationPage(4_200_000, { seed: 12 }));
      expect(await isSegmented(PAGE_A)).toBe(true);
      expect(await isSegmented(PAGE_B)).toBe(true);
    }, 600_000);
    afterAll(() => brain.close(), 120_000);

    test('a local append reads at most its tail, whatever the segment count', async () => {
      const bytesA = await regionBytes(PAGE_A);
      const a = await measureAppend(PAGE_A, false);
      // The precondition may read the tail rows' text, never the whole region behind them.
      expect(a.bytes).toBeLessThan(bytesA);
      expect(a.bytes).toBeLessThanOrEqual(8 * 256 * 1024);
      const b = await measureAppend(PAGE_B, false);
      // Twice the segments, same bound: the cost does not grow with the region's segment count.
      expect(b.calls).toBeLessThanOrEqual(a.calls + 2);
      expect(b.bytes).toBeLessThan(await regionBytes(PAGE_B));
    }, 600_000);

    test('a remote append batches its prefix into one read and stays guarded', async () => {
      const a = await measureAppend(PAGE_A, true);
      const b = await measureAppend(PAGE_B, true);
      // The citation guard runs (remote), but its whole-region prefix is one batched read, not one per segment.
      expect(b.calls).toBeLessThanOrEqual(a.calls + 2);
      // And the guard still fires for a caller who cannot read the cited page: the tail digest is withheld.
      const body = await openSegmentedBody(brain.engine, { pageId: await pageId(PAGE_B) });
      const owner = { identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
      expect(await withCallerAccess(owner, () => tailDigest(brain.engine, body, true))).not.toEqual({});
    }, 600_000);

    test('an owner append reads at most the 8 newest manifest rows of its tail; a writer who is not the owner is refused before any tail is read', async () => {
      const tailRows: number[] = [];
      const engine = brain.engine as unknown as { executeRaw: BrainEngine['executeRaw'] };
      const original = engine.executeRaw;
      engine.executeRaw = (async (sql: string, params?: unknown[]) => {
        const rows = await original.call(brain.engine, sql, params);
        if (/FROM page_body_manifest/.test(sql) && /ORDER BY seq DESC LIMIT 8/.test(sql)) tailRows.push((rows as unknown[]).length);
        return rows;
      }) as BrainEngine['executeRaw'];
      let owner: ReadStats;
      try { owner = await measureAppend(PAGE_B, true); } finally { engine.executeRaw = original; }
      expect(tailRows.length).toBeGreaterThan(0);
      expect(Math.max(...tailRows)).toBeLessThanOrEqual(8);
      expect(owner.bytes).toBeLessThan(await regionBytes(PAGE_B));
      expect(owner.bytes).toBeLessThanOrEqual(8 * 256 * 1024);
      // A remote writer whose credential is not the owner's: refused with no segment text read at all.
      const refusedAs = { id: unlisted.principal.id };
      let refused: unknown;
      const reads = await measureAppend(PAGE_B, true, refusedAs).catch(err => { refused = err; return { calls: -1, bytes: -1 }; });
      expect(reads).toEqual({ calls: -1, bytes: -1 });
      expect(JSON.stringify((refused as { code?: string; message?: string })?.code ?? refused)).toContain('segmented_page_owner_only');
    }, 600_000);

    test('a remote tail digest is withheld on a page whose tail cites an unreadable page, and a local one is shown', async () => {
      const secret = 'canary-precondition-cost-citation';
      const timeline = `- **2026-12-01** | ${HIDDEN} — hidden source\n  ${secret} ${'citation detail '.repeat(3_000)}`;
      await createSegmentedPage(brain.engine, { slug: PARENT, truth: conversationBody(200_000, { seed: 13 }), timeline, meta: { type: 'note', title: 'Citation parent', frontmatter: {} } });
      const body = await openSegmentedBody(brain.engine, { pageId: await pageId(PARENT) });
      const owner = { identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
      const unlistedAccess = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
      const local = await tailDigest(brain.engine, body, false);
      expect(local).not.toEqual({});
      expect(await withCallerAccess(owner, () => tailDigest(brain.engine, body, true))).toEqual(local);
      expect(await withCallerAccess(unlistedAccess, () => tailDigest(brain.engine, body, true))).toEqual({});
      // The digest bytes hide the citation either way: the local digest is not a shortcut to the hidden text.
      expect(JSON.stringify(local)).not.toContain(secret);
    }, 600_000);

    test('append_page still works end to end for a local caller and refuses a stale tail for a remote one', async () => {
      const slug = 'notes/precondition-cost-e2e';
      await brain.seed(slug, conversationPage(300_000, { seed: 14 }));
      const local = await brain.call('append_page', { slug, text: TEXT, request_id: randomUUID(), expected_tail_sha256: '0'.repeat(64) });
      expect(local.isError).toBe(true);
      // A trusted local caller is told the current tail even when the tail is guarded.
      expect(JSON.stringify(local.body)).toContain('current_tail_sha256');
      const appended = async () => (await brain.body(slug)).truth.split(TEXT).length - 1;
      const before = await appended();
      const ok = await brain.call('append_page', { slug, text: TEXT, request_id: randomUUID() });
      expect(ok.isError).toBe(false);
      expect(await appended()).toBe(before + 1);
      const callAs = async (params: Record<string, unknown>) => {
        const out = await dispatchToolCall(brain.engine, 'append_page', params, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
        return { isError: out.isError === true, body: JSON.parse((out.content[0] as { text: string }).text) };
      };
      const remote = await callAs({ slug, text: TEXT, request_id: randomUUID(), expected_tail_sha256: '0'.repeat(64) });
      expect(remote.isError).toBe(true);
      expect(remote.body.code ?? remote.body.error?.code).toBe('tail_changed');
      // The stale request changed nothing.
      expect(await appended()).toBe(before + 1);
      // The unconditional remote append succeeds (an error envelope naming the page does not count) and commits once.
      const remoteOk = await callAs({ slug, text: TEXT, request_id: randomUUID() });
      expect(remoteOk.isError).toBe(false);
      expect(remoteOk.body.error).toBeUndefined();
      expect(remoteOk.body.slug).toBe(slug);
      expect(await appended()).toBe(before + 2);
    }, 600_000);

    test('tailDigest batches its prefix into one read (and stays byte-identical for a full-visibility reader)', async () => {
      const truthA = (await brain.body(PAGE_A)).truth;
      const digest = (truth: string) =>
        ({ tail_sha256: createHash('sha256').update(Buffer.from(truth).subarray(Math.max(0, Buffer.byteLength(truth) - APPEND_TAIL_BYTES))).digest('hex'), tail_region: 'truth' });
      const bodyA = await openSegmentedBody(brain.engine, { pageId: await pageId(PAGE_A) });
      const localA = await tailDigest(brain.engine, bodyA, false);
      expect(localA).toEqual(digest(truthA));
      const owner = { identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
      const a = await measured(brain, () => withCallerAccess(owner, () => tailDigest(brain.engine, bodyA, true)));
      const bodyB = await openSegmentedBody(brain.engine, { pageId: await pageId(PAGE_B) });
      const b = await measured(brain, () => withCallerAccess(owner, () => tailDigest(brain.engine, bodyB, true)));
      // The whole-region prefix is one batched read at either size, not one call per segment.
      expect(b.calls).toBeLessThanOrEqual(a.calls + 1);
      expect(a.calls).toBeLessThanOrEqual(4);
    }, 600_000);
  });
}
