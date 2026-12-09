/** A remote tail digest cannot reveal a private citation continued across segments. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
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
import { hiddenCitationTailGuarded } from '../src/core/page-body/tail-digest.ts';
import { streamCitationSources, withoutHiddenSourceBullets } from '../src/core/timeline-source-blocks.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { remoteTargetHidden } from '../src/core/persistence/page-visibility.ts';
import { storedWriterCallerAccess } from '../src/core/persistence/page-visibility.ts';
import { prepareAppendMutation } from '../src/core/persistence/page-append.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';

const OWNER = 'tail-owner', READER = 'tail-reader', UNLISTED = 'tail-unlisted';
const HIDDEN = 'notes/tail-private-source';
const PUBLIC = 'notes/tail-public-source';
const PARENT = 'notes/tail-private-citation-parent';
const SECRET = 'canary-hidden-tail-citation';

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); await engine.setConfig('pages.segmented_storage', 'on'); __resetPrivateVisibilityCacheForTests();
    await engine.putPage(HIDDEN, { type: 'note', title: 'Private tail source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await engine.putPage(PUBLIC, { type: 'note', title: 'Public tail source', compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`withholds a digest for a hidden multi-segment continuation tail without a pipe (${kind})`, async () => {
    const continuation = `  ${SECRET} ${'continued citation detail '.repeat(40_000)}\n`;
    const truth = `- **2026-12-01** | ${HIDDEN} — hidden source\n${continuation.repeat(2)}`;
    const page = await createSegmentedPage(engine, { slug: PARENT, truth, meta: { type: 'note', title: 'Tail citation parent', frontmatter: {} } });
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
    // (unindented prose after the blank is its own paragraph and stays, per the overflow ruling).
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
    await expect(prepareAppendMutation(engine, unlisted as never, { engine: kind, embedding_disabled: true } as never)).rejects.toMatchObject({ code: 'tail_changed' });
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
}
