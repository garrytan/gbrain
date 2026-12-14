/** A remote tail digest cannot reveal a private citation continued across segments. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { tailDigest } from '../src/core/page-window/segmented.ts';
import { hiddenCitationTailGuarded, inlineTailDigest } from '../src/core/page-body/tail-digest.ts';
import { streamCitationSources, withoutHiddenSourceBullets } from '../src/core/timeline-source-blocks.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { remoteTargetHidden } from '../src/core/persistence/page-visibility.ts';
import { storedWriterCallerAccess } from '../src/core/persistence/page-visibility.ts';
import { prepareAppendMutation } from '../src/core/persistence/page-append.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { setTokenMinTrust } from '../src/core/trust/min-trust.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const OWNER = 'tail-owner', READER = 'tail-reader', UNLISTED = 'tail-unlisted';
const HIDDEN = 'notes/tail-private-source';
const PUBLIC = 'notes/tail-public-source';
const PARENT = 'notes/tail-private-citation-parent';
const SECRET = 'canary-hidden-tail-citation';
const INLINE_PARENT = 'notes/tail-inline-citation-parent';
const INLINE_SEGMENTED = 'notes/tail-inline-citation-segmented';
const INLINE_SECRET = 'canary-hidden-inline-tail';
// The hidden citation's detail continues across several segments without a pipe. Every test that reads PARENT gets it
// from beforeAll, so each runs on its own (filtered or in any order).
const PARENT_CONTINUATION = `  ${SECRET} ${'continued citation detail '.repeat(40_000)}\n`;
const PARENT_TRUTH = `- **2026-12-01** | ${HIDDEN} — hidden source\n${PARENT_CONTINUATION.repeat(2)}`;

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  let parentPage: Awaited<ReturnType<typeof createSegmentedPage>>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); await engine.setConfig('pages.segmented_storage', 'on'); __resetPrivateVisibilityCacheForTests();
    await engine.putPage(HIDDEN, { type: 'note', title: 'Private tail source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await engine.putPage(PUBLIC, { type: 'note', title: 'Public tail source', compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    parentPage = await createSegmentedPage(engine, { slug: PARENT, truth: PARENT_TRUTH, meta: { type: 'note', title: 'Tail citation parent', frontmatter: {} } });
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`withholds a digest for a hidden multi-segment continuation tail without a pipe (${kind})`, async () => {
    const truth = PARENT_TRUTH;
    const page = parentPage;
    const rows = await engine.readManifest(page.id, { region: 'truth' });
    const texts = await engine.readSegmentTexts('default', rows.map(row => row.sha256));
    const last = Buffer.from(texts.get(Buffer.from(rows.at(-1)!.sha256).toString('hex'))!).toString('utf8');
    expect(rows.length).toBeGreaterThan(1);
    expect(last).not.toContain('|');

    const body = await openSegmentedBody(engine, { pageId: page.id });
    const expected = { tail_sha256: createHash('sha256').update(Buffer.from(truth).subarray(Math.max(0, Buffer.byteLength(truth) - 4096))).digest('hex'), tail_region: 'truth' };
    const local = await tailDigest(engine, body, false);
    const hidden = await withCallerAccess({ identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => remoteTargetHidden(engine, true, 'default', HIDDEN));
    expect(hidden).toBe(true);
    const streamed = await withCallerAccess({ identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => hiddenCitationTailGuarded(engine, 'default', Buffer.from(last), (async function* () { for (const row of rows.slice(0, -1)) yield texts.get(Buffer.from(row.sha256).toString('hex'))!; })()));
    expect(streamed).toBe(true);
    const allowed = await withCallerAccess({ identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => tailDigest(engine, body, true));
    const denied = await withCallerAccess({ identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => tailDigest(engine, body, true));
    expect(local).toEqual(expected);
    expect(allowed).toEqual(local);
    expect(denied).toEqual({});
  }, 180_000);

  test(`keeps string callers and public multi-segment continuations unguarded (${kind})`, async () => {
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const hiddenString = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', `- **2026-12-01** | ${HIDDEN} — hidden\n`));
    const publicContinuation = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', '  public continuation\n', (async function* () {
      yield Buffer.from(`- **2026-12-01** | ${PUBLIC} — public\n`);
      yield Buffer.from('  segment one\n');
      yield Buffer.from('  segment two\n');
    })()));
    expect(hiddenString).toBe(true);
    expect(publicContinuation).toBe(false);
  }, 180_000);

  test(`keeps blank-separated indented citation detail with its hidden source (${kind})`, async () => {
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const prefix = `- **2026-12-01** | ${HIDDEN} — hidden\n\n`;
    // Indented detail is the bullet's own detail line: the read filter drops it with the bullet
    // (unindented prose after the blank is its own paragraph and stays).
    const prose = `  ${SECRET} canonical detail\n`;
    const guarded = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', prose, (async function* () { yield Buffer.from(prefix); })()));
    const visible = await withCallerAccess(unlisted, () => withoutHiddenSourceBullets(engine, 'default', `${prefix}${prose}- **2026-12-02** | ${PUBLIC} — public\n`));
    expect(guarded).toBe(true);
    expect(visible).not.toContain(SECRET);
    expect(visible).toContain(PUBLIC);
  }, 180_000);

  test(`restores an owner writer's citation visibility during persistence preparation (${kind})`, async () => {
    const writer = await mintLegacyToken(engine, { name: 'tail owner writer', scopes: ['write'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: writer.id }, { member: OWNER });
    const authority = { version: 1 as const, principal: { kind: 'legacy_token' as const, id: writer.id }, remote: true,
      sourceId: 'default', sourceIncarnation: 'test', scopes: ['write'], operations: null, slugPrefixes: null, ownerWrite: `member:${OWNER}` };
    const access = await storedWriterCallerAccess(engine, authority);
    const guarded = await withCallerAccess(access, () => hiddenCitationTailGuarded(engine, 'default', `- **2026-12-01** | ${HIDDEN} — hidden\n`));
    expect(guarded).toBe(false);
  }, 180_000);

  // A queued write is judged by the visibility the accepted request had: the credential's trust floor (min_trust) is
  // part of it for a legacy token and for an attested actor speaking through one, as for an OAuth client.
  test(`keeps a legacy token's trust floor, for itself and for an attested actor, when a queued write rebuilds its access (${kind})`, async () => {
    const citation = `- **2026-12-01** | ${HIDDEN} — hidden\n`;
    const writer = await mintLegacyToken(engine, { name: 'tail floored owner', scopes: ['write'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: writer.id }, { member: OWNER });
    // An attest credential is bound to no member; it speaks for the reader, who may read the cited page.
    const attester = await mintLegacyToken(engine, { name: 'tail floored attester', scopes: ['write'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: attester.id }, { attestActor: 'qm', attestOps: ['memory_write'] });
    await linkMember(engine, READER, 'qm', 'U0TAILREADER');
    const authority = { version: 1 as const, principal: { kind: 'legacy_token' as const, id: writer.id }, remote: true,
      sourceId: 'default', sourceIncarnation: 'test', scopes: ['write'], operations: null, slugPrefixes: null };
    const attested = { ...authority, principal: { kind: 'legacy_token' as const, id: attester.id },
      actingFor: { system: 'qm', external_id: 'U0TAILREADER', member: READER }, attestedOp: 'memory_write' };
    const guarded = async (a: typeof authority) => withCallerAccess(await storedWriterCallerAccess(engine, a), () => hiddenCitationTailGuarded(engine, 'default', citation));
    // Without a floor both callers read the cited page (its readers are the owner and the reader).
    expect([await guarded(authority), await guarded(attested)]).toEqual([false, false]);
    for (const id of [writer.id, attester.id]) await setTokenMinTrust(engine, id, 'user_confirmed');
    expect((await storedWriterCallerAccess(engine, authority)).minTrust).toBe('user_confirmed');
    expect((await storedWriterCallerAccess(engine, attested)).minTrust).toBe('user_confirmed');
    expect([await guarded(authority), await guarded(attested)]).toEqual([true, true]);
  }, 180_000);

  test(`accepts an owner append precondition after a hidden citation begins before the segmented tail (${kind})`, async () => {
    const writer = await mintLegacyToken(engine, { name: 'tail append owner', scopes: ['write'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: writer.id }, { member: OWNER });
    const snapshot = await engine.readPageSnapshot(PARENT, { sourceId: 'default' });
    expect(snapshot).not.toBeNull();
    const body = await openSegmentedBody(engine, { pageId: Number(snapshot!.page.id) });
    const digest = await tailDigest(engine, body, false) as { tail_sha256: string };
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
    const authority = { version: 1 as const, principal: { kind: 'legacy_token' as const, id: writer.id }, remote: true,
      sourceId: 'default', sourceIncarnation: source!.incarnation, scopes: ['write'], operations: null, slugPrefixes: null, ownerWrite: `member:${OWNER}` };
    const row = { id: randomUUID(), principal_kind: 'legacy_token', principal_id: writer.id, request_id: randomUUID(), operation: 'append_page',
      source_id: 'default', source_incarnation: source!.incarnation, page_id: Number(snapshot!.page.id), slug: PARENT, worktree_id: null,
      topology_generation: null, digest: 'tail-test', intent: { kind: 'append_page', text: 'owner continuation', region: 'truth', separator: 'auto',
        preconditions: { expected_tail_sha256: digest.tail_sha256 } }, authority, sequence: 1, state: 'preparing', execution_token: null };
    await expect(prepareAppendMutation(engine, row as never, { engine: kind, embedding_disabled: true } as never)).resolves.toBeDefined();
    const unlisted = { ...row, id: randomUUID(), request_id: randomUUID(), principal_id: `unlisted-${writer.id}`,
      authority: { ...authority, principal: { kind: 'legacy_token' as const, id: `unlisted-${writer.id}` }, ownerWrite: undefined } };
    await expect(prepareAppendMutation(engine, unlisted as never, { engine: kind, embedding_disabled: true } as never)).rejects.toMatchObject({ code: 'segmented_page_owner_only' });
  }, 180_000);

  test(`ignores a hidden-looking citation inside a multiline protected region (${kind})`, async () => {
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const guarded = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', '  public continuation\n', (async function* () {
      yield Buffer.from('<!--- gbrain:facts:begin -->\n');
      yield Buffer.from(`- **2026-12-01** | ${HIDDEN} — quoted only\n`);
      yield Buffer.from('<!--- gbrain:facts:end -->\n');
      yield Buffer.from(`- **2026-12-02** | ${PUBLIC} — public\n`);
    })()));
    expect(guarded).toBe(false);
  }, 180_000);

  test(`does not hide citations after an unmatched markdown fence (${kind})`, async () => {
    const body = `\`\`\`\n- **2026-12-01** | ${HIDDEN} — still a citation\n`;
    let sent = false;
    const sources = await streamCitationSources(async () => {
      if (sent) return null;
      sent = true;
      return Buffer.from(body);
    });
    expect(sources).toEqual([HIDDEN]);
  }, 180_000);

  test(`guards a tail holding a hidden inline [Source:] paragraph, single-line or wrapped, and the prefix that opens it (${kind})`, async () => {
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const guard = (tail: string, prefix: string[] = []) => withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', tail,
      (async function* () { for (const part of prefix) yield Buffer.from(part); })()));
    expect(await guard(`Public lead.\n\n${INLINE_SECRET} detail. [Source: ${HIDDEN}, 2026-12-01]\n`)).toBe(true);
    expect(await guard(`${INLINE_SECRET} wrapped [Source: ${HIDDEN},\n  2026-12-01] closing\n`)).toBe(true);
    // The citation opens in the prefix and only its end is in the tail.
    expect(await guard('2026-12-01] closing\n', [`Public lead.\n\n${INLINE_SECRET} wrapped [Source: ${HIDDEN},\n`])).toBe(true);
    // A hidden paragraph wholly in the prefix, closed by a blank line, is not in the tail.
    expect(await guard('Public tail.\n', [`${INLINE_SECRET} detail. [Source: ${HIDDEN}, 2026-12-01]\n\n`])).toBe(false);
    expect(await guard(`Public tail. [Source: ${PUBLIC}, 2026-12-01]\n`)).toBe(false);
    // Inside a protected fence it is a markup example, not a citation.
    expect(await guard('```\n', [])).toBe(false);
    expect(await guard(`  ${INLINE_SECRET} [Source: ${HIDDEN}, 2026-12-01]\n`, ['```\n'])).toBe(false);
  }, 180_000);

  test(`withholds an inline page's tail digest when its tail holds a hidden inline paragraph (${kind})`, async () => {
    const truth = `Public lead.\n\n${INLINE_SECRET} detail. [Source: ${HIDDEN}, 2026-12-01]\n`;
    await engine.putPage(INLINE_PARENT, { type: 'note', title: 'Tail inline citation', compiled_truth: truth, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    const snapshot = await engine.readPageSnapshot(INLINE_PARENT, { sourceId: 'default' });
    const pageId = Number(snapshot!.page.id);
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const owner = { identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const local = await inlineTailDigest(engine, pageId, 'default', false);
    expect(local).toHaveProperty('tail_sha256');
    expect(await withCallerAccess(owner, () => inlineTailDigest(engine, pageId, 'default', true))).toEqual(local);
    expect(await withCallerAccess(unlisted, () => inlineTailDigest(engine, pageId, 'default', true))).toEqual({});
  }, 180_000);

  test(`withholds a segmented page's tail digest and refuses its append precondition for a tail holding a hidden inline paragraph (${kind})`, async () => {
    const filler = `${'public filler words '.repeat(5_000)}\n`.repeat(24);
    const truth = `${filler}\n${INLINE_SECRET} wrapped [Source: ${HIDDEN},\n  2026-12-01] closing words\n`;
    const page = await createSegmentedPage(engine, { slug: INLINE_SEGMENTED, truth, meta: { type: 'note', title: 'Tail inline citation segmented', frontmatter: {} } });
    const rows = await engine.readManifest(page.id, { region: 'truth' });
    expect(rows.length).toBeGreaterThan(1);
    const body = await openSegmentedBody(engine, { pageId: page.id });
    const local = await tailDigest(engine, body, false);
    expect(local).toHaveProperty('tail_sha256');
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const owner = { identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    expect(await withCallerAccess(owner, () => tailDigest(engine, body, true))).toEqual(local);
    expect(await withCallerAccess(unlisted, () => tailDigest(engine, body, true))).toEqual({});

    const writer = await mintLegacyToken(engine, { name: 'tail inline writer', scopes: ['write'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: writer.id }, { member: UNLISTED });
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
    const authority = { version: 1 as const, principal: { kind: 'legacy_token' as const, id: writer.id }, remote: true,
      sourceId: 'default', sourceIncarnation: source!.incarnation, scopes: ['write'], operations: null, slugPrefixes: null };
    const row = { id: randomUUID(), principal_kind: 'legacy_token', principal_id: writer.id, request_id: randomUUID(), operation: 'append_page',
      source_id: 'default', source_incarnation: source!.incarnation, page_id: page.id, slug: INLINE_SEGMENTED, worktree_id: null,
      topology_generation: null, digest: 'tail-inline-test', intent: { kind: 'append_page', text: 'unlisted continuation', region: 'truth', separator: 'auto',
        preconditions: { expected_tail_sha256: (local as { tail_sha256: string }).tail_sha256 } }, authority, sequence: 1, state: 'preparing', execution_token: null };
    await expect(prepareAppendMutation(engine, row as never, { engine: kind, embedding_disabled: true } as never)).rejects.toMatchObject({ code: 'segmented_page_owner_only' });
  }, 180_000);
}

// The Rust engine reads a legacy token's trust floor the queued-write access check needs, like the SQL engines: the live
// row's value, and nothing once the token is revoked or missing.
describe.skipIf(!rustArmRequested())('rust', () => {
  test('reads a legacy token\'s trust floor while the token is active, and none once it is revoked or missing', async () => {
    const rust = await openRustBrain();
    try {
      const engine = rust.engine as unknown as BrainEngine;
      // The Rust engine mints no token through raw SQL; its typed insert writes the rows.
      const insert = (row: Record<string, unknown>) => (engine as unknown as { insertAccessToken(r: Record<string, unknown>): Promise<{ id: string }> }).insertAccessToken(row);
      const open = await insert({ name: 'rust open', token_hash: 'rust-open-hash' });
      const floored = await insert({ name: 'rust floored', token_hash: 'rust-floored-hash', min_trust: 'tool_observed' });
      const revoked = await insert({ name: 'rust revoked', token_hash: 'rust-revoked-hash', min_trust: 'tool_observed', revoked_at: new Date() });
      expect(await engine.readActiveAccessTokenGrant(open.id, 'min_trust')).toEqual({ value: null });
      expect(await engine.readActiveAccessTokenGrant(floored.id, 'min_trust')).toEqual({ value: 'tool_observed' });
      expect(await engine.readActiveAccessTokenGrant(revoked.id, 'min_trust')).toBeNull();
      expect(await engine.readActiveAccessTokenGrant(randomUUID(), 'min_trust')).toBeNull();
    } finally {
      await rust.engine.disconnect();
      removeBrainDir(rust.dir);
    }
  }, 180_000);
});
